# DeepSeek Harness · Anywhere, over Tailscale

**Run the [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness) (`dsh`) on one machine — drive it securely from your phone, tablet, and laptop over a private [Tailscale](https://tailscale.com) network.**

*One-command control · single supervisor · WebSocket-safe proxy · built-in file viewer · safe upgrades · HTTPS via Tailscale Serve*

**Requires:** Windows (PowerShell + Windows Firewall) · Node.js ≥ 24 · Tailscale on the host and on every connecting device.

---

## Why this exists

`dsh` has a genuinely great web UI — but it **refuses to bind beyond `127.0.0.1`**, on purpose, because it can execute code on your machine. Out of the box, you can only use it in a browser on the same computer.

The naive fix — put a reverse proxy in front of it — fails in ways that look catastrophic:

- **You refresh and your workspaces & history are "gone."** The client only loads them after two WebSocket connections open. A broken proxy silently kills those, and the UI sits on *"Add workspace / Choose workspace"* while you panic.
- **Creating a workspace from your phone** → `HTTP 403` (the native folder picker is loopback-only).
- **Opening a produced file from your phone** → `HTTP 403` (`host.openPath` is loopback-only).

This project fixes all three, for real.

## What it is

| Component | What it does |
|---|---|
| **`dsh-ctl`** | The one command you use: `start`, `stop`, `restart`, `status`, `verify`, `logs`, `upgrade`, `install`. Runs a single supervisor that owns dsh and the proxy, restarts a child only when it actually exits, and refuses to run twice (lock file), so dsh can no longer be double-started. |
| **`web-proxy.js`** | Node reverse proxy in front of dsh: relays **WebSocket** upgrades faithfully, normalizes `Host`/`Origin` for dsh's trust fence, injects the `crypto.randomUUID` polyfill and the file-viewer hook. Under `dsh-ctl` it binds **127.0.0.1 only**; Tailscale Serve is the only way in. |
| **`lib/status.js`** | Phone status page at `/__status`: is dsh up, restart it, and a fresh sign-in link with a QR code for another device. Only a browser that is already signed in to dsh sees the link; when dsh is not answering, the page offers only a restart. |
| **`web-files.js` + `web-files-page.html`** | Built-in file browser/viewer/editor at `/__files`, so produced files open on your phone instead of 403-ing. |
| **`dsh-upgrade.js`** | Safe upgrades: config-only backup (no `node_modules`, no junctions, last 2 kept), install, **re-sync the web profile's version pins**, restart, health check, automatic rollback. |
| **HTTPS** | `tailscale serve` with a Let's Encrypt cert, re-asserted by the supervisor. Tailnet only; no firewall rule needed because nothing listens beyond loopback. |

## Quick start

1. Install Tailscale on the host, sign in, and enable **HTTPS certificates** in the admin console (DNS → HTTPS Certificates).
2. Install the harness: `npm install -g @deepseek-ai/dsh` (Node.js ≥ 24).
3. Clone this repo, e.g. into `%USERPROFILE%\dsh\`.
4. Once, from that folder:
   ```powershell
   .\dsh-ctl install
   ```
   This removes the old launcher/watchdog autostart entries (if any), stops their processes, registers **one** logon task (`DSH Control`), and starts everything.
5. On each phone/tablet, turn on **Use Tailscale DNS** in the Tailscale app (otherwise the `ts.net` name "cannot be reached"), then open the link from `.\dsh-ctl link` once to sign in. After that, `https://<node-name>.<tailnet-name>.ts.net` just works.

The sign-in cookie survives dsh restarts, so a saved bookmark continues to work after a crash or reboot. To sign in a new browser, run `.\dsh-ctl link`; a signed-in browser can also open `/__status` for the current link and QR code. The link contains a bearer token: the proxy does not publish it by redirecting unauthenticated requests, because that would let every device allowed to reach the proxy bypass dsh's sign-in.

Day to day:

```powershell
.\dsh-ctl status            # what's running, restart counts, URL
.\dsh-ctl link              # sign-in links: ts.net for phones, 127.0.0.1 for this PC (token changes on every dsh restart)
.\dsh-ctl link --qr         # same, plus a QR code of the phone link to scan
.\dsh-ctl restart           # after changing plugins or settings
.\dsh-ctl logs dsh -n 100   # dsh / proxy / supervisor logs (in .run\)
.\dsh-ctl upgrade --check   # is a newer dsh out?
.\dsh-ctl upgrade           # back up, install, sync pins, health check, roll back on failure
.\dsh-ctl plugins list      # web-profile plugins and whether each is active
.\dsh-ctl plugins add dsh-mobile dsh-claude-style   # snapshot, install, restart, health check, undo on failure
.\dsh-ctl plugins disable <name>                    # unmount without uninstalling (enable to undo)
.\dsh-ctl plugins undo      # restore the last plugin snapshot
.\dsh-ctl mobile on         # serve the dsh-mobile phone gateway on https://<node>.ts.net:8443 (tailnet only)
.\dsh-ctl doctor            # everything that can stop a phone connecting, in one report
```

For a point-and-click Windows launcher, double-click `dsh-launcher.ps1` in the repo or use the **dsh Launcher** desktop shortcut. It shows supervisor, dsh, proxy, and Tailscale status; **Start dsh** starts the service and opens its fresh sign-in link, **Sign in / Open** refreshes and opens the current local tokenized link, **Copy** copies that link, and **Phone QR** shows a scannable Tailscale sign-in QR code. Treat both links and the QR as passwords.

### Phone app (dsh-mobile)

[dsh-mobile](https://github.com/saya-ch/dsh-mobile) gives phones a touch layout, a Home Screen app and Web Push. Run it in its **Own reverse proxy** mode behind Tailscale Serve, never its Tailscale **Funnel** option (that is public):

1. `.\dsh-ctl plugins add dsh-mobile`
2. `.\dsh-ctl mobile on` and copy the values it prints into dsh → **Mobile access → Own reverse proxy** → **Save and start backend**.
3. Pair the phone from that panel, open the link in Safari, **Share → Add to Home Screen**, then in the Home Screen app turn on **Settings → General → Web push notifications** (iOS 18.4+).

`dsh-ctl install` also sets Sleep to *Never* on mains power (`DSH_KEEP_AWAKE=0` to skip), since a sleeping PC is the usual reason a phone cannot connect.

The supervisor automatically restarts dsh and the proxy if either child exits, and restores the `tailscale serve --bg` route if it is missing. The installed scheduled task starts at user logon; if the host must serve while sitting at the Windows sign-in screen, configure a separate Task Scheduler startup task to run as the same Windows user with **Run whether user is logged on or not**. That mode requires Windows to store the account credentials. Do not run it as `SYSTEM`, which would use a different user profile and may not see the intended `~/.dsh` data.

> The legacy `start-harness.ps1` / `watchdog.ps1` / `check-updates.ps1` scripts still work but are deprecated; `dsh-ctl install` disables their autostart. See the [deployment guide](docs/DEPLOY.md) for the legacy setup.

## The part nobody else gets right

Refresh → history-lost is **not a data problem — your data was never lost** (workspaces and sessions live in `~/.dsh`). It's a WebSocket problem: dsh only pulls its workspace/session baseline after `/api/events.mux` and `/api/events.host` connect. Most proxies forward HTTP fine but break the `101` upgrade handshake, so the UI *looks* wiped. This proxy was built to get both handshakes right — and the [deployment guide](docs/DEPLOY.md#troubleshooting) includes the raw-handshake test that proves it.

## Security model

- dsh and the proxy both bind **loopback only** under `dsh-ctl`; `tailscale serve` (tailnet-only HTTPS) is the only way in, so no firewall rule is needed. Never use `tailscale funnel`, which would publish it to the internet.
- (Legacy launcher: the proxy binds all interfaces and a Windows Firewall rule limits it to Tailscale CGNAT ranges.)
- Every request passes a **browser-trust fence**: loopback or trusted Tailscale authorities only; cross-site and Origin/Host-mismatched requests are rejected.
- The `/__files` viewer is **read/write only** (no code execution), path-contained to `DSH_FILES_ROOT`, with `..`, symlink-escape, and null-byte traversal rejected.

> **Heads-up:** anything on your tailnet can reach the harness through the proxy. That's the point — but keep your tailnet to people you trust. dsh 0.2.x asks each new browser to sign in once with the token link it prints (`dsh-ctl link`), and keeps a cookie after that. Treat that link as a password. On a shared tailnet, restrict who can reach this node's `:3080`/`:443` with **Tailscale ACLs** rather than relying on tailnet membership alone.

## Configuration

Every setting is optional and auto-detected; override with environment variables (`DSH_NODE`, `DSH_DSH_BIN`, `DSH_TS_HOST`, `DSH_TS_IP`, `DSH_TS_WAIT_SECONDS`, `DSH_TS_RETRY_SECONDS`, `DSH_PROXY_PORT`, `DSH_WEB_PORT`, `DSH_UPDATE_TRACK`, `DSH_AUTO_UPDATE`, `DSH_FILES_ROOT`). If Tailscale is still connecting at logon, the launcher polls for it (`DSH_TS_WAIT_SECONDS`, default 60) and then arms a background retry (`DSH_TS_RETRY_SECONDS`, default 600) so the proxy starts automatically once the tailnet appears. Details in the [deployment guide](docs/DEPLOY.md#configuration).

## Troubleshooting at a glance

- **History "missing" after a refresh** → WebSocket proxying; run `start-harness.ps1 -Verify` (a one-shot health check) or the raw-handshake test from the [guide](docs/DEPLOY.md#troubleshooting).
- **Clean UI with no history on your phone, but fine on the PC** → dsh is running without its `--trusted-host` list (it started before Tailscale was ready). Re-run `start-harness.ps1` (it now self-heals this) and confirm with `-Verify`.
- **`HTTP 403` creating a workspace from your phone** → the launcher sets `SSH_CONNECTION=remote` to enable the in-browser directory picker.
- **`HTTP 403` opening a produced file from your phone** → use the built-in `/__files` viewer.

## Testing

`node --test` runs the proxy and file-viewer suites against an in-process fake upstream — no dsh or Tailscale needed:

- WebSocket `101` relay and upstream-rejection passthrough
- abrupt-disconnect resilience (the proxy must survive a phone dropping mid-stream, not crash)
- `Host` → `Origin` normalization
- polyfill + integration-script injection (including when the document already references `crypto.randomUUID`)
- `/__files` path containment, trust fence, and CRLF-preserving writes

For a live-deployment health check, run `start-harness.ps1 -Verify`: it asserts component ownership, that dsh carries its `--trusted-host` list, and that both WebSocket handshakes return `101` with the tailnet `Origin` (the phone's exact request path).

## FAQ

- **Is this a public internet service?** No — tailnet-only by design (firewall + HTTPS via Tailscale).
- **Does it replace `dsh`?** No — it deploys and safely exposes the real `@deepseek-ai/dsh` web UI.
- **Why a proxy at all?** Because `dsh web` deliberately refuses to bind beyond loopback.
- **Does it work on macOS/Linux?** The scripts target Windows (PowerShell, Windows Firewall, scheduled tasks). The proxy itself is plain Node and could be adapted.

## License

MIT. Issues and PRs welcome.
