// Web-profile plugin helpers: read the profile manifest, list plugins with
// their state, and switch a bundle on or off without uninstalling it.
//
// dsh keeps a profile's plugins in two places in profiles/<name>/package.json:
//   dependencies              what is installed
//   dsh.profile.bundles       which installed packages are mounted (active)
// `dsh plugin --profile web add|remove` maintains both; enable/disable here
// only edits the bundle list, which is how a plugin was "kept but disabled"
// during the 0.2 upgrade.
'use strict';

const fs = require('fs');
const path = require('path');

// Files that together describe a profile's plugin state. Snapshotting these is
// enough to undo an add/remove: node_modules is rebuilt from them.
const PROFILE_FILES = ['package.json', 'pnpm-lock.yaml', 'cordis.patch.yml', 'pnpm-workspace.yaml'];

function bundlesOf(pkg) {
  return (pkg && pkg.dsh && pkg.dsh.profile && Array.isArray(pkg.dsh.profile.bundles)) ? pkg.dsh.profile.bundles : [];
}

// -> [{ name, spec, active }], installed plugins first by name, then bundles
// that point at a package which is not installed (a broken mount).
function listPlugins(pkg) {
  const deps = (pkg && pkg.dependencies) || {};
  const bundles = bundlesOf(pkg);
  const rows = Object.keys(deps).sort().map((name) => ({ name, spec: deps[name], active: bundles.includes(name) }));
  for (const b of bundles) {
    if (!deps[b] && !b.startsWith('@deepseek-ai/')) rows.push({ name: b, spec: null, active: true, missing: true });
  }
  return rows;
}

// Returns a new manifest with `name` added to or removed from the bundle list.
// Refuses to enable a package that is not installed.
function setBundle(pkg, name, on) {
  const deps = (pkg && pkg.dependencies) || {};
  if (on && !deps[name]) throw new Error(name + ' is not installed in this profile; use `plugins add` first');
  const out = JSON.parse(JSON.stringify(pkg));
  out.dsh = out.dsh || {};
  out.dsh.profile = out.dsh.profile || {};
  const list = bundlesOf(out).filter((b) => b !== name);
  if (on) list.push(name);
  out.dsh.profile.bundles = list;
  return out;
}

function readJson(file) { return JSON.parse(fs.readFileSync(file, 'utf8')); }

function writeJsonLike(file, obj, raw) {
  fs.writeFileSync(file, JSON.stringify(obj, null, 2) + (raw == null || raw.endsWith('\n') ? '\n' : ''));
}

function snapshot(profileDir, destDir) {
  fs.mkdirSync(destDir, { recursive: true });
  const saved = [];
  for (const f of PROFILE_FILES) {
    const src = path.join(profileDir, f);
    if (fs.existsSync(src)) { fs.copyFileSync(src, path.join(destDir, f)); saved.push(f); }
  }
  return saved;
}

function restore(snapDir, profileDir) {
  const restored = [];
  for (const f of PROFILE_FILES) {
    const src = path.join(snapDir, f);
    if (fs.existsSync(src)) { fs.copyFileSync(src, path.join(profileDir, f)); restored.push(f); }
  }
  return restored;
}

// Keep only the newest `keep` snapshot folders under root.
function pruneSnapshots(root, keep = 5) {
  let dirs = [];
  try { dirs = fs.readdirSync(root).filter((d) => d.startsWith('plugins-')).sort(); } catch { return []; }
  const gone = dirs.slice(0, Math.max(0, dirs.length - keep));
  for (const d of gone) fs.rmSync(path.join(root, d), { recursive: true, force: true });
  return gone;
}

module.exports = { PROFILE_FILES, bundlesOf, listPlugins, setBundle, readJson, writeJsonLike, snapshot, restore, pruneSnapshots };
