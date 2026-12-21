import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { ProjectIdSchema } from "@groundcontrol/shared";
import type {
  Config,
  RunStatus,
  EventSource,
  HealthInfo,
  ProfileView,
  ProjectView,
  Totals,
  WsServerMessage,
} from "@groundcontrol/shared";
import type { Logger } from "pino";
import { renameInConfig, type ConfigStore } from "./config/store.js";
import { envName, expandEnvRefs, missingEnvKeys } from "./project/envfiles.js";
import type { Db } from "./db/index.js";
import { LogService } from "./logs.js";
import { ActivityTracker, IdleManager, MetricsSampler } from "./monitor.js";
import { expandHome, resolveCaddy, type GroundControlPaths } from "./paths.js";
import { platform, type Platform } from "./platform/index.js";
import { DASHBOARD_HOST, ProxyManager, type RouteSpec } from "./proxy.js";
import { projectNeedsInstall } from "./project/detect.js";
import { worktreeInfo, worktreeSlug } from "./project/worktree.js";
import { applyRemoveProject } from "./config/parse.js";
import { Registry, type ResolvedProject } from "./registry.js";
import { Runtime, type RunState } from "./runtime.js";
import { Scanner } from "./scanner.js";
import { Supervisor } from "./supervisor.js";
import { userShellPath } from "./env.js";
import { packageVersion } from "./version.js";

export const VERSION = packageVersion(import.meta.url);

export interface AppEvents {
  message: [WsServerMessage, string];
}

/**
 * Wires every service together and turns internal state into API views.
 * `message` events carry a WS message plus its subscription topic.
 */
export class App extends EventEmitter<AppEvents> {
  readonly plat: Platform = platform();
  readonly supervisor: Supervisor;
  readonly registry: Registry;
  readonly logs: LogService;
  readonly runtime: Runtime;
  readonly scanner: Scanner;
  readonly proxy: ProxyManager;
  readonly metrics: MetricsSampler;
  readonly activity: ActivityTracker;
  readonly idle: IdleManager;
  readonly startedAt = Date.now();
  readonly shell: string;
  #supervisorError: string | undefined;
  #statusTimers = new Map<string, NodeJS.Timeout>();
  #ready = false;
  #readyWaiters = new Set<() => void>();
  #rescanTimer: NodeJS.Timeout | null = null;

  constructor(
    readonly paths: GroundControlPaths,
    readonly config: ConfigStore,
    readonly db: Db,
    readonly token: string,
    readonly log: Logger,
  ) {
    super();
    this.shell = this.plat.defaultShell();
    this.supervisor = new Supervisor(paths.supervisorDir, {
      onWarn: (msg, err) => log.warn({ err }, msg),
    });
    this.registry = new Registry(db, config);
    this.logs = new LogService(path.join(paths.stateDir, "projects"));
    this.runtime = new Runtime(this.registry, this.supervisor, this.logs, this.plat, log.child({ c: "runtime" }), this.shell);
    this.runtime.envFor = (p, port) => this.#projectEnv(p, port);
    this.scanner = new Scanner(this.registry, log.child({ c: "scanner" }));
    this.proxy = new ProxyManager(this.supervisor, log.child({ c: "proxy" }), path.join(paths.configDir, "caddy.json"), () => {
      const s = this.config.current.settings;
      return {
        tld: s.tld,
        https: s.https,
        httpPort: s.proxyHttpPort,
        httpsPort: s.proxyHttpsPort,
        apiPort: s.apiPort,
        accessLog: paths.accessLogFile,
        dataDir: paths.caddyDataDir,
        routes: this.routes(),
      };
    }, () => this.runtime.portListeners(0));
    this.metrics = new MetricsSampler(this.registry, this.runtime, log.child({ c: "metrics" }));
    this.activity = new ActivityTracker(paths.accessLogFile, this.registry, this.runtime, this.plat, log.child({ c: "activity" }));
    this.idle = new IdleManager(this.registry, this.runtime, this.activity, log.child({ c: "idle" }));
    this.#wire();
  }

