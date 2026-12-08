#!/usr/bin/env node
// dsh-ctl: one command to run the DeepSeek Harness over Tailscale.
//
//   node dsh-ctl.js start      start the supervisor (detached; no-op if running)
//   node dsh-ctl.js stop       stop supervisor, dsh and proxy
//   node dsh-ctl.js restart    stop then start
//   node dsh-ctl.js status     what is running (add --json for machine output)
//   node dsh-ctl.js link       print the one-time sign-in link for a new phone/browser
//   node dsh-ctl.js verify     WebSocket handshake check through the proxy
//   node dsh-ctl.js logs [dsh|proxy|supervisor] [-n 50]
//   node dsh-ctl.js install    migrate from the old launcher/watchdog and register ONE logon task
//   node dsh-ctl.js uninstall  remove the logon task
//   node dsh-ctl.js upgrade    see dsh-upgrade.js
//   node dsh-ctl.js plugins    see dsh-plugins.js (list/add/remove/enable/disable/undo)
//   node dsh-ctl.js mobile [on|off|status]  phone gateway (dsh-mobile) on its own tailnet HTTPS port
//   node dsh-ctl.js doctor     one report of everything that can stop the phone from connecting
//
// Environment (all optional): DSH_NODE, DSH_DSH_BIN, DSH_PROXY_PORT (3080),
// DSH_WEB_PORT (3081), DSH_TAILSCALE_SERVE ("0" to not manage tailscale serve),
// DSH_FILES_ROOT, DSH_TRUSTED_HOSTS (comma separated extra hosts),
// DSH_KEEP_AWAKE ("0" to leave power settings alone on install).
'use strict';

const fs = require('fs');
const path = require('path');
const { spawn, spawnSync, execFileSync } = require('child_process');
const { Supervisor, requestStop, pidAlive, readPid } = require('./lib/supervisor.js');
const detect = require('./lib/detect.js');
const host = require('./lib/host.js');

const dir = __dirname;
const runDir = path.join(dir, '.run');
const proxyPort = parseInt(process.env.DSH_PROXY_PORT || '3080', 10);
const webPort = parseInt(process.env.DSH_WEB_PORT || '3081', 10);
const TASK_NAME = 'DSH Control';

function buildSpecs(ctx) {
  // ctx.ts is refreshed by the supervisor's tick; specs are recomputed every
  // second but only restart a child when `key` changes.
  const node = ctx.node;
  const ts = ctx.ts;
  const extra = (process.env.DSH_TRUSTED_HOSTS || '').split(',').map((s) => s.trim()).filter(Boolean);
  const hosts = [];
  if (ts) { hosts.push(ts.host, ts.host + ':' + proxyPort); }
  hosts.push(...extra);
  const trusted = [];
  for (const h of hosts) trusted.push('--trusted-host', h);
  const dshArgs = [ctx.bin, 'web', '--host', '127.0.0.1', '--port', String(webPort), ...trusted];
  if (ts && process.env.DSH_PUBLIC_URL !== '0') dshArgs.push('--public-url', 'https://' + ts.host + '/');
  const common = {
    PROXY_PORT: String(proxyPort), DSH_PROXY_PORT: String(proxyPort),
    UPSTREAM_PORT: String(webPort), DSH_WEB_PORT: String(webPort),
    PROXY_BIND: '127.0.0.1',
  };
  if (ts) { common.DSH_TS_HOST = ts.host; if (ts.ips[0]) common.DSH_TS_IP = ts.ips[0]; if (ts.ips[1]) common.DSH_TS_IPV6 = ts.ips[1]; }
  return [
    // SSH_CONNECTION makes dsh mount the in-browser directory picker, which
    // works from a phone (the native OS dialog is loopback-only).
    { name: 'dsh', cmd: node, args: dshArgs, env: { SSH_CONNECTION: 'remote' }, key: dshArgs.join('\u0001') },
    { name: 'proxy', cmd: node, args: [path.join(dir, 'web-proxy.js')], env: common, key: 'proxy' },
  ];
}

function ensureServe(log) {
  if (process.env.DSH_TAILSCALE_SERVE === '0') return;
  for (const line of host.ensureRoutes(host.desiredRoutes(proxyPort, host.readConfig(dir)))) log(line);
}

