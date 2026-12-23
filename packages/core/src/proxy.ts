import { execFile } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { promisify } from "node:util";
import type { Logger } from "pino";
import type { Supervisor } from "./supervisor.js";
import { commandLines, isAlive, kill, sleep } from "./proc.js";

const exec = promisify(execFile);

/** Caddy admin address; overridable so a sandbox Ground Control can run its own Caddy. */
export const CADDY_ADMIN = process.env.GROUNDCONTROL_CADDY_ADMIN ?? "localhost:2019";
export const CADDY_PROC_NAME = "groundcontrol-caddy";
/** admin.origins is set, so Caddy requires a matching Origin on every admin call. */
const ADMIN_HEADERS = { origin: `http://${CADDY_ADMIN}` };

export interface RouteSpec {
  id: string;
  hosts: string[];
  /** Upstream when the project is running. */
  upstream: { host: string; port: number } | null;
  preserveHost: boolean;
  wake: boolean;
}

export interface ProxyInput {
  tld: string;
  https: boolean;
  httpPort: number;
  httpsPort: number;
  apiPort: number;
  accessLog: string;
  dataDir: string;
  routes: RouteSpec[];
}

export const DASHBOARD_HOST = (tld: string) => `groundcontrol.${tld}`;

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

function stoppedPage(id: string, dashboard: string): string {
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${esc(id)} is stopped</title>
<style>body{font:15px/1.5 -apple-system,system-ui,sans-serif;display:grid;place-items:center;height:100vh;margin:0;background:#0d0e10;color:#e6e6e6}
main{text-align:center}a{color:#7aa2ff}code{background:#1c1d21;padding:2px 6px;border-radius:4px}</style>
<main><h1 style="font-weight:600;font-size:20px">${esc(id)} is stopped</h1>
<p>Start it from the <a href="${esc(dashboard)}">Ground Control dashboard</a> or run <code>gctl start ${esc(id)}</code>.</p></main>`;
}

function unknownPage(dashboard: string): string {
  return `<!doctype html><meta charset="utf-8"><title>No such project</title>
<style>body{font:15px/1.5 -apple-system,system-ui,sans-serif;display:grid;place-items:center;height:100vh;margin:0;background:#0d0e10;color:#e6e6e6}a{color:#7aa2ff}</style>
<main style="text-align:center"><h1 style="font-weight:600;font-size:20px">No Ground Control project at {http.request.host}</h1>
<p><a href="${esc(dashboard)}">Open the dashboard</a></p></main>`;
}

/** Build the complete Caddy JSON config from the registry. Pure; snapshot-tested. */
/**
 * Caddy force-closes WebSockets on every config reload, and Ground Control reloads
 * whenever a project starts, stops or is enabled. Without a delay the dashboard
 * drops its live connection and dev servers' HMR sockets reconnect (often
 * reloading the page) each time anything changes.
 */
const STREAM_CLOSE_DELAY = "30m";

export function buildCaddyConfig(i: ProxyInput): Record<string, unknown> {
  const scheme = i.https ? "https" : "http";
  const port = i.https ? i.httpsPort : i.httpPort;
  const defaultPort = i.https ? 443 : 80;
  const dashboardUrl = `${scheme}://${DASHBOARD_HOST(i.tld)}${port === defaultPort ? "" : `:${port}`}/`;
  const api = `127.0.0.1:${i.apiPort}`;

  const loopback = { remote_ip: { ranges: ["127.0.0.0/8", "::1/128"] } };
  const routes: Record<string, unknown>[] = [
    {
      // Defence in depth: the dashboard (which embeds the API token) only answers loopback clients.
      match: [{ host: [DASHBOARD_HOST(i.tld)], ...loopback }],
      handle: [{ handler: "reverse_proxy", upstreams: [{ dial: api }], stream_close_delay: STREAM_CLOSE_DELAY }],
      terminal: true,
    },
  ];

  for (const r of i.routes) {
    let handle: Record<string, unknown>[];
    if (r.upstream) {
      const dial = r.upstream.host.includes(":") ? `[${r.upstream.host}]:${r.upstream.port}` : `${r.upstream.host}:${r.upstream.port}`;
      const proxy: Record<string, unknown> = {
        handler: "reverse_proxy",
        upstreams: [{ dial }],
        // Dev servers stream (SSE, HMR); never buffer.
        flush_interval: -1,
        stream_close_delay: STREAM_CLOSE_DELAY,
      };
      if (!r.preserveHost) proxy.headers = { request: { set: { Host: [dial] } } };
      handle = [proxy];
    } else if (r.wake) {
      handle = [
        { handler: "rewrite", uri: `/wake/${r.id}{http.request.uri}` },
        {
          handler: "reverse_proxy",
          upstreams: [{ dial: api }],
          headers: { request: { set: { Host: [DASHBOARD_HOST(i.tld)], "X-Groundcontrol-Wake": [r.id] } } },
        },
      ];
    } else {
      handle = [
        {
          handler: "static_response",
          status_code: 503,
          headers: { "Content-Type": ["text/html; charset=utf-8"], "Cache-Control": ["no-store"] },
          body: stoppedPage(r.id, dashboardUrl),
        },
      ];
    }
    routes.push({ match: [{ host: r.hosts }], handle, terminal: true });
  }

  routes.push({
    match: [{ host: [`*.${i.tld}`] }],
    handle: [
      {
        handler: "static_response",
        status_code: 404,
        headers: { "Content-Type": ["text/html; charset=utf-8"] },
        body: unknownPage(dashboardUrl),
      },
    ],
    terminal: true,
  });

  const allHosts = [DASHBOARD_HOST(i.tld), ...i.routes.flatMap((r) => r.hosts)];
  // macOS only lets unprivileged processes bind ports <1024 on the wildcard address,
  // so listen on every interface but refuse non-loopback clients before any route.
  const bind = (p: number) => [`:${p}`];
  const guard = { match: [{ not: [loopback] }], handle: [{ handler: "static_response", abort: true }], terminal: true };
  routes.unshift(guard);
  const server: Record<string, unknown> = {
    listen: bind(port),
    routes,
    // The dashboard's WebSocket URL carries the token; keep it out of the access log.
    logs: { default_logger_name: "groundcontrol", skip_hosts: [DASHBOARD_HOST(i.tld)] },
  };
  const servers: Record<string, unknown> = { groundcontrol: server };
  if (!i.https) server.automatic_https = { disable: true };
  else {
    // Caddy's automatic redirect server would bind every interface; use our own loopback one.
    // Never mint a "*.localhost" certificate for the catch-all route: browsers reject wildcards
    // directly under a TLD, so every project gets its own name-specific certificate instead
    // (all signed by the same local CA, so trusting the CA once covers new projects too).
    server.automatic_https = { disable_redirects: true, skip_certificates: [`*.${i.tld}`] };
    const target = `https://{http.request.host}${i.httpsPort === 443 ? "" : `:${i.httpsPort}`}{http.request.uri}`;
    servers["groundcontrol-redirect"] = {
      listen: bind(i.httpPort),
      automatic_https: { disable: true },
      routes: [guard, { handle: [{ handler: "static_response", status_code: 308, headers: { Location: [target] } }] }],
    };
  }

  const apps: Record<string, unknown> = {
    http: { http_port: i.httpPort, https_port: i.httpsPort, servers },
  };
  if (i.https) {
    apps.tls = { automation: { policies: [{ subjects: allHosts, issuers: [{ module: "internal" }], on_demand: false }] } };
    // Never prompt for sudo from the daemon; `gctl trust` runs `caddy trust` interactively.
    apps.pki = { certificate_authorities: { local: { install_trust: false } } };
  }

  return {
    // enforce_origin: web pages can't drive the admin API with no-cors requests.
    // persist: false: core pushes the whole config on every start, so Caddy needs no autosave.json (in ~/Library or ~/.config).
    admin: { listen: CADDY_ADMIN, origins: [CADDY_ADMIN, CADDY_ADMIN.replace(/^localhost:/, "127.0.0.1:")], enforce_origin: true, config: { persist: false } },
    storage: { module: "file_system", root: i.dataDir },
    logging: {
      logs: {
        default: { level: "WARN", exclude: ["http.log.access.groundcontrol"] },
        access: {
          writer: { output: "file", filename: i.accessLog, roll_size_mb: 10, roll_keep: 2 },
          encoder: { format: "json" },
          include: ["http.log.access.groundcontrol"],
        },
      },
    },
    apps,
  };
}

export interface ProxyStatus {
  ok: boolean;
  error?: string;
  httpPort: number | null;
  httpsPort: number | null;
  trusted: boolean | null;
}

/** Who is listening where (lsof/ss), to say what holds a port Caddy couldn't bind. */
export type ListenerLookup = () => Promise<{ port: number; pid: number; command: string }[]>;
/** pid + command line of running processes, to find Caddies started with our config. */
export type ProcessLookup = () => Promise<{ pid: number; command: string }[]>;

/** Ports to try, in order, when the preferred one is taken (OrbStack, another proxy…). */
const HTTP_FALLBACKS = [8080, 9080, 10080];
const HTTPS_FALLBACKS = [8443, 9443, 10443];
/** While on a fallback port, how often to check whether the preferred one came free. */
const PREFERRED_RETRY_MS = 2 * 60_000;
const WATCHDOG_MS = 15_000;

const BIND_ERR_RE = /bind|address already in use|permission denied/i;

/** Can we bind this port on every interface (as Caddy does) right now? */
export function portFree(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const srv = net.createServer();
    srv.once("error", () => resolve(false));
    srv.listen({ port, host: "::", ipv6Only: false, exclusive: true }, () => srv.close(() => resolve(true)));
  });
}

/** The port a Caddy bind error names ("listen tcp :443: bind: address already in use"). */
export function portFromBindError(err: string): number | null {
  const m = /listen(?:ing)? (?:tcp|udp)\S* \[?[^\s\]]*\]?:(\d{1,5})/i.exec(err) ?? /:(\d{1,5}): bind/i.exec(err);
  return m ? Number(m[1]) : null;
}

