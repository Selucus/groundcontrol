<img src="assets/icon.svg" width="64" height="64" alt="">

# Ground Control

A personal manager for local dev servers. Ground Control finds your projects, runs them in the background under its own process supervisor, gives each one a stable port and a nice URL (`https://blog.localhost`), and shows status, real ports, RAM/CPU, logs and idle time in a web dashboard, a menu-bar tray app, a CLI, and an MCP server for AI agents.

- **Zero config:** point it at a folder and every `package.json` with a dev script turns up in the inbox.
- **Reliable:** dev servers run detached from Ground Control itself, so they survive terminal closes and core restarts, crashes and upgrades. Stopping kills the whole process tree and checks that the port is really free. Core starts at login and brings back what was running.
- **Stable ports and URLs:** each project keeps a port from `4100-4999`. Vite, Next, Astro, Nuxt, SvelteKit and Remix get the right `--port` flag, and Caddy serves `https://<id>.localhost`.
- **Scale to zero:** idle projects can stop themselves. Visiting a stopped project's URL starts it again, and the page reloads once the server is ready.
- **Agent-friendly:** the MCP tools let Claude Code and other agents start a project and get a working URL in one call.

## Install

Needs macOS or Linux and Node 22+.

```sh
npm i -g groundcontrol                  # or: brew install selucus/tap/groundcontrol
gctl setup
```

`gctl` is short for `groundcontrol`; both work.

## Quick start

`gctl setup` takes about a minute and is safe to run again (it fixes whatever is missing):