function supervise() {
  const node = detect.resolveNode();
  const bin = detect.resolveDshBin(node);
  if (!bin) { console.error('dsh not found. npm install -g @deepseek-ai/dsh, or set DSH_DSH_BIN.'); process.exit(2); }
  const ctx = { node, bin, ts: detect.tailscaleIdentity() };
  const sup = new Supervisor({
    runDir,
    specs: () => buildSpecs(ctx),
    extraEveryMs: 15000,
    extraTick: async () => {
      ctx.ts = detect.tailscaleIdentity() || ctx.ts; // keep last good identity on a blip
      ensureServe(sup.log);
    },
  });
  if (!sup.start()) { console.error('another supervisor is already running (pid ' + readPid(sup.lockPath) + ')'); process.exit(1); }
}

function isRunning() { const pid = readPid(path.join(runDir, 'supervisor.lock')); return pid && pidAlive(pid) ? pid : 0; }

async function cmdStart() {
  const pid = isRunning();
  if (pid) { console.log('already running (supervisor pid ' + pid + ')'); return 0; }
  // Refuse to start on top of a legacy deployment that holds our ports.
  for (const p of [proxyPort, webPort]) {
    if (await detect.portOpen(p)) {
      console.error('port ' + p + ' is already in use (legacy launcher or another process, pid ' + (detect.portOwnerPid(p) || '?') + '). Run `node dsh-ctl.js install` once to migrate, or `node dsh-ctl.js stop`.');
      return 1;
    }
  }
  fs.mkdirSync(runDir, { recursive: true });
  const out = fs.openSync(path.join(runDir, 'supervisor.log'), 'a');
  const child = spawn(process.execPath, [__filename, '--supervise'], { detached: true, stdio: ['ignore', out, out], windowsHide: true, cwd: dir });
  child.unref();
  await new Promise((r) => setTimeout(r, 2500));
  console.log(isRunning() ? 'started (supervisor pid ' + isRunning() + ')' : 'failed to start; see .run/supervisor.log');
  return isRunning() ? 0 : 1;
}

async function cmdStop() { console.log(await requestStop(runDir)); return 0; }

async function cmdStatus(json) {
  const sup = isRunning();
  let state = {};
  try { state = JSON.parse(fs.readFileSync(path.join(runDir, 'state.json'), 'utf8')); } catch {}
  const node = detect.resolveNode();
  const bin = detect.resolveDshBin(node);
  const ts = detect.tailscaleIdentity();
  const info = {
    supervisor: sup || null,
    dsh: { pid: state.children && state.children.dsh && state.children.dsh.pid, portOpen: await detect.portOpen(webPort), restarts: state.children && state.children.dsh && state.children.dsh.restarts, version: bin ? detect.dshVersion(bin) : null },
    proxy: { pid: state.children && state.children.proxy && state.children.proxy.pid, portOpen: await detect.portOpen(proxyPort), restarts: state.children && state.children.proxy && state.children.proxy.restarts },
    tailscale: ts ? ts.host : null,
    url: ts ? 'https://' + ts.host + '/' : null,
  };
  if (json) { console.log(JSON.stringify(info, null, 2)); return sup ? 0 : 1; }
  console.log('supervisor : ' + (sup ? 'running (pid ' + sup + ')' : 'NOT running'));
  console.log('dsh        : ' + (info.dsh.portOpen ? 'up' : 'down') + ' port ' + webPort + ' pid ' + (info.dsh.pid || '-') + ' v' + (info.dsh.version || '?') + ' restarts ' + (info.dsh.restarts || 0));
  console.log('proxy      : ' + (info.proxy.portOpen ? 'up' : 'down') + ' port ' + proxyPort + ' pid ' + (info.proxy.pid || '-') + ' restarts ' + (info.proxy.restarts || 0));
  console.log('tailscale  : ' + (ts ? ts.host : 'not connected'));
  if (info.url) console.log('open       : ' + info.url);
  return sup && info.dsh.portOpen && info.proxy.portOpen ? 0 : 1;
}

