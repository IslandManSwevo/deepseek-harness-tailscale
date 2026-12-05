// DeepSeek Harness health check.
//
// Asserts the proxy relays a WebSocket upgrade to dsh with the browser's
// Origin header - the exact request path a phone uses over Tailscale Serve.
// dsh's origin-vs-host trust fence accepts the upgrade only when it was
// started with the matching --trusted-host entries, so a 403 here means the
// tailnet UI will show "clean, no history".
//
// This dsh build serves its WebSocket/stream over /api/remote.mux (the only
// mux route in the installed dsh-api-gateway; the older /api/events.mux and
// /api/events.host routes no longer exist). A fresh probe without the session
// auth cookie is answered 401 Unauthorized by dsh BEFORE the 101 upgrade -
// that is a HEALTHY response (it proves the route exists and the proxy relays
// dsh faithfully), so 401 is treated as passing. Only an error/socket-hangup
// (route gone) or a 403 (trust fence / Origin mismatch) is a real failure.
//
// Exits 0 when /api/remote.mux handshakes to 101, or answers a well-formed
// 401 (auth-gated endpoint present), non-zero otherwise. Invoked by
// `start-harness.ps1 -Verify`.
//
// Environment:
//   PROXY_HOST    - host the proxy listens on (default 127.0.0.1)
//   PROXY_PORT    - proxy port (default 3080)
//   VERIFY_ORIGIN - Origin header to simulate (default http://PROXY_HOST:PROXY_PORT)
'use strict';

const http = require('http');

const HOST = process.env.PROXY_HOST || '127.0.0.1';
const PORT = parseInt(process.env.PROXY_PORT || '3080', 10);
const ORIGIN = process.env.VERIFY_ORIGIN || ('http://' + HOST + ':' + PORT);
const PATHS = ['/api/remote.mux'];

function handshake(path) {
  return new Promise((resolve) => {
    const req = http.request({
      host: HOST,
      port: PORT,
      path,
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': 'dGhlIHNhbXBsZSBub25jZQ==',
        Origin: ORIGIN,
      },
    });
    req.on('upgrade', (res, sock) => { sock.destroy(); resolve(res.statusCode); });
    req.on('response', (res) => { res.resume(); resolve(res.statusCode); });
    req.on('error', (e) => { console.error(path + ' ERROR ' + e.message); resolve(0); });
    req.end();
  });
}

(async () => {
  let failed = false;
  for (const path of PATHS) {
    const status = await handshake(path);
    // 101 = upgraded. 401 = endpoint present but auth-gated (healthy; a fresh
    // probe has no session cookie). Anything else (socket hangup -> 0, 403 =
    // trust fence / Origin mismatch) is a real failure.
    const pass = status === 101 || status === 401;
    console.log('WS ' + path + ' -> ' + status + (pass ? '' : ' (expected 101 or 401)'));
    if (!pass) failed = true;
  }
  process.exit(failed ? 1 : 0);
})();
