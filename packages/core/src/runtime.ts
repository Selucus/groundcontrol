import { EventEmitter } from "node:events";
import http from "node:http";
import path from "node:path";
import {
  PROC_PREFIX,
  procName,
  type EventSource,
  type PortConflict,
  type RunStatus,
  type StopReason,
} from "@groundcontrol/shared";
import type { Logger } from "pino";
import { cleanEnv, defaultNodeVersion, detectTools, installedNodeVersions } from "./env.js";
import type { LogService } from "./logs.js";
import type { Platform, Listener } from "./platform/index.js";
import type { Supervisor, SupervisedProc } from "./supervisor.js";
import { kill, processTree, sameProcess, sleep, snapshot } from "./proc.js";
import {
  buildCommand,
  nodeInstallCommand,
  nodeVersionInstalled,
  pickManager,
  portFromLogLine,
  shq,
  stripAnsi,
  wrapNodeVersion,
  type ToolAvailability,
  type VersionManager,
} from "./project/command.js";
import { nodeVersionRequest, projectNeedsInstall } from "./project/detect.js";
import type { Registry, ResolvedProject } from "./registry.js";

export interface RunState {
  status: RunStatus;
  pid: number | null;
  startedAt: number | null;
  readyAt: number | null;
  runId: number | null;
  restarts: number;
  ports: number[];
  primaryPort: number | null;
  primaryAddress: string | null;
  /** The port this run was started with (assigned, pinned or a one-off override). */
  expectedPort: number | null;
  /** Every pid seen in this run's tree → its start time (to survive PID reuse). */
  knownPids: Map<number, number>;
  logPort: number | null;
  readyMatched: boolean;
  error: string | null;
  conflict: PortConflict | null;
  hostBlocked: boolean;
  stopRequested: boolean;
  installing: boolean;
  command: string | null;
  nodeVersion: string | null;
  /** Bumped on every start so stale readiness loops can tell they're stale. */
  generation: number;
  /** When the last unexpected exit happened (to recover if the "online" event is missed). */
  restartingAt: number | null;
  /** Exit code of the most recent unexpected exit in this run. */
  lastExitCode: number | null;
  /** Last HTTP status the readiness probe got (null = nothing answered). */
  lastProbeStatus: number | null;
  /** The run started at its own port (--port / "use another port this time"). */
  portOverride: number | null;
  /** What this run was started with; compared to current settings for "restart to apply". */
  fingerprint: string | null;
  /** A "ready"-looking log line was printed (Vite "ready in", Next "Ready", "listening on"…). */
  readyLineSeen: boolean;
  /** When the current attempt (first start or a supervisor restart) began, for "ready in Xs". */
  attemptAt: number | null;
  /** Times of unexpected exits in this run, within CRASH_WINDOW_MS. */
  recentExits: number[];
  /** Unexpected exits in this run before it was ever ready. */
  exitsBeforeReady: number;
  /** macOS refused to run a file iCloud had offloaded ("Resource deadlock avoided"). */
  icloudOffloaded: boolean;
  /** Re-adopted after a core restart: its readiness isn't a new "ready". */
  adopted: boolean;
}

export interface StartOptions {
  source?: EventSource;
  waitUntilReady?: boolean;
  timeoutSec?: number;
  /** One-off port for this run ("use another port this time"). */
  port?: number;
  /** Internal: dependency chain to detect loops. */
  chain?: string[];
}

export interface StartOutcome {
  ok: boolean;
  error?: string;
  conflict?: PortConflict;
  logs?: string[];
}

export interface RuntimeEvents {
  /** Runtime state of a project changed. */
  update: [string];
  /** A process tree listens on new ports / readiness changed — proxy should regenerate. */
  routes: [];
  notify: [{ projectId: string; kind: string; title: string; body: string }];
}

const READY_TIMEOUT_MS = 90_000;
/**
 * Ground Control's own crash-loop limit. The supervisor's maxRestarts only counts exits within
 * minUptime, so a server that dies ~10s after each start (with exponential backoff
 * between tries) would be restarted forever; the runtime counts exits itself.
 */
export const MAX_RESTARTS = 5;
const CRASH_WINDOW_MS = 5 * 60_000;
const INSTALL_PREFIX = "gcjob:install:";
const STOP_PORT_WAIT_MS = 6_000;
/**
 * EDEADLK (errno 11 on macOS): what exec or read of an iCloud "Optimize Mac Storage"
 * placeholder fails with. The shell prints the strerror text; Node only knows it as -11.
 */
export const ICLOUD_OFFLOADED_RE = /Resource deadlock avoided|Unknown system error -11\b|\bEDEADLK\b/;
const HOST_BLOCKED_RE =
  /blocked request|invalid host header|forbidden host|disallowed host|host .* is not allowed|allowedHosts|allowedDevOrigins|ALLOWED_HOSTS/i;

const fresh = (): RunState => ({
  status: "stopped",
  pid: null,
  startedAt: null,
  readyAt: null,
  runId: null,
  restarts: 0,
  ports: [],
  primaryPort: null,
  primaryAddress: null,
  expectedPort: null,
  knownPids: new Map(),
  logPort: null,
  readyMatched: false,
  error: null,
  conflict: null,
  hostBlocked: false,
  stopRequested: false,
  installing: false,
  command: null,
  nodeVersion: null,
  generation: 0,
  restartingAt: null,
  lastExitCode: null,
  lastProbeStatus: null,
  portOverride: null,
  fingerprint: null,
  readyLineSeen: false,
  attemptAt: null,
  recentExits: [],
  exitsBeforeReady: 0,
  icloudOffloaded: false,
  adopted: false,
});

const READY_LINE_RE = /\bready in\b|\bready\b.*\d+\s*m?s|✓ ready|compiled successfully|listening (on|at)|server (is )?running|local:\s+https?:\/\//i;

/**
 * The control plane for process lifecycles. The Supervisor owns the processes;
 * this tracks what each project is doing, detects ports and readiness, and
 * cleans up orphans.
 */
export class Runtime extends EventEmitter<RuntimeEvents> {
  #state = new Map<string, RunState>();
  #listeners: { at: number; list: Listener[] } | null = null;
  #listenersInflight: Promise<Listener[]> | null = null;
  #tools: ToolAvailability = { fnm: false, volta: false, nvm: null };
  #defaultNode: string | null = null;
  #userPath = process.env.PATH ?? "";
  #monitor: NodeJS.Timeout | null = null;
  #lastTick = Date.now();
  #locks = new Map<string, Promise<unknown>>();
  #ticking = false;
  #installStarted = new Map<string, number>();
  /**
   * Builds the project's own env (its configured env with ${other.url} refs expanded,
   * plus GROUNDCONTROL_URL / GROUNDCONTROL_<DEP>_URL). Set by App, which knows the URLs.
   */
  envFor: ((p: ResolvedProject, port: number) => Record<string, string>) | null = null;
  #unknown: SupervisedProc[] = [];
  /** Bumped by every stop(); a start waiting on its dependencies bails if it changes. */
  #stopSeq = new Map<string, number>();
  /** Compiled readyPattern per project, keyed by its source (recompiled when config changes). */
  #readyRe = new Map<string, { src: string; re: RegExp | null }>();

