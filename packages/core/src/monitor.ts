import { EventEmitter } from "node:events";
import fs from "node:fs";
import type { Logger } from "pino";
import type { Platform } from "./platform/index.js";
import { processTree, treeUsage } from "./proc.js";
import type { Registry } from "./registry.js";
import type { Runtime } from "./runtime.js";

export interface Sample {
  ts: number;
  cpu: number;
  mem: number;
}

const RING_MS = 30 * 60 * 1000;

export interface MetricsEvents {
  sample: [{ projectId: string; cpu: number; mem: number }[]];
  memWarning: [string];
}

/**
 * Samples CPU and RSS over each running project's whole process tree (§9).
 * PM2's numbers only cover the top process (often just the npm shell).
 */
export class MetricsSampler extends EventEmitter<MetricsEvents> {
  #ring = new Map<string, Sample[]>();
  #minute = new Map<string, { bucket: number; cpu: number[]; mem: number[] }>();
  #highSince = new Map<string, number>();
  #warned = new Set<string>();
  #timer: NodeJS.Timeout | null = null;
  #pruneTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly registry: Registry,
    private readonly runtime: Runtime,
    private readonly log: Logger,
  ) {
    super();
  }

  start(): void {
    const sec = this.registry.config.current.settings.metrics.sampleIntervalSec;
    this.#timer = setInterval(() => void this.sample(), sec * 1000);
    this.#pruneTimer = setInterval(() => this.prune(), 3600 * 1000);
    this.prune();
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
    if (this.#pruneTimer) clearInterval(this.#pruneTimer);
  }

  latest(id: string): Sample | null {
    return this.#ring.get(id)?.at(-1) ?? null;
  }

  history(id: string): Sample[] {
    return this.#ring.get(id) ?? [];
  }

  memWarning(id: string): boolean {
    return this.#warned.has(id);
  }

  clear(id: string): void {
    this.#ring.delete(id);
    this.#highSince.delete(id);
    this.#warned.delete(id);
    // Write the half-finished minute (so the graph keeps the run's tail) and let it go.
    const m = this.#minute.get(id);
    if (m) {
      this.#minute.delete(id);
      try {
        if (m.mem.length) this.#write(id, m);
      } catch (err) {
        this.log.debug({ err, id }, "final metrics write failed");
      }
    }
  }

  async sample(): Promise<void> {
    const now = Date.now();
    const out: { projectId: string; cpu: number; mem: number }[] = [];
    const warnBytes = this.registry.config.current.settings.metrics.memoryWarnMB * 1024 * 1024;
    for (const row of this.registry.list()) {
      const s = this.runtime.peek(row.id);
      if (!s || !s.pid || s.status === "stopped" || s.status === "stopping" || s.status === "crashed") {
        if (this.#ring.has(row.id) && (!s || s.status === "stopped")) this.clear(row.id);
        continue;
      }
      try {
        const tree = await processTree(s.pid);
        await this.runtime.rememberPids(row.id, tree);
        const { cpu, mem } = await treeUsage(tree);
        const sample = { ts: now, cpu: Math.round(cpu * 10) / 10, mem };
        let ring = this.#ring.get(row.id);
        if (!ring) this.#ring.set(row.id, (ring = []));
        ring.push(sample);
        while (ring.length && ring[0]!.ts < now - RING_MS) ring.shift();
        out.push({ projectId: row.id, cpu: sample.cpu, mem });
        this.#rollup(row.id, sample);

        // Memory warning after 10 minutes above the threshold.
        if (mem > warnBytes) {
          const since = this.#highSince.get(row.id) ?? now;
          this.#highSince.set(row.id, since);
          if (now - since > 10 * 60 * 1000 && !this.#warned.has(row.id)) {
            this.#warned.add(row.id);
            this.registry.addEvent("memory_warning", row.id, { mem });
            this.emit("memWarning", row.id);
          }
        } else {
          this.#highSince.delete(row.id);
          this.#warned.delete(row.id);
        }
      } catch (err) {
        this.log.debug({ err, id: row.id }, "sample failed");
      }
    }
    this.emit("sample", out);
  }

  #rollup(id: string, s: Sample): void {
    const bucket = Math.floor(s.ts / 60_000) * 60_000;
    let m = this.#minute.get(id);
    if (m && m.bucket !== bucket) {
      this.#write(id, m);
      m = undefined;
    }
    if (!m) this.#minute.set(id, (m = { bucket, cpu: [], mem: [] }));
    m.cpu.push(s.cpu);
    m.mem.push(s.mem);
  }

  #write(id: string, m: { bucket: number; cpu: number[]; mem: number[] }): void {
    const avg = (a: number[]) => a.reduce((x, y) => x + y, 0) / (a.length || 1);
    this.registry.db
      .prepare(
        "INSERT INTO metrics (project_id, ts, cpu_avg, mem_avg, mem_max) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET cpu_avg = excluded.cpu_avg, mem_avg = excluded.mem_avg, mem_max = excluded.mem_max",
      )
      .run(id, m.bucket, avg(m.cpu), Math.round(avg(m.mem)), Math.max(...m.mem));
  }

  prune(): void {
    const days = this.registry.config.current.settings.metrics.retentionDays;
    const cutoff = Date.now() - days * 24 * 3600 * 1000;
    this.registry.db.prepare("DELETE FROM metrics WHERE ts < ?").run(cutoff);
    this.registry.db.prepare("DELETE FROM activity WHERE ts < ?").run(cutoff);
    this.registry.db.prepare("DELETE FROM events WHERE ts < ?").run(Date.now() - 30 * 24 * 3600 * 1000);
    // Finished runs older than the events they belong to; open runs are never pruned.
    this.registry.db.prepare("DELETE FROM runs WHERE stopped_at IS NOT NULL AND stopped_at < ?").run(Date.now() - 30 * 24 * 3600 * 1000);
  }

  /** Time series for the API: in-memory ring for 1h (finer), SQLite rollups otherwise. */
  series(id: string, range: "1h" | "24h" | "7d"): { ts: number; cpu: number; mem: number; memMax?: number }[] {
    if (range === "1h") {
      const ring = this.history(id);
      const since = Date.now() - 3600 * 1000;
      const rows = this.registry.db
        .prepare("SELECT ts, cpu_avg AS cpu, mem_avg AS mem, mem_max AS memMax FROM metrics WHERE project_id = ? AND ts >= ? ORDER BY ts")
        .all(id, since) as { ts: number; cpu: number; mem: number; memMax: number }[];
      const firstRing = ring[0]?.ts ?? Infinity;
      return [...rows.filter((r) => r.ts < firstRing), ...ring];
    }
    const span = range === "24h" ? 24 * 3600 * 1000 : 7 * 24 * 3600 * 1000;
    const bucket = range === "24h" ? 5 * 60_000 : 60 * 60_000;
    return this.registry.db
      .prepare(
        `SELECT (ts / ?) * ? AS ts, AVG(cpu_avg) AS cpu, CAST(AVG(mem_avg) AS INTEGER) AS mem, MAX(mem_max) AS memMax
         FROM metrics WHERE project_id = ? AND ts >= ? GROUP BY ts / ? ORDER BY ts`,
      )
      .all(bucket, bucket, id, Date.now() - span, bucket) as { ts: number; cpu: number; mem: number; memMax: number }[];
  }

  /** RAM by project over a range, for the Insights stacked area. */
  memByProject(range: "24h" | "7d"): { ts: number; values: Record<string, number> }[] {
    const span = range === "24h" ? 24 * 3600 * 1000 : 7 * 24 * 3600 * 1000;
    const bucket = range === "24h" ? 10 * 60_000 : 2 * 3600_000;
    const rows = this.registry.db
      .prepare(
        `SELECT (ts / ?) * ? AS b, project_id AS id, CAST(AVG(mem_avg) AS INTEGER) AS mem
         FROM metrics WHERE ts >= ? GROUP BY b, project_id ORDER BY b`,
      )
      .all(bucket, bucket, Date.now() - span) as { b: number; id: string; mem: number }[];
    const map = new Map<number, Record<string, number>>();
    for (const r of rows) {
      let v = map.get(r.b);
      if (!v) map.set(r.b, (v = {}));
      v[r.id] = r.mem;
    }
    return [...map.entries()].map(([ts, values]) => ({ ts, values }));
  }
}