1. Checks Node and [Caddy](https://caddyserver.com), the local HTTPS proxy. If Caddy is missing it offers `brew install caddy` on macOS, or downloads the official release into Ground Control's own folder (checksum-verified) elsewhere.
2. Finds folders under your home that hold projects and lets you pick which to scan.
3. Writes `~/.config/groundcontrol/config.yaml` and starts `groundcontrol-core` as a login service (a LaunchAgent on macOS, a systemd user unit on Linux; no `sudo`).
4. Offers to trust its local HTTPS certificate, so `https://*.localhost` opens without warnings (macOS asks for your password once).
5. Opens the dashboard at **https://groundcontrol.localhost**, where you tick the projects you want.

Then:

```sh
gctl ls              # your projects, their ports and URLs
gctl start blog      # start one; it keeps its port and https://blog.localhost
gctl mcp-config      # connect Claude Code or another AI agent
```

Flags: `--yes` (accept defaults, no prompts), `--roots ~/code,~/work`, `--no-trust`, `--no-open`, `--no-service` (run core as a plain background process, not at login). Already ran an older Devdock install? Setup offers to migrate it (see [Upgrading from Devdock](#upgrading-from-devdock)).

`gctl doctor` checks everything and prints the fix for each problem (`--json` for scripts; exit code 1 when something is broken). `gctl uninstall` stops everything and removes the service (`--purge` also deletes settings, history and the certificate); it never touches your project folders.

From a source checkout instead: `pnpm install && pnpm build && node packages/cli/dist/index.js setup` (setup links the commands onto your `PATH`).

## Everyday use

Most commands take an id, `.` or a path, or no id for the project in the current folder.

```sh
gctl ls                      # what's running: ports, URLs, RAM, warnings (-a: include new/hidden)
gctl here                    # start the project in this folder (or a monorepo's apps) and open it
gctl start blog api --wait   # start several in parallel and wait until they answer HTTP
gctl stop blog · gctl restart blog -w
gctl check blog              # is it working? HTTP via its real hostname, warnings, recent errors
gctl logs blog -f            # follow logs (--errors, --grep <re>, --until <re> --timeout 30, --json)
gctl open blog · gctl url blog   # open it / print the URL (curl $(gctl url api)/health)
gctl info blog               # everything: command, node version, ports, recent runs
gctl enable new-app          # accept a project from the inbox · hide / unhide
gctl add ~/elsewhere/app     # add a folder outside your scan roots
gctl set api preserveHost=false port=4600 groups=+work   # change settings in config.yaml
gctl rename web shop         # change an id (and URL); project must be stopped
gctl install site --wait     # npm/pnpm/yarn/bun install, streamed (or: start --install)
gctl up work · gctl up    # activate a profile / list profiles
gctl down --idle             # stop idle projects (also --all, -g <group>)
gctl ports [3000] · gctl kill 3000   # who's listening; free a port held by something else
gctl events                  # recent starts, stops, crashes and agent actions
gctl doctor                  # health check · gctl core restart (dev servers keep running)
```

`--json` works on `ls`, `info`, `check`, `start`/`stop`/`restart`, `ports`, `profiles`, `scan`, `events` and `logs`. Exit codes: 0 ok, 1 failed, 2 usage error.

In the dashboard, press **⌘K** for the command palette. Other shortcuts: `/` search, `j`/`k` move, `s` start/stop, `o` open, `l` logs, `t` terminal, `e` settings, `?` all shortcuts.

### What gets discovered

- **Node:** any `package.json` with a `dev`, `start:dev`, `serve` or `start` script. Monorepo packages are nested under their root.
- **Python web apps** (FastAPI, Flask, Django, Streamlit, and similar), found by, in order:
  - a `Procfile` `web:` line
  - a `scripts/run*.sh` (or `serve*`, `dev*`, `start*`) script that starts a server
  - `manage.py`
  - a console script with a `serve --port` command
  - an ASGI/WSGI app object

  They run through `uv run`, `poetry run` or `.venv/bin`. Python projects that don't serve anything (CLIs, libraries) are skipped.
- **Rojo (Roblox) projects:** `default.project.json` runs as `rojo serve`.
- **Frontends and their backends:** if a frontend's dev proxy points at `127.0.0.1:<port>` (for example Vite `server.proxy`), the backend in the same folder gets that port, and starting the frontend starts the backend first.

`gctl info <id>` shows the command Ground Control found and where it came from. Anything else can be added with `gctl add <path>` and a custom command.

### Project names

IDs (and so URLs) come from the package name when it's distinctive (`mixlab`). Generic names like `web`, `app` or `api` borrow the project folder: `applicant-insights/web` becomes `applicant-insights`, or `applicant-insights-web` when that folder holds several projects. Workspace packages get their monorepo's scope (`@groundcontrol/tray` becomes `groundcontrol-tray`). If a name is still wrong, rename it in the settings panel or with `gctl rename`.

### Scan folders

Ground Control looks for projects in `settings.scanRoots` (by default the folder you picked during setup). `gctl roots` lists them and suggests other folders under `~` that hold several projects; `gctl roots add <dir>` / `gctl roots rm <dir>` change them, as does the **Scan folders** panel at the bottom of **New projects**.

### Organising

- **Folders:** a project's `⋯` menu → **Move to folder** (or `gctl folder <name> <ids…>`). Each folder is a collapsible section with **Start all** / **Stop all**; deleting a folder only unfiles its projects. Monorepo apps follow their root.
- **Pin to top**, and **Notes** in the settings panel (shown as an icon on the row and in `gctl info`).
- Sort by any column; the dashboard remembers it. Views have URLs (`#/ports`, `#/events`, …).
- **Open terminal** (`t`, `gctl term`) opens your terminal app in the project (`settings.terminal`, auto-detected). `gctl cd <id>` prints the path: `gcd() { cd "$(gctl cd "$1")"; }`.

### Connecting projects

Every project starts with `GROUNDCONTROL_URL` (its own URL) and, for each project in `dependsOn`, `GROUNDCONTROL_<NAME>_URL` and `GROUNDCONTROL_<NAME>_PORT`. In `env`, `${api.url}`, `${api.port}` and `${api.direct}` expand to another project's address:

```yaml
projects:
  web:
    dependsOn: [api]
    env: { VITE_API_URL: "${api.url}/v1" }
```

If a project has a `.env.example` (or `.env.sample`, …) listing keys that no `.env*` file defines, it gets a warning naming the missing keys (never values).

### Git worktrees

When an agent (or you) runs `find_project_by_path` / `gctl start .` inside a git worktree of a project Ground Control knows (such as `~/.t3/worktrees/<repo>/<name>`), Ground Control registers that worktree as its own project, `<id>-<worktree>`. It inherits the parent's run settings (script, command, env, ready pattern…), gets its own port and URL, shows nested under the parent with a **worktree** chip, stops when idle, and is removed when the worktree is deleted.

## Configuration

`~/.config/groundcontrol/config.yaml` is reloaded automatically. If you save an invalid file, Ground Control keeps the last good config and shows the error, with its line number, in the dashboard.

```yaml
settings:
  scanRoots: ["~/projects"]
  portRange: [4100, 4999]
  https: true
  idle: { thresholdHours: 24, defaultPolicy: notify }   # notify | stop | never
  wakeOnRequest: true
  editor: code

projects:
  blog:
    script: dev              # which package.json script to run
    port: 4101               # pin a port
    groups: [personal]
    autostart: true          # start when Ground Control starts (and after reboot)
    idlePolicy: stop         # with wakeOnRequest, this gives scale-to-zero
    env: { DEBUG: "app:*" }
  api:
    path: ~/work/api         # projects outside the scan roots
    command: "pnpm dev"      # full override instead of a script
    readyPattern: "listening"
    healthPath: /health
    preserveHost: false      # for dev servers that reject unknown Host headers
    aliases: [backend]       # also https://backend.localhost
    dependsOn: [db-proxy]    # started first, and must be ready first
    agentProtected: true     # MCP agents can't stop it
    memoryRestartMB: 2048
    portFlag: false          # don't append --port (PORT env only)

profiles:
  work: { projects: [api, dashboard], exclusive: true }   # stops everything else
  side: { groups: [personal] }
```

All of these can also be edited from each project's settings panel in the dashboard. Comments in the file are preserved.

## AI agents (MCP)

```sh
claude mcp add groundcontrol -- groundcontrol-mcp
gctl mcp-config            # JSON for other agents' MCP settings
```

| Tool | What it's for |
|---|---|
| `find_project_by_path` | map your cwd to a project id (every tool also accepts a path as `id`) |
| `start_project` / `restart_project` | start and wait until it answers HTTP; fails fast with the last logs if it crashes. Restart returns the logs printed during the restart. |
| `check_project` | "is it working?": HTTP through its real hostname, warnings, errors since a timestamp |
| `wait_for_log` | wait for e.g. `compiled|error` after an edit |
| `get_logs` | `errorsOnly`, `grep`, `sinceMs` cursor (`nextSinceMs`), `maxBytes` |
| `list_projects`, `get_project`, `get_url`, `list_ports`, `stop_project` | the rest |

Agents can't add, rename or reconfigure projects, and they can't stop or restart projects marked `agentProtected`. Every MCP action appears in the event log (`gctl events`).

## Tray app

`packages/tray` is a Tauri v2 menu-bar app. It shows the running count, has per-project Open/Logs/Start/Stop, profiles, "Stop all idle" and native notifications, and its global shortcut ⌥⌘D opens the dashboard. Build it with:

```sh
pnpm --filter @groundcontrol/tray build    # → "packages/tray/src-tauri/target/release/bundle/macos/Ground Control.app"
```

## How it works

```
~/projects ─▶ Scanner ─▶ Registry (config.yaml + SQLite)
                               │
        PortAllocator ◀────────┤
                               ▼
        Runtime ──▶ Supervisor ──▶ gc:<id> dev servers (detached, own process groups)
          ▲  readiness, drift, orphans    │ stdout/stderr → log files, tailed by core
          │                               ▼
     PortDetector (lsof/ss)     LogService ─▶ WebSocket
     MetricsSampler (one ps snapshot) ─▶ SQLite
     ProxyManager ─▶ Caddy admin API ─▶ https://<id>.localhost
     ActivityTracker ◀── Caddy access log ─▶ idle policies, wake on request

     HTTP API + WS on 127.0.0.1:7777  ◀── web UI · CLI · tray · MCP
```

- Ground Control supervises its own processes. Dev servers and Caddy are spawned detached, each in its own session and process group, writing straight to log files, so they keep running if `groundcontrol-core` crashes, restarts or is upgraded. Core records each process (pid plus its exact start time, so a reused pid is never mistaken for it) and re-adopts them on startup; ones that died while core was down are restarted. Crashes restart with backoff (1s, ×1.5, up to 15s); a project that crashes more than 5 times in 5 minutes (or before it ever became ready) is marked crashed. Logs rotate at 10 MB (two old files kept).
- Stopping sends SIGTERM to the process group and to descendants that left it, SIGKILLs whatever is left after 3s (including detached children recorded in the tree), then waits up to 6s for the port. If something whose cwd is inside the project still holds it, Ground Control kills that too.
- Ports: each project's real ports are the listening sockets owned by its process tree. If the server ignores its port flag, Ground Control shows a "drift" badge and points the proxy at the real port.
- Security: core listens on 127.0.0.1 only. Every API call needs the token in `~/.config/groundcontrol/token` (mode 600). Foreign `Host` headers are rejected (DNS rebinding), and so are cross-origin mutating requests (CSRF). Commands only come from config or `package.json`.

Files:

| Path | What |
|---|---|
| `~/.config/groundcontrol/config.yaml` | your settings and overrides |
| `~/.config/groundcontrol/state.db` | SQLite: projects, ports, runs, metrics, activity, events |
| `~/.config/groundcontrol/token` | API token |
| `~/.local/state/groundcontrol/logs/core.log` | core's own log (pino JSON; `gctl core logs`) |
| `~/.local/state/groundcontrol/projects/<id>/` | dev server logs (`out.log`, `err.log`, `combined.log`) |
| `~/.local/state/groundcontrol/supervisor/` | the supervised process table and Caddy's logs |

## Running core

`groundcontrol-core` runs under your OS's service manager, as your user:

```sh
gctl core status     # service mode, pid, whether the API answers
gctl core restart    # dev servers keep running and are re-adopted
gctl core stop       # stops core only (add --all to stop every dev server and Caddy too)
gctl core start      # installs/updates the login service if needed, then starts it
gctl core logs -f    # core's log, readable
gctl core uninstall  # remove the login service (dev servers keep running)
```

On macOS the LaunchAgent restarts core if it crashes and starts it at login; `gctl core stop` keeps it stopped until the next `start` or login. On Linux the systemd user unit does the same (`Restart=on-failure`, `KillMode=process` so dev servers aren't killed with core). Where neither is available, or when `GROUNDCONTROL_STATE_DIR`/`GROUNDCONTROL_CONFIG_DIR` point at a private instance, core runs as a background process tracked by `~/.local/state/groundcontrol/core.pid` and doesn't start at login. `GROUNDCONTROL_SERVICE=launchd|systemd|pidfile` forces a mode.

### Upgrading from Devdock

Ground Control used to be called Devdock. An install from then (`~/.config/devdock`, `~/.local/state/devdock`, the `dev.devdock.core` LaunchAgent or `devdock-core.service`) is moved over with one command (`groundcontrol setup` offers it too, and `gctl doctor` flags it):

```sh
pnpm install && pnpm build
node packages/cli/dist/index.js migrate-devdock
```

It notes which projects are running, stops the old core (removing its login service), its Caddy and its dev servers, moves `~/.config/devdock` → `~/.config/groundcontrol` and `~/.local/state/devdock` → `~/.local/state/groundcontrol` (it stops without changing anything if both old and new folders hold data), clears the old process table, links `groundcontrol`/`gctl`/`groundcontrol-mcp` (removing the old `devdock` links into this checkout), starts the new service and restarts the projects that were running. Project ids, ports, folders, settings, notes and history are kept, and Caddy's local CA moves with the config, so the certificate you already trusted keeps working.

Afterwards:

- The dashboard is at **https://groundcontrol.localhost**.
- Dev servers get `GROUNDCONTROL_URL`, `GROUNDCONTROL_DIRECT_URL`, `GROUNDCONTROL_<DEP>_URL`/`_PORT` and `GROUNDCONTROL_PROJECT` instead of the `DEVDOCK_*` names.
- Point agents at the new MCP server: `claude mcp remove devdock && claude mcp add groundcontrol -- groundcontrol-mcp`.
- Rebuild the tray app; the old `Devdock.app` can be deleted.

### Upgrading from the PM2 version

Pre-release builds (then called Devdock) ran core, Caddy and dev servers in your default PM2 (`~/.pm2`). Run this once (`groundcontrol setup` offers it too):

```sh
gctl migrate-pm2
```

It uses `pm2` from your `PATH` (or `npx --yes pm2`), notes which `dd:*` servers are running, deletes only Devdock's PM2 entries (`devdock-core`, `devdock-caddy`, `dd:*`, `ddjob:*`), removes `pm2-logrotate` only if nothing else uses PM2, runs `pm2 save`, then moves the Devdock folders as above, starts the new core service and restarts the servers that were running. Your other PM2 processes are left alone. If PM2 isn't running, it edits PM2's saved list instead (backup: `dump.pm2.devdock-backup`). If you only installed `pm2 startup` for Devdock, remove it with `pm2 unstartup`.

### Troubleshooting

Start with **`gctl doctor`**: every ✗ or ! line ends with the command that fixes it.

| Doctor says | What to do |
|---|---|
| Proxy on :8443 instead of :443 | Another app holds port 443 (often OrbStack or Docker Desktop; doctor names it). URLs then include the port (`https://blog.localhost:8443`). Quit that app and Ground Control moves back to :443 by itself within about 2 minutes. On Linux, binding 80/443 needs `sudo setcap cap_net_bind_service=+ep $(which caddy)`. |
| HTTPS certificate not trusted | `gctl trust` (or **Trust certificate** in the dashboard). Firefox keeps its own list: restart it, or import the CA from `~/.config/groundcontrol/caddy/pki/authorities/local/root.crt`. |
| … is in iCloud Drive / files are offloaded | macOS evicts files in iCloud-synced folders (Desktop, Documents), and reading one waits for a download, so starts get slow. In Finder, right-click the folder → **Keep Downloaded**, or move projects out of iCloud Drive. |
| Caddy is not installed | `brew install caddy`, or re-run `gctl setup` to download it. Without Caddy, projects still run on `http://127.0.0.1:<port>`. |
| No projects found in … / a project is missing | `gctl roots` lists folders under `~` that hold projects; `gctl roots add <dir>` scans another. A project needs a dev script (or a Python web app); `gctl add <path>` adds anything else. |
| Core is not running | `gctl core start`; if it won't stay up, `gctl core logs`. |

- **A project won't start:** `gctl logs <id> --errors` shows what went wrong, `gctl check <id>` whether it answers.
- **Core won't start:** `gctl core logs` (and `~/.local/state/groundcontrol/logs/core.out.log` for crash output). "another groundcontrol-core is already answering" means an old core still holds the API port: a Devdock one (`gctl migrate-devdock`) or a PM2 one (`gctl migrate-pm2`).
- **A dev server is still running after you stopped core:** that's by design. `gctl core stop --all` stops everything Ground Control started.
- **macOS:** `launchctl print gui/$(id -u)/dev.groundcontrol.core` shows the LaunchAgent's state. **Linux:** `systemctl --user status groundcontrol`.

See [docs/architecture.md](docs/architecture.md) for how the pieces fit together and [SECURITY.md](SECURITY.md) for the threat model.

## Development

```sh
pnpm build:ts && pnpm test     # unit + integration tests (real processes, temp state dirs)
GROUNDCONTROL_STOP_LOOPS=50 pnpm test  # full stop/port-free acceptance loop
pnpm --filter @groundcontrol/web dev # dashboard dev server (proxies /api to :7777; ?mock=1 for fake data)
scripts/sandbox.sh up          # an isolated Ground Control on :7790 with a fake projects folder (eval "$(scripts/sandbox.sh env)")
scripts/sandbox.sh restart     # restart the sandbox core (its dev servers keep running) · down: remove it all
```

Packages: `shared` (Zod schemas, API types, client) · `core` (daemon) · `web` (React dashboard) · `cli` · `mcp` · `tray` (Tauri). Fake dev servers for tests live in `fixtures/`. See `docs/STATUS.md` for what's done and known limitations.
