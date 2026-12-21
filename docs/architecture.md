# Architecture

Ground Control is a **control plane** for local dev servers. One long-running daemon (`groundcontrol-core`) owns the state and the decisions. Dev servers and Caddy run as separate, supervised processes, and every user interface is a thin client of core's HTTP API.

```
                 ┌──────────── clients (token from ~/.config/groundcontrol/token) ────────────┐
                 │  web dashboard     groundcontrol CLI     groundcontrol-mcp      tray app (Tauri) │
                 └───────┬──────────────────┬──────────────┬──────────────────┬─────────┘
                         │      HTTP + WebSocket on 127.0.0.1:7777 (bearer token)
                         ▼
┌──────────────────────────── groundcontrol-core (LaunchAgent / systemd user unit) ─────────────┐
│  API (Hono)  ─ Host/Origin/token checks, MCP restrictions, wake route, dashboard files  │
│  Scanner ──▶ Registry (config.yaml + SQLite) ◀── Config watcher                         │
│  Runtime: start/stop/restart, readiness, crash handling, dependsOn, idle policies       │
│  Supervisor bridge ─── spawns / adopts detached dev servers, tracks process trees       │
│  PortDetector (lsof/ss) · Metrics (one ps snapshot per tick) · LogService (tail → WS)    │
│  ProxyManager ─── pushes JSON config to Caddy's admin API                                │
│  ActivityTracker ◀── Caddy access log (idle time, wake on request)                       │
└──────────┬──────────────────────────────────────────┬───────────────────────────────────┘
           │ spawns / adopts                           │ admin API (localhost:2019)
           ▼                                           ▼
   dev servers                                 Caddy ── https://<id>.localhost ──▶ dev server port
   stdout/stderr → log files                         └─ stopped project ──▶ core /wake/<id>
```

## Processes

| Process | Started by | Lifetime |
|---|---|---|
| **groundcontrol-core** (`packages/core/src/daemon.ts`) | `gctl setup` installs it as a **LaunchAgent** (macOS) or a **systemd user unit** (Linux) | always on; restarts on crash and at login |
| **Dev servers** | core, through Ground Control's built-in supervisor | **detached** from core: they survive core restarts and crashes. When core starts, it re-adopts the processes that are already running and reconciles them with the registry |
| **Caddy** | core, through the same supervisor | boots with only its admin API, then core pushes the full config. Caddy is a separate binary and is not bundled: core uses `GROUNDCONTROL_CADDY`, else `caddy` on PATH (`brew install caddy`, the official packages), else the release `gctl setup` downloads (SHA-512-verified) to `~/.local/state/groundcontrol/bin/caddy` |
| **CLI** (`groundcontrol`), **MCP server** (`groundcontrol-mcp`) | you / your AI agent | short-lived (MCP: per agent session); HTTP clients only |
| **Dashboard** | served by core (`/`), also via `https://groundcontrol.localhost` | browser tab; REST + one WebSocket |
| **Tray app** | you (optionally at login) | reads the token file, talks to core over HTTP + WebSocket |

Supervised processes (`packages/core/src/supervisor.ts`) are spawned detached, each in its own session and process group, with stdout/stderr going straight to log files through file descriptors, so nothing ties them to core. Core persists the process table (pid, exact start time, spec) and tails the log files. On startup it re-adopts processes that are still running (pid and start time must match, so a reused pid is never adopted or signalled) and treats ones that died meanwhile as exits, subject to the restart policy (exponential backoff from 1s, ×1.5, capped at 15s). Stopping signals the whole process group plus descendants that left it: SIGTERM, then SIGKILL after 3s. Logs over 10 MB are rotated by copy-truncate, keeping two old files.

## Data flow

