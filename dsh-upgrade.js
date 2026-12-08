#!/usr/bin/env node
// Upgrade dsh safely: back up config (not node_modules), install, re-sync the
// web profile's version pins, restart, health-check, and roll back on failure.
//
//   node dsh-upgrade.js --check          report installed vs available, change nothing
//   node dsh-upgrade.js [version|tag]    upgrade (default tag: DSH_UPDATE_TRACK or "next")
//   node dsh-upgrade.js --sync-pins      only re-sync the profile pins to the installed dsh
//   node dsh-upgrade.js --dry-run ...    show what would change
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const { spawnSync } = require('child_process');
const detect = require('./lib/detect.js');
const { syncOverrides } = require('./lib/pins.js');

const home = os.homedir();
const dshHome = process.env.DSH_HOME || path.join(home, '.dsh');
const backupRoot = path.join(home, '.dsh-backups');
const KEEP_BACKUPS = 2;
const profilePkg = path.join(dshHome, 'profiles', 'web', 'package.json');
const ctl = path.join(__dirname, 'dsh-ctl.js');

const args = process.argv.slice(2);
const dry = args.includes('--dry-run');
const positional = args.filter((a) => !a.startsWith('--'));

function log(m) { console.log(m); try { fs.appendFileSync(path.join(__dirname, '.run', 'upgrade.log'), new Date().toISOString() + ' ' + m + '\n'); } catch {} }

function registry() {
  return new Promise((resolve, reject) => {
    https.get('https://registry.npmjs.org/@deepseek-ai%2fdsh', { headers: { accept: 'application/vnd.npm.install-v1+json' }, timeout: 20000 }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => { try { resolve(JSON.parse(body)); } catch (e) { reject(e); } });
    }).on('error', reject);
  });
}

// npm global prefix for the dsh install: Windows <prefix>/node_modules/...,
// POSIX <prefix>/lib/node_modules/...
function prefixOf(bin) {
  const nm = bin.slice(0, bin.lastIndexOf(path.join('node_modules', '@deepseek-ai')));
  const p = nm.replace(/[\\/]+$/, '');
  return path.basename(p) === 'lib' && !detect.isWin ? path.dirname(p) : p;
}

// Copy ~/.dsh without node_modules and without following junctions/symlinks.
// node_modules is reinstallable and was what made the old backups ~250 MB each
// and broke Copy-Item on dangling junctions.
function copyConfig(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    if (ent.name === 'node_modules' || ent.name === '.pnpm-store') continue;
    const s = path.join(src, ent.name);
    const d = path.join(dst, ent.name);
    let st;
    try { st = fs.lstatSync(s); } catch { continue; }
    if (st.isSymbolicLink()) continue; // junctions show up as symlinks on Windows
    if (st.isDirectory()) copyConfig(s, d);
    else if (st.isFile()) fs.copyFileSync(s, d);
  }
}

function pruneBackups() {
  let dirs = [];
  try { dirs = fs.readdirSync(backupRoot).sort(); } catch { return; }
  for (const old of dirs.slice(0, Math.max(0, dirs.length - KEEP_BACKUPS))) {
    fs.rmSync(path.join(backupRoot, old), { recursive: true, force: true });
    log('pruned old backup ' + old);
  }
}

function syncPins(oldVersion, bin) {
  if (!fs.existsSync(profilePkg)) { log('no web profile package.json; pins skipped'); return []; }
  const dshPkg = JSON.parse(fs.readFileSync(path.join(path.dirname(path.dirname(bin)), 'package.json'), 'utf8'));
  const raw = fs.readFileSync(profilePkg, 'utf8');
  const pkg = JSON.parse(raw);
  const ov = (pkg.pnpm && pkg.pnpm.overrides) || {};
  const { overrides, changes } = syncOverrides(ov, dshPkg, oldVersion);
  if (changes.length && !dry) {
    pkg.pnpm = Object.assign({}, pkg.pnpm, { overrides });
    fs.writeFileSync(profilePkg, JSON.stringify(pkg, null, 2) + (raw.endsWith('\n') ? '\n' : ''));
  }
  for (const c of changes) log((dry ? '[dry-run] ' : '') + 'pin ' + c);
  if (!changes.length) log('pins already in step with dsh ' + dshPkg.version);
  return changes;
}

