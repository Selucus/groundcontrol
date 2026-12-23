# Changelog

All notable changes to Ground Control are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html). While Ground Control is 0.x, minor versions may contain breaking changes.

## [Unreleased]

## [0.1.3] - 2026-12-23

### Added
- If a project asks for a Node version (`.nvmrc`, `.node-version`) that nvm or fnm hasn't installed, Ground Control shows "needs Node 22" instead of retrying a start that can't work. The Install button, `gctl install` and `gctl start --install` install that version first, then any missing dependencies.
- A clear message when a project crashes because macOS couldn't run files iCloud had offloaded ("Resource deadlock avoided"). This happens to projects in ~/Documents or ~/Desktop when Optimize Mac Storage is on. Node's form of the error ("Unknown system error -11") is recognised too.

- Folders are easier to make. A **New folder** button in the toolbar (and in the command palette) asks for a name and lets you tick the projects to put in it. Projects can be dragged onto a folder, or onto any project in it; dropping on **Other projects** unfiles one, and dropping on the box that appears while dragging starts a new folder.

### Fixed
- After a Mac woke from sleep, Ground Control could decide that dev servers and Caddy left running by an earlier core had exited, and start second copies on top of them. The new dev servers crash-looped on "address already in use". The second Caddy shared the ports and served stale routes, so pages could sit on "starting" and reload forever. Ground Control now waits for the clock to settle after a wake and only treats a running process as gone when its start time keeps disagreeing.
- Ground Control kills a stray Caddy started with its config that it isn't tracking, instead of running alongside it.

## [0.1.2] - 2026-12-21

### Added
- `gctl mcp` runs the MCP server, like `groundcontrol-mcp`. It lets `npx -y @selucus/groundcontrol mcp` and the MCP Registry start the server, since `npx` runs the package's `groundcontrol` command.
- `server.json` for the official MCP Registry (`io.github.Selucus/groundcontrol`); the npm package declares the matching `mcpName`.
- [docs/agents.md](docs/agents.md): connecting Claude Code, Cursor, Codex, VS Code, Windsurf, Zed and Claude Desktop.

### Fixed
- The MCP server starts and lists its tools before `gctl setup` has run; tool calls then explain that setup is needed, instead of the server exiting at launch.
- Homebrew: the formula keeps only the better-sqlite3 prebuilt binary for your platform, so `brew audit --strict` passes.

## [0.1.1] - 2026-12-21

