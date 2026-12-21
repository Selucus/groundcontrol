# @groundcontrol/tray

The Ground Control menu-bar app, built with Tauri v2. All the logic is in Rust
(`src-tauri/src`). It has no window. It talks to groundcontrol-core over HTTP and WebSocket using
`reqwest` and `tokio-tungstenite`.

## Build and run

```sh
pnpm --filter @groundcontrol/tray build   # → src-tauri/target/release/bundle/macos/Ground Control.app
open "packages/tray/src-tauri/target/release/bundle/macos/Ground Control.app"
pnpm --filter @groundcontrol/tray dev     # debug build, runs in the foreground
```

The scripts add `~/.cargo/bin` to `PATH` themselves. `pnpm --filter @groundcontrol/tray icons` regenerates
the tray PNGs and the app icons from `scripts/gen-icons.mjs`.

## Configuration

Each setting is checked in this order: the env var, then `~/.config/groundcontrol/tray.json`, then core's
own config. `GROUNDCONTROL_CONFIG_DIR` and `XDG_CONFIG_HOME` are respected, as they are in core.

| Setting | Env | tray.json | Default |
| --- | --- | --- | --- |
| Core URL | `GROUNDCONTROL_API_URL` | `apiUrl` | `http://127.0.0.1:<settings.apiPort from config.yaml, else 7777>` |
| Token | `GROUNDCONTROL_TOKEN` | `tokenFile` | `~/.config/groundcontrol/token` |
| Global shortcut | `GROUNDCONTROL_TRAY_SHORTCUT` | `shortcut` | `Alt+Super+D` (⌥⌘D). Opens the dashboard. Set `""` or `none` to disable it |
| Repo, for "Start Ground Control core" | `GROUNDCONTROL_REPO` | `repo` | Walks up from the executable. Falls back to `groundcontrol` on the login-shell `PATH` |
| Projects in menu | | `maxProjects` | 25 (more are behind "More…") |

Debugging:

- `GROUNDCONTROL_TRAY_DEBUG=1` logs connections, requests, WebSocket messages, notifications and every
  menu rebuild to stdout.
- `GROUNDCONTROL_TRAY_NO_AUTOSTART=1` skips turning on "Launch at login" the first time the app runs.
- `GROUNDCONTROL_TRAY_DEBUG_CLICKS="p:stop:blog,profile:side"` fires those menu ids at startup. It only
  works when debug logging is on.

## Testing without core

```sh
node packages/tray/scripts/mock-core.mjs --port 7788 --token $(printf '0%.0s' {1..64})
GROUNDCONTROL_API_URL=http://127.0.0.1:7788 GROUNDCONTROL_TOKEN=$(printf '0%.0s' {1..64}) \
  GROUNDCONTROL_TRAY_DEBUG=1 GROUNDCONTROL_TRAY_NO_AUTOSTART=1 \
  "packages/tray/src-tauri/target/release/bundle/macos/Ground Control.app/Contents/MacOS/groundcontrol-tray"
```

The mock checks the Host header and the token the same way core does. It serves sample projects
and profiles, applies the menu's actions, streams metrics, and crashes `worker` after 4s so you can
see the red icon and the notifications.

Unit tests for the menu model and config parsing: `cd packages/tray/src-tauri && cargo test`.
Run `pnpm --filter @groundcontrol/tray run third-party-licenses` once first: it generates the
gitignored `src-tauri/THIRD_PARTY_LICENSES.md` bundle resource, without which the build script fails
(`dev` and `build` generate it themselves).