function run(cmd, a) {
  const r = spawnSync(cmd, a, { stdio: 'inherit', shell: detect.isWin, windowsHide: true });
  return r.status === 0;
}

function npmInstall(prefix, version) {
  return run(detect.isWin ? 'npm.cmd' : 'npm', ['install', '-g', '--prefix', prefix, '@deepseek-ai/dsh@' + version]);
}

function ctlRun(cmd) { return spawnSync(process.execPath, [ctl, cmd], { stdio: 'inherit' }).status === 0; }

// dsh opens its port well before it can answer the WebSocket handshake (with
// many plugins that gap is 30-60 s), so a single verify right after the port
// opens fails with "socket hang up". Wait for the port, then retry verify
// until it passes or the deadline (DSH_HEALTH_TIMEOUT seconds, default 180).
async function healthy(timeoutS = parseInt(process.env.DSH_HEALTH_TIMEOUT || '180', 10)) {
  const deadline = Date.now() + timeoutS * 1000;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  let portsUp = false;
  let tries = 0;
  while (Date.now() < deadline) {
    await sleep(3000);
    if (!portsUp) {
      portsUp = spawnSync(process.execPath, [ctl, 'status'], { stdio: 'ignore' }).status === 0;
      if (!portsUp) continue;
    }
    tries++;
    const r = spawnSync(process.execPath, [ctl, 'verify'], { encoding: 'utf8' });
    if (r.status === 0) { process.stdout.write(r.stdout || ''); return true; }
    if (tries === 1) console.log('dsh is up; waiting for it to finish loading plugins...');
  }
  // Show the last verify output so the failure is visible.
  const r = spawnSync(process.execPath, [ctl, 'verify'], { encoding: 'utf8' });
  process.stdout.write((r.stdout || '') + (r.stderr || ''));
  return r.status === 0;
}

if (require.main === module) (async () => {
  const node = detect.resolveNode();
  const bin = detect.resolveDshBin(node);
  if (!bin) { log('dsh not found'); process.exit(2); }
  const installed = detect.dshVersion(bin);

  if (args.includes('--sync-pins')) { syncPins(installed, bin); process.exit(0); }

  const want = positional[0] || process.env.DSH_UPDATE_TRACK || 'next';
  let target = want;
  try {
    const doc = await registry();
    if (doc['dist-tags'] && doc['dist-tags'][want]) target = doc['dist-tags'][want];
  } catch (e) { if (!/^\d/.test(want)) { log('registry lookup failed: ' + e.message); process.exit(1); } }

  log('installed ' + installed + ', target ' + target + ' (' + want + ')');
  if (args.includes('--check')) process.exit(0);
  if (target === installed) { log('already up to date'); syncPins(installed, bin); process.exit(0); }
  if (dry) { log('[dry-run] would back up ' + dshHome + ', install ' + target + ' into ' + prefixOf(bin)); process.exit(0); }

  // 1. backup (config only), keep the last two
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backup = path.join(backupRoot, installed + '_' + stamp);
  copyConfig(dshHome, backup);
  log('backed up config to ' + backup);
  pruneBackups();

  // 2. stop, install, sync pins, start
  ctlRun('stop');
  const prefix = prefixOf(bin);
  if (!npmInstall(prefix, target)) { log('npm install failed; restarting old version'); ctlRun('start'); process.exit(1); }
  syncPins(installed, bin);
  ctlRun('start');

  // 3. health check, roll back on failure
  if (await healthy()) { log('upgrade to ' + target + ' OK'); process.exit(0); }
  log('health check FAILED after upgrade; rolling back to ' + installed);
  ctlRun('stop');
  npmInstall(prefix, installed);
  const savedPkg = path.join(backup, 'profiles', 'web', 'package.json');
  if (fs.existsSync(savedPkg)) fs.copyFileSync(savedPkg, profilePkg);
  ctlRun('start');
  log((await healthy()) ? 'rolled back to ' + installed : 'rollback did not pass the health check either; see .run/dsh.log');
  process.exit(1);
})();

module.exports = { prefixOf, copyConfig, syncPins, healthy, profilePkg };
