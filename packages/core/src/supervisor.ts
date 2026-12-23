import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { groupAlive, isAlive, kill, sameProcess, sleep, snapshot, startTimes, treeOf } from "./proc.js";

/**
 * Ground Control's own process supervisor (replaces PM2).
 *
 * Every managed process is spawned detached, in its own session and process group,
 * with stdin ignored and stdout/stderr written straight to log files through file
 * descriptors. Nothing ties a child to the core process, so dev servers and Caddy keep
 * running while core restarts, crashes or is upgraded. The process table is persisted
 * (pid + exact start time + spec) so a new core re-adopts what is still running and
 * treats what died meanwhile as an exit, subject to the restart policy.
 */

export type ProcStatus = "online" | "stopping" | "stopped" | "errored" | "waiting restart";

export interface ProcSpec {
  /** Unique name, e.g. "gc:blog", "gcjob:install:blog", "groundcontrol-caddy". */
  name: string;
  /** Executable to run (absolute path, or found on env.PATH). */
  script: string;
  args?: string[];
  cwd: string;
  env: Record<string, string>;
  /** Restart after an unexpected exit (default true). Jobs set false. */
  autorestart?: boolean;
  /** Give up ("errored") after this many quick exits in a row (default 10). */
  maxRestarts?: number;
  /** An exit sooner than this after a (re)start counts as a quick exit (default 10s). */
  minUptimeMs?: number;
  /** First restart delay; grows ×1.5 per quick exit up to 15s (default 1s). */
  restartDelayMs?: number;
  /** SIGTERM → SIGKILL grace period when stopping (default 3s). */
  killTimeoutMs?: number;
  /** Restart when the process tree's RSS exceeds this many bytes. */
  maxMemoryBytes?: number;
  /** stdout file (default <dir>/logs/<name>-out.log). */
  out?: string;
  /** stderr file (default <dir>/logs/<name>-err.log). */
  err?: string;
  /** Optional file receiving both streams, written by core while it runs. */
  combined?: string;
}

export interface SupervisedProc {
  name: string;
  pid: number;
  status: ProcStatus;
  /** Restarts by the supervisor since the process was started. */
  restarts: number;
  /** Quick exits in a row (reset by a run longer than minUptime). */
  unstableRestarts: number;
  uptimeAt: number | null;
  cwd: string | null;
  exitCode: number | null;
  /** PORT from the process's environment (what Ground Control started it with). */
  envPort: number | null;
}

export interface SupervisorLogEvent {
  name: string;
  stream: "out" | "err";
  data: string;
  at: number;
}

export interface SupervisorProcEvent {
  name: string;
  /** "online" (spawned), "exit" (unexpected exit), "delete". */
  event: string;
  exitCode: number | null;
  at: number;
  /** Why the supervisor ended the process itself (e.g. "memory"). */
  reason?: string;
}

export interface SupervisorEvents {
  log: [SupervisorLogEvent];
  proc: [SupervisorProcEvent];
  disconnected: [];
}

interface Rec {
  spec: ProcSpec & { out: string; err: string };
  pid: number;
  /** Start time of `pid` in epoch seconds (ps lstart precision), to detect PID reuse. */
  startSec: number | null;
  status: ProcStatus;
  restarts: number;
  unstable: number;
  /** Consecutive quick restarts, for the backoff delay. */
  backoff: number;
  uptimeAt: number | null;
  exitCode: number | null;
  /** How far core has read each log file (bytes). */
  offsets: { out: number; err: number };
}

interface Live {
  child: ChildProcess | null;
  timer: NodeJS.Timeout | null;
  tails: Tail[];
  combinedFd: number | null;
}

const TABLE_VERSION = 1;
const BACKOFF_CAP_MS = 15_000;
/** A run this long resets the backoff delay. */
const BACKOFF_RESET_MS = 30_000;
export const LOG_ROTATE_BYTES = 10 * 1024 * 1024;
const CATCHUP_MAX_BYTES = 1024 * 1024;
/** `sh -c` wrapper for jobs: record the exit code even if core is down when it exits. */
const EXIT_WRAPPER = 'f=$1; shift; "$@"; rc=$?; printf %s "$rc" > "$f"; exit $rc';

