// Process supervisor for the dsh deployment.
//
// One supervisor process owns the dsh and proxy children. It replaces the old
// "re-run the launcher every 2 minutes" watchdog: nothing is restarted unless
// its child actually exited, so there is no window for a second dsh to start.
// A single-instance lock makes a second supervisor refuse to run.
'use strict';

const fs = require('fs');
const path = require('path');
const { spawn, spawnSync } = require('child_process');

function pidAlive(pid) {
  if (!pid || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

function killTree(pid) {
  if (!pidAlive(pid)) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
  } else {
    try { process.kill(pid, 'SIGTERM'); } catch {}
  }
}

// Exclusive lock file holding the supervisor PID. A stale lock (dead PID) is
// replaced. Returns true when acquired.
function acquireLock(lockPath) {
  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      fs.writeFileSync(lockPath, String(process.pid), { flag: 'wx' });
      return true;
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const owner = readPid(lockPath);
      if (owner && owner !== process.pid && pidAlive(owner)) return false;
      try { fs.unlinkSync(lockPath); } catch {}
    }
  }
  return false;
}

function readPid(file) {
  try { return parseInt(fs.readFileSync(file, 'utf8').trim(), 10) || 0; } catch { return 0; }
}

function rotate(file, maxBytes) {
  try {
    if (fs.statSync(file).size > maxBytes) {
      try { fs.unlinkSync(file + '.1'); } catch {}
      fs.renameSync(file, file + '.1');
    }
  } catch {}
}

class Supervisor {
  // opts: { runDir, specs: () => [{name, cmd, args, env, key}], tick?, onLog?, minBackoff?, maxBackoff?, stableMs? }
  // `key` is an opaque string describing the desired configuration; when it
  // changes between ticks the child is restarted once (e.g. dsh gained its
  // trusted-host list because Tailscale came up).
  constructor(opts) {
    this.runDir = opts.runDir;
    this.getSpecs = opts.specs;
    this.tickMs = opts.tickMs || 1000;
    this.minBackoff = opts.minBackoff || 1000;
    this.maxBackoff = opts.maxBackoff || 30000;
    this.stableMs = opts.stableMs || 60000;
    this.extraTick = opts.extraTick || null; // optional async hook run every extraEveryMs
    this.extraEveryMs = opts.extraEveryMs || 60000;
    this.children = new Map();
    this.stopping = false;
    this.lockPath = path.join(this.runDir, 'supervisor.lock');
    this.stopPath = path.join(this.runDir, 'stop');
    this.statePath = path.join(this.runDir, 'state.json');
    this.log = opts.onLog || ((m) => process.stdout.write(new Date().toISOString() + ' ' + m + '\n'));
    this.timer = null;
    this.lastExtra = 0;
  }