/** Runs Caddy under the supervisor and pushes whole configs to its admin API. */
export class ProxyManager {
  #status: ProxyStatus = { ok: false, httpPort: null, httpsPort: null, trusted: null };
  #timer: NodeJS.Timeout | null = null;
  #pushing: Promise<void> | null = null;
  #dirty = false;
  /** Ports Caddy is actually listening on after the last successful push (null = none yet). */
  #active: { http: number; https: number } | null = null;
  #lastPreferredTry = 0;
  #caddyPath: string | null = null;
  #userPath = "";
  #watchdog: NodeJS.Timeout | null = null;
  #healing = false;

  constructor(
    private readonly supervisor: Supervisor,
    private readonly log: Logger,
    private readonly configFile: string,
    private readonly input: () => ProxyInput,
    private readonly listeners: ListenerLookup = async () => [],
    private readonly processes: ProcessLookup = commandLines,
  ) {}

  get status(): ProxyStatus {
    return this.#status;
  }

  get caddyPath(): string | null {
    return this.#caddyPath;
  }

  /** Effective listening ports (the preferred ones unless a fallback was needed). */
  ports(): { http: number; https: number } {
    const i = this.input();
    return this.#active ?? { http: i.httpPort, https: i.httpsPort };
  }

  #onFallback(): boolean {
    const i = this.input();
    const p = this.ports();
    return p.http !== i.httpPort || (i.https && p.https !== i.httpsPort);
  }

  /** Make sure the supervised groundcontrol-caddy process exists and answers on its admin API. */
  async ensureRunning(caddyPath: string | null, userPath: string): Promise<void> {
    this.#caddyPath = caddyPath;
    this.#userPath = userPath;
    if (!caddyPath) {
      this.#status = { ...this.#status, ok: false, error: "Caddy is not installed: run `gctl setup` (or brew install caddy)" };
      return;
    }
    fs.mkdirSync(path.dirname(this.configFile), { recursive: true });
    fs.mkdirSync(this.input().dataDir, { recursive: true });
    fs.mkdirSync(path.dirname(this.input().accessLog), { recursive: true });
    // Always boot from the admin-only config: a listener config whose ports are busy at
    // boot (after a reboot, say) would make Caddy exit before its admin API came up, and
    // then no push could ever fix it. Core pushes the full config once Caddy answers.
    this.#writeConfig(this.#bootConfig());

    await this.killStrays();
    if (await this.#adminUp()) return;
    const existing = await this.supervisor.describe(CADDY_PROC_NAME);
    if (existing?.status === "online") {
      // Possibly still booting; give it a moment before replacing it.
      for (let i = 0; i < 8 && !(await this.#adminUp()); i++) await sleep(250);
      if (await this.#adminUp()) return;
    }
    await this.supervisor.delete(CADDY_PROC_NAME);
    this.#active = null; // a fresh Caddy listens nowhere until the next push
    await this.supervisor.start({
      name: CADDY_PROC_NAME,
      cwd: path.dirname(this.configFile),
      script: caddyPath,
      args: ["run", "--config", this.configFile],
      autorestart: true,
      maxRestarts: 10,
      env: { PATH: userPath, HOME: process.env.HOME ?? "" },
    });
    for (let i = 0; i < 40 && !(await this.#adminUp()); i++) await sleep(250);
  }

  /**
   * Caddy only ever boots with the admin API, so if the supervisor restarts it (crash,
   * reboot) it comes back with no routes. Notice that and push again; also move
   * back to the preferred ports once they come free.
   */
  startWatchdog(): void {
    if (this.#watchdog) return;
    this.#watchdog = setInterval(() => void this.#heal(), WATCHDOG_MS);
    this.#watchdog.unref();
  }

  stopWatchdog(): void {
    if (this.#watchdog) clearInterval(this.#watchdog);
    this.#watchdog = null;
  }

  async #heal(): Promise<void> {
    if (this.#healing || !this.#caddyPath) return;
    this.#healing = true;
    try {
      if (await this.killStrays()) await this.push();
      const loaded = await this.#serverLoaded();
      if (loaded === null) {
        this.log.warn("Caddy admin API is not answering; restarting Caddy");
        await this.ensureRunning(this.#caddyPath, this.#userPath);
        await this.push();
      } else if (!loaded) {
        this.log.warn("Caddy is running without Ground Control's routes (restarted?); pushing the config again");
        this.#active = null; // it booted with the admin API only, so it holds no ports
        await this.push();
      } else if (this.#onFallback() && Date.now() - this.#lastPreferredTry > PREFERRED_RETRY_MS) {
        await this.push();
      }
    } catch (err) {
      this.log.warn({ err }, "Caddy watchdog failed");
    } finally {
      this.#healing = false;
    }
  }

  /**
   * Kill Caddies started with our config file that the supervisor isn't tracking (left by an
   * earlier core, or a record lost to a bad liveness check). Caddy binds with SO_REUSEPORT,
   * so a second one shares the ports and admin API and serves part of the traffic with stale
   * routes: pages stuck on "starting", or reloading forever. Returns how many were killed.
   */
  async killStrays(): Promise<number> {
    const ours = (await this.supervisor.describe(CADDY_PROC_NAME))?.pid ?? 0;
    const strays = (await this.processes()).filter(
      (p) => p.pid !== ours && p.pid !== process.pid && /(^|\/)caddy\s+run\b/.test(p.command) && p.command.includes(`--config ${this.configFile}`),
    );
    for (const p of strays) kill(p.pid, "SIGTERM");
    for (let i = 0; i < 20 && strays.some((p) => isAlive(p.pid)); i++) await sleep(100);
    for (const p of strays) if (isAlive(p.pid)) kill(p.pid, "SIGKILL");
    if (strays.length) this.log.warn({ pids: strays.map((p) => p.pid) }, "killed a stray Caddy that was sharing Ground Control's ports");
    return strays.length;
  }

  /** true: our server is loaded; false: Caddy is up without it; null: admin API is down. */
  async #serverLoaded(): Promise<boolean | null> {
    try {
      const res = await fetch(`http://${CADDY_ADMIN}/config/apps/http/servers/groundcontrol`, { headers: ADMIN_HEADERS, signal: AbortSignal.timeout(2000) });
      if (!res.ok) return res.status === 404 || res.status === 400 ? false : null;
      const body = (await res.text()).trim();
      return body !== "" && body !== "null";
    } catch {
      return null;
    }
  }

  /** A config with only the admin API, so Caddy always boots even if ports are taken. */
  #bootConfig(): Record<string, unknown> {
    const full = buildCaddyConfig(this.input());
    return { admin: full.admin, storage: full.storage };
  }

  async #adminUp(): Promise<boolean> {
    try {
      const res = await fetch(`http://${CADDY_ADMIN}/config/`, { headers: ADMIN_HEADERS, signal: AbortSignal.timeout(1000) });
      return res.ok;
    } catch {
      return false;
    }
  }

  #writeConfig(cfg: Record<string, unknown>): void {
    const tmp = `${this.configFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2));
    fs.renameSync(tmp, this.configFile);
  }

  /** Regenerate and push the config, debounced by 500ms. */
  schedule(): void {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = setTimeout(() => void this.push(), 500);
  }

  /** Push now, skipping the debounce (used before telling a caller a URL works). */
  async flush(): Promise<void> {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    await this.push();
    if (this.#pushing) await this.#pushing;
  }

  async push(): Promise<void> {
    if (this.#pushing) {
      this.#dirty = true;
      return this.#pushing;
    }
    this.#pushing = this.#push().finally(() => {
      this.#pushing = null;
      if (this.#dirty) {
        this.#dirty = false;
        void this.push();
      }
    });
    return this.#pushing;
  }

  /**
   * First usable port from `candidates`: one Caddy already holds, or one that's free.
   * Probing (instead of letting a Caddy reload fail) keeps live connections untouched.
   */
  async #pick(candidates: number[], held: Set<number>, exclude: Set<number>): Promise<number | null> {
    for (const port of candidates) {
      if (exclude.has(port)) continue;
      if (held.has(port) || (await portFree(port))) return port;
    }
    return null;
  }

  /** Ports the running Caddy listens on now (it may predate this core process). */
  async #heldPorts(): Promise<Set<number>> {
    if (this.#active) return new Set([this.#active.http, this.#active.https]);
    try {
      const res = await fetch(`http://${CADDY_ADMIN}/config/apps/http/servers`, { headers: ADMIN_HEADERS, signal: AbortSignal.timeout(2000) });
      if (!res.ok) return new Set();
      const servers = (await res.json()) as Record<string, { listen?: string[] }> | null;
      const ports = Object.values(servers ?? {}).flatMap((sv) => (sv.listen ?? []).map((l) => Number(/:(\d+)$/.exec(l)?.[1])));
      return new Set(ports.filter((n) => Number.isInteger(n) && n > 0));
    } catch {
      return new Set();
    }
  }

  async #push(): Promise<void> {
    if (!this.#caddyPath) return;
    const i = this.input();
    const httpCandidates = [...new Set([i.httpPort, ...HTTP_FALLBACKS])];
    const httpsCandidates = [...new Set([i.httpsPort, ...HTTPS_FALLBACKS])];
    const held = await this.#heldPorts();
    const exclude = new Set<number>();
    // On a fallback, only look at the preferred ports again every couple of minutes.
    const retryPreferred = !this.#onFallback() || Date.now() - this.#lastPreferredTry > PREFERRED_RETRY_MS;
    if (!retryPreferred) {
      if (this.#active!.http !== i.httpPort) exclude.add(i.httpPort);
      if (i.https && this.#active!.https !== i.httpsPort) exclude.add(i.httpsPort);
    }
    const reasons = new Map<number, string>();
    let err: string | null = null;
    let chosen: { http: number; https: number } | null = null;
    for (let attempt = 0; attempt < 8; attempt++) {
      const http = await this.#pick(httpCandidates, held, exclude);
      const https = i.https ? await this.#pick(httpsCandidates.filter((p) => p !== http), held, exclude) : i.httpsPort;
      if (http === null || https === null) {
        err = `no free port for Caddy: tried ${(http === null ? httpCandidates : httpsCandidates).join(", ")}`;
        break;
      }
      err = await this.#load(buildCaddyConfig({ ...i, httpPort: http, httpsPort: https }));
      if (!err) {
        chosen = { http, https };
        break;
      }
      if (!BIND_ERR_RE.test(err)) break;
      // Caddy names the port it couldn't bind; skip just that one and try the next.
      const bad = portFromBindError(err) ?? (i.https ? https : http);
      exclude.add(bad);
      held.delete(bad);
      reasons.set(bad, /permission denied/i.test(err) ? "permission denied" : "in use");
    }
    if (!chosen) {
      this.#status = { ...this.#status, ok: false, error: err ?? "Caddy config push failed", httpPort: null, httpsPort: null };
      this.log.error({ err }, "Caddy config push failed");
      return;
    }
    const prev = this.#active;
    this.#active = chosen;
    const moved = !prev || prev.http !== chosen.http || (i.https && prev.https !== chosen.https);
    let error: string | undefined;
    if (this.#onFallback()) {
      if (retryPreferred) this.#lastPreferredTry = Date.now();
      const skipped = [i.httpPort, ...(i.https ? [i.httpsPort] : [])].filter((p) => p !== chosen!.http && p !== chosen!.https);
      const why = await Promise.all(skipped.map((p) => this.#describeHolder(p, reasons.get(p))));
      error = `Using fallback port${i.https ? `s ${chosen.http}/${chosen.https}` : ` ${chosen.http}`}: ${why.join("; ")}`;
      if (moved) this.log.warn({ ports: chosen }, error);
    } else if (moved && prev) {
      this.log.info({ ports: chosen }, "Caddy is back on its preferred ports");
    }
    this.#status = { ...this.#status, ok: true, error, httpPort: chosen.http, httpsPort: i.https ? chosen.https : null };
  }

  /** "port 443 is held by OrbStack (PID 812)", or a plainer reason when lsof can't tell. */
  async #describeHolder(port: number, reason = "in use"): Promise<string> {
    const holder = (await this.listeners().catch(() => [])).find((l) => l.port === port);
    if (holder) return `port ${port} is held by ${holder.command || "another process"}${holder.pid ? ` (PID ${holder.pid})` : ""}`;
    return `Caddy could not bind port ${port} (${reason})`;
  }

  async #load(cfg: Record<string, unknown>): Promise<string | null> {
    try {
      const res = await fetch(`http://${CADDY_ADMIN}/load`, {
        method: "POST",
        headers: { ...ADMIN_HEADERS, "content-type": "application/json" },
        body: JSON.stringify(cfg),
        signal: AbortSignal.timeout(15_000),
      });
      if (res.ok) return null;
      const text = await res.text();
      try {
        return (JSON.parse(text) as { error?: string }).error ?? text;
      } catch {
        return text || `HTTP ${res.status}`;
      }
    } catch (e) {
      return `Caddy admin API unreachable: ${(e as Error).message}`;
    }
  }

  /** Whether Caddy's local CA is in the system trust store. */
  /** Caddy's local root CA (signs the *.localhost certificate every project uses). */
  rootCertPath(): string {
    return path.join(this.input().dataDir, "pki", "authorities", "local", "root.crt");
  }

  /**
   * Whether browsers will trust https://*.localhost. On macOS this asks the
   * keychain to evaluate Caddy's root, which covers login-keychain and system trust.
   */
  async checkTrust(): Promise<boolean | null> {
    if (!this.input().https) return (this.#status.trusted = null);
    const root = this.rootCertPath();
    if (!fs.existsSync(root)) return (this.#status.trusted = false);
    try {
      if (process.platform === "darwin") {
        // The root is trusted for SSL only, so evaluate it with the SSL policy (exit 0 = trusted).
        await exec("security", ["verify-cert", "-c", root, "-p", "ssl", "-L", "-q"], { timeout: 10_000 });
        this.#status.trusted = true;
      } else {
        const dirs = ["/usr/local/share/ca-certificates", "/etc/pki/ca-trust/source/anchors", "/etc/ca-certificates/trust-source/anchors"];
        this.#status.trusted = dirs.some((d) => {
          try {
            return fs.readdirSync(d).some((f) => /caddy|groundcontrol/i.test(f));
          } catch {
            return false;
          }
        });
      }
    } catch {
      this.#status.trusted = false;
    }
    return this.#status.trusted;
  }

  /**
   * Trust Caddy's root CA so every current and future *.localhost project loads
   * without a browser warning. macOS: adds it to the login keychain with SSL trust,
   * which shows the standard macOS approval dialog (no sudo, no terminal).
   */
  async trustRoot(): Promise<{ ok: boolean; trusted: boolean | null; error?: string; manual?: string }> {
    if (!this.input().https) return { ok: false, trusted: null, error: "HTTPS is turned off (settings.https: false)" };
    const root = this.rootCertPath();
    if (!fs.existsSync(root)) {
      return { ok: false, trusted: false, error: "Caddy hasn't created its local CA yet; open any project URL once, then try again" };
    }
    if (process.platform !== "darwin") {
      return {
        ok: false,
        trusted: await this.checkTrust(),
        error: "Trusting needs root on Linux",
        manual: "gctl trust",
      };
    }
    const keychain = path.join(process.env.HOME ?? "", "Library", "Keychains", "login.keychain-db");
    try {
      // -r trustRoot -p ssl: trusted for TLS only, in the user's own trust domain.
      await exec("security", ["add-trusted-cert", "-r", "trustRoot", "-p", "ssl", "-k", keychain, root], { timeout: 180_000 });
    } catch (err) {
      const msg = String((err as { stderr?: string }).stderr || (err as Error).message);
      const denied = /canceled|cancelled|denied|not authorized|authorization/i.test(msg);
      return {
        ok: false,
        trusted: await this.checkTrust(),
        error: denied ? "The macOS approval was cancelled" : `Couldn't add the certificate: ${msg.trim().split("\n").pop()}`,
        manual: "gctl trust",
      };
    }
    const trusted = await this.checkTrust();
    return trusted ? { ok: true, trusted } : { ok: false, trusted, error: "The certificate was added but macOS still doesn't trust it", manual: "gctl trust" };
  }

  /** Base URL for a hostname, including the port when it isn't the default. */
  urlFor(host: string): string {
    const i = this.input();
    const p = this.ports();
    if (i.https) return `https://${host}${p.https === 443 ? "" : `:${p.https}`}`;
    return `http://${host}${p.http === 80 ? "" : `:${p.http}`}`;
  }
}