export interface SupervisorOptions {
  /** Liveness/log poll interval (default 1000ms). */
  pollMs?: number;
  rotateBytes?: number;
  /** Non-fatal problems (unreadable table, failed restarts). */
  onWarn?: (msg: string, err?: unknown) => void;
  /** How long a live adopted pid's start time must keep disagreeing before it counts as reused (default 60s). */
  reuseConfirmMs?: number;
  /** Start-time lookup (tests inject skew). */
  startTimes?: typeof startTimes;
}

/** A poll gap this long means the machine slept (timers don't fire while asleep). */
const WAKE_GAP_MS = 5_000;
/** After a wake, ps start times can be off for a while: don't judge adopted pids by them. */
const WAKE_SETTLE_MS = 60_000;

export class Supervisor extends EventEmitter<SupervisorEvents> {
  readonly dir: string;
  readonly tableFile: string;
  #recs = new Map<string, Rec>();
  #live = new Map<string, Live>();
  #connected = false;
  #poll: NodeJS.Timeout | null = null;
  #ticks = 0;
  #saveTimer: NodeJS.Timeout | null = null;
  #pollMs: number;
  #rotateBytes: number;
  #warn: (msg: string, err?: unknown) => void;
  #memChecking = false;
  #lastPoll = 0;
  #settleUntil = 0;
  /** Adopted procs whose pid is alive but whose start time disagreed: when it was first seen. */
  #mismatchSince = new Map<string, number>();
  #reuseConfirmMs: number;
  #startTimes: typeof startTimes;

  constructor(dir: string, opts: SupervisorOptions = {}) {
    super();
    this.dir = dir;
    this.tableFile = path.join(dir, "procs.json");
    this.#pollMs = opts.pollMs ?? 1000;
    this.#rotateBytes = opts.rotateBytes ?? LOG_ROTATE_BYTES;
    this.#warn = opts.onWarn ?? (() => undefined);
    this.#reuseConfirmMs = opts.reuseConfirmMs ?? 60_000;
    this.#startTimes = opts.startTimes ?? startTimes;
  }

  get connected(): boolean {
    return this.#connected;
  }

  // ---- lifecycle of the supervisor itself ----------------------------------------