  #wire(): void {
    this.runtime.on("update", (id) => this.#statusSoon(id));
    this.runtime.on("routes", () => this.proxy.schedule());
    this.registry.on("changed", (ids) => {
      if (ids.length === 0) for (const r of this.registry.list()) this.#statusSoon(r.id);
      else for (const id of ids) this.#statusSoon(id);
      this.#refreshHosts();
      this.proxy.schedule();
    });
    this.registry.on("event", (event) => this.emit("message", { type: "event", event }, "events"));
    this.logs.on("batch", (lines) => {
      const byProject = new Map<string, typeof lines>();
      for (const l of lines) {
        let arr = byProject.get(l.projectId);
        if (!arr) byProject.set(l.projectId, (arr = []));
        arr.push(l);
      }
      for (const [id, ls] of byProject) this.emit("message", { type: "logs", lines: ls }, `logs:${id}`);
    });
    this.metrics.on("sample", (data) => {
      this.emit("message", { type: "metrics", data, total: this.totals() }, "metrics");
    });
    this.metrics.on("memWarning", (id) => {
      this.#statusSoon(id);
      this.#notify(id, "memory", `${id} is using a lot of memory`, "Above the warning threshold for 10 minutes.");
    });
    this.activity.on("activity", (id) => this.#statusSoon(id));
    this.idle.on("idle", (id) => {
      this.#statusSoon(id);
      const mem = this.metrics.latest(id)?.mem;
      this.#notify(id, "idle", `${id} is idle`, `No requests for ${this.config.current.settings.idle.thresholdHours}h${mem ? ` · ${fmtBytes(mem)}` : ""}`);
    });
    this.runtime.on("notify", (n) => this.#notify(n.projectId, n.kind, n.title, n.body));
    this.scanner.on("scanned", (r) => {
      if (r.missing.length) void this.pruneWorktrees().catch((err) => this.log.warn({ err }, "pruning worktrees failed"));
      if (r.added.length || r.missing.length) {
        this.emit("message", { type: "discovery", added: r.added, missing: r.missing }, "discovery");
      }
    });
    this.config.on("change", () => {
      this.emit("message", { type: "health", health: this.healthSync() }, "health");
      this.proxy.schedule();
    });
    this.config.on("invalid", () => this.emit("message", { type: "health", health: this.healthSync() }, "health"));
    this.supervisor.on("disconnected", () => {
      this.log.warn("process supervisor stopped");
      this.emit("message", { type: "health", health: this.healthSync() }, "health");
    });
  }

  #notify(projectId: string, kind: string, title: string, body: string): void {
    // The tray rate-limits; here we only put it on the event stream.
    this.emit("message", { type: "event", event: { id: 0, ts: Date.now(), projectId, type: `notify:${kind}`, source: "core", payload: { title, body } } }, "events");
  }

  /** Coalesce bursts of updates for one project into one status message. */
  #statusSoon(id: string): void {
    if (this.#statusTimers.has(id)) return;
    this.#statusTimers.set(
      id,
      setTimeout(() => {
        this.#statusTimers.delete(id);
        const v = this.view(id);
        if (v) this.emit("message", { type: "status", project: v }, "status");
        else this.emit("message", { type: "removed", projectId: id }, "status");
      }, 50),
    );
  }

