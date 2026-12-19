<img src="assets/icon.svg" width="64" height="64" alt="">

# Devdock

A personal manager for local dev servers. Devdock finds your projects, runs them in the background under PM2, gives each one a stable port and a nice URL (`https://blog.localhost`), and shows status, real ports, RAM/CPU, logs and idle time in a web dashboard, a menu-bar tray app, a CLI, and an MCP server for AI agents.

- **Zero config:** point it at a folder and every `package.json` with a dev script turns up in the inbox.
- **Reliable:** PM2 owns the processes. Stopping kills the whole process tree and checks that the port is really free. It survives terminal closes, core restarts and reboots.
- **Stable ports and URLs:** each project keeps a port from `4100-4999`. Vite, Next, Astro, Nuxt, SvelteKit and Remix get the right `--port` flag, and Caddy serves `https://<id>.localhost`.
- **Scale to zero:** idle projects can stop themselves. Visiting a stopped project's URL starts it again, and the page reloads once the server is ready.
- **Agent-friendly:** the MCP tools let Claude Code and other agents start a project and get a working URL in one call.

## Install

Requirements: macOS or Linux, Node 22+, pnpm, and [Caddy](https://caddyserver.com) (setup offers `brew install caddy`).

```sh
pnpm install
pnpm build
node packages/cli/dist/index.js setup      # first-run wizard
```

The setup wizard:

1. Links `devdock` and `devdock-mcp` into a folder on your `PATH`.
2. Writes `~/.config/devdock/config.yaml` and an API token.
3. Starts `devdock-core` (and Caddy) under PM2 and installs `pm2-logrotate`.
4. Prints the one `sudo` command PM2 needs to start at boot.
5. Offers `devdock trust`, so browsers trust `https://*.localhost`.
6. Scans for projects and opens the dashboard at **https://devdock.localhost**. If Caddy isn't running, use http://127.0.0.1:7777.

Run `devdock doctor` any time to check health.

## Everyday use

Most commands take an id, `.` or a path, or no id for the project in the current folder.

```sh
devdock ls                      # what's running: ports, URLs, RAM, warnings (-a: include new/hidden)
devdock here                    # start the project in this folder (or a monorepo's apps) and open it
devdock start blog api --wait   # start several in parallel and wait until they answer HTTP
devdock stop blog · devdock restart blog -w
devdock check blog              # is it working? HTTP via its real hostname, warnings, recent errors
devdock logs blog -f            # follow logs (--errors, --grep <re>, --until <re> --timeout 30, --json)
devdock open blog · devdock url blog   # open it / print the URL (curl $(devdock url api)/health)
devdock info blog               # everything: command, node version, ports, recent runs
devdock enable new-app          # accept a project from the inbox · hide / unhide
devdock add ~/elsewhere/app     # add a folder outside your scan roots
devdock set api preserveHost=false port=4600 groups=+work   # change settings in config.yaml
devdock rename web shop         # change an id (and URL); project must be stopped
devdock install site --wait     # npm/pnpm/yarn/bun install, streamed (or: start --install)
devdock up work · devdock up    # activate a profile / list profiles
devdock down --idle             # stop idle projects (also --all, -g <group>)
devdock ports [3000] · devdock kill 3000   # who's listening; free a port held by something else
devdock events                  # recent starts, stops, crashes and agent actions
devdock doctor                  # health check · devdock core restart (dev servers keep running)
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

`devdock info <id>` shows the command Devdock found and where it came from. Anything else can be added with `devdock add <path>` and a custom command.

### Project names

IDs (and so URLs) come from the package name when it's distinctive (`mixlab`). Generic names like `web`, `app` or `api` borrow the project folder: `applicant-insights/web` becomes `applicant-insights`, or `applicant-insights-web` when that folder holds several projects. Workspace packages get their monorepo's scope (`@devdock/tray` becomes `devdock-tray`). If a name is still wrong, rename it in the settings panel or with `devdock rename`.

### Scan folders

Devdock looks for projects in `settings.scanRoots` (by default the folder you picked during setup). `devdock roots` lists them and suggests other folders under `~` that hold several projects; `devdock roots add <dir>` / `devdock roots rm <dir>` change them, as does the **Scan folders** panel at the bottom of **New projects**.

### Organising

- **Folders:** a project's `⋯` menu → **Move to folder** (or `devdock folder <name> <ids…>`). Each folder is a collapsible section with **Start all** / **Stop all**; deleting a folder only unfiles its projects. Monorepo apps follow their root.
- **Pin to top**, and **Notes** in the settings panel (shown as an icon on the row and in `devdock info`).
- Sort by any column; the dashboard remembers it. Views have URLs (`#/ports`, `#/events`, …).
- **Open terminal** (`t`, `devdock term`) opens your terminal app in the project (`settings.terminal`, auto-detected). `devdock cd <id>` prints the path: `ddcd() { cd "$(devdock cd "$1")"; }`.

### Connecting projects

Every project starts with `DEVDOCK_URL` (its own URL) and, for each project in `dependsOn`, `DEVDOCK_<NAME>_URL` and `DEVDOCK_<NAME>_PORT`. In `env`, `${api.url}`, `${api.port}` and `${api.direct}` expand to another project's address:

```yaml
projects:
  web:
    dependsOn: [api]
    env: { VITE_API_URL: "${api.url}/v1" }
```

If a project has a `.env.example` (or `.env.sample`, …) listing keys that no `.env*` file defines, it gets a warning naming the missing keys (never values).

### Git worktrees

When an agent (or you) runs `find_project_by_path` / `devdock start .` inside a git worktree of a project Devdock knows (such as `~/.t3/worktrees/<repo>/<name>`), Devdock registers that worktree as its own project, `<id>-<worktree>`. It inherits the parent's run settings (script, command, env, ready pattern…), gets its own port and URL, shows nested under the parent with a **worktree** chip, stops when idle, and is removed when the worktree is deleted.

## Configuration

`~/.config/devdock/config.yaml` is reloaded automatically. If you save an invalid file, Devdock keeps the last good config and shows the error, with its line number, in the dashboard.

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
    autostart: true          # start when Devdock starts (and after reboot)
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
claude mcp add devdock -- devdock-mcp
devdock mcp-config            # JSON for other agents' MCP settings
```

| Tool | What it's for |
|---|---|
| `find_project_by_path` | map your cwd to a project id (every tool also accepts a path as `id`) |
| `start_project` / `restart_project` | start and wait until it answers HTTP; fails fast with the last logs if it crashes. Restart returns the logs printed during the restart. |
| `check_project` | "is it working?": HTTP through its real hostname, warnings, errors since a timestamp |
| `wait_for_log` | wait for e.g. `compiled|error` after an edit |
| `get_logs` | `errorsOnly`, `grep`, `sinceMs` cursor (`nextSinceMs`), `maxBytes` |
| `list_projects`, `get_project`, `get_url`, `list_ports`, `stop_project` | the rest |

Agents can't add, rename or reconfigure projects, and they can't stop or restart projects marked `agentProtected`. Every MCP action appears in the event log (`devdock events`).

## Tray app

`packages/tray` is a Tauri v2 menu-bar app. It shows the running count, has per-project Open/Logs/Start/Stop, profiles, "Stop all idle" and native notifications, and its global shortcut ⌥⌘D opens the dashboard. Build it with:

```sh
pnpm --filter @devdock/tray build    # → packages/tray/src-tauri/target/release/bundle/macos/Devdock.app
```

## How it works

```
~/projects ─▶ Scanner ─▶ Registry (config.yaml + SQLite)
                               │
        PortAllocator ◀────────┤
                               ▼
        Runtime ──▶ PM2 daemon ──▶ dd:<id> dev servers
          ▲  readiness, drift, orphans    │ log bus
          │                               ▼
     PortDetector (lsof/ss)     LogService ─▶ WebSocket
     MetricsSampler (pidtree+pidusage) ─▶ SQLite
     ProxyManager ─▶ Caddy admin API ─▶ https://<id>.localhost
     ActivityTracker ◀── Caddy access log ─▶ idle policies, wake on request

     HTTP API + WS on 127.0.0.1:7777  ◀── web UI · CLI · tray · MCP
```

- PM2 owns every process lifecycle. Devdock is a control plane, so dev servers keep running if `devdock-core` crashes or restarts, and core re-adopts them on startup. It only touches PM2 processes named `dd:*`.
- Stopping deletes the PM2 process, SIGKILLs any surviving process in the recorded tree (detached children included), then waits up to 6s for the port. If something whose cwd is inside the project still holds it, Devdock kills that too.
- Ports: each project's real ports are the listening sockets owned by its process tree. If the server ignores its port flag, Devdock shows a "drift" badge and points the proxy at the real port.
- Security: core listens on 127.0.0.1 only. Every API call needs the token in `~/.config/devdock/token` (mode 600). Foreign `Host` headers are rejected (DNS rebinding), and so are cross-origin mutating requests (CSRF). Commands only come from config or `package.json`.

Files:

| Path | What |
|---|---|
| `~/.config/devdock/config.yaml` | your settings and overrides |
| `~/.config/devdock/state.db` | SQLite: projects, ports, runs, metrics, activity, events |
| `~/.config/devdock/token` | API token |
| `~/.local/state/devdock/logs/core.log` | core's own log (pino JSON) |
| `~/.local/state/devdock/projects/<id>/` | dev server logs |

## Development

```sh
pnpm build:ts && pnpm test     # unit + integration tests (real PM2 in a temp PM2_HOME)
DEVDOCK_STOP_LOOPS=50 pnpm test  # full stop/port-free acceptance loop
pnpm --filter @devdock/web dev # dashboard dev server (proxies /api to :7777; ?mock=1 for fake data)
scripts/sandbox.sh up          # an isolated Devdock on :7790 with a fake projects folder (eval "$(scripts/sandbox.sh env)")
```

Packages: `shared` (Zod schemas, API types, client) · `core` (daemon) · `web` (React dashboard) · `cli` · `mcp` · `tray` (Tauri). Fake dev servers for tests live in `fixtures/`. See `docs/STATUS.md` for what's done and known limitations.
