/**
 * In-memory fake of the core API for `?mock=1`. Implements the same surface the UI
 * uses from GroundControlClient, plus a fake WebSocket that streams status, metrics and logs.
 */
import { ApiError } from "@groundcontrol/shared/client";
import type {
  EventRecord,
  HealthInfo,
  LogLine,
  MetricPoint,
  PortListener,
  ProfileView,
  ProjectDetail,
  ProjectPatchInput,
  ProjectView,
  StartResult,
  Totals,
  WsServerMessage,
} from "@groundcontrol/shared";
import type { Api, SocketLike } from "../lib/api";

const MB = 1024 * 1024;
const HOUR = 3600_000;
const now = () => Date.now();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const rand = (a: number, b: number) => a + Math.random() * (b - a);
const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(Math.random() * xs.length)]!;

type Seed = Partial<ProjectView> & Pick<ProjectView, "id">;

function mk(s: Seed): ProjectView {
  const id = s.id;
  const port = s.assignedPort ?? null;
  const running = s.status === "running" || s.status === "unhealthy";
  const base: ProjectView = {
    id,
    name: id,
    packageName: id,
    path: `/Users/dev/projects/${id}`,
    parentId: null,
    framework: "vite",
    packageManager: "pnpm",
    scripts: { dev: "vite", build: "vite build", preview: "vite preview" },
    registryStatus: "enabled",
    runnable: true,
    status: "stopped",
    script: "dev",
    command: null,
    customCommand: false,
    detectedFrom: null,
    assignedPort: port,
    ports: running && port ? [port] : [],
    primaryPort: running ? port : null,
    portDrift: false,
    url: `https://${id}.localhost:8443`,
    directUrl: port ? `http://127.0.0.1:${port}` : null,
    hostnames: [`${id}.localhost`],
    folder: null,
    worktreeOf: null,
    pinned: false,
    notes: null,
    groups: [],
    aliases: [],
    autostart: false,
    idlePolicy: "notify",
    preserveHost: true,
    portFlag: true,
    readyPattern: null,
    healthPath: null,
    dependsOn: [],
    agentProtected: false,
    hidden: false,
    env: {},
    memoryRestartMB: null,
    pinnedPort: null,
    pid: running ? 40000 + Math.floor(Math.random() * 20000) : null,
    startedAt: running ? now() - rand(0.3, 30) * HOUR : null,
    readyAt: null,
    restarts: 0,
    nodeVersion: "22.12.0",
    needsInstall: false,
    missingNode: null,
    cpu: running ? rand(0.2, 4) : null,
    mem: running ? rand(150, 500) * MB : null,
    memWarning: false,
    lastActiveAt: running ? now() - rand(1, 90) * 60_000 : null,
    tabConnected: false,
    idle: false,
    error: null,
    conflict: null,
    hostBlocked: false,
    warnings: [],
    restartPending: false,
    installing: false,
    stoppedByUser: false,
    httpStatus: running ? 200 : null,
    problem: null,
  };
  const p = { ...base, ...s };
  if (p.command === null && p.script) p.command = `${p.packageManager} run ${p.script} --port ${p.assignedPort} --strictPort`;
  if (p.readyAt === null && p.startedAt) p.readyAt = p.startedAt + 2500;
  return withProblem(p);
}

/** Mirrors core: a short chip label derived from the state. */
function withProblem(p: ProjectView): ProjectView {
  let problem: string | null = null;
  if (p.conflict && p.status !== "running") problem = "port busy";
  else if (p.status === "crashed") problem = p.restarts ? `crashed ×${p.restarts}` : "crashed";
  else if (p.status === "unhealthy") problem = p.httpStatus && p.httpStatus >= 400 ? `HTTP ${p.httpStatus}` : "unhealthy";
  else if ((p.status === "starting" || p.status === "running") && p.httpStatus && p.httpStatus >= 500) problem = `HTTP ${p.httpStatus}`;
  return { ...p, problem };
}

