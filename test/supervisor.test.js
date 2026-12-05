'use strict';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Supervisor, acquireLock, pidAlive } = require('../lib/supervisor.js');
const detect = require('../lib/detect.js');

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dshsup-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('lock is exclusive while owner is alive and stale locks are replaced', () => {
  const d = tmp();
  const lock = path.join(d, 'l');
  assert.strictEqual(acquireLock(lock), true);
  // our own pid holds it -> a second acquire in-process is treated as the same owner
  fs.writeFileSync(lock, String(process.ppid));
  assert.strictEqual(acquireLock(lock), false, 'live foreign owner blocks');
  fs.writeFileSync(lock, '999999');
  assert.strictEqual(pidAlive(999999), false);
  assert.strictEqual(acquireLock(lock), true, 'dead owner is replaced');
});

test('a crashed child is restarted once, never duplicated', async () => {
  const d = tmp();
  const marker = path.join(d, 'starts.txt');
  const script = `require('fs').appendFileSync(${JSON.stringify(marker)}, 'x'); setTimeout(()=>process.exit(1), 50)`;
  const sup = new Supervisor({
    runDir: d, tickMs: 20, minBackoff: 100, maxBackoff: 200, onLog: () => {},
    specs: () => [{ name: 'c', cmd: process.execPath, args: ['-e', script], key: 'k' }],
  });
  sup.stop = () => {}; // do not exit the test process
  assert.ok(sup.start());
  await sleep(1200);
  clearInterval(sup.timer);
  for (const st of sup.children.values()) if (st.proc) st.proc.kill();
  const starts = fs.readFileSync(marker, 'utf8').length;
  assert.ok(starts >= 3 && starts <= 10, 'restarted with backoff, got ' + starts);
  assert.strictEqual(sup.children.size, 1);
});

test('changing the spec key restarts the child exactly once', async () => {
  const d = tmp();
  let key = 'a';
  const sup = new Supervisor({
    runDir: d, tickMs: 20, minBackoff: 50, onLog: () => {},
    specs: () => [{ name: 'c', cmd: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'], key }],
  });
  sup.stop = () => {};
  sup.start();
  await sleep(300);
  const first = sup.children.get('c').proc.pid;
  key = 'b';
  await sleep(600);
  const second = sup.children.get('c').proc.pid;
  clearInterval(sup.timer);
  sup.children.get('c').proc.kill();
  assert.notStrictEqual(first, second);
  assert.strictEqual(sup.children.get('c').restarts, 1);
});

test('tailscale status parsing', () => {
  assert.deepStrictEqual(
    detect.parseTailscaleStatus({ BackendState: 'Running', Self: { DNSName: 'pc.tail1.ts.net.', TailscaleIPs: ['100.1.1.1'] } }),
    { host: 'pc.tail1.ts.net', ips: ['100.1.1.1'] });
  assert.strictEqual(detect.parseTailscaleStatus({ BackendState: 'Stopped', Self: { DNSName: 'x.' } }), null);
  assert.strictEqual(detect.parseTailscaleStatus({}), null);
});

test('buildSpecs: dsh gets ts hostname, public-url, one key per config', () => {
  const { buildSpecs } = require('../dsh-ctl.js');
  const ts = { host: 'pc.tail1.ts.net', ips: ['100.1.1.1'] };
  const withTs = buildSpecs({ node: 'node', bin: 'bin.js', ts });
  const without = buildSpecs({ node: 'node', bin: 'bin.js', ts: null });
  assert.ok(withTs[0].args.includes('pc.tail1.ts.net'));
  assert.ok(withTs[0].args.includes('https://pc.tail1.ts.net/'));
  assert.notStrictEqual(withTs[0].key, without[0].key);
  assert.strictEqual(withTs[1].env.PROXY_BIND, '127.0.0.1');
});
