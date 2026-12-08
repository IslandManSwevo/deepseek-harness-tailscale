// dsh 0.2.x prints a one-time launch URL (?token=...) in its log. The token
// changes on every dsh restart; the browser cookie it mints does not.
'use strict';

const fs = require('fs');
const path = require('path');
const qrcode = require('./vendor/qrcode.js');

// The newest launch URL in .run/dsh.log, or null.
function latestLaunchUrl(runDir) {
  let text = '';
  try { text = fs.readFileSync(path.join(runDir, 'dsh.log'), 'utf8'); } catch { return null; }
  const all = text.match(/https?:\/\/[^\s'"]+[?&]token=[A-Za-z0-9_\-]+/g);
  return all ? all[all.length - 1] : null;
}

// The same launch URL on another origin (keeps path and query).
function onOrigin(launchUrl, origin) {
  const u = new URL(launchUrl);
  const o = new URL(origin);
  u.protocol = o.protocol; u.hostname = o.hostname; u.port = o.port;
  return u.toString();
}

// { phone, local }: the tailnet HTTPS link for phones (null without
// Tailscale) and the loopback link for the PC's own browser.
function signInLinks(runDir, tsHost, proxyPort) {
  const last = latestLaunchUrl(runDir);
  if (!last) return null;
  return {
    phone: tsHost ? onOrigin(last, 'https://' + tsHost) : null,
    local: onOrigin(last, 'http://127.0.0.1:' + proxyPort),
  };
}

function qr(text) {
  const c = qrcode(0, 'L');
  c.addData(text);
  c.make();
  return c;
}

// Terminal QR code built from half-block characters (two modules per line).
function qrAscii(text) { return qr(text).createASCII(1, 2); }

// Inline SVG QR code for the status page.
function qrSvg(text) { return qr(text).createSvgTag({ cellSize: 4, margin: 2, scalable: true }); }

module.exports = { latestLaunchUrl, onOrigin, signInLinks, qrAscii, qrSvg };