  start() {
    fs.mkdirSync(this.runDir, { recursive: true });
    try { fs.unlinkSync(this.stopPath); } catch {}
    if (!acquireLock(this.lockPath)) return false;
    this.log('supervisor started pid=' + process.pid);
    const onSignal = () => this.stop('signal');
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);
    this.timer = setInterval(() => this.tick(), this.tickMs);
    this.tick();
    return true;
  }

  tick() {
    if (this.stopping) return;
    if (fs.existsSync(this.stopPath)) { this.stop('stop file'); return; }
    let specs = [];
    try { specs = this.getSpecs(); } catch (e) { this.log('spec error: ' + e.message); }
    for (const spec of specs) this.reconcile(spec);
    this.writeState();
    if (this.extraTick && Date.now() - this.lastExtra >= this.extraEveryMs) {
      this.lastExtra = Date.now();
      Promise.resolve().then(() => this.extraTick()).catch((e) => this.log('extra tick error: ' + e.message));
    }
  }

  reconcile(spec) {
    let st = this.children.get(spec.name);
    if (!st) { st = { spec, proc: null, backoff: this.minBackoff, nextStart: 0, startedAt: 0, restarts: 0 }; this.children.set(spec.name, st); }
    if (st.proc && st.spec.key !== spec.key) {
      this.log(spec.name + ': configuration changed, restarting');
      st.spec = spec;
      killTree(st.proc.pid);
      return; // the exit handler schedules the restart
    }
    st.spec = spec;
    if (st.proc || Date.now() < st.nextStart) return;
    this.spawnChild(st);
  }

  spawnChild(st) {
    const { name, cmd, args, env } = st.spec;
    const out = fs.openSync(path.join(this.runDir, name + '.log'), 'a');
    rotate(path.join(this.runDir, name + '.log'), 5 * 1024 * 1024);
    let proc;
    try {
      proc = spawn(cmd, args, { env: Object.assign({}, process.env, env || {}), stdio: ['ignore', out, out], windowsHide: true });
    } catch (e) {
      fs.closeSync(out);
      this.log(name + ': spawn failed: ' + e.message);
      st.nextStart = Date.now() + st.backoff;
      st.backoff = Math.min(st.backoff * 2, this.maxBackoff);
      return;
    }
    fs.closeSync(out);
    st.proc = proc;
    st.startedAt = Date.now();
    this.log(name + ': started pid=' + proc.pid);
    const done = (why) => {
      if (st.proc !== proc) return;
      st.proc = null;
      const lived = Date.now() - st.startedAt;
      if (lived >= this.stableMs) st.backoff = this.minBackoff;
      st.nextStart = Date.now() + st.backoff;
      st.restarts++;
      this.log(name + ': exited (' + why + ') after ' + lived + 'ms; restart in ' + st.backoff + 'ms');
      st.backoff = Math.min(st.backoff * 2, this.maxBackoff);
    };
    proc.on('exit', (code, sig) => done('code=' + code + ' sig=' + sig));
    proc.on('error', (e) => done('error ' + e.message));
  }

  writeState() {
    const state = { supervisor: process.pid, updated: new Date().toISOString(), children: {} };
    for (const [name, st] of this.children) {
      state.children[name] = { pid: st.proc ? st.proc.pid : null, restarts: st.restarts, startedAt: st.startedAt ? new Date(st.startedAt).toISOString() : null };
    }
    try { fs.writeFileSync(this.statePath, JSON.stringify(state, null, 2)); } catch {}
  }

  stop(why) {
    if (this.stopping) return;
    this.stopping = true;
    this.log('supervisor stopping (' + why + ')');
    clearInterval(this.timer);
    for (const st of this.children.values()) if (st.proc) killTree(st.proc.pid);
    try { fs.unlinkSync(this.lockPath); } catch {}
    try { fs.unlinkSync(this.stopPath); } catch {}
    try { fs.unlinkSync(this.statePath); } catch {}
    setTimeout(() => process.exit(0), 300);
  }
}

// Ask a running supervisor to stop (works on Windows where signals do not run
// handlers). Falls back to killing the supervisor and its recorded children.
async function requestStop(runDir, waitMs = 15000) {
  const lockPath = path.join(runDir, 'supervisor.lock');
  const pid = readPid(lockPath);
  if (!pid || !pidAlive(pid)) { try { fs.unlinkSync(lockPath); } catch {} return 'not running'; }
  fs.writeFileSync(path.join(runDir, 'stop'), '1');
  const end = Date.now() + waitMs;
  while (Date.now() < end) {
    if (!pidAlive(pid)) return 'stopped';
    await new Promise((r) => setTimeout(r, 200));
  }
  let kids = {};
  try { kids = JSON.parse(fs.readFileSync(path.join(runDir, 'state.json'), 'utf8')).children || {}; } catch {}
  for (const k of Object.values(kids)) if (k.pid) killTree(k.pid);
  killTree(pid);
  try { fs.unlinkSync(lockPath); } catch {}
  return 'killed';
}

module.exports = { Supervisor, acquireLock, requestStop, pidAlive, killTree, readPid };
