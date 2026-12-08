'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const host = require('../lib/host.js');
const plugins = require('../lib/plugins.js');

const serveJson = {
  TCP: { 443: { HTTPS: true }, 8443: { HTTPS: true } },
  Web: {
    'my-pc.tail41da1a.ts.net:443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:3080' } } },
    'my-pc.tail41da1a.ts.net:8443': { Handlers: { '/': { Proxy: 'http://127.0.0.1:3444' } } },
  },
};

test('desiredRoutes adds the phone gateway only when enabled', () => {
  assert.deepStrictEqual(host.desiredRoutes(3080, {}), [{ https: 443, target: 3080 }]);
  assert.deepStrictEqual(host.desiredRoutes(3080, { mobile: { enabled: false } }), [{ https: 443, target: 3080 }]);
  assert.deepStrictEqual(host.desiredRoutes(3080, { mobile: { enabled: true } }), [{ https: 443, target: 3080 }, { https: 8443, target: 3444 }]);
  assert.deepStrictEqual(host.desiredRoutes(3080, { mobile: { enabled: true, https: 9443, backend: 4000 } })[1], { https: 9443, target: 4000 });
});

test('missingRoutes compares served port and loopback target', () => {
  const want = [{ https: 443, target: 3080 }, { https: 8443, target: 3444 }];
  assert.deepStrictEqual(host.missingRoutes(serveJson, want), []);
  assert.deepStrictEqual(host.missingRoutes({}, want), want);
  assert.deepStrictEqual(host.missingRoutes(serveJson, [{ https: 8443, target: 3999 }]), [{ https: 8443, target: 3999 }]);
  const remote = { Web: { 'x:443': { Handlers: { '/': { Proxy: 'http://10.0.0.5:3080' } } } } };
  assert.deepStrictEqual(host.missingRoutes(remote, [want[0]]), [want[0]], 'a non-loopback target does not count');
});

test('parseAcTimeout reads the AC line of powercfg output', () => {
  const out = 'Power Setting GUID: 29f6c1db (Sleep after)\r\n    Current AC Power Setting Index: 0x00000708\r\n    Current DC Power Setting Index: 0x00000384\r\n';
  assert.strictEqual(host.parseAcTimeout(out), 1800);
  assert.strictEqual(host.parseAcTimeout(out.replace('0x00000708', '0x00000000')), 0);
  assert.strictEqual(host.parseAcTimeout('nothing here'), null);
});

const manifest = {
  dependencies: { 'dsh-context': '^0.90.1', 'dsh-monitor': 'github:AbnerAI/dsh-monitor', 'dsh-mobile': '^0.9.13' },
  dsh: { profile: { bundles: ['@deepseek-ai/dsh-base', 'dsh-context', 'dsh-mobile', 'dsh-gone'] } },
};

test('listPlugins shows active, installed-off and mounted-but-missing plugins', () => {
  const rows = plugins.listPlugins(manifest);
  assert.deepStrictEqual(rows.map((r) => [r.name, r.active, !!r.missing]), [
    ['dsh-context', true, false], ['dsh-mobile', true, false], ['dsh-monitor', false, false], ['dsh-gone', true, true],
  ]);
});

test('setBundle enables and disables without touching dependencies', () => {
  const on = plugins.setBundle(manifest, 'dsh-monitor', true);
  assert.ok(on.dsh.profile.bundles.includes('dsh-monitor'));
  assert.deepStrictEqual(on.dependencies, manifest.dependencies);
  const off = plugins.setBundle(on, 'dsh-context', false);
  assert.ok(!off.dsh.profile.bundles.includes('dsh-context'));
  assert.ok(manifest.dsh.profile.bundles.includes('dsh-context'), 'input is not mutated');
  assert.throws(() => plugins.setBundle(manifest, 'not-installed', true), /not installed/);
});

test('snapshot and restore round-trip the profile files', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dshp-'));
  const prof = path.join(root, 'web'); fs.mkdirSync(prof);
  fs.writeFileSync(path.join(prof, 'package.json'), '{"a":1}\n');
  fs.writeFileSync(path.join(prof, 'cordis.patch.yml'), '- id: x\n');
  const snap = path.join(root, 'plugins-1');
  assert.deepStrictEqual(plugins.snapshot(prof, snap), ['package.json', 'cordis.patch.yml']);
  fs.writeFileSync(path.join(prof, 'package.json'), '{"a":2}\n');
  plugins.restore(snap, prof);
  assert.strictEqual(fs.readFileSync(path.join(prof, 'package.json'), 'utf8'), '{"a":1}\n');
  for (let i = 2; i <= 8; i++) fs.mkdirSync(path.join(root, 'plugins-' + i));
  plugins.pruneSnapshots(root, 5);
  assert.strictEqual(fs.readdirSync(root).filter((d) => d.startsWith('plugins-')).length, 5);
});
