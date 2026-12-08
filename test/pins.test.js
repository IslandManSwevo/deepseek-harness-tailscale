'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { syncOverrides } = require('../lib/pins.js');

test('bumps dsh-* pins that matched the old version and follows dsh deps exactly', () => {
  const overrides = {
    '@deepseek-ai/dsh-llm': '0.2.2-rc.4',
    'dsh-typert-protocol': '0.2.2-rc.4',
    cordis: '4.1.0',
    schemastery: '3.19.0',
    'unrelated-pkg': '1.0.0',
    'dsh-pinned-elsewhere': '9.9.9',
  };
  const dshPkg = { version: '0.2.2-rc.5', dependencies: { cordis: '^4.2.0', schemastery: '~3.19.1' } };
  const { overrides: out, changes } = syncOverrides(overrides, dshPkg, '0.2.2-rc.4');
  assert.strictEqual(out['@deepseek-ai/dsh-llm'], '0.2.2-rc.5');
  assert.strictEqual(out['dsh-typert-protocol'], '0.2.2-rc.5');
  assert.strictEqual(out.cordis, '4.2.0');
  assert.strictEqual(out.schemastery, '3.19.1');
  assert.strictEqual(out['unrelated-pkg'], '1.0.0');
  assert.strictEqual(out['dsh-pinned-elsewhere'], '9.9.9');
  assert.strictEqual(changes.length, 4);
});

test('a dependency pinned to the dsh version itself follows dsh deps', () => {
  const { overrides: out } = syncOverrides({ '@deepseek-ai/dsh-llm': '0.2.2-rc.4' },
    { version: '0.2.3', dependencies: { '@deepseek-ai/dsh-llm': '0.2.3' } }, '0.2.2-rc.4');
  assert.strictEqual(out['@deepseek-ai/dsh-llm'], '0.2.3');
});

test('no-op when already in step', () => {
  const { changes } = syncOverrides({ cordis: '4.1.0' }, { version: '1', dependencies: { cordis: '4.1.0' } }, '1');
  assert.deepStrictEqual(changes, []);
});

test('config backup skips node_modules and links (dangling junctions broke the old backup)', () => {
  const fs = require('fs'); const os = require('os'); const path = require('path');
  const { copyConfig } = require('../dsh-upgrade.js');
  const src = fs.mkdtempSync(path.join(os.tmpdir(), 'dshsrc-'));
  fs.mkdirSync(path.join(src, 'profiles', 'web', 'node_modules', 'x'), { recursive: true });
  fs.writeFileSync(path.join(src, 'profiles', 'web', 'package.json'), '{}');
  fs.writeFileSync(path.join(src, 'profiles', 'web', 'node_modules', 'x', 'big.js'), 'x');
  fs.symlinkSync(path.join(src, 'missing-target'), path.join(src, 'profiles', 'dangling'));
  const dst = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'dshdst-')), 'b');
  copyConfig(src, dst);
  assert.ok(fs.existsSync(path.join(dst, 'profiles', 'web', 'package.json')));
  assert.ok(!fs.existsSync(path.join(dst, 'profiles', 'web', 'node_modules')));
  assert.ok(!fs.existsSync(path.join(dst, 'profiles', 'dangling')));
});

test('matches the real web profile pins (scoped cordis/schemastery)', () => {
  const ov = { '@deepseek-ai/dsh-llm': '0.2.2-rc.5', '@deepseek-ai/dsh-typert-protocol': '0.2.2-rc.5', '@deepseek-ai/cordis': '4.1.0', '@deepseek-ai/schemastery': '3.19.0' };
  const { overrides: out } = syncOverrides(ov, { version: '0.2.2', dependencies: { '@deepseek-ai/cordis': '^4.1.1' } }, '0.2.2-rc.5');
  assert.deepStrictEqual(out, { '@deepseek-ai/dsh-llm': '0.2.2', '@deepseek-ai/dsh-typert-protocol': '0.2.2', '@deepseek-ai/cordis': '4.1.1', '@deepseek-ai/schemastery': '3.19.0' });
});