function seedProjects(): ProjectView[] {
  const nextScripts = { dev: "next dev", build: "next build", start: "next start", lint: "next lint" };
  return [
    mk({ id: "blog", framework: "astro", status: "running", assignedPort: 4101, groups: ["personal"], scripts: { dev: "astro dev", build: "astro build" }, tabConnected: true, autostart: true, mem: 212 * MB }),
    mk({ id: "dashboard", folder: "Work", framework: "next", scripts: nextScripts, status: "running", assignedPort: 4102, groups: ["work"], idle: true, mem: 640 * MB, startedAt: now() - 80 * HOUR, lastActiveAt: now() - 74 * HOUR }),
    mk({ id: "api", folder: "Work", pinned: true, notes: "Needs Postgres running (brew services start postgresql).", framework: "express", scripts: { dev: "tsx watch src/index.ts", start: "node dist/index.js" }, status: "running", assignedPort: 4103, groups: ["work"], agentProtected: true, healthPath: "/healthz", restartPending: true, env: { DATABASE_URL: "postgres://localhost:5432/api", LOG_LEVEL: "debug" } }),
    mk({
      id: "storefront",
      status: "running",
      pid: 51740,
      assignedPort: 4104,
      ports: [5174, 24678],
      primaryPort: 5174,
      portDrift: true,
      groups: ["client-x"],
      directUrl: "http://127.0.0.1:5174",
      warnings: ["Listening on :5174 instead of its assigned :4104. This server ignores --port and PORT; pin :5174 or set the port in its own config."],
    }),
    mk({
      id: "shop",
      framework: "vite",
      status: "crashed",
      assignedPort: 5174,
      groups: ["client-x"],
      restarts: 1,
      error: "listen EADDRINUSE: address already in use 127.0.0.1:5174",
      conflict: { port: 5174, pid: 51740, command: "node", cwd: "/Users/dev/projects/storefront" },
    }),
    mk({
      id: "analytics",
      framework: "next",
      scripts: nextScripts,
      status: "starting",
      assignedPort: 4115,
      groups: ["work"],
      startedAt: now() - 95_000,
      httpStatus: 500,
      error: "GET / returned 500 Internal Server Error (still waiting for a healthy answer)",
    }),
    mk({ id: "docs", status: "stopped", assignedPort: 4105, groups: ["personal"], lastActiveAt: now() - 6 * 24 * HOUR }),
    mk({ id: "admin", framework: "next", scripts: nextScripts, status: "crashed", assignedPort: 4106, groups: ["work"], restarts: 4, error: "Exited with code 1: Error: Cannot find module '@acme/ui'", dependsOn: ["api"] }),
    mk({ id: "acme", name: "acme", framework: "unknown", runnable: false, scripts: { build: "turbo build", lint: "turbo lint" }, script: null, assignedPort: null, url: null, command: null, hostnames: [] }),
    mk({ id: "acme-web", name: "acme-web", parentId: "acme", path: "/Users/dev/projects/acme/apps/web", status: "running", assignedPort: 4107, groups: ["client-x"], mem: 1780 * MB, memWarning: true, cpu: 14.2, tabConnected: true }),
    mk({ id: "acme-api", name: "acme-api", parentId: "acme", path: "/Users/dev/projects/acme/apps/api", framework: "express", scripts: { dev: "node --watch server.js" }, status: "unhealthy", assignedPort: 4108, groups: ["client-x"], healthPath: "/health", httpStatus: 503, error: "Health check /health returned 503" }),
    mk({ id: "old-blog", framework: "vite", status: "stopped", assignedPort: 4109, groups: ["personal"], lastActiveAt: now() - 40 * 24 * HOUR }),
    mk({ id: "portfolio", framework: "remix", status: "stopped", assignedPort: 4110, needsInstall: true, packageManager: "npm", scripts: { dev: "remix vite:dev", build: "remix vite:build" } }),
    mk({ id: "legacy-app", framework: "vite", status: "running", assignedPort: 4111, hostBlocked: true, error: 'Blocked request. This host ("legacy-app.localhost") is not allowed.', packageManager: "yarn", warnings: ['The dev server rejected Host "legacy-app.localhost". Turn off preserveHost so the proxy sends Host: 127.0.0.1:4111.', "Node 18.19.0 is end-of-life; .nvmrc asks for 18."] }),
    mk({ id: "playground", framework: "sveltekit", status: "stopped", assignedPort: 4112, scripts: { dev: "vite dev", build: "vite build" }, packageManager: "bun", idlePolicy: "stop" }),
    mk({ id: "notes", framework: "nuxt", registryStatus: "missing", status: "stopped", assignedPort: 4113, path: "/Users/dev/projects/archive-old/notes" }),
    mk({ id: "new-app", framework: "next", scripts: nextScripts, registryStatus: "discovered", assignedPort: null, url: null }),
    mk({ id: "three-sandbox", framework: "vite", registryStatus: "discovered", assignedPort: null, url: null, packageManager: "npm" }),
    mk({ id: "rn-web", framework: "react-router", registryStatus: "discovered", assignedPort: null, url: null, scripts: { dev: "react-router dev", typecheck: "tsc" } }),
    mk({ id: "labs", framework: "unknown", runnable: false, registryStatus: "discovered", scripts: { build: "turbo build" }, script: null, assignedPort: null, url: null, command: null, hostnames: [], path: "/Users/dev/projects/labs" }),
    mk({ id: "labs-web", parentId: "labs", framework: "next", scripts: nextScripts, registryStatus: "discovered", assignedPort: null, url: null, path: "/Users/dev/projects/labs/apps/web", groups: ["labs"] }),
    mk({ id: "labs-docs", parentId: "labs", framework: "astro", scripts: { dev: "astro dev --open" }, registryStatus: "discovered", assignedPort: null, url: null, path: "/Users/dev/projects/labs/apps/docs", groups: ["labs"] }),
    mk({ id: "scratch", registryStatus: "hidden", hidden: true }),
    mk({ id: "tmp-repro", registryStatus: "hidden", hidden: true, framework: "next", path: "/Users/dev/Downloads/tmp-repro" }),
  ];
}

const VITE_LINES = [
  "\x1b[2m%TIME%\x1b[22m \x1b[36m[vite]\x1b[39m \x1b[32mhmr update \x1b[39m\x1b[2m/src/App.tsx\x1b[22m",
  "\x1b[2m%TIME%\x1b[22m \x1b[36m[vite]\x1b[39m \x1b[32mpage reload \x1b[39m\x1b[2msrc/main.ts\x1b[22m",
  "\x1b[2m%TIME%\x1b[22m \x1b[36m[vite]\x1b[39m \x1b[32mhmr update \x1b[39m\x1b[2m/src/components/Header.tsx, /src/index.css\x1b[22m",
];
const NEXT_LINES = [
  " \x1b[32m✓\x1b[39m Compiled /page in 412ms (1203 modules)",
  " GET / \x1b[32m200\x1b[39m in 38ms",
  " GET /api/user \x1b[32m200\x1b[39m in 12ms",
  " \x1b[33m○\x1b[39m Compiling /settings ...",
];
const EXPRESS_LINES = [
  "\x1b[90m[%TIME%]\x1b[39m \x1b[32mINFO\x1b[39m: GET /users \x1b[32m200\x1b[39m 4ms",
  "\x1b[90m[%TIME%]\x1b[39m \x1b[32mINFO\x1b[39m: POST /session \x1b[32m201\x1b[39m 22ms",
  "\x1b[90m[%TIME%]\x1b[39m \x1b[36mDEBUG\x1b[39m: pool size=4 idle=3",
];
const ERR_LINES = [
  "\x1b[33mwarn\x1b[39m - Fast Refresh had to perform a full reload.",
  "\x1b[31mError:\x1b[39m ECONNREFUSED 127.0.0.1:5432",
  "\x1b[33m(!) Some chunks are larger than 500 kB after minification.\x1b[39m",
];