### Fixed
- The npm package's `THIRD_PARTY_LICENSES.md` now also covers the dashboard's libraries (React, xterm.js, zustand).
- The tray app now ships `THIRD_PARTY_LICENSES.md` (every Rust crate it's built from, with licence texts) and Ground Control's own `LICENSE`.

### Removed
- `migrate-devdock` and `migrate-pm2`, which moved installs of builds from before the first public release.

## [0.1.0] - 2026-12-20

First public release.

### Added

**Discovery**
- Scans your project folders (`settings.scanRoots`) and lists every runnable project in a **New projects** inbox, ready to enable or hide. Changes on disk are picked up automatically, and moved folders are relinked.
- Node projects: any `package.json` with a `dev`, `start:dev`, `serve` or `start` script. Monorepo packages are nested under their root, and the package manager (npm, pnpm, yarn, bun) and Node version (`.nvmrc`, `.node-version`, Volta, `engines`, run via fnm/nvm/Volta) are detected.
- Python web apps (FastAPI, Flask, Django, Streamlit and similar), found via a `Procfile`, `scripts/run*.sh`, `manage.py`, console scripts or ASGI/WSGI app objects, and run through `uv`, `poetry` or `.venv`.
- Rojo (Roblox) projects, run as `rojo serve`.
- When a frontend's dev proxy points at a local port, the backend in the same folder gets that port and starts first.
- Readable project IDs: generic package names (`web`, `api`) borrow the folder name, and you can rename any project.
- `gctl add <path>` for folders outside the scan roots, and `gctl roots` to manage (and get suggestions for) scan folders.

**Running dev servers**
- Built-in process supervisor (no PM2). Dev servers run detached, keep running if you close the terminal or restart Ground Control's core, and come back after a reboot.
- Stable ports from `4100-4999`, kept per project. Vite, Next, Astro, Nuxt, SvelteKit, Remix and React Router get the right `--port` flag. Ground Control detects the real listening ports, and shows a "drift" badge when a server ignores the flag.
- Stopping kills the whole process tree, including detached children, and checks that the port is really free.
- Readiness checks (HTTP, log pattern, health path), crash detection with restart backoff, and optional restart when memory goes over a limit.
- `https://<id>.localhost` URLs for every project through [Caddy](https://caddyserver.com), with a local CA (`gctl trust`) and HMR WebSockets proxied. Aliases add extra hostnames. Plain HTTP is available with `https: false`, and Caddy falls back to other ports if 80/443 are taken.
- **Wake on request:** visiting a stopped project's URL starts it, shows its startup logs, and reloads once it's ready. Projects you stopped on purpose stay stopped until you click **Start**.
- **Idle detection:** activity is tracked from requests through Caddy, and open HMR tabs count as activity. Per-project idle policies (`notify`, `stop`, `never`) can scale idle projects to zero.
- Project wiring: `dependsOn` starts dependencies first, every project gets `GROUNDCONTROL_URL` and `GROUNDCONTROL_<NAME>_URL`/`_PORT` for its dependencies, and `${api.url}`-style references work in `env`.
- `.env` checks: projects that have a `.env.example` (or similar) get a warning naming any keys that no `.env*` file defines. Values are never read out.
- Git worktree variants: running a project from inside a git worktree registers `<id>-<worktree>` with its own port and URL. It inherits the parent's settings and is removed when the worktree is deleted.
- `gctl install` runs the right package manager install, with streamed output.

**Organising**
- Profiles (`gctl up work`, optionally exclusive), groups, folders with Start all/Stop all, pins, and per-project notes.
- `~/.config/groundcontrol/config.yaml` reloads automatically, keeps your comments, and falls back to the last good config (showing the error and its line number) if you save an invalid file.

**Dashboard** (`https://groundcontrol.localhost`)
- Live project list with status, real ports, URLs, RAM/CPU sparklines, idle time and warnings. Columns are sortable, and views have their own URLs.
- Log drawer with search, an errors-only filter and ANSI colours. Per-project settings panel. Ports view (who's listening, free a port). Events log. Insights (memory by project, idle projects, crashes). Profiles.
- Command palette (⌘K) and keyboard shortcuts (`/`, `j`/`k`, `s`, `o`, `l`, `t`, `e`, `?`).
- **Open terminal** and **open in editor** for any project.
- Light and dark themes.

**CLI** (`groundcontrol`, short alias `gctl`)
- `ls`, `here`, `start`/`stop`/`restart` (several at once, `--wait`), `check`, `logs` (`-f`, `--errors`, `--grep`, `--until`), `open`, `url`, `info`, `term`, `cd`, `enable`/`hide`/`unhide`, `add`, `rm`, `set`, `rename`, `folder`, `install`, `scan`, `roots`, `up`/`down`, `profiles`, `ports`, `kill`, `events`.
- `setup` (first-run wizard), `doctor` (health check), `trust`, `core start|stop|restart|logs`, `dashboard`, `mcp-config`.
- `--json` output on most commands. Exit codes: 0 ok, 1 failed, 2 usage error.

**AI agents** (`groundcontrol-mcp`)
- MCP server with `find_project_by_path`, `start_project` (waits until the project answers HTTP and returns a working URL), `restart_project`, `stop_project`, `check_project`, `wait_for_log`, `get_logs`, `list_projects`, `get_project`, `get_url` and `list_ports`.
- Agents can't add, rename or reconfigure projects, and can't stop or restart projects marked `agentProtected`. Every agent action appears in the event log.

**Tray app** (macOS, Tauri v2)
- Menu-bar app showing the running count, with per-project Open/Logs/Start/Stop, profiles, "Stop all idle", native notifications, launch at login, and a ⌥⌘D shortcut to open the dashboard.

**Security**
- Core listens on `127.0.0.1` only and requires a bearer token for every API call. Foreign `Host` headers (DNS rebinding) and cross-origin mutating requests (CSRF) are rejected. Caddy refuses non-loopback clients. Custom commands and `env` changes need explicit confirmation. See [SECURITY.md](SECURITY.md).

[Unreleased]: https://github.com/Selucus/groundcontrol/compare/v0.1.3...HEAD
[0.1.3]: https://github.com/Selucus/groundcontrol/compare/v0.1.2...v0.1.3
[0.1.2]: https://github.com/Selucus/groundcontrol/compare/v0.1.1...v0.1.2
[0.1.1]: https://github.com/Selucus/groundcontrol/compare/v0.1.0...v0.1.1
[0.1.0]: https://github.com/Selucus/groundcontrol/releases/tag/v0.1.0