// ---- activity ------------------------------------------------------------------

const HMR_RE = /^\/(@vite\/|@react-refresh|__vite_ping|_next\/webpack-hmr|_next\/static\/webpack\/|__webpack_hmr|_nuxt\/hmr|__nuxt_|sockjs-node|ws$|hmr)/;

export interface ActivityEvents {
  activity: [string];
}

/**
 * Tails Caddy's JSON access log and counts real requests per project in
 * 1-minute buckets (§9). HMR/websocket traffic doesn't count as activity.
 */
export class ActivityTracker extends EventEmitter<ActivityEvents> {
  #offset = 0;
  #inode = 0;
  #buf = "";
  #timer: NodeJS.Timeout | null = null;
  #tabTimer: NodeJS.Timeout | null = null;
  #lastActive = new Map<string, number>();
  #counts = new Map<string, number>(); // `${id}|${bucket}` → n
  #tabs = new Map<string, boolean>();
  #hostMap = new Map<string, string>();

  constructor(
    private readonly file: string,
    private readonly registry: Registry,
    private readonly runtime: Runtime,
    private readonly plat: Platform,
    private readonly log: Logger,
  ) {
    super();
    // Seed lastActive from the DB so idle detection survives restarts.
    const rows = registry.db
      .prepare("SELECT project_id AS id, MAX(ts) AS ts FROM activity WHERE requests > 0 GROUP BY project_id")
      .all() as { id: string; ts: number }[];
    for (const r of rows) this.#lastActive.set(r.id, r.ts + 59_999);
  }