function logLine(p: ProjectView, ts = now()): { stream: "out" | "err"; line: string } {
  const time = new Date(ts).toLocaleTimeString(undefined, { hour12: false });
  if (Math.random() < 0.08) return { stream: "err", line: pick(ERR_LINES) };
  const set = p.framework === "next" ? NEXT_LINES : p.framework === "express" ? EXPRESS_LINES : VITE_LINES;
  return { stream: "out", line: pick(set).replace("%TIME%", time) };
}

function startupLines(p: ProjectView): string[] {
  const port = p.primaryPort ?? p.assignedPort ?? 0;
  return [
    `\x1b[2m> ${p.name}@0.1.0 ${p.script ?? "dev"}\x1b[22m`,
    `\x1b[2m> ${p.scripts[p.script ?? "dev"] ?? ""}\x1b[22m`,
    "",
    `  \x1b[32m\x1b[1mVITE\x1b[22m v8.4.4\x1b[39m  \x1b[2mready in \x1b[0m\x1b[1m312\x1b[22m\x1b[2m ms\x1b[22m`,
    "",
    `  \x1b[32m➜\x1b[39m  \x1b[1mLocal\x1b[22m:   \x1b[36mhttp://localhost:\x1b[1m${port}\x1b[22m/\x1b[39m`,
    `  \x1b[2m\x1b[32m➜\x1b[39m\x1b[22m  \x1b[2mNetwork\x1b[22m: \x1b[2muse \x1b[22m\x1b[1m--host\x1b[22m\x1b[2m to expose\x1b[22m`,
  ];
}

class MockSocket implements SocketLike {
  onopen: ((ev: Event) => void) | null = null;
  onclose: ((ev: CloseEvent) => void) | null = null;
  onerror: ((ev: Event) => void) | null = null;
  onmessage: ((ev: MessageEvent) => void) | null = null;
  topics = new Set<string>();
  closed = false;

  constructor(private readonly engine: MockClient) {
    setTimeout(() => {
      if (this.closed) return;
      engine.sockets.add(this);
      this.onopen?.(new Event("open"));
    }, 200);
  }
  send(data: string): void {
    const msg = JSON.parse(data) as { subscribe?: string[]; unsubscribe?: string[] };
    for (const t of msg.subscribe ?? []) this.topics.add(t);
    for (const t of msg.unsubscribe ?? []) this.topics.delete(t);
  }
  close(): void {
    this.closed = true;
    this.engine.sockets.delete(this);
    setTimeout(() => this.onclose?.(new CloseEvent("close")), 0);
  }
  deliver(topic: string, msg: WsServerMessage): void {
    if (!this.topics.has(topic)) return;
    this.onmessage?.(new MessageEvent("message", { data: JSON.stringify(msg) }));
  }
}

/** `?mock=fresh` or `?mock=1&empty=1`: a first run, with nothing enabled yet. */
function firstRun(): boolean {
  const q = new URLSearchParams(window.location.search);
  return q.get("mock") === "fresh" || (q.has("empty") && q.get("empty") !== "0");
}

