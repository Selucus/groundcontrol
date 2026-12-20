# Security policy

## Reporting a vulnerability

Please **don't open a public issue** for security problems.

Report them privately through GitHub's [private vulnerability reporting](https://docs.github.com/en/code-security/security-advisories/guidance-on-reporting-and-writing-information-about-vulnerabilities/privately-reporting-a-security-vulnerability): on this repository, open the **Security** tab and choose **Report a vulnerability**.

Include what you can of:

- the Ground Control version (`gctl --version`) and OS
- the component (core API, Caddy proxy config, dashboard, CLI, MCP server, tray app)
- steps to reproduce, or a proof of concept
- what an attacker gains, and what they need first (a web page you visit, a local process, an MCP client…)

You should get an acknowledgement within 7 days. Once a fix ships, the advisory is published with credit, unless you'd rather stay anonymous.

## Supported versions

Ground Control is pre-1.0. Only the **latest 0.x release** gets security fixes; please upgrade before reporting.

| Version | Supported |
|---|---|
| latest 0.x | ✅ |
| older 0.x | ❌ |

## Threat model

Ground Control is a single-user tool for a developer's own machine. It runs dev servers and exposes a control API, so its job is to make sure that **only you, and programs you run, can drive it**, and that nothing on the network or in a browser tab can.

### What it protects against

| Attacker | Example |
|---|---|
| Other machines on the network | someone on the same Wi-Fi reaching the API, the dashboard, or a dev server through Caddy |
| Web pages you visit | `evil.example` sending `fetch()`/form posts to `127.0.0.1:7777`, DNS rebinding, `<img>` tags pointing at project URLs |
| AI agents using the MCP server | an agent reconfiguring projects, changing what commands run, or stopping a project you marked as protected |
| Accidents | killing the wrong process, starting a project you stopped on purpose |

### What it does not protect against

