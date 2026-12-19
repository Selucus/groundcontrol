import type {
  LogEntry,
  EventRecord,
  HealthInfo,
  MetricPoint,
  PortListener,
  ProfileView,
  ProjectDetail,
  ProjectView,
  StartResult,
  Totals,
} from "./api.js";
import type { ProjectOverride } from "./config.js";
import type { EventSource } from "./types.js";

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly body: unknown,
  ) {
    super(message);
  }
}

export interface ClientOptions {
  baseUrl: string;
  token: string;
  /** Recorded on events so the UI can show who did what. */
  source?: EventSource;
  fetch?: typeof fetch;
}

export type ProjectPatchInput = { [K in keyof ProjectOverride]?: ProjectOverride[K] | null };

/** Typed client for the core HTTP API (§11). Used by the CLI, MCP server, web UI and tray. */
export class GroundControlClient {
  readonly baseUrl: string;
  readonly #token: string;
  readonly #source: EventSource | undefined;
  readonly #fetch: typeof fetch;

  constructor(opts: ClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/$/, "");
    this.#token = opts.token;
    this.#source = opts.source;
    this.#fetch = opts.fetch ?? globalThis.fetch.bind(globalThis);
  }

  async request<T>(method: string, path: string, body?: unknown, timeoutMs = 120_000): Promise<T> {
    const headers: Record<string, string> = { authorization: `Bearer ${this.#token}` };
    if (this.#source) headers["x-groundcontrol-source"] = this.#source;
    if (body !== undefined) headers["content-type"] = "application/json";
    const res = await this.#fetch(`${this.baseUrl}/api/v1${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const text = await res.text();
    let data: unknown = text;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      /* plain text */
    }
    if (!res.ok) {
      const msg =
        data && typeof data === "object" && "error" in data ? String((data as { error: unknown }).error) : text;
      throw new ApiError(res.status, msg || `HTTP ${res.status}`, data);
    }
    return data as T;
  }

  wsUrl(): string {
    return `${this.baseUrl.replace(/^http/, "ws")}/api/v1/ws?token=${encodeURIComponent(this.#token)}`;
  }

  health = () => this.request<HealthInfo>("GET", "/health");
  projects = (q: { status?: string; group?: string } = {}) =>
    this.request<{ projects: ProjectView[]; totals: Totals }>("GET", `/projects${qs(q)}`);
  project = (id: string) => this.request<ProjectDetail>("GET", `/projects/${enc(id)}`);
  findByPath = (path: string) => this.request<ProjectView>("GET", `/projects/by-path${qs({ path })}`);
  start = (id: string, opts: { waitUntilReady?: boolean; timeoutSec?: number; port?: number } = {}) =>
    this.request<StartResult>("POST", `/projects/${enc(id)}/start`, opts, ((opts.timeoutSec ?? 90) + 30) * 1000);
  stop = (id: string) => this.request<{ ok: true; project: ProjectView }>("POST", `/projects/${enc(id)}/stop`, {});
  restart = (id: string, opts: { waitUntilReady?: boolean; timeoutSec?: number } = {}) =>
    this.request<StartResult>("POST", `/projects/${enc(id)}/restart`, opts, ((opts.timeoutSec ?? 90) + 30) * 1000);
  install = (id: string) => this.request<{ ok: true }>("POST", `/projects/${enc(id)}/install`, {});
  /** Setting `command` needs `confirmCommand: true` after the user confirmed it in a dialog (§15). */
  update = (id: string, patch: ProjectPatchInput, opts: { confirmCommand?: boolean } = {}) =>
    this.request<ProjectView>("PATCH", `/projects/${enc(id)}${opts.confirmCommand ? "?confirm=command" : ""}`, patch);
  /** Change a project's ID (and so its URL). The project must be stopped. */
  rename = (id: string, to: string) => this.request<ProjectView>("POST", `/projects/${enc(id)}/rename`, { to });
  /** File projects under a dashboard folder (null takes them out of any folder). */
  moveToFolder = (ids: string[], folder: string | null) =>
    this.request<{ ok: true; projects: ProjectView[] }>("POST", "/folders/move", { ids, folder });
  /** Rename a folder, or delete it (projects stay, just unfiled) with `to: null`. */
  renameFolder = (from: string, to: string | null) =>
    this.request<{ ok: true; projects: ProjectView[] }>("POST", "/folders/rename", { from, to });
  enable = (id: string) => this.request<ProjectView>("POST", `/projects/${enc(id)}/enable`, {});
  hide = (id: string) => this.request<ProjectView>("POST", `/projects/${enc(id)}/hide`, {});
  forget = (id: string) => this.request<{ ok: true }>("DELETE", `/projects/${enc(id)}`);
  logs = (
    id: string,
    q: { lines?: number; stream?: "out" | "err" | "both"; sinceMs?: number; plain?: boolean; grep?: string; errors?: boolean } = {},
  ) =>
    this.request<{ lines: string[] }>("GET", `/projects/${enc(id)}/logs${qs({ ...q, plain: q.plain ? 1 : undefined, errors: q.errors ? 1 : undefined })}`);
  /** Timestamped log entries (from memory), for followers and agents. */
  logEntries = (
    id: string,
    q: { lines?: number; stream?: "out" | "err" | "both"; sinceMs?: number; plain?: boolean; grep?: string; errors?: boolean } = {},
  ) =>
    this.request<{ entries: LogEntry[] }>(
      "GET",
      `/projects/${enc(id)}/logs${qs({ ...q, entries: 1, plain: q.plain ? 1 : undefined, errors: q.errors ? 1 : undefined })}`,
    );
  check = (id: string, q: { path?: string; sinceMs?: number } = {}) =>
    this.request<{
      id: string;
      healthy: boolean;
      status: string;
      url: string | null;
      http: { status: number | null; ok: boolean; via: string } | null;
      warnings: string[];
      error: string | null;
      recentErrors: string[];
      restarts: number;
    }>("GET", `/projects/${enc(id)}/check${qs(q)}`);
  add = (path: string, id?: string) => this.request<ProjectView>("POST", "/projects", { path, ...(id ? { id } : {}) });
  metrics = (id: string, range: "1h" | "24h" | "7d" = "1h") =>
    this.request<{ points: MetricPoint[] }>("GET", `/projects/${enc(id)}/metrics${qs({ range })}`);
  ports = () => this.request<{ ports: PortListener[] }>("GET", "/ports");
  killPort = (port: number, confirmPid: number) =>
    this.request<{ ok: true }>("POST", `/ports/${port}/kill`, { confirmPid });
  profiles = () => this.request<{ profiles: ProfileView[]; active: string | null }>("GET", "/profiles");
  /** `previouslyRunning` lets the UI offer "Undo" (start them again). */
  activateProfile = (name: string) =>
    this.request<{ ok: true; started: string[]; stopped: string[]; previouslyRunning: string[] }>("POST", `/profiles/${enc(name)}/activate`, {});
  /** Preview what activating a profile would start and stop, without doing it. */
  previewProfile = (name: string) =>
    this.request<{ start: string[]; stop: string[] }>("GET", `/profiles/${enc(name)}/preview`);
  /** Trust the local HTTPS CA so *.localhost URLs load without warnings (macOS asks for approval). */
  trustHttps = () =>
    this.request<{ ok: boolean; trusted: boolean | null; error?: string; manual?: string }>("POST", "/https/trust", {}, 200_000);
  /** A port that is free right now and not assigned to any project (for "use another port this time"). */
  suggestPort = (near?: number) => this.request<{ port: number }>("GET", `/ports/suggest${qs({ near })}`);
  deactivateProfile = () => this.request<{ ok: true }>("POST", `/profiles/deactivate`, {});
  groupAction = (name: string, action: "start" | "stop" | "restart") =>
    this.request<{ ok: true; projects: string[] }>("POST", `/groups/${enc(name)}/${action}`, {});
  stopIdle = () => this.request<{ ok: true; stopped: string[] }>("POST", `/actions/stop-idle`, {});
  stopAll = () => this.request<{ ok: true; stopped: string[] }>("POST", `/actions/stop-all`, {});
  startAutostart = () => this.request<{ ok: true; started: string[] }>("POST", `/actions/start-autostart`, {});
  scan = () => this.request<{ added: string[]; missing: string[] }>("POST", "/scan", {});
  /** Folders Ground Control scans, plus suggested folders under ~ that hold projects. */
  scanRoots = () =>
    this.request<{
      roots: { path: string; exists: boolean }[];
      suggestions: { path: string; projects: number; examples: string[] }[];
    }>("GET", "/scan-roots");
  /**
   * Add a scan folder and rescan; `found` lists the newly discovered project ids.
   * `pending` means the scan is still running (e.g. waiting on a macOS folder-access prompt).
   */
  addScanRoot = (dir: string) =>
    this.request<{ ok: true; roots: string[]; found: string[]; pending: boolean }>("POST", "/scan-roots", { add: dir });
  removeScanRoot = (dir: string) =>
    this.request<{ ok: true; roots: string[]; found: string[]; missing: string[] }>("POST", "/scan-roots", { remove: dir });
  events = (q: { since?: number; projectId?: string; limit?: number } = {}) =>
    this.request<{ events: EventRecord[] }>("GET", `/events${qs(q)}`);
  insights = () =>
    this.request<{
      memByProject: { ts: number; values: Record<string, number> }[];
      idle: { projectId: string; lastActiveAt: number | null; mem: number | null }[];
      crashes: EventRecord[];
    }>("GET", "/insights");
  openInEditor = (id: string) => this.request<{ ok: true }>("POST", `/projects/${enc(id)}/open-editor`, {});
  openTerminal = (id: string) => this.request<{ ok: true; terminal: string }>("POST", `/projects/${enc(id)}/open-terminal`, {});
  reveal = (id: string) => this.request<{ ok: true }>("POST", `/projects/${enc(id)}/reveal`, {});
}

function enc(s: string): string {
  return encodeURIComponent(s);
}

function qs(q: Record<string, string | number | boolean | undefined | null>): string {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) if (v !== undefined && v !== null && v !== "" && v !== false) p.set(k, String(v));
  const s = p.toString();
  return s ? `?${s}` : "";
}
