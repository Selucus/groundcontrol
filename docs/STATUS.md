# Ground Control status

All milestones M0–M11 are implemented. This file records what works, how it was verified, and known limitations.

## Milestones

| # | Milestone | State | Verified by |
|---|---|---|---|
| M0 | Scaffold, Zod schemas, config, SQLite, logging | ✅ | `config.test.ts`, `infra.test.ts`, `shared/test` |
| M1 | Process supervisor (replaced PM2), command building, Node version wrapping, reconciliation, CLI ls/start/stop/logs | ✅ | `supervisor.test.ts`, `integration.test.ts` (real processes), sandbox runs |
| M2 | Port allocator + detector (lsof/ss), readiness, conflicts, `/ports` | ✅ | `units.test.ts` parsers, `integration.test.ts` drift/conflict |
| M3 | HTTP API + WebSocket + token/Host/Origin security | ✅ | `app.test.ts` security suite, curl smoke tests |
| M4 | Web UI | ✅ | `pnpm --filter @groundcontrol/web build`, browser checks against a live core |
| M5 | Discovery scanner, inbox, monorepos | ✅ | `app.test.ts` scanner suite |
| M6 | Caddy ProxyManager, HTTPS, groundcontrol.localhost | ✅ | Caddy config snapshot test; live Vite HMR through Caddy |
| M7 | Metrics, activity, idle policies, wake on request, Insights | ✅ | idle unit test; wake flow through Caddy |
| M8 | Groups, profiles, dependsOn, command palette | ✅ | API/CLI (`gctl up`), UI palette |
| M9 | MCP server | ✅ | JSON-RPC session: `find_project_by_path` → `restart_project` → `get_logs` |
| M10 | Tauri tray app | ✅ | `pnpm --filter @groundcontrol/tray build`, run against live core |
| M11 | `gctl setup`, `doctor`, README | ✅ | setup run on the dev machine |

## Acceptance criteria (§17)

1. **Inbox within 10s.** Scanning ~/.t3/projects takes well under a second. ✅
2. **Vite over https://<id>.localhost with HMR.** Vite starts with `--port N --strictPort`, and the HMR websocket works through Caddy (verified with a real Vite 8 app; an edit triggered an HMR message). ✅
3. **Stopping frees the port within 6s, 50 times in a row.** `GROUNDCONTROL_STOP_LOOPS=50` integration run with `child-spawner` (a detached child that ignores SIGINT) passed. ✅
4. **Reboot brings everything back.** Core is a login service (LaunchAgent / systemd user unit, no sudo). On start, the supervisor finds that the recorded dev servers and Caddy died with the reboot and restarts them; core then reconciles and starts autostart projects. Adoption and "died while core was down → restart" are covered by `supervisor.test.ts` and a sandbox run (SIGKILLed core, server killed while core was down). ⚠️ Not exercised by an actual reboot/login here (see Known limitations).
5. **Next.js RAM within 10% of `ps`.** Measured 0.1% difference over the whole tree (sampled at the same time). ✅
6. **Cross-origin mutating request rejected.** `app.test.ts`. ✅
7. **MCP: start and get a working URL in one call.** `start_project` waits for readiness and flushes the proxy config before returning. ✅
8. **Core under 100MB RSS and 1% CPU.** ~55–70MB RSS. About 0.4% CPU idle with Caddy and 2 projects running (sandbox). While one project prints 1,000 log lines/s core uses ~2.5% (it now tails the log files itself; under PM2 that work happened in PM2's daemon and core measured ~1.4%). ✅ idle / ⚠️ under heavy logging

## Deviations from the design doc

- **Process metrics** use one shared `ps -A` snapshot per tick (tree + RSS + CPU time deltas) instead of `pidtree` + `pidusage`. Those spawned two `ps` per project per sample (~2% CPU); a single snapshot keeps core under 1%.
- **No PM2** (it is AGPL-3.0 and shared the user's `~/.pm2`). Ground Control's own supervisor (`packages/core/src/supervisor.ts`) spawns dev servers and Caddy detached (own session/process group, stdout/stderr to files via fds), persists the process table in `~/.local/state/groundcontrol/supervisor/procs.json` (pid + `ps lstart` start time + spec), tails the log files, re-adopts on core start, restarts with backoff (1s ×1.5, cap 15s), group-kills on stop and rotates logs by copy-truncate at 10 MB. Core runs under launchd/systemd (or a pidfile in sandboxes). `gctl migrate-pm2` moves PM2-era installs over.
- **Kill timeout** is 3000ms (doc: 5000) so stubborn trees are SIGKILLed early enough to meet the 6s port-free criterion.
- **Every `/api` request** needs the token, not only mutating ones (stricter than §11).
- **Setting a custom `command`** through the API needs `?confirm=command`, which the UI sends after its confirmation dialog. MCP can never change config.
- **Extra schema fields:** `metrics.memoryWarnMB`, `editor`, `portFlag`, `dependsOn`, `agentProtected`, `memoryRestartMB` (all mentioned elsewhere in the doc).
- **Extra DB columns:** `projects.parent_id`, `projects.prev_status`, `events.source`, plus a `kv` table (active profile).
- **"Tab connected"** is inferred from Caddy holding an upstream connection after more than 2 minutes without requests (longer than Caddy's idle keep-alive), which in practice means an HMR websocket.
- **Moved folders** are relinked automatically when a new folder with the same package name appears and the old path is gone (the doc says "offer"). A `relinked` event is recorded.

## Independent review (fixed)

A separate review pass found 14 issues; all were fixed, with regression tests where testable:

- **Security:** Caddy now refuses non-loopback clients before any route (it still binds the wildcard address, because macOS only allows unprivileged ports <1024 there), so the dashboard/token and dev servers aren't reachable from the LAN. The Caddy admin API enforces Origin. `env` changes need the same confirmation as custom commands. `/wake` only answers Caddy's wake route. The token is no longer accepted in REST query strings and the dashboard host is kept out of the access log. The static-file path check was hardened. WebSocket input is validated. MCP can't restart `agentProtected` projects.
- **Races:** start/stop/restart are serialized per project, and a stop cancels an in-flight start, so there are no duplicate processes or orphans left behind. Crash handling claims its state synchronously (no duplicate crash events), and late supervisor events from an old process are ignored. A project stuck in "restarting" after a missed `online` event recovers on the next tick.
- **Robustness:** the monitor tick can't overlap itself, and scan watchers are serialized. Tracked PIDs carry their start time, so a reused PID is never SIGKILLed.

## Known limitations

- Activity is tracked only through `*.localhost` URLs (§9), as the UI notes.
- Linux support is implemented (`ss`, `/proc`, setcap advice) but only the parsers are tested on this machine; CI runs on ubuntu-latest.
- HTTPS needs `gctl trust` (sudo) once; until then browsers warn. Set `https: false` for plain HTTP.
- If another program owns 80/443 (e.g. OrbStack), Caddy falls back to 8080/8443 and every URL includes the port. `gctl doctor` says so.
- **launchd at login / crash relaunch not verified.** `kickstart`, `kickstart -k`, `kill SIGTERM` (a clean exit stays stopped) and `bootout` were checked with a throwaway LaunchAgent, and a setsid'd child survived all of them. In the agent shell used for development, launchd left RunAtLoad and KeepAlive relaunches pending ("pended nondemand spawn = speculative"), so start-at-login and restart-after-crash still need checking in a real login session. `gctl core start` doesn't rely on them (it kickstarts explicitly). The systemd unit is untested (no Linux machine here).
- The tray's global shortcut opens the dashboard (which has the ⌘K palette) rather than a separate palette window.
