// Keep the web profile's pnpm.overrides in step with the installed dsh.
//
// The web profile pins a few packages that must match the dsh release exactly
// (dsh-llm, dsh-typert-protocol) or the version dsh itself depends on (cordis,
// schemastery). Without this, every dsh upgrade shadowed the llm plugin and
// boot failed until the pins were bumped by hand.
'use strict';

const exact = (range) => String(range).replace(/^[\^~=v]+/, '').trim();

// overrides: current pnpm.overrides object. dshPkg: the NEW dsh package.json.
// oldVersion: the dsh version being replaced. Returns { overrides, changes }.
function syncOverrides(overrides, dshPkg, oldVersion) {
  const out = Object.assign({}, overrides || {});
  const changes = [];
  const deps = Object.assign({}, dshPkg.optionalDependencies, dshPkg.peerDependencies, dshPkg.dependencies);
  const newVersion = dshPkg.version;
  for (const [name, current] of Object.entries(out)) {
    let next = null;
    const base = name.replace(/^@[^/]+\//, '');
    if (deps[name] && /^[\^~=v]?\d/.test(deps[name])) next = exact(deps[name]);
    else if (/^dsh-/.test(base) && (current === oldVersion || exact(current) === oldVersion)) next = newVersion;
    if (next && next !== current) { out[name] = next; changes.push(name + ': ' + current + ' -> ' + next); }
  }
  return { overrides: out, changes };
}

module.exports = { syncOverrides };