1. **Discovery.** The scanner walks `settings.scanRoots`, using fast-glob for the initial scan and chokidar to watch for changes. Detectors (`packages/core/src/project/detect.ts` for Node, `nonnode.ts` for Python and Rojo) decide whether a folder is runnable and how. New projects go into the registry with status `discovered`, which is the dashboard's inbox.
2. **Configuration.** `config.yaml` holds what you decided (overrides, profiles, groups, folders). SQLite holds what Ground Control observed (projects, ports, runs, metrics, activity, events). The registry merges the two into a "resolved" project. Edits made from the API rewrite `config.yaml` and keep its comments.
3. **Start.** The runtime allocates a stable port, builds the command (script + `--port` flags + Node version wrapper + env, including `GROUNDCONTROL_URL` and dependency URLs), starts any `dependsOn` projects first, and launches the process. Readiness counts when the expected port listens and answers HTTP (or a log pattern appears). Logs go to per-project files and stream to subscribers over the WebSocket.
4. **Monitoring.** On every tick, core takes one `ps` snapshot (process trees, RSS, CPU) and one `lsof`/`ss` pass (listening ports), detects drift and conflicts, and records metrics. Process-exit events drive crash handling and restart backoff.
5. **Routing.** After any change, the ProxyManager regenerates the whole Caddy config: one route per running project's hostname(s) to its real port, a wake route for stopped projects, the dashboard route, and the loopback-only guard. It then loads that config through the admin API.
6. **Idle and wake.** Core tails Caddy's access log to record activity per project. Idle policies notify about or stop projects that have been inactive for a while. A request to a stopped project hits core's `/wake/<id>`, which starts the project (subject to `Sec-Fetch-*` rules) and serves a "Starting…" page that reloads once the server is ready.
7. **Clients.** Every client sends `Authorization: Bearer <token>`. The MCP server adds `X-Groundcontrol-Source: mcp`, which the API uses to refuse configuration changes and protected stops. Every action is written to the event log with its source.

See [SECURITY.md](../SECURITY.md) for the full threat model.

## State locations

| Path | What |
|---|---|
| `~/.config/groundcontrol/config.yaml` | your settings and per-project overrides (watched, hot-reloaded) |
| `~/.config/groundcontrol/state.db` | SQLite (better-sqlite3): projects, ports, runs, metrics, activity, events, kv |
| `~/.config/groundcontrol/token` | API token (mode 600) |
| `~/.config/groundcontrol/caddy/` | Caddy storage, including the local CA |
| `~/.config/groundcontrol/caddy.json` | last Caddy config core generated |
| `~/.local/state/groundcontrol/logs/core.log` | core's own log (pino JSON); `core.out.log` holds its stdout/stderr |
| `~/.local/state/groundcontrol/supervisor/procs.json` | supervised process table (mode 600: it includes each process's environment); Caddy's logs are in `supervisor/logs/` |
| `~/.local/state/groundcontrol/core.pid` | pid of the running core |
| `~/.local/state/groundcontrol/projects/<id>/` | dev server logs |
| `~/.local/state/groundcontrol/access.log` | Caddy access log (input for idle detection) |

These locations honour `XDG_CONFIG_HOME` / `XDG_STATE_HOME`. `GROUNDCONTROL_CONFIG_DIR` and `GROUNDCONTROL_STATE_DIR` override them, which is how tests and `scripts/sandbox.sh` run fully isolated instances. `GROUNDCONTROL_API_PORT` and `GROUNDCONTROL_CADDY_ADMIN` move the ports, so several instances can run side by side.

## Packages

| Package | Role | Depends on |
|---|---|---|
| `@groundcontrol/shared` | Zod schemas, API types, `GroundControlClient` | zod |
| `@groundcontrol/core` | daemon + `light` entry (paths/token/client helpers for CLI and MCP without loading the daemon) | shared |
| `@groundcontrol/cli` | `groundcontrol` command | core (light), shared |
| `@groundcontrol/mcp` | `groundcontrol-mcp` stdio MCP server | core (light), shared, MCP SDK |
| `@groundcontrol/web` | React dashboard, built to static files that core serves | shared |
| `@groundcontrol/tray` | Tauri v2 menu-bar app (Rust) | talks to core over HTTP only |
| `groundcontrol` | the published npm package: cli, core and mcp bundled into one `dist/` (plus the dashboard in `dist/web`); see [releasing.md](releasing.md) | better-sqlite3 (everything else is bundled) |

## Known limitations

- Activity (for idle detection) is tracked only through `*.localhost` URLs. Visiting a dev server on `localhost:<port>` directly doesn't count.
- Linux support (`ss`, `/proc`, setcap advice) is implemented, but only the parsers have tests. The systemd user unit hasn't been tested on a real Linux login.
- Start-at-login and restart-after-crash under launchd haven't been verified in a real login session. `gctl core start` doesn't rely on them; it kickstarts the service explicitly.
- HTTPS needs `gctl trust` (sudo) once; until then browsers warn. Set `https: false` for plain HTTP.
- If another program owns ports 80/443 (OrbStack, for example), Caddy falls back to 8080/8443 and every URL includes the port. `gctl doctor` reports this.
- Core stays under ~1% CPU when idle, but uses a few percent while a project prints thousands of log lines a second, because it tails the log files itself.
- The tray's global shortcut opens the dashboard (which has the ⌘K palette) rather than a separate palette window.
