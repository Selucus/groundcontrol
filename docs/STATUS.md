# Devdock status

All milestones M0–M11 are implemented. This file records what works, how it was verified, and known limitations.

## Milestones

| # | Milestone | State | Verified by |
|---|---|---|---|
| M0 | Scaffold, Zod schemas, config, SQLite, logging | ✅ | `config.test.ts`, `infra.test.ts`, `shared/test` |
| M1 | PM2 bridge, command building, Node version wrapping, reconciliation, CLI ls/start/stop/logs | ✅ | `integration.test.ts` (real PM2), manual CLI runs |
| M2 | Port allocator + detector (lsof/ss), readiness, conflicts, `/ports` | ✅ | `units.test.ts` parsers, `integration.test.ts` drift/conflict |
| M3 | HTTP API + WebSocket + token/Host/Origin security | ✅ | `app.test.ts` security suite, curl smoke tests |
| M4 | Web UI | ✅ | `pnpm --filter @devdock/web build`, browser checks against a live core |
| M5 | Discovery scanner, inbox, monorepos | ✅ | `app.test.ts` scanner suite |
| M6 | Caddy ProxyManager, HTTPS, devdock.localhost | ✅ | Caddy config snapshot test; live Vite HMR through Caddy |
| M7 | Metrics, activity, idle policies, wake on request, Insights | ✅ | idle unit test; wake flow through Caddy |
| M8 | Groups, profiles, dependsOn, command palette | ✅ | API/CLI (`devdock up`), UI palette |
| M9 | MCP server | ✅ | JSON-RPC session: `find_project_by_path` → `restart_project` → `get_logs` |
| M10 | Tauri tray app | ✅ | `pnpm --filter @devdock/tray build`, run against live core |
| M11 | `devdock setup`, `doctor`, README | ✅ | setup run on the dev machine |

## Acceptance criteria (§17)

1. **Inbox within 10s.** Scanning ~/.t3/projects takes well under a second. ✅
2. **Vite over https://<id>.localhost with HMR.** Vite starts with `--port N --strictPort`, and the HMR websocket works through Caddy (verified with a real Vite 8 app; an edit triggered an HMR message). ✅
3. **Stopping frees the port within 6s, 50 times in a row.** `DEVDOCK_STOP_LOOPS=50` integration run with `child-spawner` (a detached child that ignores SIGINT) passed. ✅
4. **Reboot brings everything back.** `pm2 startup` + `pm2 save` (dumped after every start/stop) resurrects devdock-core, devdock-caddy and running dev servers; core then reconciles and starts autostart projects. Reconciliation is covered by tests. The reboot itself needs the one `sudo` command `devdock setup` prints. ⚠️ Not exercised by an actual reboot here.
5. **Next.js RAM within 10% of `ps`.** Measured 0.1% difference over the whole tree (sampled at the same time). ✅
6. **Cross-origin mutating request rejected.** `app.test.ts`. ✅
7. **MCP: start and get a working URL in one call.** `start_project` waits for readiness and flushes the proxy config before returning. ✅
8. **Core under 100MB RSS and 1% CPU.** ~55–65MB RSS. About 0.2% CPU with 7 projects running; ~1.4% while one project prints 1,000 log lines/s. ✅

## Deviations from the design doc

- **Process metrics** use one shared `ps -A` snapshot per tick (tree + RSS + CPU time deltas) instead of `pidtree` + `pidusage`. Those spawned two `ps` per project per sample (~2% CPU); a single snapshot keeps core under 1%.
- **PM2 `kill_timeout`** is 3000ms (doc: 5000) so stubborn trees are SIGKILLed early enough to meet the 6s port-free criterion.
- **Every `/api` request** needs the token, not only mutating ones (stricter than §11).
- **Setting a custom `command`** through the API needs `?confirm=command`, which the UI sends after its confirmation dialog. MCP can never change config.
- **Extra schema fields:** `metrics.memoryWarnMB`, `editor`, `portFlag`, `dependsOn`, `agentProtected`, `memoryRestartMB` (all mentioned elsewhere in the doc).
- **Extra DB columns:** `projects.parent_id`, `projects.prev_status`, `events.source`, plus a `kv` table (active profile).
- **"Tab connected"** is inferred from Caddy holding an upstream connection after more than 2 minutes without requests (longer than Caddy's idle keep-alive), which in practice means an HMR websocket.
- **Moved folders** are relinked automatically when a new folder with the same package name appears and the old path is gone (the doc says "offer"). A `relinked` event is recorded.

## Independent review (fixed)

A separate review pass found 14 issues; all were fixed, with regression tests where testable:

- **Security:** Caddy now refuses non-loopback clients before any route (it still binds the wildcard address, because macOS only allows unprivileged ports <1024 there), so the dashboard/token and dev servers aren't reachable from the LAN. The Caddy admin API enforces Origin. `env` changes need the same confirmation as custom commands. `/wake` only answers Caddy's wake route. The token is no longer accepted in REST query strings and the dashboard host is kept out of the access log. The static-file path check was hardened. WebSocket input is validated. MCP can't restart `agentProtected` projects.
- **Races:** start/stop/restart are serialized per project, and a stop cancels an in-flight start, so there are no duplicate processes or orphans left "stopped" in PM2. Crash handling claims its state synchronously (no duplicate crash events), and late PM2 events from an old process are ignored. A project stuck in "restarting" after a missed `online` event recovers on the next tick.
- **Robustness:** PM2 calls time out after 20s, the monitor tick can't overlap itself, and scan watchers are serialized. Tracked PIDs carry their start time, so a reused PID is never SIGKILLed.

## Known limitations

- Activity is tracked only through `*.localhost` URLs (§9), as the UI notes.
- Linux support is implemented (`ss`, `/proc`, setcap advice) but only the parsers are tested on this machine; CI runs on ubuntu-latest.
- HTTPS needs `devdock trust` (sudo) once; until then browsers warn. Set `https: false` for plain HTTP.
- If another program owns 80/443 (e.g. OrbStack), Caddy falls back to 8080/8443 and every URL includes the port. `devdock doctor` says so.
- The tray's global shortcut opens the dashboard (which has the ⌘K palette) rather than a separate palette window.
