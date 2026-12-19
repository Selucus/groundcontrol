import { EventEmitter } from "node:events";
import type {
  EventRecord,
  EventSource,
  Framework,
  IdlePolicy,
  PackageManager,
  ProjectOverride,
  ProjectRegistryStatus,
  RunRecord,
  StopReason,
} from "@groundcontrol/shared";
import type { ConfigStore } from "./config/store.js";
import type { Db } from "./db/index.js";
import { expandHome } from "./paths.js";

export interface ProjectRow {
  id: string;
  path: string;
  name: string;
  parentId: string | null;
  framework: Framework;
  packageManager: PackageManager;
  scripts: Record<string, string>;
  status: ProjectRegistryStatus;
  assignedPort: number | null;
  discoveredAt: number | null;
  lastSeenAt: number | null;
  prevStatus: ProjectRegistryStatus | null;
  /** Run command found by discovery for non-npm projects (Python, Rojo…). */
  detectedCommand: string | null;
  hints: ProjectHints;
}

export interface ProjectHints {
  /** Where the detected command came from ("Procfile", "scripts/run_site.sh"…). */
  source?: string;
  healthPath?: string;
  installCommand?: string;
  /** Ports this project's dev server proxies to (its backends). */
  proxyPorts?: number[];
  /** Port a sibling frontend expects this backend on; used for its first allocation. */
  preferredPort?: number;
  /** origin's URL, remembered so a moved-and-renamed folder can still be relinked. */
  gitRemote?: string;
}

/** A registry row merged with its config.yaml override and settings defaults. */
export interface ResolvedProject extends ProjectRow {
  override: ProjectOverride;
  script: string | null;
  /** The configured port if pinned, else the assigned one. */
  port: number | null;
  groups: string[];
  aliases: string[];
  autostart: boolean;
  idlePolicy: IdlePolicy;
  preserveHost: boolean;
  portFlag: boolean;
  dependsOn: string[];
  agentProtected: boolean;
  hidden: boolean;
  env: Record<string, string>;
  runnable: boolean;
  healthPath: string | null;
  /** Dependencies started implicitly: backends this project's dev proxy points at. */
  implicitDeps: string[];
  /** Root of the monorepo this project belongs to (for lockfiles/node_modules lookups). */
  rootPath: string;
}

interface DbRow {
  id: string;
  path: string;
  name: string;
  parent_id: string | null;
  framework: string | null;
  package_manager: string | null;
  scripts_json: string | null;
  status: string;
  assigned_port: number | null;
  discovered_at: number | null;
  last_seen_at: number | null;
  prev_status: string | null;
  detected_command: string | null;
  hints_json: string | null;
}

function fromDb(r: DbRow): ProjectRow {
  let scripts: Record<string, string> = {};
  try {
    scripts = r.scripts_json ? (JSON.parse(r.scripts_json) as Record<string, string>) : {};
  } catch {
    /* ignore */
  }
  return {
    id: r.id,
    path: r.path,
    name: r.name,
    parentId: r.parent_id,
    framework: (r.framework ?? "unknown") as Framework,
    packageManager: (r.package_manager ?? "npm") as PackageManager,
    scripts,
    status: r.status as ProjectRegistryStatus,
    assignedPort: r.assigned_port,
    discoveredAt: r.discovered_at,
    lastSeenAt: r.last_seen_at,
    prevStatus: r.prev_status as ProjectRegistryStatus | null,
    detectedCommand: r.detected_command,
    hints: (() => {
      try {
        return r.hints_json ? (JSON.parse(r.hints_json) as ProjectHints) : {};
      } catch {
        return {};
      }
    })(),
  };
}

export interface RegistryEvents {
  event: [EventRecord];
  /** Registry rows or config overrides changed for these ids (empty = everything). */
  changed: [string[]];
}

/** SQLite-backed project registry + event log + runs (§4). */
/** Run settings a worktree variant takes from its parent project. */
const WORKTREE_INHERITS = new Set(["script", "command", "portFlag", "env", "readyPattern", "healthPath", "preserveHost", "dependsOn", "memoryRestartMB", "agentProtected"]);