  /** Load the process table, re-adopt live processes and handle ones that died meanwhile. */
  async connect(opts: { restartDead?: boolean } = {}): Promise<void> {
    if (this.#connected) return;
    const restartDead = opts.restartDead ?? true;
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    this.#recs = new Map(readTable(this.tableFile, this.#warn).map((r) => [r.spec.name, r]));
    const pids = [...this.#recs.values()].filter((r) => r.pid > 0).map((r) => r.pid);
    const starts = await this.#startTimes(pids);
    this.#connected = true;
    const respawn: Rec[] = [];
    for (const rec of [...this.#recs.values()]) {
      const live = rec.pid > 0 && this.#matches(rec, starts);
      if (rec.status === "stopping") {
        // Core went away in the middle of a stop: finish it.
        if (live) await this.#killGroup(rec);
        this.#recs.delete(rec.spec.name);
        continue;
      }
      if (rec.status !== "online" && rec.status !== "waiting restart") continue;
      if (live && rec.status === "online") {
        this.#adopt(rec);
        continue;
      }
      // Died while core was down (or was waiting for a restart when core stopped).
      if (!restartDead) {
        rec.pid = 0;
        rec.status = "stopped";
        continue;
      }
      if (rec.status === "online") {
        // Pick up what it printed before dying (its crash output) before handling the exit.
        this.#startTails(rec, this.#liveFor(rec));
        if (this.#afterExit(rec, readExitFile(this.#exitFile(rec)), { deferRestart: true })) respawn.push(rec);
      } else respawn.push(rec);
    }
    // Restart before returning, so callers listing processes see them online.
    for (const rec of respawn) await this.#respawn(rec);
    this.#save();
    this.#poll = setInterval(() => this.#onPoll(), this.#pollMs);
    this.#poll.unref();
  }

  /** Stop watching. Managed processes keep running and are re-adopted by the next connect(). */
  async disconnect(): Promise<void> {
    if (!this.#connected) return;
    if (this.#poll) clearInterval(this.#poll);
    this.#poll = null;
    for (const [name, live] of this.#live) {
      const rec = this.#recs.get(name);
      if (rec) this.#drain(rec);
      this.#closeLive(live);
    }
    this.#live.clear();
    this.#saveNow();
    this.#connected = false;
    this.emit("disconnected");
  }

  // ---- commands --------------------------------------------------------------------

  async start(spec: ProcSpec): Promise<void> {
    if (!this.#connected) throw new Error("supervisor is not connected");
    if (this.#recs.has(spec.name)) await this.delete(spec.name);
    const logs = path.join(this.dir, "logs");
    const rec: Rec = {
      spec: { ...spec, out: spec.out ?? path.join(logs, `${safe(spec.name)}-out.log`), err: spec.err ?? path.join(logs, `${safe(spec.name)}-err.log`) },
      pid: 0,
      startSec: null,
      status: "online",
      restarts: 0,
      unstable: 0,
      backoff: 0,
      uptimeAt: null,
      exitCode: null,
      offsets: { out: 0, err: 0 },
    };
    this.#recs.set(spec.name, rec);
    try {
      await this.#spawn(rec);
    } catch (err) {
      this.#recs.delete(spec.name);
      this.#closeLive(this.#live.get(spec.name));
      this.#live.delete(spec.name);
      this.#save();
      throw err;
    }
  }

  /** Stop (whole process group, SIGKILL after killTimeout) and forget a process. Missing is fine. */
  async delete(name: string): Promise<void> {
    const rec = this.#recs.get(name);
    if (!rec) return;
    const live = this.#live.get(name);
    if (live?.timer) clearTimeout(live.timer);
    if (live) live.timer = null;
    if (rec.pid > 0 && rec.status !== "stopped" && rec.status !== "errored") {
      rec.status = "stopping";
      this.#saveNow();
      await this.#killGroup(rec);
    }
    this.#drain(rec);
    this.#closeLive(this.#live.get(name));
    this.#live.delete(name);
    if (this.#recs.get(name) === rec) this.#recs.delete(name);
    this.#saveNow();
    this.emit("proc", { name, event: "delete", exitCode: rec.exitCode, at: Date.now() });
  }

  async restart(name: string): Promise<void> {
    const rec = this.#recs.get(name);
    if (!rec) throw new Error(`process or namespace ${name} not found`);
    const live = this.#live.get(name);
    if (live?.timer) clearTimeout(live.timer);
    if (live) live.timer = null;
    if (rec.pid > 0 && rec.status === "online") {
      rec.status = "stopping";
      await this.#killGroup(rec);
    }
    rec.restarts++;
    rec.unstable = 0;
    rec.backoff = 0;
    await this.#spawn(rec);
  }

  async list(): Promise<SupervisedProc[]> {
    return [...this.#recs.values()].map(view);
  }

  async describe(name: string): Promise<SupervisedProc | null> {
    const r = this.#recs.get(name);
    return r ? view(r) : null;
  }

  /** The table is written on every change; this forces a write (e.g. before exit). */
  async dump(): Promise<void> {
    this.#saveNow();
  }

  // ---- spawning --------------------------------------------------------------------

  #exitFile(rec: Rec): string {
    return path.join(this.dir, "exit", `${safe(rec.spec.name)}.code`);
  }

  async #spawn(rec: Rec): Promise<void> {
    const { spec } = rec;
    fs.mkdirSync(path.dirname(spec.out), { recursive: true });
    fs.mkdirSync(path.dirname(spec.err), { recursive: true });
    let script = spec.script;
    let args = spec.args ?? [];
    if (spec.autorestart === false) {
      const exitFile = this.#exitFile(rec);
      fs.mkdirSync(path.dirname(exitFile), { recursive: true });
      fs.rmSync(exitFile, { force: true });
      args = ["-c", EXIT_WRAPPER, "groundcontrol-job", exitFile, script, ...args];
      script = "/bin/sh";
    }
    // O_APPEND descriptors: the child's writes always land at the end, so copy-truncate
    // rotation is safe, and nothing breaks when core (the reader) goes away.
    // Remember where the files end now, so the tail starts exactly at the child's first byte.
    for (const stream of ["out", "err"] as const) {
      try {
        rec.offsets[stream] = fs.statSync(stream === "out" ? spec.out : spec.err).size;
      } catch {
        rec.offsets[stream] = 0;
      }
    }
    const outFd = fs.openSync(spec.out, "a");
    const errFd = spec.err === spec.out ? outFd : fs.openSync(spec.err, "a");
    let child: ChildProcess;
    try {
      child = spawn(script, args, { cwd: spec.cwd, env: spec.env, detached: true, stdio: ["ignore", outFd, errFd] });
    } finally {
      fs.closeSync(outFd);
      if (errFd !== outFd) fs.closeSync(errFd);
    }
    if (!child.pid) {
      const err = await new Promise<Error>((resolve) => {
        child.once("error", resolve);
        setTimeout(() => resolve(new Error("spawn failed")), 1000).unref();
      });
      throw new Error(`could not start ${spec.name}: ${err.message}`);
    }
    child.on("error", () => undefined);
    child.unref();
    const now = Date.now();
    rec.pid = child.pid;
    rec.startSec = Math.round(now / 1000);
    rec.uptimeAt = now;
    rec.status = "online";
    rec.exitCode = null;
    const live = this.#liveFor(rec);
    live.child = child;
    child.once("exit", (code) => {
      if (live.child !== child) return;
      live.child = null;
      if (rec.pid !== child.pid || rec.status !== "online") return; // being stopped/restarted
      this.#afterExit(rec, code);
    });
    this.#startTails(rec, live);
    this.#saveNow();
    this.emit("proc", { name: spec.name, event: "online", exitCode: null, at: now });
  }

  #respawn(rec: Rec): Promise<void> {
    rec.restarts++;
    return this.#spawn(rec).catch((err) => {
      this.#warn(`restart of ${rec.spec.name} failed`, err);
      rec.pid = 0;
      rec.status = "errored";
      this.#saveNow();
      this.emit("proc", { name: rec.spec.name, event: "exit", exitCode: null, at: Date.now() });
    });
  }

  /**
   * Apply the restart policy after an exit we didn't ask for. With `deferRestart`, returns
   * true instead of scheduling the restart (the caller restarts it right away).
   */
  #afterExit(rec: Rec, exitCode: number | null, opts: { deferRestart?: boolean; reason?: string } = {}): boolean {
    const now = Date.now();
    this.#drain(rec);
    const uptime = rec.uptimeAt ? now - rec.uptimeAt : 0;
    reapGroup(rec.pid);
    rec.pid = 0;
    rec.startSec = null;
    rec.exitCode = exitCode;
    const live = this.#liveFor(rec);
    const event: SupervisorProcEvent = { name: rec.spec.name, event: "exit", exitCode, at: now, ...(opts.reason ? { reason: opts.reason } : {}) };
    if (rec.spec.autorestart === false) {
      rec.status = "stopped";
      this.#stopTails(live);
      this.#saveNow();
      this.emit("proc", event);
      return false;
    }
    if (uptime >= (rec.spec.minUptimeMs ?? 10_000)) rec.unstable = 0;
    else rec.unstable++;
    if (uptime >= BACKOFF_RESET_MS) rec.backoff = 0;
    if (rec.unstable > (rec.spec.maxRestarts ?? 10)) {
      rec.status = "errored";
      this.#stopTails(live);
      this.#saveNow();
      this.emit("proc", event);
      return false;
    }
    rec.status = "waiting restart";
    const delay = Math.min(BACKOFF_CAP_MS, (rec.spec.restartDelayMs ?? 1000) * 1.5 ** rec.backoff);
    rec.backoff++;
    this.#saveNow();
    this.emit("proc", event);
    if (opts.deferRestart) return true;
    if (live.timer) clearTimeout(live.timer);
    live.timer = setTimeout(() => {
      live.timer = null;
      if (this.#recs.get(rec.spec.name) !== rec || rec.status !== "waiting restart" || !this.#connected) return;
      void this.#respawn(rec);
    }, delay);
    return false;
  }

  /** Watch a process this instance didn't spawn (left running by a previous core). */
  #adopt(rec: Rec): void {
    const live = this.#liveFor(rec);
    live.child = null;
    this.#startTails(rec, live);
  }

  #matches(rec: Rec, starts: Map<number, number> | null): boolean {
    if (!starts) return isAlive(rec.pid); // ps unavailable: best effort
    const t = starts.get(rec.pid);
    return t !== undefined && (rec.startSec === null || Math.abs(t - rec.startSec) <= 2);
  }

  /**
   * SIGTERM the process group (plus descendants that left it), SIGKILL whatever is left
   * after killTimeout. Never signals a pid that now belongs to another process.
   */
  async #killGroup(rec: Rec): Promise<void> {
    const pid = rec.pid;
    if (pid <= 1) return;
    const own = this.#live.get(rec.spec.name)?.child?.pid === pid;
    if (!own) {
      const starts = await this.#startTimes([pid]);
      if (!this.#matches(rec, starts)) return; // already gone, or the pid was reused
    }
    const rows = await snapshot(0).catch(() => null);
    const tree = rows ? treeOf(rows, pid).map((p) => [p, rows.get(p)!.start] as const) : [];
    const stray = tree.filter(([p]) => p !== pid && p !== process.pid);
    kill(-pid, "SIGTERM");
    for (const [p] of stray) kill(p, "SIGTERM");
    const strayAlive = async () => {
      if (!stray.length) return false;
      const now = await snapshot(0).catch(() => null);
      return now ? stray.some(([p, start]) => sameProcess(now, p, start)) : false;
    };
    const deadline = Date.now() + (rec.spec.killTimeoutMs ?? 3000);
    while (Date.now() < deadline) {
      if (!groupAlive(pid) && !(await strayAlive())) return;
      await sleep(100);
    }
    kill(-pid, "SIGKILL");
    const now = await snapshot(0).catch(() => null);
    for (const [p, start] of stray) if (!now || sameProcess(now, p, start)) kill(p, "SIGKILL");
    for (let i = 0; i < 20 && groupAlive(pid); i++) await sleep(50);
  }

  // ---- logs ------------------------------------------------------------------------

  #liveFor(rec: Rec): Live {
    let live = this.#live.get(rec.spec.name);
    if (!live) this.#live.set(rec.spec.name, (live = { child: null, timer: null, tails: [], combinedFd: null }));
    return live;
  }

  /** Follow the log files from rec.offsets (for an adopted process: where the last core stopped). */
  #startTails(rec: Rec, live: Live): void {
    this.#stopTails(live);
    if (rec.spec.combined) {
      fs.mkdirSync(path.dirname(rec.spec.combined), { recursive: true });
      live.combinedFd = fs.openSync(rec.spec.combined, "a");
    }
    const streams: ("out" | "err")[] = rec.spec.err === rec.spec.out ? ["out"] : ["out", "err"];
    for (const stream of streams) {
      const file = stream === "out" ? rec.spec.out : rec.spec.err;
      let size = 0;
      try {
        size = fs.statSync(file).size;
      } catch {
        /* created by the child */
      }
      // Catch up on at most the last 1MB of what a previous core missed.
      let offset = rec.offsets[stream];
      if (offset > size) offset = 0;
      if (size - offset > CATCHUP_MAX_BYTES) offset = size - CATCHUP_MAX_BYTES;
      rec.offsets[stream] = offset;
      const tail = new Tail(file, offset, (data, newOffset) => {
        rec.offsets[stream] = newOffset;
        if (live.combinedFd !== null) {
          try {
            fs.writeSync(live.combinedFd, data);
          } catch {
            /* disk full etc.: live view still works */
          }
        }
        this.emit("log", { name: rec.spec.name, stream, data, at: Date.now() });
        this.#saveSoon();
      });
      live.tails.push(tail);
      tail.read();
    }
  }

  #drain(rec: Rec): void {
    for (const t of this.#live.get(rec.spec.name)?.tails ?? []) t.read();
  }

  #stopTails(live: Live): void {
    for (const t of live.tails) t.close();
    live.tails = [];
    if (live.combinedFd !== null) {
      try {
        fs.closeSync(live.combinedFd);
      } catch {
        /* ignore */
      }
    }
    live.combinedFd = null;
  }

