// Host-side helpers for dsh-ctl: the local config file, Tailscale Serve
// routes, and Windows power settings. Parsers are pure so they can be tested.
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

// dsh-ctl.json beside the scripts holds choices made with dsh-ctl commands
// (for now: the phone gateway). It is not committed.
function configPath(dir) { return path.join(dir, 'dsh-ctl.json'); }
function readConfig(dir) { try { return JSON.parse(fs.readFileSync(configPath(dir), 'utf8')); } catch { return {}; } }
function writeConfig(dir, cfg) { fs.writeFileSync(configPath(dir), JSON.stringify(cfg, null, 2) + '\n'); }

// Routes dsh-ctl keeps asserted: the desktop UI on 443 and, when enabled,
// the dsh-mobile gateway on its own HTTPS port.
function desiredRoutes(proxyPort, cfg) {
  const routes = [{ https: 443, target: proxyPort }];
  const m = cfg && cfg.mobile;
  if (m && m.enabled) routes.push({ https: m.https || 8443, target: m.backend || 3444 });
  return routes;
}

// `tailscale serve status --json` -> routes from `wanted` that are not served.
// Shape: { Web: { "<host>:<port>": { Handlers: { "/": { Proxy: "http://127.0.0.1:3080" } } } } }
function missingRoutes(statusJson, wanted) {
  const web = (statusJson && statusJson.Web) || {};
  const have = [];
  for (const [hostPort, v] of Object.entries(web)) {
    const port = parseInt(String(hostPort).split(':').pop(), 10);
    const proxy = v && v.Handlers && v.Handlers['/'] && v.Handlers['/'].Proxy;
    const m = proxy && String(proxy).match(/^https?:\/\/(?:127\.0\.0\.1|localhost):(\d+)\/?$/);
    if (m) have.push({ https: port, target: parseInt(m[1], 10) });
  }
  return wanted.filter((w) => !have.some((h) => h.https === w.https && h.target === w.target));
}

function serveStatus() {
  try { return JSON.parse(execFileSync('tailscale', ['serve', 'status', '--json'], { encoding: 'utf8', timeout: 15000, windowsHide: true }) || '{}'); } catch { return null; }
}

// Adds any missing route. Returns a list of log lines.
function ensureRoutes(routes) {
  const status = serveStatus();
  if (!status) return ['tailscale serve status unavailable'];
  const out = [];
  for (const r of missingRoutes(status, routes)) {
    try {
      execFileSync('tailscale', ['serve', '--bg', '--https=' + r.https, 'http://127.0.0.1:' + r.target], { timeout: 30000, windowsHide: true });
      out.push('tailscale serve :' + r.https + ' -> http://127.0.0.1:' + r.target);
    } catch (e) { out.push('tailscale serve :' + r.https + ' failed: ' + String(e.message).split('\n')[0]); }
  }
  return out;
}

function removeRoute(httpsPort) {
  return spawnSync('tailscale', ['serve', '--https=' + httpsPort, 'off'], { encoding: 'utf8', windowsHide: true }).status === 0;
}

// `powercfg /query SCHEME_CURRENT SUB_SLEEP STANDBYIDLE` -> AC timeout in
// seconds (0 = never), or null if the output has no AC line.
function parseAcTimeout(text) {
  const m = String(text || '').match(/Current AC Power Setting Index:\s*0x([0-9a-f]+)/i);
  return m ? parseInt(m[1], 16) : null;
}

function acSleepSeconds() {
  const r = spawnSync('powercfg', ['/query', 'SCHEME_CURRENT', 'SUB_SLEEP', 'STANDBYIDLE'], { encoding: 'utf8', windowsHide: true });
  return r.status === 0 ? parseAcTimeout(r.stdout) : null;
}

// Never sleep or hibernate on mains power; the screen may still turn off.
function keepAwakeOnAc() {
  const a = spawnSync('powercfg', ['/change', 'standby-timeout-ac', '0'], { windowsHide: true }).status === 0;
  const b = spawnSync('powercfg', ['/change', 'hibernate-timeout-ac', '0'], { windowsHide: true }).status === 0;
  return a && b;
}

module.exports = { configPath, readConfig, writeConfig, desiredRoutes, missingRoutes, serveStatus, ensureRoutes, removeRoute, parseAcTimeout, acSleepSeconds, keepAwakeOnAc };