// dsh 0.2.x prints a one-time launch URL (?token=...) that signs a browser
// in. It changes on every dsh restart. Show it twice: with the tailnet HTTPS
// host for phones, and on loopback for this PC (its own browser may not
// resolve the ts.net name when Tailscale DNS is off here).
function signInLinks() {
  let text = '';
  try { text = fs.readFileSync(path.join(runDir, 'dsh.log'), 'utf8'); } catch { return null; }
  const all = text.match(/https?:\/\/[^\s'"]+[?&]token=[A-Za-z0-9_\-]+/g);
  if (!all) return null;
  const last = all[all.length - 1];
  const local = new URL(last);
  local.protocol = 'http:'; local.host = '127.0.0.1:' + proxyPort;
  const ts = detect.tailscaleIdentity();
  let phone = null;
  if (ts) { const u = new URL(last); u.protocol = 'https:'; u.host = ts.host; phone = u.toString(); }
  return { phone, local: local.toString() };
}

function cmdLink() {
  const l = signInLinks();
  if (!l) { console.log('no sign-in link in .run/dsh.log yet (is dsh running under dsh-ctl?)'); return 1; }
  if (l.phone) console.log('phone / other devices : ' + l.phone);
  console.log('this PC               : ' + l.local);
  console.log('After signing in once, open the same address without ?token=; the login lasts across restarts.');
  return 0;
}

function cmdVerify() {
  // Simulate the phone: Origin is the tailnet HTTPS name Tailscale Serve uses,
  // so this fails if dsh lacks that --trusted-host.
  const ts = detect.tailscaleIdentity();
  const env = Object.assign({}, process.env, { PROXY_HOST: '127.0.0.1', PROXY_PORT: String(proxyPort) });
  if (ts && !env.VERIFY_ORIGIN) env.VERIFY_ORIGIN = 'https://' + ts.host;
  const r = spawnSync(process.execPath, [path.join(dir, 'verify.js')], { stdio: 'inherit', env });
  return r.status || 0;
}

function cmdLogs(args) {
  const which = ['dsh', 'proxy', 'supervisor'].includes(args[0]) ? args[0] : 'supervisor';
  const nIdx = args.indexOf('-n');
  const n = nIdx >= 0 ? parseInt(args[nIdx + 1], 10) || 50 : 50;
  try { console.log(fs.readFileSync(path.join(runDir, which + '.log'), 'utf8').split(/\r?\n/).slice(-n).join('\n')); } catch { console.log('no log yet: ' + which); }
  return 0;
}

// One-time migration from the old launcher: remove the logon task and Run key
// that start the legacy watchdog/launcher, stop the legacy processes, and
// register a single logon task for this supervisor.
function psQuiet(script) { return spawnSync('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', script], { encoding: 'utf8', windowsHide: true }); }

async function cmdInstall() {
  if (!detect.isWin) { console.error('install is Windows-only'); return 1; }
  console.log('removing legacy autostart entries...');
  spawnSync('schtasks', ['/Delete', '/TN', 'DeepSeek Harness', '/F'], { stdio: 'ignore' });
  spawnSync('schtasks', ['/Delete', '/TN', 'DeepSeek Harness Watchdog', '/F'], { stdio: 'ignore' });
  spawnSync('reg', ['delete', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run', '/v', 'DeepSeek Harness Watchdog', '/f'], { stdio: 'ignore' });
  console.log('stopping legacy watchdog and launcher processes...');
  psQuiet("Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match 'watchdog\\.ps1|start-harness\\.ps1' -and $_.ProcessId -ne $PID } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }");
  await requestStop(runDir, 5000);
  for (const p of [proxyPort, webPort]) {
    const pid = detect.portOwnerPid(p);
    if (pid) { console.log('stopping process ' + pid + ' on port ' + p); spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' }); }
  }
  await new Promise((r) => setTimeout(r, 1500));
  if (process.env.DSH_KEEP_AWAKE !== '0') {
    console.log(host.keepAwakeOnAc() ? 'sleep and hibernate on mains power: never (screen can still turn off)' : 'could not change power settings; set Sleep to Never on mains power yourself');
  }
  const tr = '"' + process.execPath + '" "' + __filename + '" start';
  const r = spawnSync('schtasks', ['/Create', '/TN', TASK_NAME, '/TR', tr, '/SC', 'ONLOGON', '/RL', 'LIMITED', '/F'], { encoding: 'utf8' });
  console.log(r.status === 0 ? "registered logon task '" + TASK_NAME + "'" : 'could not register logon task: ' + (r.stdout || r.stderr));
  return cmdStart();
}

function cmdUninstall() {
  const r = spawnSync('schtasks', ['/Delete', '/TN', TASK_NAME, '/F'], { encoding: 'utf8' });
  console.log(r.status === 0 ? 'logon task removed' : 'no logon task to remove');
  return 0;
}

// Phone gateway. dsh-mobile runs its own HTTPS-less backend on loopback
// ("own reverse proxy" mode); Tailscale Serve gives it a real certificate on a
// second port, tailnet only. Never Tailscale Funnel, which is public.
function cmdMobile(args) {
  const cfg = host.readConfig(dir);
  const m = Object.assign({ https: 8443, backend: 3444 }, cfg.mobile);
  const action = args[0] || 'status';
  const pi = args.indexOf('--port'); if (pi >= 0) m.backend = parseInt(args[pi + 1], 10) || m.backend;
  const hi = args.indexOf('--https'); if (hi >= 0) m.https = parseInt(args[hi + 1], 10) || m.https;
  const ts = detect.tailscaleIdentity();
  const origin = ts ? 'https://' + ts.host + ':' + m.https : '(tailscale not connected)';
  if (action === 'on') {
    m.enabled = true; cfg.mobile = m; host.writeConfig(dir, cfg);
    for (const line of host.ensureRoutes(host.desiredRoutes(proxyPort, cfg))) console.log(line);
    console.log('phone gateway route on: ' + origin + ' -> http://127.0.0.1:' + m.backend);
    console.log('');
    console.log('In dsh on this PC: Mobile access -> Own reverse proxy, then enter');
    console.log('  Public HTTPS origin : ' + origin);
    console.log('  Listen IP           : 127.0.0.1');
    console.log('  Backend port        : ' + m.backend);
    console.log('  Allowed proxy CIDRs : 127.0.0.1/32');
    console.log('and select "Save and start backend". Do not use its Tailscale Funnel option.');
    return 0;
  }
  if (action === 'off') {
    m.enabled = false; cfg.mobile = m; host.writeConfig(dir, cfg);
    console.log(host.removeRoute(m.https) ? 'removed tailscale serve :' + m.https : 'no tailscale serve route on :' + m.https);
    return 0;
  }
  const status = host.serveStatus();
  const missing = status ? host.missingRoutes(status, [{ https: m.https, target: m.backend }]) : null;
  console.log('phone gateway : ' + (m.enabled ? 'on' : 'off'));
  console.log('route         : ' + origin + ' -> 127.0.0.1:' + m.backend + (missing == null ? ' (serve status unavailable)' : missing.length ? ' (NOT served)' : ' (served)'));
  return 0;
}

async function cmdDoctor() {
  const rows = [];
  const add = (name, ok, detail) => rows.push({ name, ok, detail });
  const node = detect.resolveNode();
  let major = 0; try { major = parseInt(execFileSync(node, ['-p', 'process.versions.node.split(".")[0]'], { encoding: 'utf8' }), 10); } catch {}
  add('node >= 24', major >= 24, node + ' (v' + (major || '?') + ')');
  const bin = detect.resolveDshBin(node);
  add('dsh installed', !!bin, bin ? 'v' + detect.dshVersion(bin) : 'not found');
  add('supervisor', !!isRunning(), isRunning() ? 'pid ' + isRunning() : 'not running: dsh-ctl start');
  add('dsh port ' + webPort, await detect.portOpen(webPort), '');
  add('proxy port ' + proxyPort, await detect.portOpen(proxyPort), '');
  const ts = detect.tailscaleIdentity();
  add('tailscale', !!ts, ts ? ts.host : 'not connected');
  const cfg = host.readConfig(dir);
  const routes = host.desiredRoutes(proxyPort, cfg);
  const status = host.serveStatus();
  if (!status) add('tailscale serve', false, 'status unavailable');
  else for (const r of routes) {
    const miss = host.missingRoutes(status, [r]).length > 0;
    add('serve :' + r.https + ' -> ' + r.target, !miss, miss ? 'missing: the supervisor re-adds it within 15 s, or run dsh-ctl restart' : '');
  }
  if (cfg.mobile && cfg.mobile.enabled) add('phone gateway backend :' + cfg.mobile.backend, await detect.portOpen(cfg.mobile.backend), 'dsh-mobile "Own reverse proxy" backend');
  if (bin) {
    try {
      const pkg = JSON.parse(fs.readFileSync(require('./dsh-upgrade.js').profilePkg, 'utf8'));
      const dshPkg = JSON.parse(fs.readFileSync(path.join(path.dirname(path.dirname(bin)), 'package.json'), 'utf8'));
      const { changes } = require('./lib/pins.js').syncOverrides((pkg.pnpm && pkg.pnpm.overrides) || {}, dshPkg, dshPkg.version);
      add('profile pins match dsh', changes.length === 0, changes.join('; ') || '');
      const broken = require('./lib/plugins.js').listPlugins(pkg).filter((p) => p.missing).map((p) => p.name);
      add('mounted plugins installed', broken.length === 0, broken.join(', '));
    } catch (e) { add('web profile', false, String(e.message).split('\n')[0]); }
  }
  if (detect.isWin) {
    const s = host.acSleepSeconds();
    add('PC stays awake on mains power', s === 0, s == null ? 'unknown' : s === 0 ? '' : 'sleeps after ' + Math.round(s / 60) + ' min: run dsh-ctl install or set Sleep to Never');
    const legacy = spawnSync('schtasks', ['/Query', '/TN', 'DeepSeek Harness'], { stdio: 'ignore' }).status === 0;
    add('no legacy launcher task', !legacy, legacy ? 'run dsh-ctl install' : '');
  }
  if (isRunning() && await detect.portOpen(proxyPort)) {
    const env = Object.assign({}, process.env, { PROXY_HOST: '127.0.0.1', PROXY_PORT: String(proxyPort) });
    if (ts) env.VERIFY_ORIGIN = 'https://' + ts.host;
    add('websocket handshakes (phone path)', spawnSync(process.execPath, [path.join(dir, 'verify.js')], { stdio: 'ignore', env }).status === 0, 'details: dsh-ctl verify');
  }
  const w = Math.max(...rows.map((r) => r.name.length));
  for (const r of rows) console.log((r.ok ? ' ok   ' : ' FAIL ') + r.name.padEnd(w) + (r.detail ? '  ' + r.detail : ''));
  return rows.every((r) => r.ok) ? 0 : 1;
}

if (require.main === module) (async () => {
  const [cmd, ...rest] = process.argv.slice(2);
  switch (cmd) {
    case '--supervise': return supervise();
    case 'start': process.exit(await cmdStart()); break;
    case 'stop': process.exit(await cmdStop()); break;
    case 'restart': await cmdStop(); process.exit(await cmdStart()); break;
    case 'status': process.exit(await cmdStatus(rest.includes('--json'))); break;
    case 'verify': process.exit(cmdVerify()); break;
    case 'logs': process.exit(cmdLogs(rest)); break;
    case 'link': process.exit(cmdLink()); break;
    case 'install': process.exit(await cmdInstall()); break;
    case 'uninstall': process.exit(cmdUninstall()); break;
    case 'plugins': process.exit(spawnSync(process.execPath, [path.join(dir, 'dsh-plugins.js'), ...rest], { stdio: 'inherit' }).status || 0); break;
    case 'mobile': process.exit(cmdMobile(rest)); break;
    case 'doctor': process.exit(await cmdDoctor()); break;
    case 'upgrade': process.exit(spawnSync(process.execPath, [path.join(dir, 'dsh-upgrade.js'), ...rest], { stdio: 'inherit' }).status || 0); break;
    default:
      console.log('usage: node dsh-ctl.js <start|stop|restart|status|link|verify|logs|plugins|mobile|doctor|install|uninstall|upgrade>');
      process.exit(cmd ? 1 : 0);
  }
})();

module.exports = { buildSpecs, signInLinks };