  #closeLive(live: Live | undefined): void {
    if (!live) return;
    if (live.timer) clearTimeout(live.timer);
    live.timer = null;
    live.child?.removeAllListeners("exit");
    live.child = null;
    this.#stopTails(live);
  }

  // ---- periodic work -----------------------------------------------------------------

  #onPoll(): void {
    this.#ticks++;
    const now = Date.now();
    if (this.#lastPoll && now - this.#lastPoll > Math.max(WAKE_GAP_MS, this.#pollMs * 5)) this.#settleUntil = now + WAKE_SETTLE_MS;
    this.#lastPoll = now;
    for (const rec of this.#recs.values()) {
      const live = this.#live.get(rec.spec.name);
      for (const t of live?.tails ?? []) t.read(true);
      // Adopted processes aren't our children: no exit event, so check liveness.
      if (rec.status === "online" && rec.pid > 0 && !live?.child && !isAlive(rec.pid)) {
        this.#afterExit(rec, readExitFile(this.#exitFile(rec)));
      }
    }
    if (this.#ticks % 10 === 0) this.#rotateLogs();
    if (this.#ticks % 30 === 0) void this.#verifyAdopted();
    if (this.#ticks % 5 === 0) void this.#checkMemory();
  }

  /** A pid that is still alive may have been reused: compare start times now and then. */
  async #verifyAdopted(): Promise<void> {
    const recs = [...this.#recs.values()].filter((r) => r.status === "online" && r.pid > 0 && !this.#live.get(r.spec.name)?.child);
    if (!recs.length) return;
    // Right after a sleep/wake, macOS can report shifted start times for every process.
    // Treating that as pid reuse would respawn live processes on top of themselves (a second
    // Caddy sharing the ports, dev servers crash-looping on EADDRINUSE).
    if (Date.now() < this.#settleUntil) return;
    const starts = await this.#startTimes(recs.map((r) => r.pid));
    if (!starts || Date.now() < this.#settleUntil) return;
    const now = Date.now();
    for (const rec of recs) {
      const name = rec.spec.name;
      if (rec.status !== "online" || this.#matches(rec, starts)) {
        this.#mismatchSince.delete(name);
        continue;
      }
      // Gone entirely: the liveness poll handles exits; here it's only reuse vs. a skewed clock.
      if (starts.has(rec.pid) && isAlive(rec.pid)) {
        const since = this.#mismatchSince.get(name);
        if (since === undefined) {
          this.#mismatchSince.set(name, now);
          continue;
        }
        if (now - since < this.#reuseConfirmMs) continue;
      }
      this.#mismatchSince.delete(name);
      this.#afterExit(rec, null);
    }
  }

  async #checkMemory(): Promise<void> {
    const recs = [...this.#recs.values()].filter((r) => r.spec.maxMemoryBytes && r.status === "online" && r.pid > 0);
    if (!recs.length || this.#memChecking) return;
    this.#memChecking = true;
    try {
      const rows = await snapshot(4000); // shared with the metrics sampler
      for (const rec of recs) {
        if (rec.status !== "online") continue;
        const rss = treeOf(rows, rec.pid).reduce((sum, p) => sum + (rows.get(p)?.rss ?? 0), 0);
        if (rss <= rec.spec.maxMemoryBytes!) continue;
        const live = this.#liveFor(rec);
        this.emit("log", {
          name: rec.spec.name,
          stream: "err",
          data: `[groundcontrol] restarting: memory ${Math.round(rss / 1048576)}MB is over the ${Math.round(rec.spec.maxMemoryBytes! / 1048576)}MB limit\n`,
          at: Date.now(),
        });
        rec.status = "stopping";
        await this.#killGroup(rec);
        live.child = null;
        if (this.#recs.get(rec.spec.name) !== rec || rec.status !== "stopping") continue;
        rec.status = "online";
        this.#afterExit(rec, null, { reason: "memory" });
      }
    } catch (err) {
      this.#warn("memory check failed", err);
    } finally {
      this.#memChecking = false;
    }
  }

  #rotateLogs(): void {
    for (const rec of this.#recs.values()) {
      const live = this.#live.get(rec.spec.name);
      const files: [string, "out" | "err" | null][] = [
        [rec.spec.out, "out"],
        [rec.spec.err, rec.spec.err === rec.spec.out ? null : "err"],
        ...(rec.spec.combined ? [[rec.spec.combined, null] as [string, null]] : []),
      ];
      for (const [file, stream] of files) {
        if (stream) for (const t of live?.tails ?? []) if (t.file === file) t.read();
        if (!rotateIfLarge(file, this.#rotateBytes)) continue;
        if (stream) {
          rec.offsets[stream] = 0;
          for (const t of live?.tails ?? []) if (t.file === file) t.reset();
        }
      }
    }
  }

  // ---- persistence --------------------------------------------------------------------

  #saveSoon(): void {
    if (this.#saveTimer) return;
    this.#saveTimer = setTimeout(() => {
      this.#saveTimer = null;
      this.#save();
    }, 10_000);
    this.#saveTimer.unref();
  }

  #saveNow(): void {
    if (this.#saveTimer) clearTimeout(this.#saveTimer);
    this.#saveTimer = null;
    this.#save();
  }

  #save(): void {
    try {
      fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
      const tmp = `${this.tableFile}.${process.pid}.tmp`;
      // The table holds each process's environment: owner-only.
      fs.writeFileSync(tmp, JSON.stringify({ version: TABLE_VERSION, procs: [...this.#recs.values()] }), { mode: 0o600 });
      fs.renameSync(tmp, this.tableFile);
    } catch (err) {
      this.#warn("could not save the process table", err);
    }
  }
}

/** Reads are synchronous, so every tail can share one buffer. */
const READ_BUF = Buffer.alloc(64 * 1024);

/** Follows one append-only log file by byte offset (fs.watch for latency, polled as a fallback). */
class Tail {
  #fd: number | null = null;
  #ino = 0;
  #decoder = new StringDecoder("utf8");
  #watcher: fs.FSWatcher | null = null;
  #pending: NodeJS.Timeout | null = null;
  #closed = false;

  constructor(
    readonly file: string,
    private offset: number,
    private readonly onData: (data: string, offset: number) => void,
  ) {
    try {
      this.#watcher = fs.watch(file, { persistent: false }, () => this.#soon());
      this.#watcher.on("error", () => undefined);
    } catch {
      /* no file yet, or watch unsupported: polling covers it */
    }
  }

  #soon(): void {
    if (this.#pending || this.#closed) return;
    this.#pending = setTimeout(() => {
      this.#pending = null;
      this.read();
    }, 50);
  }

  /** Open the file; with `recheck`, also notice it being replaced (deleted and recreated). */
  #open(recheck: boolean): boolean {
    if (this.#fd !== null && !recheck) return true;
    try {
      const st = fs.statSync(this.file);
      if (this.#fd !== null && st.ino === this.#ino) return true;
      if (this.#fd !== null) {
        // Replaced (deleted and recreated): start over on the new file.
        fs.closeSync(this.#fd);
        this.offset = 0;
      }
      this.#fd = fs.openSync(this.file, "r");
      this.#ino = st.ino;
      return true;
    } catch {
      return false;
    }
  }

  reset(): void {
    this.offset = 0;
  }

  /** Read what was appended. `recheck` (the periodic poll) also checks for a replaced file. */
  read(recheck = false): void {
    if (this.#closed || !this.#open(recheck)) return;
    const fd = this.#fd!;
    let size: number;
    try {
      size = fs.fstatSync(fd).size;
    } catch {
      return;
    }
    if (size < this.offset) this.offset = 0; // truncated (rotated)
    const buf = READ_BUF;
    let text = "";
    while (this.offset < size) {
      const n = fs.readSync(fd, buf, 0, Math.min(buf.length, size - this.offset), this.offset);
      if (n <= 0) break;
      this.offset += n;
      text += this.#decoder.write(buf.subarray(0, n));
      if (text.length > 256 * 1024) {
        this.onData(text, this.offset);
        text = "";
      }
    }
    if (text) this.onData(text, this.offset);
  }

  close(): void {
    this.#closed = true;
    if (this.#pending) clearTimeout(this.#pending);
    this.#watcher?.close();
    if (this.#fd !== null) {
      try {
        fs.closeSync(this.#fd);
      } catch {
        /* ignore */
      }
    }
    this.#fd = null;
  }
}

/**
 * Copy-truncate rotation: `file` → `file.1` → `file.2` when it is over `maxBytes`.
 * Writers use O_APPEND, so they carry on at the start of the truncated file.
 */
export function rotateIfLarge(file: string, maxBytes = LOG_ROTATE_BYTES, keep = 2): boolean {
  let size: number;
  try {
    size = fs.statSync(file).size;
  } catch {
    return false;
  }
  if (size <= maxBytes) return false;
  try {
    for (let i = keep - 1; i >= 1; i--) {
      if (fs.existsSync(`${file}.${i}`)) fs.renameSync(`${file}.${i}`, `${file}.${i + 1}`);
    }
    fs.copyFileSync(file, `${file}.1`);
    fs.truncateSync(file, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * After the group leader exited on its own, end what is left of its group (a server the
 * shell started, say) so a restart doesn't find the port taken: SIGTERM, then SIGKILL.
 */
function reapGroup(pgid: number): void {
  // A live pid means it was reused by an unrelated process: leave it alone.
  if (pgid <= 1 || isAlive(pgid) || !groupAlive(pgid)) return;
  kill(-pgid, "SIGTERM");
  setTimeout(() => {
    // Once every member is gone the id is free again; don't signal a new group.
    if (groupAlive(pgid) && !isAlive(pgid)) kill(-pgid, "SIGKILL");
  }, 1000).unref();
}

function readExitFile(file: string): number | null {
  try {
    const n = Number(fs.readFileSync(file, "utf8").trim());
    return Number.isInteger(n) ? n : null;
  } catch {
    return null;
  }
}

function view(r: Rec): SupervisedProc {
  const n = Number(r.spec.env.PORT);
  return {
    name: r.spec.name,
    pid: r.pid,
    status: r.status,
    restarts: r.restarts,
    unstableRestarts: r.unstable,
    uptimeAt: r.uptimeAt,
    cwd: r.spec.cwd,
    exitCode: r.exitCode,
    envPort: Number.isInteger(n) && n > 0 ? n : null,
  };
}

function safe(name: string): string {
  return name.replace(/[^A-Za-z0-9._-]/g, "_");
}

function readTable(file: string, warn: (msg: string, err?: unknown) => void): Rec[] {
  let text: string;
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    return [];
  }
  try {
    const parsed = JSON.parse(text) as { version?: number; procs?: Rec[] };
    if (parsed.version !== TABLE_VERSION || !Array.isArray(parsed.procs)) throw new Error(`unsupported table version ${parsed.version}`);
    return parsed.procs.filter((r) => r && r.spec && typeof r.spec.name === "string");
  } catch (err) {
    warn(`ignoring unreadable process table ${file}`, err);
    return [];
  }
}

/** Name and status of every process recorded in a supervisor table, without a running core. */
export async function listRecorded(dir: string): Promise<{ name: string; status: string }[]> {
  if (!fs.existsSync(path.join(dir, "procs.json"))) return [];
  const sup = new Supervisor(dir);
  await sup.connect({ restartDead: false });
  const list = (await sup.list()).map((p) => ({ name: p.name, status: p.status }));
  await sup.disconnect();
  return list;
}

/**
 * Stop every process recorded in a supervisor table without a running core
 * (`gctl core stop --all`, sandbox teardown). Returns the names it stopped.
 */
export async function stopAllRecorded(dir: string): Promise<string[]> {
  const sup = new Supervisor(dir);
  await sup.connect({ restartDead: false });
  const names = (await sup.list()).map((p) => p.name);
  for (const name of names) await sup.delete(name);
  await sup.disconnect();
  return names;
}