export class Registry extends EventEmitter<RegistryEvents> {
  constructor(
    readonly db: Db,
    readonly config: ConfigStore,
  ) {
    super();
    config.on("change", () => this.emit("changed", []));
  }

  list(): ProjectRow[] {
    return (this.db.prepare("SELECT * FROM projects ORDER BY id").all() as DbRow[]).map(fromDb);
  }

  get(id: string): ProjectRow | null {
    const r = this.db.prepare("SELECT * FROM projects WHERE id = ?").get(id) as DbRow | undefined;
    return r ? fromDb(r) : null;
  }

  byPath(p: string): ProjectRow | null {
    const r = this.db.prepare("SELECT * FROM projects WHERE path = ?").get(p) as DbRow | undefined;
    return r ? fromDb(r) : null;
  }

  /** The deepest project whose path contains `p` (for agents that know their cwd). */
  containing(p: string): ProjectRow | null {
    let best: ProjectRow | null = null;
    for (const row of this.list()) {
      if (p === row.path || p.startsWith(row.path.endsWith("/") ? row.path : `${row.path}/`)) {
        if (!best || row.path.length > best.path.length) best = row;
      }
    }
    return best;
  }

  insert(
    row: Omit<ProjectRow, "prevStatus" | "detectedCommand" | "hints"> & {
      prevStatus?: ProjectRegistryStatus | null;
      detectedCommand?: string | null;
      hints?: ProjectHints;
    },
  ): void {
    this.db
      .prepare(
        `INSERT INTO projects (id, path, name, parent_id, framework, package_manager, scripts_json, status,
          assigned_port, discovered_at, last_seen_at, prev_status, detected_command, hints_json)
         VALUES (@id, @path, @name, @parentId, @framework, @packageManager, @scripts, @status,
          @assignedPort, @discoveredAt, @lastSeenAt, @prevStatus, @detectedCommand, @hints)`,
      )
      .run({
        ...row,
        scripts: JSON.stringify(row.scripts),
        prevStatus: row.prevStatus ?? null,
        detectedCommand: row.detectedCommand ?? null,
        hints: JSON.stringify(row.hints ?? {}),
      });
    this.emit("changed", [row.id]);
  }

  update(id: string, patch: Partial<Omit<ProjectRow, "id">>): void {
    const cols: Record<keyof Omit<ProjectRow, "id">, string> = {
      path: "path",
      name: "name",
      parentId: "parent_id",
      framework: "framework",
      packageManager: "package_manager",
      scripts: "scripts_json",
      status: "status",
      assignedPort: "assigned_port",
      discoveredAt: "discovered_at",
      lastSeenAt: "last_seen_at",
      prevStatus: "prev_status",
      detectedCommand: "detected_command",
      hints: "hints_json",
    };
    const sets: string[] = [];
    const vals: unknown[] = [];
    for (const [k, v] of Object.entries(patch) as [keyof typeof cols, unknown][]) {
      if (v === undefined) continue;
      sets.push(`${cols[k]} = ?`);
      vals.push(k === "scripts" || k === "hints" ? JSON.stringify(v) : v);
    }
    if (!sets.length) return;
    this.db.prepare(`UPDATE projects SET ${sets.join(", ")} WHERE id = ?`).run(...vals, id);
    this.emit("changed", [id]);
  }

  /** Move every row that references `from` to `to` (projects, runs, metrics, activity, events). */
  rename(from: string, to: string): void {
    this.db.transaction(() => {
      this.db.pragma("defer_foreign_keys = ON"); // parent_id rows are updated a moment later
      this.db.prepare("UPDATE projects SET id = ? WHERE id = ?").run(to, from);
      this.db.prepare("UPDATE projects SET parent_id = ? WHERE parent_id = ?").run(to, from);
      for (const t of ["runs", "metrics", "activity", "events"]) {
        this.db.prepare(`UPDATE ${t} SET project_id = ? WHERE project_id = ?`).run(to, from);
      }
    })();
    this.emit("changed", [from, to]);
  }

  delete(id: string): void {
    this.db.prepare("UPDATE projects SET parent_id = NULL WHERE parent_id = ?").run(id);
    this.db.prepare("DELETE FROM projects WHERE id = ?").run(id);
    this.emit("changed", [id]);
  }

