#!/usr/bin/env node
// Manage the web profile's plugins safely.
//
//   node dsh-plugins.js list                     installed plugins and whether each is active
//   node dsh-plugins.js add <spec> [spec...]     install + mount, restart, health check, undo on failure
//   node dsh-plugins.js remove <name> [name...]  uninstall + unmount, same safety net
//   node dsh-plugins.js enable <name>            mount an installed plugin (bundle list only)
//   node dsh-plugins.js disable <name>           unmount without uninstalling
//   node dsh-plugins.js undo                     restore the last snapshot and reinstall
//   --no-restart                                 change files only; restart yourself later
//
// Every change first snapshots the profile's manifest, lockfile and patch file
// into .run/plugins-<time>/. If dsh does not come back healthy, the snapshot is
// restored, the profile is reinstalled from it, and dsh is restarted.
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const detect = require('./lib/detect.js');
const plugins = require('./lib/plugins.js');
const { syncPins, healthy } = require('./dsh-upgrade.js');

const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const PROFILE = process.env.DSH_PROFILE || 'web';
const profileDir = path.join(dshHome, 'profiles', PROFILE);
const profilePkg = path.join(profileDir, 'package.json');
const runDir = path.join(__dirname, '.run');
const ctl = path.join(__dirname, 'dsh-ctl.js');

const argv = process.argv.slice(2);
const noRestart = argv.includes('--no-restart');
const [cmd, ...names] = argv.filter((a) => !a.startsWith('--'));

function log(m) { console.log(m); try { fs.mkdirSync(runDir, { recursive: true }); fs.appendFileSync(path.join(runDir, 'plugins.log'), new Date().toISOString() + ' ' + m + '\n'); } catch {} }
function ctlRun(c) { return spawnSync(process.execPath, [ctl, c], { stdio: 'inherit' }).status === 0; }

// Runs `dsh plugin --profile web <args>` under the Node 24 that dsh needs
// (the shell's `node` may be older).
function dshPlugin(node, bin, args) {
  log('dsh plugin --profile ' + PROFILE + ' ' + args.join(' '));
  return spawnSync(node, [bin, 'plugin', '--profile', PROFILE, ...args], { stdio: 'inherit', windowsHide: true }).status === 0;
}

function latestSnapshot() {
  try { const d = fs.readdirSync(runDir).filter((x) => x.startsWith('plugins-')).sort(); return d.length ? path.join(runDir, d[d.length - 1]) : null; } catch { return null; }
}

function takeSnapshot(label) {
  const dir = path.join(runDir, 'plugins-' + new Date().toISOString().replace(/[:.]/g, '-') + '-' + label);
  const saved = plugins.snapshot(profileDir, dir);
  plugins.pruneSnapshots(runDir, 5);
  log('snapshot ' + path.basename(dir) + ' (' + saved.join(', ') + ')');
  return dir;
}

async function rollback(node, bin, snap) {
  log('rolling back to ' + path.basename(snap));
  ctlRun('stop');
  plugins.restore(snap, profileDir);
  dshPlugin(node, bin, ['install']);
  ctlRun('start');
  const ok = await healthy();
  log(ok ? 'rolled back; dsh is healthy' : 'rollback did not pass the health check; see `dsh-ctl logs dsh`');
  return ok;
}

async function applyChange(node, bin, label, change) {
  if (!fs.existsSync(profilePkg)) { log('no profile at ' + profileDir); return 1; }
  const snap = takeSnapshot(label);
  if (!noRestart) ctlRun('stop');
  if (!change()) { log(label + ' failed; restoring files'); plugins.restore(snap, profileDir); if (!noRestart) ctlRun('start'); return 1; }
  syncPins(detect.dshVersion(bin), bin); // a plugin install must not shadow the dsh-pinned packages
  if (noRestart) { log(label + ' done; restart dsh with `dsh-ctl restart` to load it'); return 0; }
  ctlRun('start');
  if (await healthy()) { log(label + ' OK'); return 0; }
  log(label + ': dsh failed its health check');
  await rollback(node, bin, snap);
  return 1;
}

function cmdList() {
  if (!fs.existsSync(profilePkg)) { console.log('no profile at ' + profileDir); return 1; }
  const rows = plugins.listPlugins(plugins.readJson(profilePkg));
  const w = Math.max(6, ...rows.map((r) => r.name.length));
  for (const r of rows) {
    const state = r.missing ? 'MISSING (mounted but not installed)' : r.active ? 'active' : 'installed, off';
    console.log(r.name.padEnd(w) + '  ' + state.padEnd(16) + '  ' + (r.spec || ''));
  }
  return 0;
}

if (require.main === module) (async () => {
  if (!cmd || cmd === 'list') process.exit(cmdList());
  const node = detect.resolveNode();
  const bin = detect.resolveDshBin(node);
  if (!bin) { log('dsh not found'); process.exit(2); }

  switch (cmd) {
    case 'add':
    case 'remove':
      if (!names.length) { console.error('usage: dsh-ctl plugins ' + cmd + ' <name> [name...]'); process.exit(1); }
      process.exit(await applyChange(node, bin, cmd, () => dshPlugin(node, bin, [cmd, ...names])));
      break;
    case 'enable':
    case 'disable': {
      if (names.length !== 1) { console.error('usage: dsh-ctl plugins ' + cmd + ' <name>'); process.exit(1); }
      process.exit(await applyChange(node, bin, cmd, () => {
        const raw = fs.readFileSync(profilePkg, 'utf8');
        try { plugins.writeJsonLike(profilePkg, plugins.setBundle(JSON.parse(raw), names[0], cmd === 'enable'), raw); return true; } catch (e) { log(e.message); return false; }
      }));
      break;
    }
    case 'undo': {
      const snap = latestSnapshot();
      if (!snap) { log('no snapshot to restore'); process.exit(1); }
      process.exit((await rollback(node, bin, snap)) ? 0 : 1);
      break;
    }
    default:
      console.error('usage: dsh-ctl plugins <list|add|remove|enable|disable|undo> [names] [--no-restart]');
      process.exit(1);
  }
})();
