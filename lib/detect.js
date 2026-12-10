// Auto-detection helpers: node, dsh install, Tailscale identity, port owners.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const { execFileSync } = require('child_process');

const isWin = process.platform === 'win32';

function exists(p) { try { return !!p && fs.existsSync(p); } catch { return false; } }

function majorOf(nodePath) {
  try { return parseInt(execFileSync(nodePath, ['-p', 'process.versions.node.split(".")[0]'], { encoding: 'utf8', timeout: 10000 }).trim(), 10); } catch { return 0; }
}

// dsh needs Node >= 24. Prefer DSH_NODE, then the scoop LTS node, then the
// node running this script.
function resolveNode(env = process.env) {
  const home = os.homedir();
  const candidates = [
    env.DSH_NODE,
    isWin && path.join(home, 'scoop', 'apps', 'nodejs-lts', 'current', 'bin', 'node.exe'),
    isWin && path.join(home, 'scoop', 'apps', 'nodejs-lts', 'current', 'node.exe'),
    process.execPath,
  ].filter(Boolean);
  for (const c of candidates) if (exists(c) && majorOf(c) >= 24) return c;
  return process.execPath;
}

function resolveDshBin(nodePath, env = process.env) {
  const home = os.homedir();
  const rel = path.join('@deepseek-ai', 'dsh', 'lib', 'bin.js');
  const candidates = [env.DSH_DSH_BIN];
  const nodeDir = path.dirname(nodePath);
  candidates.push(path.join(nodeDir, 'node_modules', rel));
  if (isWin) {
    candidates.push(path.join(nodeDir, 'bin', 'node_modules', rel)); // scoop: current\node.exe + current\bin\node_modules
    candidates.push(path.join(home, 'scoop', 'apps', 'nodejs-lts', 'current', 'bin', 'node_modules', rel));
    candidates.push(path.join(home, 'scoop', 'persist', 'nodejs-lts', 'bin', 'node_modules', rel));
    if (env.APPDATA) candidates.push(path.join(env.APPDATA, 'npm', 'node_modules', rel));
  } else {
    candidates.push(path.join(nodeDir, '..', 'lib', 'node_modules', rel));
  }
  for (const c of candidates) if (exists(c)) return c;
  try {
    const root = execFileSync(isWin ? 'npm.cmd' : 'npm', ['root', '-g'], { encoding: 'utf8', timeout: 20000, shell: isWin }).trim();
    const c = path.join(root, rel);
    if (exists(c)) return c;
  } catch {}
  return null;
}

function dshVersion(binPath) {
  try { return JSON.parse(fs.readFileSync(path.join(path.dirname(path.dirname(binPath)), 'package.json'), 'utf8')).version; } catch { return null; }
}

// Pure parser so it can be unit tested: `tailscale status --json` -> identity.
function parseTailscaleStatus(json) {
  const self = json && json.Self;
  if (!self || !self.DNSName) return null;
  if (json.BackendState && json.BackendState !== 'Running') return null;
  return { host: String(self.DNSName).replace(/\.$/, ''), ips: self.TailscaleIPs || [] };
}

function tailscaleIdentity() {
  try {
    const out = execFileSync('tailscale', ['status', '--json'], { encoding: 'utf8', timeout: 10000, windowsHide: true, maxBuffer: 16 * 1024 * 1024 });
    return parseTailscaleStatus(JSON.parse(out));
  } catch { return null; }
}

function trustedHostArgs(host, extra = []) {
  const hosts = [];
  if (host) hosts.push(host);
  for (const e of extra) if (e) hosts.push(e);
  const args = [];
  for (const h of hosts) args.push('--trusted-host', h);
  return args;
}

// A busy dsh (plugin boot, long agent turn) can take over a second to accept,
// so probe twice with a generous timeout before calling the port closed.
async function portOpen(port, host = '127.0.0.1', timeout = 3000) {
  for (let i = 0; i < 2; i++) if (await probe(port, host, timeout)) return true;
  return false;
}

function probe(port, host, timeout) {
  return new Promise((resolve) => {
    const s = net.connect({ port, host });
    const done = (v) => { s.destroy(); resolve(v); };
    s.setTimeout(timeout, () => done(false));
    s.on('connect', () => done(true));
    s.on('error', () => done(false));
  });
}

// PID listening on a TCP port (Windows: netstat; elsewhere: lsof). 0 if none.
function portOwnerPid(port) {
  try {
    if (isWin) {
      const out = execFileSync('netstat', ['-ano', '-p', 'tcp'], { encoding: 'utf8', windowsHide: true });
      for (const line of out.split(/\r?\n/)) {
        const m = line.trim().match(/^TCP\s+\S+:(\d+)\s+\S+\s+LISTENING\s+(\d+)/i);
        if (m && parseInt(m[1], 10) === port) return parseInt(m[2], 10);
      }
      return 0;
    }
    const out = execFileSync('lsof', ['-t', '-iTCP:' + port, '-sTCP:LISTEN'], { encoding: 'utf8' });
    return parseInt(out.split('\n')[0], 10) || 0;
  } catch { return 0; }
}

module.exports = { resolveNode, resolveDshBin, dshVersion, parseTailscaleStatus, tailscaleIdentity, trustedHostArgs, portOpen, portOwnerPid, isWin };