export class MockClient implements Api {
  readonly sockets = new Set<MockSocket>();
  /** `?mock=fresh` starts like a first run: everything discovered, nothing enabled. */
  #projects = new Map<string, ProjectView>(
    (firstRun()
      ? seedProjects()
          .filter((p) => p.registryStatus !== "missing")
          .map((p) => mk({ ...p, registryStatus: p.registryStatus === "hidden" ? "hidden" : "discovered", status: "stopped", assignedPort: null, url: null, error: null, conflict: null, warnings: [], restartPending: false, idle: false, memWarning: false, hostBlocked: false, portDrift: false, ports: [], primaryPort: null, needsInstall: false }))
      : seedProjects()
    ).map((p) => [p.id, p]),
  );
  #logs = new Map<string, LogLine[]>();
  #events: EventRecord[] = [];
  #eventSeq = 1;
  #activeProfile: string | null = "work";
  #trusted = false;
  /** Simulated stray process holding old-blog's port until killed. */
  #strayAlive = true;
  #profiles: Omit<ProfileView, "members" | "active">[] = [
    { name: "work", projects: [], groups: ["work"], exclusive: false },
    { name: "client-x", projects: ["api"], groups: ["client-x"], exclusive: true },
    { name: "writing", projects: ["blog", "docs"], groups: [], exclusive: false },
  ];

  constructor() {
    const t0 = now();
    const seedEvents: [string | null, string, string, number, Record<string, unknown> | null][] = [
      ["admin", "crash", "core", 0.4, { exitCode: 1, restarts: 4, error: "Cannot find module '@acme/ui'" }],
      ["shop", "crash", "core", 0.2, { exitCode: 1, restarts: 1, error: "EADDRINUSE 127.0.0.1:5174" }],
      ["api", "stop", "ui", 0.62, { reason: "restart" }],
      ["api", "start", "ui", 0.615, null],
      ["api", "ready", "core", 0.61, { ms: 2400 }],
      ["dashboard", "notify:idle", "core", 2.9, { channel: "macos" }],
      ["api", "config-updated", "ui", 0.7, { fields: ["env", "healthPath"] }],
      ["blog", "started", "ui", 2, null],
      ["dashboard", "idle", "core", 3, { hours: 74 }],
      [null, "scan", "cli", 5, { added: 3 }],
      [null, "discovery", "core", 4.5, { added: ["labs", "labs-web", "labs-docs", "landing", "mobile-app", "desktop-shell", "pricing-calc"], missing: [], restored: [] }],
      ["storefront", "orphan_killed", "core", 8, { pid: 7712, port: 5174, command: "node" }],
      [null, "https_trust_failed", "ui", 30, { error: "User cancelled the keychain prompt" }],
      ["api", "started", "mcp", 6, null],
      ["acme-web", "mem-warning", "core", 7, { mb: 1780 }],
      ["admin", "crash", "core", 26, { exitCode: 137, signal: "SIGKILL" }],
      ["storefront", "notify:drift", "core", 29.9, { channel: "macos" }],
      ["storefront", "port-drift", "core", 30, { assigned: 4104, actual: 5174 }],
    ];
    for (const [projectId, type, source, hoursAgo, payload] of seedEvents) {
      this.#events.push({ id: this.#eventSeq++, ts: t0 - hoursAgo * HOUR, projectId, type, source, payload });
    }
    setInterval(() => this.#tickMetrics(), 2000);
    setInterval(() => this.#tickLogs(), 650);
  }

  openSocket(): SocketLike {
    return new MockSocket(this);
  }

  // ---------- engine ----------

  #broadcast(topic: string, msg: WsServerMessage): void {
    for (const s of this.sockets) s.deliver(topic, msg);
  }

  #set(id: string, patch: Partial<ProjectView>): ProjectView {
    const p = withProblem({ ...this.#need(id), ...patch });
    this.#projects.set(id, p);
    this.#broadcast("status", { type: "status", project: p });
    return p;
  }

  #need(id: string): ProjectView {
    const p = this.#projects.get(id);
    if (!p) throw new ApiError(404, `No project "${id}"`, { error: `No project "${id}"` });
    return p;
  }

  #event(projectId: string | null, type: string, payload: Record<string, unknown> | null = null): void {
    const e: EventRecord = { id: this.#eventSeq++, ts: now(), projectId, type, source: "ui", payload };
    this.#events.push(e);
    this.#broadcast("events", { type: "event", event: e });
  }

  #totals(): Totals {
    let running = 0;
    let starting = 0;
    let unhealthy = 0;
    let mem = 0;
    let cpu = 0;
    for (const p of this.#projects.values()) {
      if (p.status === "running") running++;
      else if (p.status === "starting" || p.status === "restarting") starting++;
      else if (p.status === "unhealthy") unhealthy++;
      else continue;
      mem += p.mem ?? 0;
      cpu += p.cpu ?? 0;
    }
    return { running, starting, unhealthy, mem, cpu };
  }

  #tickMetrics(): void {
    const data: { projectId: string; cpu: number; mem: number }[] = [];
    for (const p of this.#projects.values()) {
      if (p.status !== "running" && p.status !== "unhealthy") continue;
      const mem = Math.max(80 * MB, (p.mem ?? 200 * MB) * (1 + rand(-0.03, 0.035)));
      const cpu = Math.max(0.1, Math.min(95, (p.cpu ?? 1) * rand(0.7, 1.3) + (Math.random() < 0.05 ? rand(5, 20) : 0)));
      p.mem = mem;
      p.cpu = cpu;
      data.push({ projectId: p.id, cpu, mem });
    }
    this.#broadcast("metrics", { type: "metrics", data, total: this.#totals() });
  }

  #appendLogs(id: string, lines: { stream: "out" | "err"; line: string }[]): LogLine[] {
    const buf = this.#buffer(id);
    const ts = now();
    const out = lines.map((l) => ({ projectId: id, ts, ...l }));
    buf.push(...out);
    if (buf.length > 2000) buf.splice(0, buf.length - 2000);
    return out;
  }

  #tickLogs(): void {
    for (const s of this.sockets) {
      for (const topic of s.topics) {
        if (!topic.startsWith("logs:")) continue;
        const p = this.#projects.get(topic.slice(5));
        if (!p || (p.status !== "running" && p.status !== "unhealthy")) continue;
        if (Math.random() < 0.45) continue;
        const lines = this.#appendLogs(p.id, Array.from({ length: Math.random() < 0.2 ? 3 : 1 }, () => logLine(p)));
        s.deliver(topic, { type: "logs", lines });
      }
    }
  }

  #buffer(id: string): LogLine[] {
    let buf = this.#logs.get(id);
    if (!buf) {
      const p = this.#need(id);
      buf = [];
      const t0 = now() - 1000 * 4000;
      for (const l of startupLines(p)) buf.push({ projectId: id, stream: "out", line: l, ts: t0 });
      for (let i = 0; i < 400; i++) buf.push({ projectId: id, ts: t0 + i * 10_000, ...logLine(p, t0 + i * 10_000) });
      if (p.status === "crashed") {
        buf.push(
          { projectId: id, stream: "err", ts: now(), line: "\x1b[31mError: Cannot find module '@acme/ui'\x1b[39m" },
          { projectId: id, stream: "err", ts: now(), line: "\x1b[2m    at Module._resolveFilename (node:internal/modules/cjs/loader:1225:15)\x1b[22m" },
          { projectId: id, stream: "err", ts: now(), line: "\x1b[31m\x1b[1m ELIFECYCLE \x1b[22m Command failed with exit code 1.\x1b[39m" },
        );
      }
      this.#logs.set(id, buf);
    }
    return buf;
  }

  #emitLogs(id: string, lines: string[]): void {
    const out = this.#appendLogs(id, lines.map((line) => ({ stream: "out" as const, line })));
    this.#broadcast(`logs:${id}`, { type: "logs", lines: out });
  }

  // ---------- API surface ----------

  health = async (): Promise<HealthInfo> => {
    await sleep(60);
    return {
      ok: true,
      version: "0.1.0-mock",
      pid: 4242,
      uptimeSec: 3 * 86400 + 5000,
      supervisor: { ok: true },
      caddy: { ok: true, httpPort: 8190, httpsPort: 8443 },
      https: { enabled: true, trusted: this.#trusted },
      config: firstRun() ? { ok: true, errors: [] } : { ok: false, errors: [{ message: 'projects.storefront.port: port 4104 is also pinned by "docs"', line: 42 }] },
      scanRoots: firstRun()
        ? [{ path: "~/projects", exists: true }]
        : [
            { path: "~/projects", exists: true },
            { path: "~/work", exists: false },
          ],
      activeProfile: firstRun() ? null : this.#activeProfile,
      idleThresholdHours: 24,
      dashboardUrl: "https://groundcontrol.localhost",
      rssBytes: 74 * MB,
      platform: "darwin",
    };
  };

  projects = async (q: { status?: string; group?: string } = {}) => {
    await sleep(120);
    let list = [...this.#projects.values()];
    if (q.status) list = list.filter((p) => p.status === q.status);
    if (q.group) list = list.filter((p) => p.groups.includes(q.group!));
    return { projects: list.map((p) => ({ ...p })), totals: this.#totals() };
  };

  project = async (id: string): Promise<ProjectDetail> => {
    await sleep(50);
    const p = this.#need(id);
    return {
      ...p,
      overrides: { ...(p.customCommand && p.command ? { command: p.command } : {}), ...(p.groups.length ? { groups: p.groups } : {}) },
      runs: [
        { id: 3, startedAt: now() - 2 * HOUR, stoppedAt: null, exitCode: null, stopReason: null },
        { id: 2, startedAt: now() - 30 * HOUR, stoppedAt: now() - 26 * HOUR, exitCode: 0, stopReason: "user" },
      ],
    };
  };

  findByPath = async (path: string) => {
    const p = [...this.#projects.values()].find((x) => x.path === path);
    if (!p) throw new ApiError(404, "Not found", { error: "Not found" });
    return p;
  };

  start = async (id: string, opts: { waitUntilReady?: boolean; timeoutSec?: number; port?: number } = {}): Promise<StartResult> => {
    await sleep(250);
    const p = this.#need(id);
    if (!p.runnable) throw new ApiError(400, `${p.name} is a monorepo root without a dev script`, { error: "not runnable" });
    if (p.status === "running" || p.status === "starting") return { ok: true, project: p };
    const port = opts.port ?? p.assignedPort ?? 4199;
    if (id === "old-blog" && this.#strayAlive && port === p.assignedPort) {
      const conflict = { port, pid: 8123, command: "node", cwd: "/Users/dev/projects/archive/old-blog-v1" };
      const project = this.#set(id, { error: `Port ${port} is in use by node (PID 8123)`, conflict });
      throw new ApiError(409, `Port ${port} is in use by node (PID 8123)`, { ok: false, project, error: project.error ?? undefined, conflict } satisfies StartResult);
    }
    if (p.conflict && port === p.assignedPort) {
      const holder = [...this.#projects.values()].find((o) => o.id !== id && o.ports.includes(port));
      if (holder) {
        const conflict = { port, pid: holder.pid ?? 0, command: "node", cwd: holder.path };
        const project = this.#set(id, { error: `Port ${port} is in use by ${holder.name}`, conflict });
        throw new ApiError(409, `Port ${port} is in use`, { ok: false, project, error: project.error ?? undefined, conflict } satisfies StartResult);
      }
    }
    const project = this.#set(id, { status: "starting", error: null, conflict: null, restartPending: false, stoppedByUser: false, httpStatus: null, pid: 50000 + Math.floor(Math.random() * 9999), startedAt: now() });
    this.#event(id, "start");
    this.#emitLogs(id, [`\x1b[2m$ ${p.command ?? "npm run dev"}\x1b[22m`]);
    setTimeout(() => {
      if (this.#projects.get(id)?.status !== "starting") return;
      const drift = opts.port !== undefined && opts.port !== p.assignedPort;
      const cur = this.#set(id, {
        status: "running",
        readyAt: now(),
        ports: [port],
        primaryPort: port,
        portDrift: drift,
        directUrl: `http://127.0.0.1:${port}`,
        mem: rand(140, 320) * MB,
        cpu: rand(5, 25),
        lastActiveAt: now(),
        idle: false,
        needsInstall: false,
        httpStatus: 200,
      });
      this.#emitLogs(id, startupLines(cur));
      this.#event(id, "ready");
    }, 1600);
    return { ok: true, project };
  };

  stop = async (id: string) => {
    this.#need(id);
    this.#set(id, { status: "stopping" });
    await sleep(700);
    const project = this.#set(id, { status: "stopped", pid: null, startedAt: null, readyAt: null, ports: [], primaryPort: null, cpu: null, mem: null, idle: false, memWarning: false, portDrift: false, error: null, conflict: null, tabConnected: false, restartPending: false, stoppedByUser: true, httpStatus: null, warnings: [] });
    this.#event(id, "stop");
    return { ok: true as const, project };
  };

  restart = async (id: string, _opts: { waitUntilReady?: boolean; timeoutSec?: number } = {}): Promise<StartResult> => {
    const p = this.#need(id);
    const project = this.#set(id, { status: "restarting", error: null, restartPending: false, httpStatus: null });
    this.#event(id, "stop", { reason: "restart" });
    setTimeout(() => {
      const cur = this.#set(id, { status: "running", startedAt: now(), readyAt: now(), ports: p.assignedPort ? [p.assignedPort] : [], primaryPort: p.assignedPort, portDrift: false, cpu: 8, mem: rand(150, 300) * MB, idle: false, httpStatus: 200, warnings: [] });
      this.#event(id, "start");
      this.#event(id, "ready");
      this.#emitLogs(id, startupLines(cur));
    }, 1400);
    return { ok: true, project };
  };

  install = async (id: string) => {
    const p = this.#need(id);
    await sleep(150);
    this.#set(id, { error: "Installing dependencies…" });
    this.#event(id, "install_started");
    this.#emitLogs(id, [`\x1b[2m$ ${p.packageManager} install\x1b[22m`, "Resolving packages…"]);
    setTimeout(() => this.#emitLogs(id, ["Fetching 1,204 packages…"]), 1200);
    setTimeout(() => {
      this.#set(id, { needsInstall: false, error: null });
      this.#emitLogs(id, ["\x1b[32mDone\x1b[39m in 3.1s"]);
      this.#event(id, "install_done", { durationMs: 3100 });
    }, 3200);
    return { ok: true as const };
  };

  update = async (id: string, patch: ProjectPatchInput): Promise<ProjectView> => {
    await sleep(200);
    const p = this.#need(id);
    const errors: { message: string; line?: number }[] = [];
    if (patch.readyPattern) {
      try {
        new RegExp(patch.readyPattern);
      } catch {
        errors.push({ message: `projects.${id}.readyPattern: is not a valid regular expression`, line: 31 });
      }
    }
    if (patch.healthPath && !patch.healthPath.startsWith("/")) errors.push({ message: `projects.${id}.healthPath: must start with "/"`, line: 32 });
    if (patch.port != null) {
      const clash = [...this.#projects.values()].find((o) => o.id !== id && o.pinnedPort === patch.port);
      if (clash) errors.push({ message: `projects.${id}.port: port ${patch.port} is also pinned by "${clash.id}"`, line: 28 });
    }
    if (errors.length) throw new ApiError(400, "Invalid config", { error: "Invalid config", errors });
    const next: Partial<ProjectView> = {};
    const has = (k: keyof ProjectPatchInput) => Object.prototype.hasOwnProperty.call(patch, k);
    if (has("script")) next.script = patch.script ?? "dev";
    if (has("command")) {
      next.customCommand = patch.command != null;
      next.command = patch.command ?? `${p.packageManager} run ${next.script ?? p.script}`;
    }
    if (has("port")) {
      next.pinnedPort = patch.port ?? null;
      if (patch.port != null) next.assignedPort = patch.port;
    }
    if (has("groups")) next.groups = patch.groups ?? [];
    if (has("folder")) next.folder = patch.folder ?? null;
    if (has("pinned")) next.pinned = patch.pinned ?? false;
    if (has("notes")) next.notes = patch.notes ?? null;
    if (has("aliases")) {
      next.aliases = patch.aliases ?? [];
      next.hostnames = [`${id}.localhost`, ...next.aliases.map((a) => `${a}.localhost`)];
    }
    if (has("env")) next.env = patch.env ?? {};
    if (has("dependsOn")) next.dependsOn = patch.dependsOn ?? [];
    if (has("idlePolicy")) next.idlePolicy = patch.idlePolicy ?? "notify";
    if (has("autostart")) next.autostart = patch.autostart ?? false;
    if (has("preserveHost")) {
      next.preserveHost = patch.preserveHost ?? true;
      if (next.preserveHost === false) {
        next.hostBlocked = false;
        if (p.hostBlocked) next.error = null;
      }
    }
    if (has("portFlag")) next.portFlag = patch.portFlag ?? true;
    if (has("readyPattern")) next.readyPattern = patch.readyPattern ?? null;
    if (has("healthPath")) next.healthPath = patch.healthPath ?? null;
    if (has("agentProtected")) next.agentProtected = patch.agentProtected ?? false;
    if (has("memoryRestartMB")) next.memoryRestartMB = patch.memoryRestartMB ?? null;
    if (has("hidden")) {
      next.hidden = patch.hidden ?? false;
      next.registryStatus = next.hidden ? "hidden" : "enabled";
    }
    const live = p.status === "running" || p.status === "unhealthy" || p.status === "starting";
    const needsRestart = ["script", "command", "port", "env", "portFlag", "readyPattern"].some((k) => has(k as keyof ProjectPatchInput));
    if (live && needsRestart) next.restartPending = true;
    if (has("port") && patch.port != null && p.primaryPort === patch.port) {
      next.portDrift = false;
      next.warnings = p.warnings.filter((w) => !/instead of its assigned/.test(w));
    }
    this.#event(id, "config-updated", { fields: Object.keys(patch) });
    return this.#set(id, next);
  };

  enable = async (id: string) => {
    await sleep(150);
    const used = new Set([...this.#projects.values()].map((p) => p.assignedPort));
    let port = 4114;
    while (used.has(port)) port++;
    this.#event(id, "enabled");
    return this.#set(id, { registryStatus: "enabled", hidden: false, assignedPort: port, url: `https://${id}.localhost:8443`, directUrl: `http://127.0.0.1:${port}` });
  };

  hide = async (id: string) => {
    await sleep(150);
    return this.#set(id, { registryStatus: "hidden", hidden: true });
  };

  trustHttps = async () => {
    await sleep(1200); // the macOS approval dialog
    this.#trusted = true;
    return { ok: true, trusted: true as boolean | null };
  };

  rename = async (id: string, to: string): Promise<ProjectView> => {
    await sleep(150);
    const p = this.#need(id);
    if (this.#projects.has(to)) throw new ApiError(409, `a project called "${to}" already exists`, null);
    this.#projects.delete(id);
    const next = { ...p, id: to, name: to, hostnames: [`${to}.localhost`], url: p.url ? `https://${to}.localhost:8443` : null };
    this.#logs.delete(id);
    this.#projects.set(to, next);
    this.#broadcast("status", { type: "removed", projectId: id });
    return { ...next };
  };

  forget = async (id: string) => {
    await sleep(150);
    this.#need(id);
    this.#projects.delete(id);
    this.#broadcast("status", { type: "removed", projectId: id });
    return { ok: true as const };
  };

  logs = async (id: string, q: { lines?: number; stream?: "out" | "err" | "both"; sinceMs?: number } = {}) => {
    await sleep(120);
    const stream = q.stream ?? "both";
    const lines = this.#buffer(id)
      .filter((l) => stream === "both" || l.stream === stream)
      .slice(-(q.lines ?? 200))
      .map((l) => l.line);
    return { lines };
  };

  metrics = async (id: string, range: "1h" | "24h" | "7d" = "1h") => {
    await sleep(80);
    const p = this.#need(id);
    const span = range === "1h" ? HOUR : range === "24h" ? 24 * HOUR : 7 * 24 * HOUR;
    const step = range === "1h" ? 20_000 : 60_000 * (range === "24h" ? 15 : 60);
    const points: MetricPoint[] = [];
    let mem = (p.mem ?? 200 * MB) * 0.8;
    const from = Math.max(now() - span, p.startedAt ?? 0);
    for (let ts = from; ts < now() - 2000; ts += step) {
      mem = Math.max(60 * MB, mem * (1 + rand(-0.04, 0.05)));
      points.push({ ts, mem, cpu: rand(0.3, 6) });
    }
    return { points };
  };

  #killedPids = new Set<number>();

  ports = async () => {
    await sleep(150);
    const ports: PortListener[] = [];
    for (const p of this.#projects.values()) {
      for (const port of p.ports) ports.push({ port, address: "127.0.0.1", pid: p.pid ?? 0, command: "node", cwd: p.path, projectId: p.id, kind: "project" });
    }
    if (this.#strayAlive) ports.push({ port: 4109, address: "*", pid: 8123, command: "node", cwd: "/Users/dev/projects/archive/old-blog-v1", projectId: null, kind: "other" });
    ports.push(
      { port: 5432, address: "127.0.0.1", pid: 611, command: "postgres", cwd: "/opt/homebrew/var/postgresql@17", projectId: null, kind: "other" },
      { port: 6379, address: "127.0.0.1", pid: 622, command: "redis-server", cwd: null, projectId: null, kind: "other" },
      { port: 3000, address: "*", pid: 9931, command: "node", cwd: "/Users/dev/Downloads/some-demo", projectId: null, kind: "other" },
      // A second dev server started by hand inside a managed project's folder.
      { port: 5180, address: "127.0.0.1", pid: 9944, command: "node", cwd: "/Users/dev/projects/blog", projectId: null, kind: "other" },
      { port: 7777, address: "127.0.0.1", pid: 4242, command: "node", cwd: "/Users/dev/.local/share/groundcontrol", projectId: null, kind: "groundcontrol-core" },
      { port: 8443, address: "*", pid: 4301, command: "caddy", cwd: null, projectId: null, kind: "groundcontrol-proxy" },
      { port: 8190, address: "*", pid: 4301, command: "caddy", cwd: null, projectId: null, kind: "groundcontrol-proxy" },
      { port: 5000, address: "*", pid: 512, command: "ControlCenter", cwd: null, projectId: null, kind: "system" },
      { port: 7000, address: "*", pid: 512, command: "ControlCenter", cwd: null, projectId: null, kind: "system" },
      { port: 49152, address: "*", pid: 388, command: "rapportd", cwd: null, projectId: null, kind: "system" },
    );
    return { ports: ports.filter((l) => !this.#killedPids.has(l.pid)).sort((a, b) => a.port - b.port) };
  };

  killPort = async (port: number, confirmPid: number) => {
    await sleep(300);
    this.#killedPids.add(confirmPid);
    if (port === 4109 && confirmPid === 8123) {
      this.#strayAlive = false;
      this.#set("old-blog", { error: null, conflict: null });
    }
    this.#event(null, "port-killed", { port, pid: confirmPid });
    return { ok: true as const };
  };

  #profileViews(): ProfileView[] {
    return this.#profiles.map((pr) => ({
      ...pr,
      members: [...this.#projects.values()]
        .filter((p) => p.registryStatus === "enabled" && p.runnable && (pr.projects.includes(p.id) || p.groups.some((g) => pr.groups.includes(g))))
        .map((p) => p.id),
      active: pr.name === this.#activeProfile,
    }));
  }

  profiles = async () => {
    await sleep(80);
    return { profiles: this.#profileViews(), active: this.#activeProfile };
  };

  activateProfile = async (name: string) => {
    await sleep(300);
    const pr = this.#profileViews().find((p) => p.name === name);
    if (!pr) throw new ApiError(404, `No profile "${name}"`, { error: "not found" });
    const started: string[] = [];
    const stopped: string[] = [];
    const previouslyRunning = [...this.#projects.values()].filter((p) => p.status === "running" || p.status === "unhealthy" || p.status === "starting").map((p) => p.id);
    for (const id of pr.members) {
      const p = this.#projects.get(id)!;
      if (p.status === "stopped" || p.status === "crashed") {
        started.push(id);
        void this.start(id).catch(() => undefined);
      }
    }
    if (pr.exclusive) {
      for (const p of this.#projects.values()) {
        if (!pr.members.includes(p.id) && (p.status === "running" || p.status === "unhealthy")) {
          stopped.push(p.id);
          void this.stop(p.id);
        }
      }
    }
    this.#activeProfile = name;
    this.#broadcast("profile", { type: "profile", active: name });
    return { ok: true as const, started, stopped, previouslyRunning };
  };

  previewProfile = async (name: string) => {
    await sleep(80);
    const pr = this.#profileViews().find((p) => p.name === name);
    if (!pr) throw new ApiError(404, `No profile "${name}"`, { error: "not found" });
    const start = pr.members.filter((id) => {
      const s = this.#projects.get(id)?.status;
      return s === "stopped" || s === "crashed";
    });
    const stop = pr.exclusive
      ? [...this.#projects.values()].filter((p) => !pr.members.includes(p.id) && (p.status === "running" || p.status === "unhealthy" || p.status === "starting")).map((p) => p.id)
      : [];
    return { start, stop };
  };

  suggestPort = async (near?: number) => {
    await sleep(60);
    const used = new Set<number>();
    for (const p of this.#projects.values()) {
      if (p.assignedPort) used.add(p.assignedPort);
      p.ports.forEach((x) => used.add(x));
    }
    for (const x of [4109, 5432, 6379, 3000, 7777, 8443, 8190, 5000, 7000]) used.add(x);
    let port = (near ?? 4100) + 1;
    while (used.has(port)) port++;
    return { port };
  };

  check = async (id: string, _q: { path?: string; sinceMs?: number } = {}) => {
    await sleep(300);
    const p = this.#need(id);
    const up = p.status === "running" || p.status === "unhealthy" || p.status === "starting";
    const recentErrors = this.#buffer(id)
      .filter((l) => l.stream === "err")
      .slice(-5)
      .map((l) => l.line.replace(/\x1b\[[0-9;]*m/g, ""));
    return {
      id,
      healthy: p.status === "running" && !p.problem,
      status: p.status,
      url: p.url,
      http: up ? { status: p.httpStatus, ok: (p.httpStatus ?? 0) < 400 && p.httpStatus != null, via: p.healthPath ?? "/" } : null,
      warnings: p.warnings,
      error: p.error,
      recentErrors,
      restarts: p.restarts,
    };
  };

  logEntries = async (id: string, q: { lines?: number; stream?: "out" | "err" | "both"; sinceMs?: number; grep?: string; errors?: boolean } = {}) => {
    await sleep(120);
    const stream = q.errors ? "err" : (q.stream ?? "both");
    const since = q.sinceMs ? now() - q.sinceMs : 0;
    const re = q.grep ? new RegExp(q.grep, "i") : null;
    const entries = this.#buffer(id)
      .filter((l) => (stream === "both" || l.stream === stream) && l.ts >= since && (!re || re.test(l.line)))
      .slice(-(q.lines ?? 200))
      .map(({ ts, stream: st, line }) => ({ ts, stream: st, line }));
    return { entries };
  };

  add = async (path: string, id?: string) => {
    await sleep(200);
    const pid = id ?? path.split("/").filter(Boolean).pop() ?? "project";
    if (this.#projects.has(pid)) throw new ApiError(409, `a project called "${pid}" already exists`, null);
    const p = mk({ id: pid, path, registryStatus: "discovered", assignedPort: null, url: null });
    this.#projects.set(pid, p);
    this.#broadcast("status", { type: "status", project: p });
    return p;
  };

  deactivateProfile = async () => {
    this.#activeProfile = null;
    this.#broadcast("profile", { type: "profile", active: null });
    return { ok: true as const };
  };

  groupAction = async (name: string, action: "start" | "stop" | "restart") => {
    const ids = [...this.#projects.values()].filter((p) => p.groups.includes(name) && p.runnable && p.registryStatus === "enabled").map((p) => p.id);
    for (const id of ids) void this[action](id).catch(() => undefined);
    return { ok: true as const, projects: ids };
  };

  stopIdle = async () => {
    const ids = [...this.#projects.values()].filter((p) => p.idle).map((p) => p.id);
    for (const id of ids) void this.stop(id);
    return { ok: true as const, stopped: ids };
  };

  stopAll = async () => {
    const ids = [...this.#projects.values()].filter((p) => p.status !== "stopped").map((p) => p.id);
    for (const id of ids) void this.stop(id);
    return { ok: true as const, stopped: ids };
  };

  moveToFolder = async (ids: string[], folder: string | null) => {
    await sleep(150);
    return { ok: true as const, projects: ids.map((id) => this.#set(id, { folder })) };
  };
  renameFolder = async (from: string, to: string | null) => {
    await sleep(150);
    const ids = [...this.#projects.values()].filter((p) => p.folder === from).map((p) => p.id);
    return { ok: true as const, projects: ids.map((id) => this.#set(id, { folder: to })) };
  };

  scan = async () => {
    await sleep(900);
    return { added: [], missing: ["notes"] };
  };

  #roots = firstRun() ? ["~/projects"] : ["~/code"];
  #suggested = [{ path: "~/Documents/side-projects", projects: 6, examples: ["garden-planner", "recipes", "f1-hub", "portfolio"] }];
  scanRoots = async () => {
    await sleep(120);
    return { roots: this.#roots.map((path) => ({ path, exists: true })), suggestions: this.#suggested.filter((s) => !this.#roots.includes(s.path)) };
  };
  addScanRoot = async (dir: string) => {
    await sleep(600);
    if (this.#roots.includes(dir)) throw new ApiError(409, `${dir} is already a scan folder`, null);
    this.#roots = [...this.#roots, dir];
    return { ok: true as const, pending: false, roots: this.#roots, found: this.#suggested.some((s) => s.path === dir) ? ["garden-planner", "recipes"] : [] };
  };
  removeScanRoot = async (dir: string) => {
    await sleep(300);
    this.#roots = this.#roots.filter((r) => r !== dir);
    return { ok: true as const, roots: this.#roots, found: [], missing: [] };
  };

  events = async (q: { since?: number; projectId?: string; limit?: number } = {}) => {
    await sleep(80);
    let ev = [...this.#events];
    if (q.since) ev = ev.filter((e) => e.ts > q.since!);
    if (q.projectId) ev = ev.filter((e) => e.projectId === q.projectId);
    return { events: ev.sort((a, b) => b.ts - a.ts).slice(0, q.limit ?? 200) };
  };

  insights = async () => {
    await sleep(200);
    const ids = ["acme-web", "dashboard", "api", "blog", "storefront", "legacy-app", "acme-api", "docs", "admin"];
    const base: Record<string, number> = { "acme-web": 900, dashboard: 600, api: 180, blog: 210, storefront: 320, "legacy-app": 260, "acme-api": 140, docs: 190, admin: 400 };
    const memByProject: { ts: number; values: Record<string, number> }[] = [];
    const t0 = now() - 24 * HOUR;
    for (let i = 0; i <= 96; i++) {
      const ts = t0 + i * 15 * 60_000;
      const hour = new Date(ts).getHours();
      const workHours = hour >= 9 && hour < 19;
      const values: Record<string, number> = {};
      for (const id of ids) {
        const on = id === "docs" ? i > 30 && i < 50 : id === "admin" ? i < 60 : id === "acme-web" ? workHours || i > 80 : true;
        if (!on) continue;
        const growth = id === "acme-web" ? 1 + i / 60 : 1;
        values[id] = base[id]! * growth * (0.9 + Math.sin(i / 5 + id.length) * 0.08 + Math.random() * 0.06) * MB;
      }
      memByProject.push({ ts, values });
    }
    const idle = [...this.#projects.values()]
      .filter((p) => p.registryStatus === "enabled" && p.runnable && (p.status === "running" || p.status === "unhealthy"))
      .map((p) => ({ projectId: p.id, lastActiveAt: p.lastActiveAt, mem: p.mem }))
      .sort((a, b) => (a.lastActiveAt ?? 0) - (b.lastActiveAt ?? 0))
      .slice(0, 6);
    const crashes = this.#events.filter((e) => e.type === "crash").sort((a, b) => b.ts - a.ts);
    return { memByProject, idle, crashes };
  };

  openInEditor = async (_id: string) => {
    await sleep(100);
    return { ok: true as const };
  };

  openTerminal = async (_id: string) => {
    await sleep(100);
    return { ok: true as const, terminal: "Terminal" };
  };

  reveal = async (_id: string) => {
    await sleep(100);
    return { ok: true as const };
  };
}