  constructor(
    private readonly registry: Registry,
    private readonly supervisor: Supervisor,
    private readonly logs: LogService,
    private readonly plat: Platform,
    private readonly log: Logger,
    private readonly shell: string,
  ) {
    super();
  }

  get userPath(): string {
    return this.#userPath;
  }

  get unknownProcesses(): SupervisedProc[] {
    return this.#unknown;
  }

  state(id: string): RunState {
    let s = this.#state.get(id);
    if (!s) this.#state.set(id, (s = fresh()));
    return s;
  }

  peek(id: string): RunState | undefined {
    return this.#state.get(id);
  }

  forget(id: string): void {
    this.#state.delete(id);
    this.#readyRe.delete(id);
    this.#stopSeq.delete(id);
  }

  #set(id: string, patch: Partial<RunState>): void {
    Object.assign(this.state(id), patch);
    this.emit("update", id);
  }

  async init(userPath: string): Promise<void> {
    this.#userPath = userPath;
    this.#tools = detectTools(userPath);
    this.#defaultNode = await defaultNodeVersion(userPath);
    this.log.info({ tools: this.#tools, node: this.#defaultNode }, "runtime environment");

    this.supervisor.on("log", (e) => {
      const id = this.#idFromName(e.name);
      if (!id) return;
      this.logs.ingest(id, e.stream, e.data, e.at);
      this.#scanLog(id, e.data);
    });
    this.supervisor.on("proc", (e) => void this.#onProcEvent(e.name, e.event, e.exitCode, e.reason));
    await this.supervisor.connect();
    await this.reconcile();
    this.#monitor = setInterval(() => {
      if (this.#ticking) return; // a slow tick must not pile up
      this.#ticking = true;
      void this.#tick().finally(() => (this.#ticking = false));
    }, 5_000);
  }

  async shutdown(): Promise<void> {
    if (this.#monitor) clearInterval(this.#monitor);
    await this.supervisor.disconnect();
  }

  #idFromName(name: string): string | null {
    if (name.startsWith(PROC_PREFIX)) return name.slice(PROC_PREFIX.length);
    if (name.startsWith(INSTALL_PREFIX)) return name.slice(INSTALL_PREFIX.length);
    return null;
  }

  // ---- listeners -------------------------------------------------------------

  /** Listening TCP sockets on the machine, cached for `maxAgeMs`. */
  async portListeners(maxAgeMs = 1000): Promise<Listener[]> {
    if (this.#listeners && Date.now() - this.#listeners.at < maxAgeMs) return this.#listeners.list;
    if (this.#listenersInflight) return this.#listenersInflight;
    this.#listenersInflight = this.plat
      .listListeners()
      .then((list) => {
        this.#listeners = { at: Date.now(), list };
        return list;
      })
      .catch((err) => {
        this.log.warn({ err }, "port detection failed");
        return this.#listeners?.list ?? [];
      })
      .finally(() => (this.#listenersInflight = null));
    return this.#listenersInflight;
  }

  /** Map of port → owning project for every managed process tree. */
  ownerOfPid(pid: number): string | null {
    for (const [id, s] of this.#state) if (s.knownPids.has(pid) && s.status !== "stopped") return id;
    return null;
  }

  // ---- reconcile ---------------------------------------------------------------

  /** Adopt gc:* processes the supervisor is already running on core startup. */
  async reconcile(): Promise<void> {
    const all = await this.supervisor.list();
    await this.#reconcileInstalls(all.filter((p) => p.name.startsWith(INSTALL_PREFIX)));
    const procs = all.filter((p) => p.name.startsWith(PROC_PREFIX));
    const unknown: SupervisedProc[] = [];
    const seen = new Set<string>();
    for (const proc of procs) {
      const id = proc.name.slice(PROC_PREFIX.length);
      const row = this.registry.resolved(id);
      if (!row) {
        unknown.push(proc);
        continue;
      }
      seen.add(id);
      const s = this.state(id);
      const runId = this.registry.openRun(id) ?? this.registry.startRun(id, proc.uptimeAt ?? Date.now());
      s.runId = runId;
      s.pid = proc.pid || null;
      s.startedAt = proc.uptimeAt;
      s.restarts = proc.restarts;
      // The port this run was actually given (a one-off --port survives a core restart).
      s.expectedPort = proc.envPort ?? row.port;
      if (proc.envPort && proc.envPort !== row.port) s.portOverride = proc.envPort;
      s.command = this.#commandFor(row, row.port ?? 0).command;
      if (proc.status === "online") {
        this.logs.note(id, "adopted running process after core restart");
        // The "ready" line was printed before we restarted; look for it in the log file.
        s.readyLineSeen = this.logs.read(id, 5000).some((l) => READY_LINE_RE.test(stripAnsi(l)));
        s.adopted = true;
        this.#set(id, { status: "starting" });
        void this.#readiness(id, s.generation, Date.now() + READY_TIMEOUT_MS);
      } else if (proc.status === "waiting restart") {
        // Between a crash and its automatic restart; the "online" event moves it on.
        s.adopted = true;
        this.#set(id, { status: "restarting", restartingAt: Date.now() });
      } else if (proc.status === "errored") {
        await this.supervisor.delete(proc.name);
        this.registry.endRun(runId, "crash", proc.exitCode);
        this.#set(id, { status: "crashed", error: "crashed (kept crashing while core was restarting)", runId: null, pid: null });
      } else {
        await this.supervisor.delete(proc.name);
        this.registry.endRun(runId, "shutdown");
        this.#set(id, { status: "stopped", runId: null, pid: null });
      }
    }
    // Runs still open in the DB for processes the supervisor no longer has.
    for (const row of this.registry.list()) {
      if (seen.has(row.id)) continue;
      const open = this.registry.openRun(row.id);
      if (open) this.registry.endRun(open, "shutdown");
    }
    this.#unknown = unknown;
    if (unknown.length) this.log.warn({ unknown: unknown.map((u) => u.name) }, "unknown gc:* processes in the supervisor");
  }

  /**
   * Install jobs outlive a core restart: keep tracking running ones (the supervisor
   * re-adopts them and reports their exit) and clean up ones that finished while core was down.
   */
  async #reconcileInstalls(jobs: SupervisedProc[]): Promise<void> {
    for (const job of jobs) {
      const id = job.name.slice(INSTALL_PREFIX.length);
      if (!this.registry.get(id)) {
        await this.supervisor.delete(job.name).catch(() => undefined);
        continue;
      }
      if (job.status === "online") {
        this.#installStarted.set(id, job.uptimeAt ?? Date.now());
        this.logs.note(id, "dependency install still running after core restart");
        this.#set(id, { installing: true, error: "Installing dependencies…" });
        continue;
      }
      await this.supervisor.delete(job.name).catch(() => undefined);
      const ok = job.exitCode === 0;
      this.logs.note(id, ok ? "dependencies installed (while core was restarting)" : `install failed (exit code ${job.exitCode ?? "unknown"})`);
      this.registry.addEvent(
        ok ? "install_done" : "install_failed",
        id,
        ok ? { exitCode: job.exitCode } : { exitCode: job.exitCode, error: `install exited with code ${job.exitCode ?? "unknown"}` },
      );
      this.#set(id, { installing: false, error: ok ? null : `install failed (exit code ${job.exitCode ?? "unknown"})` });
    }
  }

  /** Start every enabled autostart project that isn't running. */
  async startAutostart(source: EventSource = "core"): Promise<string[]> {
    const started: string[] = [];
    for (const row of this.registry.list()) {
      if (row.status !== "enabled") continue;
      const r = this.registry.resolve(row);
      if (!r.autostart || !r.runnable) continue;
      const s = this.state(row.id).status;
      if (s !== "stopped" && s !== "crashed") continue;
      started.push(row.id);
      void this.start(row.id, { source }).catch((err) => this.log.error({ err, id: row.id }, "autostart failed"));
    }
    return started;
  }

  // ---- start -------------------------------------------------------------------

  #commandFor(p: ResolvedProject, port: number): { command: string | null; nodeVersion: string | null } {
    const base = buildCommand({
      packageManager: p.packageManager,
      script: p.script,
      command: p.override.command,
      framework: p.framework,
      port,
      portFlag: p.portFlag,
    });
    if (!base) {
      // Non-npm projects (Python, Rojo…): the command discovery found.
      return p.detectedCommand ? { command: p.detectedCommand, nodeVersion: null } : { command: null, nodeVersion: this.#defaultNode };
    }
    const req = nodeVersionRequest(p.path, p.rootPath);
    const mode = this.registry.config.current.settings.nodeVersionManager;
    const wrapped = wrapNodeVersion(base, req?.version ?? null, mode, this.#tools);
    const nodeVersion = req
      ? `${req.version} (${req.source}${wrapped.manager !== "none" ? ` via ${wrapped.manager}` : ", no version manager found"})`
      : this.#defaultNode;
    return { command: wrapped.command, nodeVersion };
  }

  /** The Node version a project asks for when its version manager doesn't have it installed. */
  missingNode(p: ResolvedProject): { version: string; source: string; manager: VersionManager; install: string } | null {
    if (!["npm", "pnpm", "yarn", "bun"].includes(p.packageManager)) return null;
    const req = nodeVersionRequest(p.path, p.rootPath);
    if (!req) return null;
    const manager = pickManager(this.registry.config.current.settings.nodeVersionManager, this.#tools);
    const install = nodeInstallCommand(req.version, manager, this.#tools);
    if (!install) return null;
    const installed = installedNodeVersions(manager, this.#tools);
    if (!installed || nodeVersionInstalled(req.version, installed) !== false) return null;
    return { ...req, manager, install };
  }

  /** Something must be installed before the project can start: its Node version or its dependencies. */
  needsInstall(p: ResolvedProject): boolean {
    return this.missingNode(p) !== null || projectNeedsInstall(p);
  }

  #fingerprint(p: ResolvedProject, port: number): string {
    const { command } = this.#commandFor(p, port);
    return JSON.stringify({ command, port, env: p.env, cwd: p.path, mem: p.override.memoryRestartMB ?? null });
  }

  /** Settings affecting the running process changed since it started. */
  restartPending(p: ResolvedProject): boolean {
    const s = this.peek(p.id);
    if (!s?.fingerprint || s.status === "stopped" || s.status === "crashed") return false;
    const port = s.portOverride ?? p.port ?? s.expectedPort ?? 0;
    return this.#fingerprint(p, port) !== s.fingerprint;
  }

  /** Stopped on purpose (user/profile): its URL shouldn't silently start it again. */
  stoppedByUser(id: string): boolean {
    return this.registry.kvGet(`stoppedByUser:${id}`) !== null;
  }

  /** Describe what would run (the "resolved command"), for the UI. */
  preview(p: ResolvedProject): { command: string | null; nodeVersion: string | null } {
    const s = this.peek(p.id);
    if (s?.command && s.status !== "stopped") return { command: s.command, nodeVersion: s.nodeVersion };
    return this.#commandFor(p, p.port ?? 0);
  }

  /** Run lifecycle operations for one project one at a time. */
  #locked<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.#locks.get(id) ?? Promise.resolve();
    const run = prev.catch(() => undefined).then(fn);
    const tail = run.catch(() => undefined);
    this.#locks.set(id, tail);
    void tail.then(() => {
      if (this.#locks.get(id) === tail) this.#locks.delete(id);
    });
    return run;
  }

  /** Remember pids as part of a project's run, with their start times. */
  async rememberPids(id: string, pids: number[]): Promise<void> {
    const s = this.state(id);
    const rows = await snapshot(1000);
    for (const pid of pids) {
      const r = rows.get(pid);
      if (r && !s.knownPids.has(pid)) s.knownPids.set(pid, r.start);
    }
    // Forget pids that are gone or now belong to a different process.
    for (const [pid, start] of s.knownPids) if (!sameProcess(rows, pid, start)) s.knownPids.delete(pid);
  }

  async start(id: string, opts: StartOptions = {}): Promise<StartOutcome> {
    const stopSeq = this.#stopSeq.get(id) ?? 0;
    // Dependencies come up outside this project's lock, so a stop or restart of it
    // isn't stuck behind a dependency that takes a minute to become ready.
    const deps = await this.#startDeps(id, opts);
    if (!deps.ok) return deps;
    // Concurrent starts queue behind each other; the later ones see "starting" and just wait.
    const r = await this.#locked(id, () => this.#start(id, opts, stopSeq));
    return r.ok && opts.waitUntilReady ? this.waitReady(id, (opts.timeoutSec ?? 90) * 1000) : r;
  }

  /** Start (and wait for) every dependency of `id`. */
  async #startDeps(id: string, opts: StartOptions): Promise<StartOutcome> {
    const p = this.registry.resolved(id);
    if (!p || p.status === "missing" || !p.runnable || !p.dependsOn.length) return { ok: true };
    const st = this.state(id).status as string;
    if (st === "running" || st === "starting" || st === "restarting" || st === "unhealthy") return { ok: true };
    const chain = [...(opts.chain ?? []), id];
    for (const dep of p.dependsOn) {
      if (chain.includes(dep)) continue;
      if (!this.registry.get(dep)) {
        this.logs.note(id, `dependency "${dep}" is not a known project; skipping it`);
        continue;
      }
      this.logs.note(id, `starting dependency ${dep}…`);
      const r = await this.start(dep, { source: opts.source ?? "core", waitUntilReady: true, timeoutSec: opts.timeoutSec, chain });
      if (!r.ok) {
        const error = `dependency ${dep} failed to start: ${r.error ?? "unknown error"}`;
        this.#set(id, { error });
        return { ok: false, error };
      }
    }
    return { ok: true };
  }

  async #start(id: string, opts: StartOptions, stopSeq: number): Promise<StartOutcome> {
    const source = opts.source ?? "core";
    let p = this.registry.resolved(id);
    if (!p) return { ok: false, error: `unknown project "${id}"` };
    if (p.status === "missing") return { ok: false, error: `${id}'s folder is missing: ${p.path}` };
    if (!p.runnable) return { ok: false, error: `${id} has no dev script or command to run` };
    if (p.status === "discovered" || p.status === "hidden") {
      this.registry.update(id, { status: "enabled" });
      p = this.registry.resolved(id)!;
    }

    const s = this.state(id);
    if (s.status === "running" || s.status === "starting" || s.status === "restarting" || s.status === "unhealthy") {
      return { ok: true };
    }
    // Unreachable while #markCrashed holds the lock, but never start over a crash cleanup.
    if ((s.status as string) === "crashing") return { ok: false, error: `${id} is still being cleaned up after a crash; try again` };
    // A stop that arrived while the dependencies were starting wins.
    if ((this.#stopSeq.get(id) ?? 0) !== stopSeq) return { ok: false, error: `start of ${id} was cancelled by a stop` };
    // A stop() bumps the generation immediately; bail out at the next checkpoint if one arrives.
    const gen0 = s.generation;
    const cancelled = (): StartOutcome | null =>
      s.generation !== gen0 ? { ok: false, error: `start of ${id} was cancelled by a stop` } : null;
    if (s.installing) return { ok: false, error: "dependencies are being installed" };

    const c1 = cancelled();
    if (c1) return c1;
    const listeners = await this.portListeners(0);
    const c2 = cancelled();
    if (c2) return c2;
    const busy = new Set(listeners.map((l) => l.port));
    let port: number;
    try {
      port = opts.port ?? this.registry.ensurePort(id, busy);
    } catch (err) {
      const error = (err as Error).message;
      this.#set(id, { error });
      return { ok: false, error };
    }

    // Port conflict check: something that isn't this project holds the port.
    const holder = listeners.find((l) => l.port === port && !s.knownPids.has(l.pid));
    if (holder) {
      const cwd = holder.pid ? await this.plat.processCwd(holder.pid) : null;
      const conflict: PortConflict = { port, pid: holder.pid, command: holder.command, cwd };
      const owner = this.ownerOfPid(holder.pid);
      const sameProject = cwd !== null && (cwd === p.path || cwd.startsWith(`${p.path}${path.sep}`));
      const error = owner
        ? `Port ${port} is in use by Ground Control project "${owner}"`
        : `Port ${port} is in use by ${holder.command || "another process"} (PID ${holder.pid}${cwd ? `, cwd ${tildify(cwd)}` : ""})${
            sameProject ? ": looks like a copy of this project started outside Ground Control; stop it to let Ground Control run it" : ""
          }`;
      this.#set(id, { conflict, error, status: "stopped" });
      this.registry.addEvent("port_conflict", id, { ...conflict }, source);
      this.emit("notify", { projectId: id, kind: "conflict", title: `${id}: port ${port} in use`, body: error });
      return { ok: false, error, conflict };
    }

    const node = this.missingNode(p);
    if (node || projectNeedsInstall(p)) {
      const error = node
        ? `Node ${node.version} (from ${node.source}) isn't installed in ${node.manager}. Install it first.`
        : "node_modules is missing. Install dependencies first.";
      this.#set(id, { error });
      return { ok: false, error };
    }

    const { command, nodeVersion } = this.#commandFor(p, port);
    if (!command) return { ok: false, error: `${id} has nothing to run` };

    const files = this.logs.ensureDir(id);
    const name = procName(id);
    await this.supervisor.delete(name); // clear any stale entry
    const c3 = cancelled();
    if (c3) return c3;
    const env: Record<string, string> = {
      ...cleanEnv(process.env),
      PATH: this.#userPath,
      PORT: String(port),
      FORCE_COLOR: "1",
      BROWSER: "none",
      GROUNDCONTROL_PROJECT: id,
      PYTHONUNBUFFERED: "1", // so Python servers' logs stream instead of arriving in 4KB chunks
      ...(this.envFor ? this.envFor(p, port) : p.env),
    };

    s.generation++;
    const gen = s.generation;
    const now = Date.now();
    Object.assign(s, {
      ...fresh(),
      generation: gen,
      status: "starting" as RunStatus,
      startedAt: now,
      attemptAt: now,
      expectedPort: port,
      portOverride: opts.port ?? null,
      fingerprint: this.#fingerprint(p, port),
      command,
      nodeVersion,
    });
    this.emit("update", id);
    this.logs.note(id, `starting on port ${port}: ${command}`);

    try {
      await this.supervisor.start({
        name,
        cwd: p.path,
        script: this.shell,
        args: ["-c", command],
        env,
        autorestart: true,
        maxRestarts: MAX_RESTARTS,
        minUptimeMs: 10_000,
        restartDelayMs: 1000,
        killTimeoutMs: 3000,
        out: files.out,
        err: files.err,
        combined: files.combined,
        ...(p.override.memoryRestartMB ? { maxMemoryBytes: p.override.memoryRestartMB * 1024 * 1024 } : {}),
      });
    } catch (err) {
      const error = `failed to start ${id}: ${(err as Error).message}`;
      this.#set(id, { status: "crashed", error });
      return { ok: false, error };
    }

    const proc = await this.supervisor.describe(name);
    s.pid = proc?.pid || null;
    if (s.pid) await this.rememberPids(id, [s.pid]);
    s.runId = this.registry.startRun(id);
    this.registry.kvSet(`stoppedByUser:${id}`, null);
    this.registry.addEvent("start", id, { port, command }, source);
    this.emit("update", id);

    // A stop that arrived during supervisor.start is queued behind us and will clean up.
    void this.#readiness(id, gen, Date.now() + (opts.timeoutSec ?? 90) * 1000);
    return { ok: true };
  }

  /** Resolve when the project is running, or report why it isn't. */
  async waitReady(id: string, timeoutMs: number): Promise<StartOutcome> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const s = this.state(id);
      if (s.status === "running") return { ok: true };
      if (s.status === "crashed" || s.status === "stopped") {
        return { ok: false, error: s.error ?? `${id} ${s.status}`, logs: collapseRepeats(this.logs.read(id, 80).map(stripAnsi)).slice(-50) };
      }
      // Exited before ever becoming ready: report it now instead of after every retry.
      if (s.status === "restarting" && !s.readyAt) {
        const diag = await this.diagnose(id);
        return {
          ok: false,
          ...(diag?.conflict ? { conflict: diag.conflict } : {}),
          error: `${diag ? `${diag.error}: ` : ""}exited${s.lastExitCode !== null ? ` with code ${s.lastExitCode}` : ""} before becoming ready (Ground Control retries up to ${MAX_RESTARTS} times, then marks it crashed)`,
          logs: collapseRepeats(this.logs.read(id, 80).map(stripAnsi)).slice(-50),
        };
      }
      if (s.status === "unhealthy" || Date.now() > deadline) {
        return {
          ok: false,
          error: s.error ?? `${id} did not become ready within ${Math.round(timeoutMs / 1000)}s${describeProbe(s)}`,
          logs: collapseRepeats(this.logs.read(id, 80).map(stripAnsi)).slice(-50),
        };
      }
      await sleep(250);
    }
  }

  // ---- readiness & port detection ---------------------------------------------

  /** The project's readyPattern, compiled once per distinct pattern (this runs per log chunk). */
  #readyPattern(id: string): RegExp | null {
    const src = this.registry.config.current.projects[id]?.readyPattern;
    if (!src) return null;
    let c = this.#readyRe.get(id);
    if (!c || c.src !== src) {
      let re: RegExp | null = null;
      try {
        re = new RegExp(src);
      } catch {
        /* validated in config */
      }
      this.#readyRe.set(id, (c = { src, re }));
    }
    return c.re;
  }

  #scanLog(id: string, chunk: string): void {
    const s = this.peek(id);
    if (!s || s.status === "stopped") return;
    const readyRe = s.readyMatched ? null : this.#readyPattern(id);
    for (const line of chunk.split(/\r?\n|\r/)) {
      if (!line) continue;
      if (s.logPort === null) {
        const port = portFromLogLine(line);
        if (port) s.logPort = port;
      }
      const plain = readyRe || !s.readyLineSeen ? stripAnsi(line) : "";
      if (readyRe && !s.readyMatched && readyRe.test(plain)) s.readyMatched = true;
      if (!s.readyLineSeen && READY_LINE_RE.test(plain)) s.readyLineSeen = true;
      if (!s.icloudOffloaded && process.platform === "darwin" && ICLOUD_OFFLOADED_RE.test(line)) s.icloudOffloaded = true;
      if (!s.hostBlocked && HOST_BLOCKED_RE.test(line)) {
        s.hostBlocked = true;
        this.emit("update", id);
        this.emit("routes"); // the proxy switches to a Host the server accepts
      }
    }
  }

  /** Refresh the process tree and listening ports for a project. */
  async detectPorts(id: string): Promise<void> {
    const s = this.state(id);
    if (!s.pid) {
      const proc = await this.supervisor.describe(procName(id));
      s.pid = proc?.pid || null;
    }
    if (!s.pid) return;
    const tree = await processTree(s.pid);
    await this.rememberPids(id, tree);
    const alive = new Set(tree);
    const listeners = (await this.portListeners(500)).filter((l) => alive.has(l.pid));
    const ports = [...new Set(listeners.map((l) => l.port))].sort((a, b) => a - b);
    let primary: number | null = null;
    if (s.expectedPort && ports.includes(s.expectedPort)) primary = s.expectedPort;
    else if (s.logPort && ports.includes(s.logPort)) primary = s.logPort;
    else {
      for (const port of ports) {
        const l = listeners.find((x) => x.port === port)!;
        if ((await httpProbe(dialHost(l.address), port, "/", 1500)) !== null) {
          primary = port;
          break;
        }
      }
    }
    const addr = primary ? listeners.find((l) => l.port === primary)?.address ?? null : null;
    const changed = primary !== s.primaryPort || ports.join() !== s.ports.join() || addr !== s.primaryAddress;
    s.ports = ports;
    s.primaryPort = primary;
    s.primaryAddress = addr;
    if (changed) {
      this.emit("update", id);
      this.emit("routes");
      if (primary && s.expectedPort && primary !== s.expectedPort) {
        this.registry.addEvent("port_drift", id, { expected: s.expectedPort, actual: primary });
      }
    }
  }

  async #isReady(id: string): Promise<boolean> {
    const s = this.state(id);
    if (s.readyMatched) return true;
    if (!s.primaryPort) return false;
    const p = this.registry.resolved(id);
    const status = await httpProbe(dialHost(s.primaryAddress), s.primaryPort, p?.healthPath ?? "/", 2000);
    s.lastProbeStatus = status;
    return status !== null && status < 500;
  }

  async #readiness(id: string, gen: number, deadline: number): Promise<void> {
    const s = this.state(id);
    let unhealthyMarked = false;
    const t0 = Date.now();
    let lastReported: number | null = null;
    while (s.generation === gen && !s.stopRequested) {
      if (s.status !== "starting" && s.status !== "unhealthy") return;
      try {
        await this.detectPorts(id);
        if (s.generation !== gen || s.stopRequested) return;
        const ok = await this.#isReady(id);
        if (s.lastProbeStatus !== lastReported) {
          lastReported = s.lastProbeStatus;
          this.emit("update", id); // so the UI can show "Starting · HTTP 500"
        }
        // The server says it's ready and answers, just with a 5xx: it's up, the app is broken.
        const upButErroring = !ok && s.readyLineSeen && s.lastProbeStatus !== null && Date.now() - t0 > 8000;
        if (ok || upButErroring) {
          if (s.generation !== gen || (s.status as string) === "stopping") return;
          // Does the dev server accept the *.localhost Host header Caddy will send?
          const p = this.registry.resolved(id);
          if (p?.preserveHost && s.primaryPort) {
            const host = `${id}.${this.registry.config.current.settings.tld}`;
            const r = await httpProbeBody(dialHost(s.primaryAddress), s.primaryPort, p.healthPath ?? "/", 2000, host);
            if (r && (r.status === 403 || r.status === 421 || r.status === 400) && /host/i.test(r.body)) s.hostBlocked = true;
          }
          const adopted = s.adopted;
          s.adopted = false;
          this.#set(id, { status: "running", readyAt: Date.now(), error: null, conflict: null });
          // A server re-adopted after a core restart was ready long ago; a new "ready"
          // event would claim it took as long as it has been running.
          if (!adopted) {
            this.registry.addEvent("ready", id, {
              ms: Date.now() - (s.attemptAt ?? s.startedAt ?? Date.now()),
              port: s.primaryPort,
              ...(ok ? {} : { httpStatus: s.lastProbeStatus }),
            });
          }
          this.logs.note(
            id,
            ok ? `ready at http://127.0.0.1:${s.primaryPort ?? "?"}` : `up at http://127.0.0.1:${s.primaryPort ?? "?"} but / answers HTTP ${s.lastProbeStatus}`,
          );
          this.emit("routes");
          return;
        }
      } catch (err) {
        this.log.warn({ err, id }, "readiness check failed");
      }
      if (!unhealthyMarked && Date.now() > deadline) {
        unhealthyMarked = true;
        this.#set(id, {
          status: "unhealthy",
          error: s.primaryPort
            ? s.lastProbeStatus !== null
              ? `listening on ${s.primaryPort} but answers HTTP ${s.lastProbeStatus} on ${this.registry.resolved(id)?.healthPath ?? "/"}`
              : `listening on ${s.primaryPort} but not answering HTTP`
            : "not ready yet (no listening port found)",
        });
        this.emit("notify", { projectId: id, kind: "unhealthy", title: `${id} is not responding`, body: s.error ?? "" });
      }
      // Back off so a slow or broken app isn't hammered (each probe can trigger a compile).
      const elapsed = Date.now() - t0;
      await sleep(unhealthyMarked ? 5000 : elapsed < 10_000 ? 1000 : elapsed < 30_000 ? 2000 : 5000);
    }
  }

  // ---- supervisor events ---------------------------------------------------------

  async #onProcEvent(name: string, event: string, exitCode: number | null, reason?: string): Promise<void> {
    if (name.startsWith(INSTALL_PREFIX)) return this.#onInstallEvent(name, event, exitCode);
    if (!name.startsWith(PROC_PREFIX)) return;
    const id = name.slice(PROC_PREFIX.length);
    const s = this.peek(id);
    if (!s || s.stopRequested || s.status === "stopped" || s.status === "stopping" || s.status === "crashed") return;
    if (this.#locks.has(id)) return; // a start/stop owns the state; late events from the old process don't count
    if (event === "exit") {
      this.logs.note(
        id,
        reason === "memory" ? "restarting: over its memory limit" : `process exited${exitCode !== null ? ` with code ${exitCode}` : ""}`,
      );
      const now = Date.now();
      s.lastExitCode = exitCode;
      s.recentExits = [...s.recentExits.filter((t) => now - t < CRASH_WINDOW_MS), now];
      if (!s.readyAt) s.exitsBeforeReady++;
      this.#set(id, { status: "restarting", restartingAt: now, primaryPort: null, ports: [], readyMatched: false, logPort: null });
      this.emit("routes");
      if (s.exitsBeforeReady > MAX_RESTARTS || s.recentExits.length > MAX_RESTARTS) {
        this.logs.note(id, `exited ${s.recentExits.length > MAX_RESTARTS ? s.recentExits.length : s.exitsBeforeReady} times; giving up`);
        void this.#markCrashed(id, exitCode);
        return;
      }
      // The supervisor marks it errored after too many quick exits; this picks that up.
      setTimeout(() => void this.#checkCrashed(id), 1500);
    } else if (event === "online" && s.status === "restarting") {
      const proc = await this.supervisor.describe(name);
      s.pid = proc?.pid ?? s.pid;
      if (s.pid) await this.rememberPids(id, [s.pid]);
      s.restarts = proc?.restarts ?? s.restarts + 1;
      this.#set(id, { status: "starting", attemptAt: Date.now() });
      void this.#readiness(id, s.generation, Date.now() + READY_TIMEOUT_MS);
    }
  }

  async #checkCrashed(id: string): Promise<void> {
    const s = this.peek(id);
    if (!s || s.stopRequested || s.status !== "restarting") return;
    const proc = await this.supervisor.describe(procName(id)).catch(() => null);
    if (!proc || proc.status === "errored" || proc.status === "stopped") {
      await this.#markCrashed(id, proc?.exitCode ?? null);
    }
  }

  /**
   * Runs under the project's lock, so a start the user clicks meanwhile (the UI shows
   * "crashing" as crashed) waits for the cleanup instead of being killed by it.
   */
  #markCrashed(id: string, exitCode: number | null): Promise<void> {
    const s = this.state(id);
    const gen = s.generation; // the run that crashed; anything newer isn't ours to clean up
    return this.#locked(id, () => this.#doMarkCrashed(id, s, gen, exitCode));
  }

  async #doMarkCrashed(id: string, s: RunState, gen: number, exitCode: number | null): Promise<void> {
    const st = s.status as string;
    if (s.generation !== gen || s.stopRequested || st === "stopped" || st === "stopping" || st === "crashed" || st === "crashing") return;
    (s as { status: string }).status = "crashing"; // claim before the diagnosis await
    let error = `crashed${exitCode !== null ? ` (exit code ${exitCode})` : ""} after ${s.restarts} restarts`;
    const diag = await this.diagnose(id);
    // A stop() bumps the generation before queueing behind us; it does the cleanup.
    if (s.generation !== gen) return;
    if (diag) {
      error = diag.error;
      if (diag.conflict) s.conflict = diag.conflict;
    } else if (s.icloudOffloaded) {
      error =
        "macOS couldn't read files iCloud has offloaded to save space (\"Resource deadlock avoided\"). " +
        "Delete node_modules and install again to fix it now; to stop it recurring, move the project out of " +
        "~/Documents or ~/Desktop, or turn off Optimize Mac Storage in iCloud Drive settings.";
    }
    // Record the crash in one synchronous block so observers never see "crashed" without its event.
    if (s.runId) this.registry.endRun(s.runId, "crash", exitCode);
    this.registry.addEvent("crash", id, { exitCode, restarts: s.restarts, error });
    this.#set(id, { status: "crashed", error, runId: null, pid: null, ports: [], primaryPort: null });
    this.emit("notify", { projectId: id, kind: "crash", title: `${id} crashed`, body: error });
    this.emit("routes");
    // Drop the errored entry (and anything left of its process group).
    await this.supervisor.delete(procName(id)).catch(() => undefined);
    await this.#killKnown(s);
  }

  /** Recognise common causes of a crash in recent output, so the UI can offer a fix. */
  async diagnose(id: string): Promise<{ error: string; conflict?: PortConflict } | null> {
    const recent = this.logs.read(id, 80).map(stripAnsi).join("\n");
    const inUse = /EADDRINUSE[^\n]*?:(\d{2,5})/.exec(recent);
    if (inUse) {
      const port = Number(inUse[1]);
      const holder = (await this.portListeners(0).catch(() => [])).find((l) => l.port === port);
      if (!holder) return { error: `port ${port} was in use (EADDRINUSE)` };
      const cwd = await this.plat.processCwd(holder.pid);
      return {
        error: `port ${port} is held by ${holder.command} (PID ${holder.pid}${cwd ? `, ${tildify(cwd)}` : ""})`,
        conflict: { port, pid: holder.pid, command: holder.command, cwd },
      };
    }
    const missing = /Cannot find module '([^']+)'/.exec(recent);
    if (missing) return { error: `cannot find module '${missing[1]}' (missing dependency? try Install deps)` };
    if (/JavaScript heap out of memory/i.test(recent)) return { error: "ran out of memory (JavaScript heap)" };
    return null;
  }

  /** Periodic check: supervisor status, port drift, laptop sleep/wake. */
  async #tick(): Promise<void> {
    const now = Date.now();
    const woke = now - this.#lastTick > 60_000;
    this.#lastTick = now;
    let procs: SupervisedProc[];
    try {
      procs = await this.supervisor.list();
    } catch (err) {
      this.log.error({ err }, "supervisor list failed; reconnecting");
      try {
        await this.supervisor.disconnect();
        await this.supervisor.connect();
      } catch {
        /* next tick */
      }
      return;
    }
    const byName = new Map(procs.map((p) => [p.name, p]));
    for (const [id, s] of this.#state) {
      if (s.status === "stopped" || s.status === "stopping" || s.status === "crashed") continue;
      if (this.#locks.has(id)) continue; // a start/stop is in progress and owns the state
      const proc = byName.get(procName(id));
      if (!proc || proc.status === "errored") {
        await this.#markCrashed(id, proc?.exitCode ?? null);
        continue;
      }
      if (proc.pid && proc.pid !== s.pid) {
        s.pid = proc.pid;
        await this.rememberPids(id, [proc.pid]);
      }
      s.restarts = proc.restarts;
      // Recover if the "online" event was missed (e.g. it came while a start/stop held the lock).
      if (s.status === "restarting" && proc.status === "online" && now - (s.restartingAt ?? 0) > 3000) {
        this.#set(id, { status: "starting", restartingAt: null, attemptAt: Date.now() });
        void this.#readiness(id, s.generation, Date.now() + READY_TIMEOUT_MS);
        continue;
      }
      if (s.status === "running" || s.status === "unhealthy") {
        // Every 15s, or immediately after a sleep/wake gap.
        if (woke || Math.floor(now / 5000) % 3 === 0) {
          await this.detectPorts(id).catch(() => undefined);
          const ok = await this.#isReady(id).catch(() => false);
          if (ok && s.status === "unhealthy") this.#set(id, { status: "running", error: null });
          if (!ok && s.status === "running" && s.ports.length === 0) {
            this.#set(id, { status: "unhealthy", error: "no longer listening on any port" });
          }
        }
      }
    }
    if (woke) this.emit("routes");
  }

  // ---- stop ------------------------------------------------------------------------

  stop(id: string, reason: StopReason, source: EventSource = "core"): Promise<void> {
    // Bump now so an in-flight start bails out at its next checkpoint; then queue behind it.
    this.state(id).generation++;
    this.#stopSeq.set(id, (this.#stopSeq.get(id) ?? 0) + 1);
    return this.#locked(id, () => this.#stop(id, reason, source));
  }

  async #stop(id: string, reason: StopReason, source: EventSource): Promise<void> {
    const s = this.state(id);
    const name = procName(id);
    s.stopRequested = true;
    s.generation++;
    this.#set(id, { status: "stopping" });
    this.emit("routes");

    if (s.pid) await this.rememberPids(id, await processTree(s.pid, 0));
    const ports = new Set([...s.ports, ...(s.expectedPort ? [s.expectedPort] : [])]);
    const p = this.registry.resolved(id);

    try {
      await this.supervisor.delete(name);
    } catch (err) {
      this.log.error({ err, id }, "supervisor delete failed");
    }
    // Anything left from the tree is ours: kill it (children that left the process group).
    await this.#killKnown(s);

    // Make sure the ports are actually free.
    const deadline = Date.now() + STOP_PORT_WAIT_MS;
    while (ports.size && Date.now() < deadline) {
      const held = (await this.portListeners(0)).filter((l) => ports.has(l.port));
      if (!held.length) break;
      for (const l of held) {
        if (s.knownPids.has(l.pid)) {
          kill(l.pid);
          continue;
        }
        const cwd = await this.plat.processCwd(l.pid);
        if (cwd && p && (cwd === p.path || cwd.startsWith(`${p.path}${path.sep}`))) {
          kill(l.pid);
          this.registry.addEvent("orphan_killed", id, { pid: l.pid, port: l.port, command: l.command });
          this.log.warn({ id, pid: l.pid, port: l.port }, "killed orphan holding the project's port");
        }
      }
      await sleep(200);
    }

    if (s.runId) this.registry.endRun(s.runId, reason);
    if (reason === "user" || reason === "profile") this.registry.kvSet(`stoppedByUser:${id}`, String(Date.now()));
    this.registry.addEvent("stop", id, { reason }, source);
    this.logs.note(id, `stopped (${reason})`);
    Object.assign(s, { ...fresh(), generation: s.generation, nodeVersion: s.nodeVersion });
    this.emit("update", id);
    this.emit("routes");
  }

  /** SIGKILL survivors of a run's tree, skipping any pid that now belongs to another process. */
  async #killKnown(s: RunState): Promise<void> {
    const rows = await snapshot(0).catch(() => null);
    if (!rows) return;
    for (const [pid, start] of s.knownPids) {
      if (pid !== process.pid && sameProcess(rows, pid, start)) kill(pid, "SIGKILL");
    }
  }

  async restart(id: string, opts: StartOptions = {}): Promise<StartOutcome> {
    const s = this.state(id);
    if (s.status !== "stopped" && s.status !== "crashed") await this.stop(id, "user", opts.source);
    this.registry.addEvent("restart", id, null, opts.source ?? "core");
    return this.start(id, opts);
  }

  // ---- install job -----------------------------------------------------------------

  /** Run `<pm> install` as a one-off supervised job with streamed logs. */
  async install(id: string, source: EventSource = "core"): Promise<{ ok: boolean; error?: string }> {
    const p = this.registry.resolved(id);
    if (!p) return { ok: false, error: `unknown project "${id}"` };
    const s = this.state(id);
    if (s.installing) return { ok: true };
    const files = this.logs.ensureDir(id);
    const cwd = p.rootPath;
    const command = p.hints.installCommand ?? `${p.packageManager} install`;
    if (p.packageManager === "none" || p.packageManager === "pip") return { ok: false, error: `don't know how to install dependencies for ${id}` };
    const req = nodeVersionRequest(p.path, p.rootPath);
    const wrapped = wrapNodeVersion(command, req?.version ?? null, this.registry.config.current.settings.nodeVersionManager, this.#tools);
    // A missing Node version goes first; dependencies follow if they're missing too.
    const node = this.missingNode(p);
    const deps = !node || projectNeedsInstall(p);
    const script = node ? (deps ? `${node.install} && ${wrapped.command}` : node.install) : wrapped.command;
    const shown = node ? `${node.manager} install ${node.version}${deps ? ` && ${command}` : ""}` : command;
    const what = node ? (deps ? `Node ${node.version} and dependencies` : `Node ${node.version}`) : "dependencies";
    this.logs.note(id, `installing ${what} in ${tildify(cwd)}: ${shown}`);
    await this.supervisor.delete(`${INSTALL_PREFIX}${id}`);
    await this.supervisor.start({
      name: `${INSTALL_PREFIX}${id}`,
      cwd,
      script: this.shell,
      args: ["-c", script],
      env: { ...cleanEnv(process.env), PATH: this.#userPath, FORCE_COLOR: "1", CI: "1" },
      autorestart: false,
      killTimeoutMs: 3000,
      out: files.out,
      err: files.err,
      combined: files.combined,
    });
    this.#set(id, { installing: true, error: `Installing ${what}…` });
    this.#installStarted.set(id, Date.now());
    this.registry.addEvent("install", id, { command: shown }, source);
    return { ok: true };
  }

  async #onInstallEvent(name: string, event: string, exitCode: number | null): Promise<void> {
    if (event !== "exit") return;
    const id = name.slice(INSTALL_PREFIX.length);
    await this.supervisor.delete(name).catch(() => undefined);
    const ok = exitCode === 0;
    this.logs.note(id, ok ? "install finished" : `install failed (exit code ${exitCode})`);
    this.#set(id, { installing: false, error: ok ? null : `install failed (exit code ${exitCode})` });
    const durationMs = Date.now() - (this.#installStarted.get(id) ?? Date.now());
    this.#installStarted.delete(id);
    this.registry.addEvent(
      ok ? "install_done" : "install_failed",
      id,
      ok ? { exitCode, durationMs } : { exitCode, durationMs, error: `install exited with code ${exitCode}` },
    );
  }

  // ---- unknown processes ------------------------------------------------------------

  /** Kill an unknown gc:* process the user chose to remove. */
  async deleteUnknown(name: string): Promise<void> {
    if (!name.startsWith(PROC_PREFIX)) throw new Error("not a Ground Control process");
    await this.supervisor.delete(name);
    this.#unknown = this.#unknown.filter((u) => u.name !== name);
  }
}

function dialHost(address: string | null): string {
  if (!address || address === "*" || address === "0.0.0.0" || address === "127.0.0.1") return "127.0.0.1";
  if (address === "::" || address === "::1") return "::1";
  if (address.includes(":")) return address;
  return address;
}

/** GET a path and return the status code, or null if nothing answered. */
export function httpProbe(host: string, port: number, urlPath: string, timeoutMs: number): Promise<number | null> {
  return new Promise((resolve) => {
    const req = http.request(
      { host, port, path: urlPath, method: "GET", timeout: timeoutMs, headers: { host: `localhost:${port}`, accept: "text/html,*/*" } },
      (res) => {
        res.resume();
        resolve(res.statusCode ?? null);
      },
    );
    req.on("timeout", () => {
      req.destroy();
      resolve(null);
    });
    req.on("error", () => resolve(null));
    req.end();
  });
}

export function tildify(p: string): string {
  const home = process.env.HOME;
  return home && p.startsWith(home) ? `~${p.slice(home.length)}` : p;
}

export { shq };

function describeProbe(s: RunState): string {
  if (!s.primaryPort) return " (no listening port found)";
  if (s.lastProbeStatus === null) return ` (listening on ${s.primaryPort} but not answering HTTP)`;
  return ` (answers HTTP ${s.lastProbeStatus})`;
}

/** GET a path with a given Host header; returns status and up to 2KB of body. */
export function httpProbeBody(
  host: string,
  port: number,
  urlPath: string,
  timeoutMs: number,
  hostHeader: string,
): Promise<{ status: number; body: string } | null> {
  return new Promise((resolve) => {
    const req = http.request(
      { host, port, path: urlPath, method: "GET", timeout: timeoutMs, headers: { host: hostHeader, accept: "text/html,*/*" } },
      (res) => {
        let body = "";
        res.setEncoding("utf8");
        res.on("data", (d: string) => {
          if (body.length < 2048) body += d;
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
        res.on("error", () => resolve(null));
      },
    );
    req.on("timeout", () => {
      req.destroy();
      resolve(null);
    });
    req.on("error", () => resolve(null));
    req.end();
  });
}

/**
 * Collapse a block of lines that repeats back-to-back (a crash loop prints the
 * same stack each restart) into one copy plus a "(repeated N×)" note.
 */
export function collapseRepeats(lines: string[]): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    let collapsed = false;
    for (let len = 1; len <= 30 && i + 2 * len <= lines.length; len++) {
      let reps = 1;
      while (i + (reps + 1) * len <= lines.length && lines.slice(i, i + len).every((l, k) => l === lines[i + reps * len + k])) reps++;
      if (reps > 1) {
        out.push(...lines.slice(i, i + len), `… (the ${len === 1 ? "line above" : `${len} lines above`} repeated ${reps}×)`);
        i += reps * len;
        collapsed = true;
        break;
      }
    }
    if (!collapsed) out.push(lines[i++]!);
  }
  return out;
}