- **Code already running as your user.** Any process running as you can read `~/.config/groundcontrol/token`, then do anything the API allows (start, stop, change commands). That covers an AI agent that has shell access. Ground Control adds no boundary between programs running as the same OS user; the OS doesn't either.
- **The dev servers themselves.** Ground Control runs the `dev`/`start` script from each project's `package.json` (or a detected Python/Rojo command). Enabling a project means trusting its code, just as running `npm run dev` would.
- **Other users on a shared machine**, beyond file permissions (see [Data stored](#data-stored)).

### Core API (`packages/core/src/api.ts`)

- **Loopback only.** The HTTP + WebSocket server binds `127.0.0.1` (port `settings.apiPort`, default 7777). Every request is also checked against the socket's remote address, and anything that isn't `127.0.0.1`, `::1` or `::ffff:127.0.0.1` gets a 403.
- **Bearer token on every `/api` request**, reads included. The token is 32 random bytes (64 hex characters) from `crypto.randomBytes`, compared in constant time. It's stored in `~/.config/groundcontrol/token` with mode `0600`, inside a `0700` directory (`packages/core/src/token.ts`). If the file's mode has been loosened, core tightens it again on startup. REST calls must send it as `Authorization: Bearer …`; it isn't accepted in query strings. The WebSocket (`/api/v1/ws`) takes it as a `?token=` parameter, because browsers can't set headers on WebSocket upgrades. Clients (`packages/core/src/connect.ts`, the tray's `config.rs`) read the token from that file.
- **Host allowlist (DNS rebinding).** Requests whose `Host` isn't `127.0.0.1:<port>`, `localhost:<port>`, `[::1]:<port>` or the dashboard host (`groundcontrol.localhost`, plus Caddy's HTTP/HTTPS ports) are rejected, so a rebound hostname can't reach the API.
- **Origin and `Sec-Fetch-Site` checks (CSRF).** For any method other than GET/HEAD, a request with an `Origin` outside that same set gets a 403, and so does any request with `Sec-Fetch-Site: cross-site`. The WebSocket upgrade checks Host and Origin too.
- **Commands only come from config or `package.json`.** The API has no "run this command" endpoint. Changing a project's `command` or `env` through `PATCH /api/v1/projects/:id` returns `428` unless the request carries `?confirm=command` (or `X-Groundcontrol-Confirm: command`), which the dashboard sends only after a confirmation dialog. `env` counts because variables like `NODE_OPTIONS`, `BASH_ENV` or `PATH` can change what runs.
- **Killing processes.** `POST /api/v1/ports/:port/kill` needs a `confirmPid` that's still listening on that port at the time of the call. It refuses Ground Control's own process, Ground Control's Caddy, processes belonging to a Ground Control project (stop the project instead), PID 0, and anything whose working directory is `/` (which usually means a system process). Processes Ground Control tracks for its own projects are recorded with their start time, so a reused PID is never SIGKILLed.
- **Validated input.** WebSocket messages are size-limited (64 KB) and validated. Static dashboard files are served only from inside the built web directory.

### Dashboard and token injection

The dashboard is served by core, at `http://127.0.0.1:7777` and at `https://groundcontrol.localhost` through Caddy. When it serves `index.html`, core writes the token into a `<meta name="groundcontrol-token">` tag. That happens only after the loopback and Host checks above have passed. The page is sent with `Cache-Control: no-store`, `X-Frame-Options: DENY` and `Referrer-Policy: no-referrer`, so it can't be framed by another site or leak the token in a `Referer`. Other origins can't read the page, because the API sends no CORS headers.

### Caddy reverse proxy (`packages/core/src/proxy.ts`)

[Caddy](https://caddyserver.com) serves `https://<id>.localhost` for each project and `https://groundcontrol.localhost` for the dashboard. Ground Control generates the whole Caddy config as JSON and loads it through Caddy's admin API.

- **Loopback-only guard.** On macOS, unprivileged processes can only bind ports below 1024 on the wildcard address, so Caddy listens on every interface. The first route in the server, before any other route, aborts the connection for every client outside `127.0.0.0/8` and `::1`. As a result, neither dev servers nor the dashboard are reachable from the LAN. The dashboard route also matches on loopback itself, as defence in depth. The plain-HTTP redirect server is Ground Control's own, with the same guard, instead of Caddy's automatic one.
- **Admin API.** Caddy's admin endpoint listens on `localhost:2019` (or `GROUNDCONTROL_CADDY_ADMIN`) with `enforce_origin: true` and an origin allowlist of itself. Web pages therefore can't push configs to it with `no-cors` requests. Local processes can still reach it; that's Caddy's own model.
- **Access log.** Caddy's access log (`~/.local/state/groundcontrol/access.log`) is used for idle detection. Requests to the dashboard host are skipped, so the WebSocket URL that carries the token never gets written to it.

### Local HTTPS certificate authority

With `https: true` (the default), Caddy creates its own local CA under `~/.config/groundcontrol/caddy/pki/authorities/local/` (`root.crt`, `root.key`, intermediate). It uses that CA to issue certificates for `groundcontrol.localhost` and every `*.localhost` project. Caddy writes the key files with mode `0600`.

Until you trust the CA, browsers show certificate warnings. Running `gctl trust` (or the dashboard's **Trust** button) trusts it:

- **macOS:** adds `root.crt` to your **login** keychain, trusted for SSL only (`security add-trusted-cert -r trustRoot -p ssl`). macOS shows its own approval dialog.
- **Linux:** runs `caddy trust`, which installs the root into the system trust store and needs `sudo`.

**What trusting it means:** your browsers will accept any certificate signed by that CA, for any domain, because Caddy's local CA has no name constraints. Anyone who can read `root.key` (any process running as you, or root) could mint certificates your browser trusts for any site. Treat `~/.config/groundcontrol/caddy/` as a secret. If you stop using Ground Control, untrust the CA.

**To untrust/remove it:** run `gctl untrust --delete-ca`. It removes this exact certificate (matched by its SHA-1 fingerprint) from the macOS login keychain, or runs `caddy untrust` on Linux, then deletes the CA's files. Without `--delete-ca` it only untrusts. To do it by hand:

- macOS: open **Keychain Access → login → Certificates**, then delete "Caddy Local Authority – … Root". Or run `security delete-certificate -c "Caddy Local Authority" ~/Library/Keychains/login.keychain-db`.
- Linux: `caddy untrust --cert ~/.config/groundcontrol/caddy/pki/authorities/local/root.crt`, or delete the Caddy certificate from `/usr/local/share/ca-certificates/` (Debian/Ubuntu) or `/etc/pki/ca-trust/source/anchors/` (Fedora), then run `sudo update-ca-certificates` / `sudo update-ca-trust`.
- Firefox, if you imported the certificate into it yourself: **Settings → Certificates → View Certificates → Authorities**.
- Then delete `~/.config/groundcontrol/caddy/`, so the key no longer exists.

Set `https: false` in `config.yaml` to skip the CA entirely and use plain `http://<id>.localhost`.

### Wake on request

With `wakeOnRequest: true`, Caddy sends requests for a stopped project to core's `/wake/<id>` route instead of the dev server. That route can start a project, so it's locked down:

- Only Caddy's wake route can trigger it. It must carry `X-Groundcontrol-Wake: <id>`, which Caddy sets. Direct requests to `:7777/wake/...` without that header get a 404. Disabled or unknown projects are never woken.
- Requests from subresources (`<img>`, `fetch()`, `<script>` from any page) never start anything. A wake needs `Sec-Fetch-Dest: document`, which means a top-level page load or iframe. Requests without any `Sec-Fetch-*` headers (curl, scripts, agents) may also wake a project.
- **A project you stopped on purpose stays stopped.** Visiting it shows a "stopped" page with a **Start** button. That button, and **Retry** after a crash, only work on a same-origin navigation (`Sec-Fetch-Mode: navigate` with `Sec-Fetch-Site` of `same-origin` or `none`). A link on another site can't force-start or restart anything.
- The status poll the "Starting…" page uses only acts on same-origin requests, or requests without `Sec-Fetch-Site`.

### MCP server (`packages/mcp`)

The MCP server (`groundcontrol-mcp`) is an ordinary API client. It reads the same token file and tags every request with `X-Groundcontrol-Source: mcp`. It exposes these tools: `list_projects`, `get_project`, `find_project_by_path`, `start_project`, `stop_project`, `restart_project`, `get_logs`, `wait_for_log`, `check_project`, `get_url` and `list_ports`.

The API refuses these to requests tagged `mcp`:

- adding projects, renaming them, or changing any config (`PATCH /projects/:id`, folders, scan folders)
- trusting the HTTPS CA
- opening terminal windows, the editor or Finder
- killing processes by port (`POST /ports/:port/kill`)
- removing projects (`DELETE /projects/:id`)
- stopping or restarting a project marked `agentProtected: true` (starting a stopped one is allowed)

Every MCP action is recorded in the event log with source `mcp` (`gctl events`). One side effect: `find_project_by_path` inside a git worktree of a known project registers that worktree as a variant project. It inherits the parent's settings and adds no new command.

**This is a guardrail for well-behaved agents, not a security boundary.** The source tag is set by the client. An agent that has shell access can read the token file and call the API directly, without the tag.

### Data stored

| Path | Contents | Permissions |
|---|---|---|
| `~/.config/groundcontrol/token` | API token | `0600` |
| `~/.config/groundcontrol/config.yaml` | settings, project overrides, custom commands, **`env` values you configured** | in a `0700` directory |
| `~/.config/groundcontrol/state.db` | SQLite: projects, ports, runs, metrics, activity, event log | in a `0700` directory |
| `~/.config/groundcontrol/caddy/` | Caddy data, including the local CA private key | Caddy-managed, keys `0600` |
| `~/.local/state/groundcontrol/logs/core.log` | core's own log | in a `0700` directory |
| `~/.local/state/groundcontrol/projects/<id>/` | dev server stdout/stderr | in a `0700` directory |
| `~/.local/state/groundcontrol/access.log` | Caddy access log for `*.localhost` (not the dashboard) | in a `0700` directory |

Paths follow `XDG_CONFIG_HOME` / `XDG_STATE_HOME`, or `GROUNDCONTROL_CONFIG_DIR` / `GROUNDCONTROL_STATE_DIR`. The `.env` check reads only key **names** from `.env.example`-style files and your `.env*` files. Values are never stored or shown.

### Network and telemetry

Ground Control has **no telemetry**, no analytics, no update checks and no crash reporting. Core makes network connections only to loopback addresses: dev servers, Caddy's admin API, and health checks through `*.localhost`. Commands you trigger, such as `gctl install` (your package manager) or `brew install caddy` during setup, access the network as they normally would.

### Known limitations

- Any local process running as your user can read the token file and fully control Ground Control, including running custom commands. The MCP restrictions don't change this.
- The local CA can sign certificates for any domain once trusted (see above).
- A top-level navigation from another site can wake a project that is *not* stopped on purpose, for example one stopped by an idle policy. This happens when you click a link to `https://<id>.localhost` on any web page. It only starts the project's normal command, and the other site can't read the response.
- Clients that send no `Sec-Fetch-*` headers (any local program) can wake projects through their URLs.
- The WebSocket token travels in the URL query string. It never leaves loopback, and Caddy's access log skips the dashboard host, but a local debugging proxy you run could record it.
- If ports 80/443 are taken, Caddy falls back to 8080/8443 (or higher). The loopback guard still applies.
