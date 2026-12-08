// Phone status page at /__status, served by the proxy (never forwarded).
//
// Shows whether dsh is answering, lets you restart it, and shows a fresh
// sign-in link (with a QR code) for another device, all from the phone.
//
// Who may see what: the proxy asks dsh itself whether this browser is signed
// in, by replaying its cookie on GET /. Signed in -> full page. dsh answers
// 401 -> a "sign in first" page and nothing else. dsh does not answer at all
// -> only a restart button, because then nobody can be checked and restarting
// a dead or hung dsh is what the supervisor would do anyway. Restart is a POST
// that must come from this same origin.
'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const signin = require('./signin.js');
const { killTree, pidAlive } = require('./supervisor.js');

const PROBE_MS = 4000;

function esc(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// 'signed-in' | 'signed-out' | 'down'
function probe(req, upstream) {
  return new Promise((resolve) => {
    const headers = { host: req.headers.host || ('127.0.0.1:' + upstream.port) };
    if (req.headers.cookie) headers.cookie = req.headers.cookie;
    for (const h of ['x-forwarded-proto', 'x-forwarded-host', 'x-forwarded-for']) if (req.headers[h]) headers[h] = req.headers[h];
    const r = http.request({ host: upstream.host, port: upstream.port, method: 'GET', path: '/', headers, timeout: PROBE_MS }, (res) => {
      res.resume();
      resolve(res.statusCode === 200 ? 'signed-in' : res.statusCode === 401 ? 'signed-out' : 'down');
    });
    r.on('timeout', () => { r.destroy(); resolve('down'); });
    r.on('error', () => resolve('down'));
    r.end();
  });
}

function readState(runDir) {
  try { return JSON.parse(fs.readFileSync(path.join(runDir, 'state.json'), 'utf8')); } catch { return null; }
}

// The origin the browser used: ts.net names are only ever served over HTTPS
// by Tailscale Serve; anything else (127.0.0.1) is the plain proxy.
function browserOrigin(req) {
  const hostHeader = String(req.headers.host || '');
  const proto = req.headers['x-forwarded-proto'] || (/\.ts\.net(:\d+)?$/i.test(hostHeader) ? 'https' : 'http');
  return proto + '://' + hostHeader;
}

function sameOrigin(req) {
  const o = req.headers.origin;
  if (!o) return false;
  try { return new URL(o).host === req.headers.host; } catch { return false; }
}

function ago(iso) {
  if (!iso) return '';
  const s = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  if (s < 90) return s + ' s ago';
  if (s < 5400) return Math.round(s / 60) + ' min ago';
  if (s < 129600) return Math.round(s / 3600) + ' h ago';
  return Math.round(s / 86400) + ' days ago';
}

function page(title, body) {
  return '<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<meta name="color-scheme" content="dark light"><title>' + esc(title) + '</title><style>' +
    'body{font:16px/1.45 -apple-system,system-ui,sans-serif;margin:0;padding:24px;max-width:520px}' +
    'h1{font-size:22px;margin:0 0 16px}.row{display:flex;justify-content:space-between;padding:8px 0;border-bottom:1px solid #8883}' +
    '.ok{color:#2a9d55}.bad{color:#d0453a}button,a.btn{display:block;width:100%;box-sizing:border-box;margin:16px 0 0;padding:14px;font:inherit;' +
    'border:0;border-radius:10px;background:#d97757;color:#fff;text-align:center;text-decoration:none}' +
    '.qr{background:#fff;padding:12px;border-radius:10px;margin-top:16px}.qr svg{width:100%;height:auto;display:block}' +
    '.link{word-break:break-all;font:13px ui-monospace,monospace;opacity:.8;margin-top:8px}.note{opacity:.7;font-size:14px;margin-top:8px}' +
    '</style></head><body>' + body + '</body></html>';
}

function send(res, status, html) {
  res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', 'x-frame-options': 'DENY' });
  res.end(html);
}

function restartButton() {
  return '<form method="post" action="/__status/restart" onsubmit="this.querySelector(\'button\').disabled=true;this.querySelector(\'button\').textContent=\'Restarting...\'">' +
    '<button type="submit">Restart dsh</button></form>';
}

function restartDsh(runDir) {
  const st = readState(runDir);
  const pid = st && st.children && st.children.dsh && st.children.dsh.pid;
  if (!pid || !pidAlive(pid)) return false;
  killTree(pid); // the supervisor starts it again
  return true;
}

async function handle(req, res, opts) {
  const { upstream, runDir } = opts;
  const url = new URL(req.url, 'http://x');
  const state = await probe(req, upstream);

  if (url.pathname === '/__status/restart') {
    if (req.method !== 'POST' || !sameOrigin(req)) return send(res, 403, page('Not allowed', '<h1>Not allowed</h1>'));
    if (state === 'signed-out') return send(res, 401, page('Sign in first', '<h1>Sign in first</h1><a class="btn" href="/">Open dsh</a>'));
    const done = restartDsh(runDir);
    return send(res, 200, page('Restarting', '<h1>' + (done ? 'Restarting dsh' : 'dsh is not running under dsh-ctl') + '</h1>' +
      '<p class="note">It takes about a minute. This page reloads itself.</p>' +
      '<script>setTimeout(function(){location.href="/__status"},20000)</script><a class="btn" href="/__status">Check again</a>'));
  }
  if (url.pathname !== '/__status' && url.pathname !== '/__status/') return send(res, 404, page('Not found', '<h1>Not found</h1>'));
  if (req.method !== 'GET') return send(res, 405, page('Not allowed', '<h1>Not allowed</h1>'));

  if (state === 'signed-out') {
    return send(res, 401, page('Sign in first', '<h1>Sign in first</h1><p>Open dsh with a sign-in link once on this device, then come back.</p><a class="btn" href="/">Open dsh</a>'));
  }

  const st = readState(runDir);
  const dsh = (st && st.children && st.children.dsh) || {};
  const rows = [
    ['dsh', state === 'down' ? '<span class="bad">not answering</span>' : '<span class="ok">up</span>'],
  ];
  if (state === 'down') {
    return send(res, 503, page('dsh status', '<h1>dsh status</h1>' + rows.map((r) => '<div class="row"><span>' + r[0] + '</span><span>' + r[1] + '</span></div>').join('') +
      '<p class="note">dsh is not answering, so this page cannot check who you are. Restarting it is safe.</p>' + restartButton()));
  }
  if (dsh.startedAt) rows.push(['Started', esc(ago(dsh.startedAt))]);
  rows.push(['Restarts', esc(String(dsh.restarts || 0))]);
  if (st && st.updated) rows.push(['Supervisor checked', esc(ago(st.updated))]);

  let linkHtml = '';
  const launch = signin.latestLaunchUrl(runDir);
  if (launch) {
    const link = signin.onOrigin(launch, browserOrigin(req));
    linkHtml = '<h1 style="margin-top:28px">Sign in another device</h1>' +
      '<p class="note">Scan this, or copy the link. It works until dsh restarts. Treat it like a password.</p>' +
      '<div class="qr">' + signin.qrSvg(link) + '</div>' +
      '<div class="link" id="l">' + esc(link) + '</div>' +
      '<button type="button" onclick="navigator.clipboard.writeText(document.getElementById(\'l\').textContent).then(function(){event.target.textContent=\'Copied\'})">Copy link</button>';
  }
  send(res, 200, page('dsh status', '<h1>dsh status</h1>' +
    rows.map((r) => '<div class="row"><span>' + r[0] + '</span><span>' + r[1] + '</span></div>').join('') +
    restartButton() + linkHtml + '<a class="btn" href="/" style="background:#8884">Back to dsh</a>'));
}

module.exports = { handle, probe, browserOrigin, sameOrigin };
