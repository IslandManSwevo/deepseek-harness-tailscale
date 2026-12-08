'use strict';
// /__status: who sees what, and that restart needs POST from the same origin.
const test = require('node:test');
const assert = require('node:assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');

function listen(server) { return new Promise((r) => server.listen(0, '127.0.0.1', () => r(server.address().port))); }
function get(port, p, headers = {}, method = 'GET') {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: p, method, headers }, (res) => {
      let body = ''; res.on('data', (c) => body += c); res.on('end', () => resolve({ status: res.statusCode, body }));
    });
    req.on('error', reject); req.end();
  });
}
async function startProxy(upstreamPort, runDir) {
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'web-proxy.js')], {
    env: Object.assign({}, process.env, { PROXY_PORT: '0', PROXY_BIND: '127.0.0.1', UPSTREAM_PORT: String(upstreamPort), DSH_RUN_DIR: runDir }),
  });
  const port = await new Promise((resolve) => child.stdout.on('data', (d) => { const m = /:(\d+) ->/.exec(String(d)); if (m) resolve(+m[1]); }));
  return { child, port };
}

test('status page', async (t) => {
  const runDir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-'));
  fs.writeFileSync(path.join(runDir, 'dsh.log'), 'dsh web: http://127.0.0.1:3081/?token=SECRET_tok-1\n');
  fs.writeFileSync(path.join(runDir, 'state.json'), JSON.stringify({ updated: new Date().toISOString(), children: { dsh: { pid: 999999, restarts: 2, startedAt: new Date().toISOString() } } }));
  const upstream = http.createServer((req, res) => { res.writeHead(/good=1/.test(req.headers.cookie || '') ? 200 : 401); res.end(); });
  const up = await listen(upstream);
  const { child, port } = await startProxy(up, runDir);
  t.after(() => { child.kill(); upstream.close(); });

  const out = await get(port, '/__status');
  assert.strictEqual(out.status, 401);
  assert.ok(!out.body.includes('SECRET_tok'), 'no token for a signed-out browser');

  const inn = await get(port, '/__status', { cookie: 'good=1', host: 'my-pc.example.ts.net' });
  assert.strictEqual(inn.status, 200);
  assert.ok(inn.body.includes('https://my-pc.example.ts.net/?token=SECRET_tok-1'), 'link on the browser origin');
  assert.ok(inn.body.includes('<svg'), 'QR code');
  assert.ok(inn.body.includes('Restarts'));

  const getRestart = await get(port, '/__status/restart', { cookie: 'good=1' });
  assert.strictEqual(getRestart.status, 403, 'restart is POST only');
  const crossSite = await get(port, '/__status/restart', { cookie: 'good=1', host: 'a.ts.net', origin: 'https://evil.example' }, 'POST');
  assert.strictEqual(crossSite.status, 403, 'restart needs the same origin');
  const signedOut = await get(port, '/__status/restart', { host: 'a.ts.net', origin: 'https://a.ts.net' }, 'POST');
  assert.strictEqual(signedOut.status, 401);
  const ok = await get(port, '/__status/restart', { cookie: 'good=1', host: 'a.ts.net', origin: 'https://a.ts.net' }, 'POST');
  assert.strictEqual(ok.status, 200);
  assert.ok(ok.body.includes('not running under dsh-ctl'), 'dead pid is not killed');

  upstream.close();
  await new Promise((r) => setTimeout(r, 50));
  const down = await get(port, '/__status');
  assert.strictEqual(down.status, 503);
  assert.ok(down.body.includes('Restart dsh') && !down.body.includes('SECRET_tok'));
});