  resolve(row: ProjectRow): ResolvedProject {
    const cfg = this.config.current;
    const own: ProjectOverride = cfg.projects[row.id] ?? {};
    // A worktree variant runs like the project it was branched from, unless it says otherwise.
    const base = own.worktreeOf ? (cfg.projects[own.worktreeOf] ?? {}) : {};
    const inherited = Object.fromEntries(Object.entries(base).filter(([k]) => WORKTREE_INHERITS.has(k))) as ProjectOverride;
    const o: ProjectOverride = { ...inherited, ...own };
    const scripts = row.scripts;
    let script: string | null = null;
    if (!o.command) {
      if (o.script && o.script in scripts) script = o.script;
      else for (const s of ["dev", "start:dev", "serve", "start"]) if (s in scripts) { script = s; break; }
    }
    let rootPath = row.path;
    let parent = row.parentId ? this.get(row.parentId) : null;
    while (parent) {
      rootPath = parent.path;
      parent = parent.parentId ? this.get(parent.parentId) : null;
    }
    return {
      ...row,
      override: o,
      script,
      port: o.port ?? row.assignedPort,
      groups: o.groups ?? [],
      aliases: o.aliases ?? [],
      autostart: o.autostart ?? false,
      // Worktrees come and go with agent sessions; don't let them run forever.
      idlePolicy: own.idlePolicy ?? (own.worktreeOf ? "stop" : (o.idlePolicy ?? cfg.settings.idle.defaultPolicy)),
      preserveHost: o.preserveHost ?? true,
      portFlag: o.portFlag ?? true,
      dependsOn: o.dependsOn ?? this.#implicitDeps(row),
      agentProtected: o.agentProtected ?? false,
      hidden: o.hidden ?? row.status === "hidden",
      env: o.env ?? {},
      runnable: Boolean(o.command || script || row.detectedCommand),
      healthPath: o.healthPath ?? row.hints.healthPath ?? null,
      implicitDeps: this.#implicitDeps(row),
      rootPath,
    };
  }