  setHosts(map: Map<string, string>): void {
    this.#hostMap = map;
  }

  lastActiveAt(id: string): number | null {
    return this.#lastActive.get(id) ?? null;
  }

  tabConnected(id: string): boolean {
    return this.#tabs.get(id) ?? false;
  }

  start(): void {
    try {
      const st = fs.statSync(this.file);
      this.#offset = st.size; // only new lines
      this.#inode = st.ino;
    } catch {
      /* created later */
    }
    this.#timer = setInterval(() => this.#read(), 2000);
    this.#tabTimer = setInterval(() => void this.#checkTabs(), 60_000);
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
    if (this.#tabTimer) clearInterval(this.#tabTimer);
    this.#flushCounts();
  }

  #read(): void {
    let st: fs.Stats;
    try {
      st = fs.statSync(this.file);
    } catch {
      return;
    }
    if (st.ino !== this.#inode || st.size < this.#offset) {
      this.#inode = st.ino;
      this.#offset = 0; // rotated
      this.#buf = "";
    }
    if (st.size === this.#offset) return;
    const fd = fs.openSync(this.file, "r");
    try {
      const len = Math.min(st.size - this.#offset, 8 * 1024 * 1024);
      const buf = Buffer.alloc(len);
      fs.readSync(fd, buf, 0, len, this.#offset);
      this.#offset += len;
      this.#buf += buf.toString("utf8");
    } finally {
      fs.closeSync(fd);
    }
    const lines = this.#buf.split("\n");
    this.#buf = lines.pop() ?? "";
    for (const line of lines) this.ingest(line);
    this.#flushCounts();
  }

  /** Handle one access-log JSON line. Public for tests. */
  ingest(line: string): void {
    if (!line.trim()) return;
    let entry: { ts?: number; request?: { host?: string; uri?: string; headers?: Record<string, string[]> } };
    try {
      entry = JSON.parse(line);
    } catch {
      return;
    }
    const host = entry.request?.host?.split(":")[0]?.toLowerCase();
    if (!host) return;
    const id = this.#hostMap.get(host);
    if (!id) return;
    const uri = entry.request?.uri ?? "/";
    const upgrade = entry.request?.headers?.Upgrade?.[0] ?? entry.request?.headers?.upgrade?.[0];
    if (upgrade?.toLowerCase() === "websocket" || HMR_RE.test(uri)) return;
    const ts = entry.ts ? Math.round(entry.ts * 1000) : Date.now();
    if (ts > (this.#lastActive.get(id) ?? 0)) this.#lastActive.set(id, ts);
    const key = `${id}|${Math.floor(ts / 60_000) * 60_000}`;
    this.#counts.set(key, (this.#counts.get(key) ?? 0) + 1);
    this.emit("activity", id);
  }

  #flushCounts(): void {
    if (!this.#counts.size) return;
    const stmt = this.registry.db.prepare(
      "INSERT INTO activity (project_id, ts, requests) VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET requests = requests + excluded.requests",
    );
    this.registry.db.transaction(() => {
      for (const [key, n] of this.#counts) {
        const [id, ts] = key.split("|");
        stmt.run(id, Number(ts), n);
      }
    })();
    this.#counts.clear();
  }

  /**
   * "A tab is connected": Caddy holds an upstream connection although no real
   * request arrived for over 2 minutes (longer than Caddy's idle keep-alive),
   * which means a long-lived HMR websocket.
   */
  async #checkTabs(): Promise<void> {
    for (const row of this.registry.list()) {
      const s = this.runtime.peek(row.id);
      if (!s || s.status !== "running" || !s.primaryPort) {
        if (this.#tabs.get(row.id)) this.#tabs.set(row.id, false);
        continue;
      }
      try {
        const conns = await this.plat.establishedTo(s.primaryPort);
        const fromCaddy = conns.some((c) => /caddy/i.test(c.command));
        const quiet = Date.now() - (this.#lastActive.get(row.id) ?? 0) > 2 * 60_000;
        const tab = fromCaddy && (quiet || this.#tabs.get(row.id) === true);
        if (tab !== (this.#tabs.get(row.id) ?? false)) {
          this.#tabs.set(row.id, tab);
          this.emit("activity", row.id);
        }
      } catch (err) {
        this.log.debug({ err }, "tab check failed");
      }
    }
  }
}

// ---- idle ----------------------------------------------------------------------

export interface IdleEvents {
  idle: [string];
}

/** Applies idle policies every 5 minutes (§9). */
export class IdleManager extends EventEmitter<IdleEvents> {
  #notified = new Set<string>();
  #timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly registry: Registry,
    private readonly runtime: Runtime,
    private readonly activity: ActivityTracker,
    private readonly log: Logger,
    private readonly now: () => number = Date.now,
  ) {
    super();
  }

  start(): void {
    this.#timer = setInterval(() => void this.check(), 5 * 60 * 1000);
  }

  stop(): void {
    if (this.#timer) clearInterval(this.#timer);
  }

  /** Activity time used for idle checks: the last real request, else when it started. */
  lastActive(id: string): number | null {
    const s = this.runtime.peek(id);
    const a = this.activity.lastActiveAt(id);
    const started = s?.startedAt ?? null;
    if (a !== null && started !== null) return Math.max(a, started);
    return a ?? started;
  }

  isIdle(id: string): boolean {
    const s = this.runtime.peek(id);
    if (!s || s.status !== "running" || !s.startedAt) return false;
    const thresholdMs = this.registry.config.current.settings.idle.thresholdHours * 3600 * 1000;
    const now = this.now();
    if (now - s.startedAt < thresholdMs) return false;
    const last = this.lastActive(id) ?? s.startedAt;
    return now - last > thresholdMs;
  }

  idleIds(): string[] {
    return this.registry.list().filter((r) => this.isIdle(r.id)).map((r) => r.id);
  }

  async check(): Promise<{ notified: string[]; stopped: string[] }> {
    const notified: string[] = [];
    const stopped: string[] = [];
    for (const row of this.registry.list()) {
      const idle = this.isIdle(row.id);
      if (!idle) {
        this.#notified.delete(row.id);
        continue;
      }
      const p = this.registry.resolve(row);
      if (p.idlePolicy === "never") continue;
      if (p.idlePolicy === "stop") {
        this.log.info({ id: row.id }, "stopping idle project");
        await this.runtime.stop(row.id, "idle");
        stopped.push(row.id);
        continue;
      }
      if (!this.#notified.has(row.id)) {
        this.#notified.add(row.id);
        this.registry.addEvent("idle", row.id, { lastActiveAt: this.lastActive(row.id) });
        this.emit("idle", row.id);
        notified.push(row.id);
      }
    }
    return { notified, stopped };
  }
}