  #refreshHosts(): void {
    const tld = this.config.current.settings.tld;
    const map = new Map<string, string>();
    for (const row of this.registry.list()) {
      const p = this.registry.resolve(row);
      for (const h of this.hostnames(p)) map.set(h, p.id);
    }
    map.set(DASHBOARD_HOST(tld), "groundcontrol");
    this.activity.setHosts(map);
  }

  /**
   * True once the runtime has re-adopted what the supervisor is running. Until then the API
   * refuses lifecycle changes: a start before reconciliation would race the adoption.
   */
  get ready(): boolean {
    return this.#ready;
  }

  markReady(): void {
    this.#ready = true;
    for (const w of this.#readyWaiters) w();
    this.#readyWaiters.clear();
  }

  /** Resolve true once ready, or false after `timeoutMs`. */
  whenReady(timeoutMs: number): Promise<boolean> {
    if (this.#ready) return Promise.resolve(true);
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(t);
        resolve(true);
      };
      const t = setTimeout(() => {
        this.#readyWaiters.delete(done);
        resolve(false);
      }, timeoutMs);
      this.#readyWaiters.add(done);
    });
  }

  async start(): Promise<void> {
    this.log.info({ version: VERSION, pid: process.pid }, "groundcontrol-core starting");
    const userPath = await userShellPath(this.shell);
    try {
      await this.runtime.init(userPath);
    } catch (err) {
      this.#supervisorError = (err as Error).message;
      this.log.error({ err }, "process supervisor unavailable");
      throw err;
    }
    this.markReady();
    await this.scanner.scan();
    this.#refreshHosts();
    await this.proxy.ensureRunning(resolveCaddy(this.paths, userPath)?.path ?? null, userPath).catch((err) => this.log.error({ err }, "caddy start failed"));
    await this.proxy.push();
    this.proxy.startWatchdog();
    await this.proxy.checkTrust();
    this.metrics.start();
    this.activity.start();
    this.idle.start();
    await this.scanner.startWatching();
    let prev = this.config.current;
    this.config.on("change", (next) => {
      const before = prev;
      prev = next;
      this.#onConfigChange(before, next);
    });
    await this.runtime.startAutostart("core");
    setInterval(() => void this.proxy.checkTrust(), 5 * 60 * 1000).unref();
  }

  /**
   * Most config writes only touch dashboard fields (folder, pinned, notes); rebuilding
   * the file watcher for those is wasted work. Only scan-related settings restart it,
   * and those plus any project path (including hand edits) trigger a rescan.
   */
  #onConfigChange(before: Config, next: Config): void {
    const a = before.settings;
    const b = next.settings;
    const watchChanged =
      JSON.stringify([a.scanRoots, a.scanDepth, a.ignore]) !== JSON.stringify([b.scanRoots, b.scanDepth, b.ignore]);
    const pathsOf = (c: Config) => JSON.stringify(Object.entries(c.projects).map(([id, o]) => [id, o.path ?? null]).filter(([, p]) => p !== null).sort());
    const pathsChanged = pathsOf(before) !== pathsOf(next);
    if (watchChanged) void this.scanner.startWatching();
    if (watchChanged || pathsChanged) {
      // Deferred: callers (rename, add) finish their own registry updates in this tick first.
      if (this.#rescanTimer) clearTimeout(this.#rescanTimer);
      this.#rescanTimer = setTimeout(() => {
        this.#rescanTimer = null;
        void this.scanner.scan();
      }, 200);
    }
  }

  async stop(): Promise<void> {
    this.proxy.stopWatchdog();
    if (this.#rescanTimer) clearTimeout(this.#rescanTimer);
    this.metrics.stop();
    this.activity.stop();
    this.idle.stop();
    await this.scanner.stopWatching();
    await this.config.close();
    await this.runtime.shutdown();
  }

  // ---- views -------------------------------------------------------------------

  hostnames(p: ResolvedProject): string[] {
    const tld = this.config.current.settings.tld;
    return [p.id, ...p.aliases].map((h) => `${h}.${tld}`);
  }

  routes(): RouteSpec[] {
    const wake = this.config.current.settings.wakeOnRequest;
    const out: RouteSpec[] = [];
    for (const row of this.registry.list()) {
      if (row.status !== "enabled") continue;
      const p = this.registry.resolve(row);
      if (!p.runnable) continue;
      const s = this.runtime.peek(p.id);
      const live = s && (s.status === "running" || s.status === "unhealthy") && s.primaryPort;
      out.push({
        id: p.id,
        hosts: this.hostnames(p),
        upstream: live ? { host: dialHost(s.primaryAddress), port: s.primaryPort! } : null,
        preserveHost: this.effectivePreserveHost(p, s),
        wake,
      });
    }
    return out;
  }

  view(id: string): ProjectView | null {
    const row = this.registry.get(id);
    if (!row) return null;
    const p = this.registry.resolve(row);
    const s = this.runtime.peek(id);
    const raw = (s?.status ?? "stopped") as string;
    const status = (raw === "crashing" ? "crashed" : raw) as RunStatus;
    const sample = s && status !== "stopped" && status !== "crashed" ? this.metrics.latest(id) : null;
    const enabled = row.status === "enabled";
    const preview = this.runtime.preview(p);
    const missingNode = row.status !== "missing" ? (this.runtime.missingNode(p)?.version ?? null) : null;
    const needsInstall = row.status !== "missing" && (missingNode !== null || projectNeedsInstall(p));
    const proxyOk = this.proxy.status.ok;
    const primary = s?.primaryPort ?? null;
    return {
      id,
      name: id,
      packageName: row.name,
      path: row.path,
      parentId: p.override.worktreeOf && this.registry.get(p.override.worktreeOf) ? p.override.worktreeOf : row.parentId,
      worktreeOf: p.override.worktreeOf ?? null,
      framework: row.framework,
      packageManager: row.packageManager,
      scripts: row.scripts,
      registryStatus: row.status,
      runnable: p.runnable,
      status,
      script: p.script,
      command: preview.command,
      customCommand: Boolean(p.override.command),
      detectedFrom: p.override.command || p.script ? null : (p.hints.source ?? null),
      assignedPort: p.port,
      ports: s?.ports ?? [],
      primaryPort: primary,
      portDrift: Boolean(primary && s?.expectedPort && primary !== s.expectedPort),
      url: enabled && p.runnable ? (proxyOk ? this.proxy.urlFor(`${id}.${this.config.current.settings.tld}`) : primary ? `http://127.0.0.1:${primary}` : null) : null,
      directUrl: primary ? `http://127.0.0.1:${primary}` : p.port ? `http://127.0.0.1:${p.port}` : null,
      hostnames: this.hostnames(p),
      folder: p.override.folder ?? null,
      pinned: p.override.pinned ?? false,
      notes: p.override.notes ?? null,
      groups: p.groups,
      aliases: p.aliases,
      autostart: p.autostart,
      idlePolicy: p.idlePolicy,
      preserveHost: p.preserveHost,
      portFlag: p.portFlag,
      readyPattern: p.override.readyPattern ?? null,
      healthPath: p.healthPath,
      dependsOn: p.dependsOn,
      agentProtected: p.agentProtected,
      hidden: p.hidden,
      env: p.env,
      memoryRestartMB: p.override.memoryRestartMB ?? null,
      pinnedPort: p.override.port ?? null,
      pid: s?.pid ?? null,
      startedAt: status === "stopped" ? null : (s?.startedAt ?? null),
      readyAt: s?.readyAt ?? null,
      restarts: s?.restarts ?? 0,
      nodeVersion: preview.nodeVersion,
      needsInstall,
      missingNode,
      cpu: sample?.cpu ?? null,
      mem: sample?.mem ?? null,
      memWarning: this.metrics.memWarning(id),
      lastActiveAt: this.activity.lastActiveAt(id),
      tabConnected: this.activity.tabConnected(id),
      idle: this.idle.isIdle(id),
      error: s?.error ?? null,
      conflict: s?.conflict ?? null,
      // Only a problem when the user forced preserveHost on; otherwise the proxy adapts.
      hostBlocked: Boolean(s?.hostBlocked && p.override.preserveHost === true),
      warnings: this.#warnings(id, p, s),
      restartPending: this.runtime.restartPending(p),
      installing: s?.installing ?? false,
      stoppedByUser: status === "stopped" && this.runtime.stoppedByUser(id),
      httpStatus: status === "stopped" || status === "crashed" ? null : (s?.lastProbeStatus ?? null),
      problem: problemLabel(p.override.preserveHost === true,status, s, row.status, p.runnable && needsInstall, missingNode),
    };
  }

  /**
   * Send the *.localhost Host header unless the server rejects it. Without an explicit
   * `preserveHost` in config, a rejection automatically switches the route to send
   * 127.0.0.1:<port> instead (what most dev-server allow-lists accept).
   */
  effectivePreserveHost(p: ResolvedProject, s: ReturnType<Runtime["peek"]>): boolean {
    if (p.override.preserveHost !== undefined) return p.override.preserveHost;
    return !s?.hostBlocked;
  }

  /** Where another project can be reached right now (for env wiring). */
  #linkTarget(id: string, portNow?: number): { url: string; port: number | null; direct: string | null } | null {
    const p = this.registry.resolved(id);
    if (!p) return null;
    const port = portNow ?? this.runtime.peek(id)?.primaryPort ?? p.port ?? null;
    const direct = port ? `http://127.0.0.1:${port}` : null;
    const url = this.proxy.status.ok ? this.proxy.urlFor(`${id}.${this.config.current.settings.tld}`) : direct;
    return url ? { url, port, direct } : null;
  }

  /**
   * The env a project starts with on top of the basics: GROUNDCONTROL_URL for itself,
   * GROUNDCONTROL_<DEP>_URL/_PORT for each dependency, then its configured env with
   * ${other.url}/${other.port}/${other.direct} (and ${self.…}) expanded.
   */
  #projectEnv(p: ResolvedProject, port: number): Record<string, string> {
    const out: Record<string, string> = {};
    const self = this.#linkTarget(p.id, port);
    if (self) {
      out.GROUNDCONTROL_URL = self.url;
      if (self.direct) out.GROUNDCONTROL_DIRECT_URL = self.direct;
    }
    for (const dep of p.dependsOn) {
      const t = this.#linkTarget(dep);
      if (!t) continue;
      out[`GROUNDCONTROL_${envName(dep)}_URL`] = t.url;
      if (t.port) out[`GROUNDCONTROL_${envName(dep)}_PORT`] = String(t.port);
    }
    return { ...out, ...expandEnvRefs(p.env, (ref) => (ref === "self" ? self : this.#linkTarget(ref))) };
  }

  #warnings(id: string, p: ResolvedProject, s: ReturnType<Runtime["peek"]>): string[] {
    const w: string[] = [];
    const missing = p.runnable ? missingEnvKeys(p.path, p.env, () => this.#statusSoon(id)) : null;
    if (missing?.length) {
      const list = missing.length > 4 ? `${missing.slice(0, 4).join(", ")} +${missing.length - 4}` : missing.join(", ");
      w.push(`.env is missing ${missing.length} key${missing.length === 1 ? "" : "s"} from its example file: ${list}`);
    }
    const tld = this.config.current.settings.tld;
    if (s?.hostBlocked && p.override.preserveHost === true) {
      w.push(`rejects the ${id}.${tld} Host header; set preserveHost: false (gctl set ${id} preserveHost=false)`);
    }
    if (s?.primaryPort && s.expectedPort && s.primaryPort !== s.expectedPort) {
      w.push(
        s.portOverride
          ? `running on one-off port ${s.primaryPort}`
          : `ignores its port flag: asked for ${s.expectedPort}, listening on ${s.primaryPort}${p.portFlag ? "" : " (portFlag is off)"}`,
      );
    }
    if (s?.status === "running" && s.lastProbeStatus !== null && s.lastProbeStatus >= 500) {
      w.push(`up, but ${p.override.healthPath ?? "/"} answers HTTP ${s.lastProbeStatus}: check the logs for the app error`);
    }
    if (this.metrics.memWarning(id)) w.push("high memory use for over 10 minutes");
    if ((s?.restarts ?? 0) > 0 && s?.status === "running") w.push(`restarted ${s.restarts}× after crashes this run`);
    return w;
  }

  views(): ProjectView[] {
    return this.registry.list().map((r) => this.view(r.id)!).filter(Boolean);
  }

  totals(): Totals {
    let running = 0;
    let starting = 0;
    let unhealthy = 0;
    let mem = 0;
    let cpu = 0;
    for (const row of this.registry.list()) {
      const s = this.runtime.peek(row.id);
      if (!s || s.status === "stopped" || s.status === "crashed") continue;
      if (s.status === "running") running++;
      else if (s.status === "unhealthy") unhealthy++;
      else starting++;
      const m = this.metrics.latest(row.id);
      if (m) {
        mem += m.mem;
        cpu += m.cpu;
      }
    }
    return { running, starting, unhealthy, mem, cpu: Math.round(cpu * 10) / 10 };
  }

  healthSync(): HealthInfo {
    const s = this.config.current.settings;
    const ps = this.proxy.status;
    return {
      ok: this.supervisor.connected && ps.ok && this.config.errors.length === 0,
      version: VERSION,
      pid: process.pid,
      uptimeSec: Math.round((Date.now() - this.startedAt) / 1000),
      supervisor: { ok: this.supervisor.connected, ...(this.#supervisorError ? { error: this.#supervisorError } : {}) },
      caddy: { ok: ps.ok, ...(ps.error ? { error: ps.error } : {}), httpPort: ps.httpPort, httpsPort: ps.httpsPort },
      https: { enabled: s.https, trusted: ps.trusted },
      config: { ok: this.config.errors.length === 0, errors: this.config.errors.map((e) => ({ message: e.message, ...(e.line ? { line: e.line } : {}) })), path: this.paths.configFile },
      scanRoots: s.scanRoots.map((r) => ({ path: r, exists: fs.existsSync(expandHome(r)) })),
      activeProfile: this.registry.kvGet("activeProfile"),
      idleThresholdHours: s.idle.thresholdHours,
      dashboardUrl: ps.ok ? `${this.proxy.urlFor(DASHBOARD_HOST(s.tld))}/` : `http://127.0.0.1:${s.apiPort}/`,
      rssBytes: process.memoryUsage().rss,
      platform: this.plat.name,
    };
  }

  /** Change a project's ID everywhere: DB, config.yaml, log folder, hostnames. */
  /** Remove a project from Ground Control (and its config.yaml block). Files on disk are untouched. */
  async forget(id: string, source: EventSource): Promise<void> {
    const s = this.runtime.peek(id)?.status;
    if (s && s !== "stopped" && s !== "crashed") await this.runtime.stop(id, "user", source);
    this.registry.delete(id);
    // A future project that happens to get this id must not inherit its command/env.
    if (this.config.current.projects[id]) {
      const r = this.config.mutate((text) => applyRemoveProject(text, id));
      if (!r.ok) this.log.warn({ id, errors: r.errors }, "could not remove the project's config.yaml block");
    }
    this.runtime.forget(id);
    this.metrics.clear(id);
    this.logs.clear(id);
    this.registry.addEvent("forgotten", id, null, source);
  }

  /**
   * `dir` is inside a git worktree of a known project (e.g. an agent's
   * ~/.worktrees/<repo>/<name>): register that worktree's copy of the project
   * as a variant that inherits its run settings, gets its own port and URL, and
   * stops when idle. Returns the variant's id, or null if `dir` isn't such a place.
   */
  async ensureWorktreeVariant(dir: string, source: EventSource): Promise<string | null> {
    const wt = worktreeInfo(dir);
    if (!wt) return null;
    const real = (p: string) => {
      try {
        return fs.realpathSync(p);
      } catch {
        return p;
      }
    };
    const target = real(dir);
    // The deepest known project in the main checkout whose worktree copy contains `dir`.
    let best: { id: string; dir: string } | null = null;
    for (const row of this.registry.list()) {
      if (row.status !== "enabled" || this.config.current.projects[row.id]?.worktreeOf) continue;
      const rel = path.relative(wt.mainRoot, real(row.path));
      if (rel.startsWith("..") || path.isAbsolute(rel)) continue;
      const copy = path.join(wt.root, rel);
      const relToCopy = path.relative(copy, target);
      if (relToCopy.startsWith("..") || path.isAbsolute(relToCopy) || !fs.existsSync(copy)) continue;
      if (!this.registry.resolve(row).runnable) continue;
      if (!best || copy.length > best.dir.length) best = { id: row.id, dir: copy };
    }
    if (!best) return null;
    const existing = this.registry.byPath(best.dir);
    if (existing) return existing.id;
    const base = `${best.id}-${worktreeSlug(wt.name)}`.slice(0, 63).replace(/-+$/, "");
    let id = base;
    for (let n = 2; this.registry.get(id) || this.config.current.projects[id]; n++) id = `${base.slice(0, 60)}-${n}`;
    const r = this.config.updateProject(id, { path: best.dir, worktreeOf: best.id });
    if (!r.ok) throw new Error(r.errors.map((e) => e.message).join("; "));
    await this.scanner.scan();
    const row = this.registry.byPath(best.dir);
    if (!row) return null;
    this.registry.update(row.id, { status: "enabled" });
    this.registry.addEvent("worktree_added", row.id, { of: best.id, path: best.dir }, source);
    return row.id;
  }

  /** Forget worktree variants whose folder is gone (the worktree was removed). */
  async pruneWorktrees(): Promise<void> {
    for (const [id, o] of Object.entries(this.config.current.projects)) {
      if (!o.worktreeOf || !o.path) continue;
      if (fs.existsSync(expandHome(o.path))) continue;
      if (!this.registry.get(id)) {
        this.config.mutate((text) => applyRemoveProject(text, id));
        continue;
      }
      await this.forget(id, "core");
    }
  }

  async renameProject(from: string, to: string, source: EventSource): Promise<{ ok: true } | { ok: false; error: string; status: number }> {
    const parsed = ProjectIdSchema.safeParse(to);
    if (!parsed.success) return { ok: false, status: 400, error: `"${to}" ${parsed.error.issues[0]?.message ?? "is not a valid id"}` };
    if (from === to) return { ok: true };
    if (this.registry.get(to)) return { ok: false, status: 409, error: `a project called "${to}" already exists` };
    const st = this.runtime.peek(from)?.status;
    if (st && st !== "stopped" && st !== "crashed") return { ok: false, status: 409, error: `stop ${from} before renaming it` };
    const r = renameInConfig(this.config, from, to);
    if (!r.ok) return { ok: false, status: 400, error: r.errors.map((e) => e.message).join("; ") };
    this.registry.rename(from, to);
    this.runtime.forget(from);
    this.metrics.clear(from);
    this.logs.clear(from);
    const oldLogs = path.dirname(this.logs.files(from).out);
    const newLogs = path.dirname(this.logs.files(to).out);
    if (fs.existsSync(oldLogs) && !fs.existsSync(newLogs)) fs.renameSync(oldLogs, newLogs);
    this.registry.addEvent("renamed", to, { from, to }, source);
    this.emit("message", { type: "removed", projectId: from }, "status");
    this.#refreshHosts();
    await this.proxy.flush();
    return { ok: true };
  }

  // ---- groups & profiles -------------------------------------------------

  groupMembers(group: string): string[] {
    return this.registry
      .list()
      .filter((r) => r.status === "enabled")
      .map((r) => this.registry.resolve(r))
      .filter((p) => p.groups.includes(group) && p.runnable)
      .map((p) => p.id);
  }

  allGroups(): string[] {
    const set = new Set<string>();
    for (const r of this.registry.list()) for (const g of this.registry.resolve(r).groups) set.add(g);
    return [...set].sort();
  }

  profileMembers(name: string): string[] {
    const prof = this.config.current.profiles[name];
    if (!prof) return [];
    const ids = new Set(prof.projects ?? []);
    for (const g of prof.groups ?? []) for (const id of this.groupMembers(g)) ids.add(id);
    return [...ids].filter((id) => this.registry.get(id));
  }

  profiles(): ProfileView[] {
    const active = this.registry.kvGet("activeProfile");
    return Object.entries(this.config.current.profiles).map(([name, p]) => ({
      name,
      projects: p.projects ?? [],
      groups: p.groups ?? [],
      exclusive: p.exclusive,
      members: this.profileMembers(name),
      active: active === name,
    }));
  }

  /** Projects currently up (not stopped/crashed). */
  runningIds(): string[] {
    return this.registry.list().filter((r) => {
      const st = this.runtime.peek(r.id)?.status;
      return st && st !== "stopped" && st !== "crashed";
    }).map((r) => r.id);
  }

  previewProfile(name: string): { start: string[]; stop: string[] } {
    const prof = this.config.current.profiles[name];
    if (!prof) throw new Error(`no profile named "${name}"`);
    const members = this.profileMembers(name);
    const keep = new Set(members);
    const addDeps = (id: string) => {
      for (const d of this.registry.resolved(id)?.dependsOn ?? []) if (!keep.has(d)) (keep.add(d), addDeps(d));
    };
    members.forEach(addDeps);
    const running = new Set(this.runningIds());
    return {
      start: [...keep].filter((id) => !running.has(id)),
      stop: prof.exclusive ? [...running].filter((id) => !keep.has(id)) : [],
    };
  }

  async activateProfile(name: string, source: EventSource): Promise<{ started: string[]; stopped: string[]; previouslyRunning: string[] }> {
    const prof = this.config.current.profiles[name];
    if (!prof) throw new Error(`no profile named "${name}"`);
    const previouslyRunning = this.runningIds();
    const members = this.profileMembers(name);
    // Dependencies of members count as members for exclusivity.
    const keep = new Set(members);
    const addDeps = (id: string) => {
      for (const d of this.registry.resolved(id)?.dependsOn ?? []) if (!keep.has(d)) (keep.add(d), addDeps(d));
    };
    members.forEach(addDeps);
    const stopped: string[] = [];
    if (prof.exclusive) {
      await Promise.all(
        this.registry.list().map(async (r) => {
          const s = this.runtime.peek(r.id)?.status;
          if (!s || s === "stopped" || s === "crashed" || keep.has(r.id)) return;
          await this.runtime.stop(r.id, "profile", source);
          stopped.push(r.id);
        }),
      );
    }
    this.registry.kvSet("activeProfile", name);
    this.registry.addEvent("profile_activated", null, { name, members, stopped }, source);
    this.emit("message", { type: "profile", active: name }, "profile");
    const started: string[] = [];
    for (const id of members) {
      const s = this.runtime.peek(id)?.status;
      if (s && s !== "stopped" && s !== "crashed") continue;
      started.push(id);
      void this.runtime.start(id, { source });
    }
    return { started, stopped, previouslyRunning };
  }

  deactivateProfile(source: EventSource): void {
    this.registry.kvSet("activeProfile", null);
    this.registry.addEvent("profile_deactivated", null, null, source);
    this.emit("message", { type: "profile", active: null }, "profile");
  }

  async stopMany(ids: string[], reason: "user" | "idle" | "profile", source: EventSource): Promise<string[]> {
    const stopped: string[] = [];
    await Promise.all(
      ids.map(async (id) => {
        const s = this.runtime.peek(id)?.status;
        if (!s || s === "stopped") return;
        await this.runtime.stop(id, reason, source);
        stopped.push(id);
      }),
    );
    return stopped;
  }
}

/** A short chip label for the row; the full story is in `error`/`warnings`. */
function problemLabel(
  hostBlockMatters: boolean,
  status: RunStatus,
  s: RunState | undefined,
  registryStatus: string,
  needsInstall: boolean,
  missingNode: string | null,
): string | null {
  if (registryStatus === "missing") return "folder missing";
  if (s?.installing) return "installing…";
  if (s?.conflict) return "port busy";
  if (status === "crashed") return s?.restarts ? `crashed ×${s.restarts}` : "crashed";
  if (status === "unhealthy") return s?.lastProbeStatus ? `HTTP ${s.lastProbeStatus}` : "no HTTP";
  if ((status === "starting" || status === "running") && s?.lastProbeStatus && s.lastProbeStatus >= 500) return `HTTP ${s.lastProbeStatus}`;
  if (status === "restarting") return s?.lastExitCode !== null && s?.lastExitCode !== undefined ? `exited (${s.lastExitCode})` : "restarting";
  if (s?.hostBlocked && hostBlockMatters) return "host blocked";
  if (status === "stopped" && missingNode) return `needs Node ${missingNode}`;
  if (status === "stopped" && needsInstall) return "needs install";
  if (status === "stopped" && s?.error) return "failed to start";
  return null;
}

export function dialHost(address: string | null): string {
  if (!address || address === "*" || address === "0.0.0.0" || address === "127.0.0.1") return "127.0.0.1";
  if (address === "::" || address === "::1") return "::1";
  return address;
}

export function fmtBytes(n: number): string {
  if (n >= 1024 ** 3) return `${(n / 1024 ** 3).toFixed(1)} GB`;
  return `${Math.round(n / 1024 ** 2)} MB`;
}