  /** Backends this project's dev proxy targets, matched by their (pinned/assigned) port. */
  #implicitDeps(row: ProjectRow): string[] {
    const ports = row.hints.proxyPorts ?? [];
    if (!ports.length) return [];
    const cfg = this.config.current.projects;
    return this.list()
      .filter((r) => r.id !== row.id && r.status !== "hidden" && r.status !== "missing")
      .filter((r) => {
        const port = cfg[r.id]?.port ?? r.assignedPort ?? r.hints.preferredPort;
        return port !== undefined && port !== null && ports.includes(port);
      })
      .map((r) => r.id);
  }

  resolved(id: string): ResolvedProject | null {
    const row = this.get(id);
    return row ? this.resolve(row) : null;
  }

  /** Config projects declare a `path`; make sure they exist as registry rows. */
  configPaths(): { id: string; path: string; hidden: boolean }[] {
    return Object.entries(this.config.current.projects)
      .filter(([, o]) => o.path)
      .map(([id, o]) => ({ id, path: expandHome(o.path!), hidden: o.hidden ?? false }));
  }

  // ---- ports ---------------------------------------------------------------

  /**
   * Make sure an enabled project has a stable port (§7). Pinned ports win.
   * `busy` holds ports something else is listening on right now.
   */
  ensurePort(id: string, busy: Set<number>): number {
    const cfg = this.config.current;
    const pinned = cfg.projects[id]?.port;
    if (pinned) return pinned;
    const row = this.get(id);
    if (!row) throw new Error(`unknown project ${id}`);
    const pinnedByOthers = new Set(
      Object.entries(cfg.projects)
        .filter(([pid, o]) => pid !== id && o.port)
        .map(([, o]) => o.port!),
    );
    if (row.assignedPort && !pinnedByOthers.has(row.assignedPort)) return row.assignedPort;

    const assigned = new Set(
      (this.db.prepare("SELECT assigned_port FROM projects WHERE assigned_port IS NOT NULL").pluck().all() as number[]),
    );
    // A frontend expects this backend on a specific port (its dev proxy target): honour that
    // even if something holds it right now; the start's conflict check reports the holder,
    // which beats silently moving the backend where the frontend can't reach it.
    const want = row.hints.preferredPort;
    if (want && !assigned.has(want) && !pinnedByOthers.has(want)) {
      this.update(id, { assignedPort: want });
      return want;
    }
    const [lo, hi] = cfg.settings.portRange;
    for (let p = lo; p <= hi; p++) {
      if (assigned.has(p) || pinnedByOthers.has(p) || busy.has(p)) continue;
      this.update(id, { assignedPort: p });
      return p;
    }
    throw new Error(`no free port left in ${lo}-${hi}`);
  }

  // ---- events & runs ---------------------------------------------------------

  addEvent(
    type: string,
    projectId: string | null,
    payload: Record<string, unknown> | null = null,
    source: EventSource = "core",
  ): EventRecord {
    const ts = Date.now();
    const info = this.db
      .prepare("INSERT INTO events (ts, project_id, type, source, payload_json) VALUES (?, ?, ?, ?, ?)")
      .run(ts, projectId, type, source, payload ? JSON.stringify(payload) : null);
    const ev: EventRecord = { id: Number(info.lastInsertRowid), ts, projectId, type, source, payload };
    this.emit("event", ev);
    return ev;
  }

  events(q: { since?: number; projectId?: string; limit?: number; types?: string[] } = {}): EventRecord[] {
    const where: string[] = [];
    const vals: unknown[] = [];
    if (q.since) (where.push("ts > ?"), vals.push(q.since));
    if (q.projectId) (where.push("project_id = ?"), vals.push(q.projectId));
    if (q.types?.length) (where.push(`type IN (${q.types.map(() => "?").join(",")})`), vals.push(...q.types));
    const rows = this.db
      .prepare(
        `SELECT * FROM events ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC LIMIT ?`,
      )
      .all(...vals, q.limit ?? 200) as {
      id: number;
      ts: number;
      project_id: string | null;
      type: string;
      source: string;
      payload_json: string | null;
    }[];
    return rows.map((r) => ({
      id: r.id,
      ts: r.ts,
      projectId: r.project_id,
      type: r.type,
      source: r.source,
      payload: r.payload_json ? (JSON.parse(r.payload_json) as Record<string, unknown>) : null,
    }));
  }

  startRun(projectId: string, startedAt = Date.now()): number {
    return Number(
      this.db.prepare("INSERT INTO runs (project_id, started_at) VALUES (?, ?)").run(projectId, startedAt)
        .lastInsertRowid,
    );
  }

  endRun(runId: number, reason: StopReason, exitCode: number | null = null): void {
    this.db
      .prepare("UPDATE runs SET stopped_at = ?, stop_reason = ?, exit_code = ? WHERE id = ? AND stopped_at IS NULL")
      .run(Date.now(), reason, exitCode, runId);
  }

  openRun(projectId: string): number | null {
    return (
      (this.db
        .prepare("SELECT id FROM runs WHERE project_id = ? AND stopped_at IS NULL ORDER BY id DESC LIMIT 1")
        .pluck()
        .get(projectId) as number | undefined) ?? null
    );
  }

  runs(projectId: string, limit = 20): RunRecord[] {
    return (
      this.db
        .prepare("SELECT * FROM runs WHERE project_id = ? ORDER BY id DESC LIMIT ?")
        .all(projectId, limit) as {
        id: number;
        started_at: number;
        stopped_at: number | null;
        exit_code: number | null;
        stop_reason: StopReason | null;
      }[]
    ).map((r) => ({
      id: r.id,
      startedAt: r.started_at,
      stoppedAt: r.stopped_at,
      exitCode: r.exit_code,
      stopReason: r.stop_reason,
    }));
  }

  // ---- kv ------------------------------------------------------------------

  kvGet(key: string): string | null {
    return (this.db.prepare("SELECT value FROM kv WHERE key = ?").pluck().get(key) as string | undefined) ?? null;
  }

  kvSet(key: string, value: string | null): void {
    if (value === null) this.db.prepare("DELETE FROM kv WHERE key = ?").run(key);
    else this.db.prepare("INSERT INTO kv (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
  }
}
