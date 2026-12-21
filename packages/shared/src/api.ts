import type { Framework, PackageManager, ProjectRegistryStatus, RunStatus, StopReason } from "./types.js";
import type { IdlePolicy, ProjectOverride } from "./config.js";

/** A project as the API presents it: registry row + config overrides + live runtime state. */
export interface ProjectView {
  id: string;
  /** Display name (the project's ID: what its URL and CLI use). */
  name: string;
  /** package.json "name" (or the folder name). */
  packageName: string;
  path: string;
  parentId: string | null;
  framework: Framework;
  packageManager: PackageManager;
  scripts: Record<string, string>;
  registryStatus: ProjectRegistryStatus;
  /** False for monorepo roots without a dev script: shown as a group header only. */
  runnable: boolean;

  status: RunStatus;
  script: string | null;
  /** The shell command Ground Control runs (after port flags and Node version wrapping). */
  command: string | null;
  customCommand: boolean;
  /** For non-npm projects: where the run command was found ("Procfile", "scripts/run_site.sh", "ledger serve"…). */
  detectedFrom: string | null;

  assignedPort: number | null;
  /** Every TCP port the project's process tree listens on. */
  ports: number[];
  primaryPort: number | null;
  /** The server is listening somewhere other than its assigned port. */
  portDrift: boolean;
  url: string | null;
  /** http://127.0.0.1:<port>, for tools that don't resolve *.localhost. */
  directUrl: string | null;
  hostnames: string[];

  /** Dashboard folder (top-level projects; monorepo apps show under their root). */
  folder: string | null;
  /** Set for a git worktree copy of another project (nested under it). */
  worktreeOf: string | null;
  pinned: boolean;
  notes: string | null;
  groups: string[];
  aliases: string[];
  autostart: boolean;
  idlePolicy: IdlePolicy;
  preserveHost: boolean;
  portFlag: boolean;
  readyPattern: string | null;
  healthPath: string | null;
  dependsOn: string[];
  agentProtected: boolean;
  hidden: boolean;
  env: Record<string, string>;
  memoryRestartMB: number | null;
  pinnedPort: number | null;

  pid: number | null;
  startedAt: number | null;
  readyAt: number | null;
  restarts: number;
  nodeVersion: string | null;
  /** Something must be installed first: dependencies, or the Node version in `missingNode`. */
  needsInstall: boolean;
  /** The Node version the project asks for (.nvmrc…) that its version manager doesn't have installed. */
  missingNode: string | null;

  cpu: number | null;
  /** RSS in bytes summed over the process tree. */
  mem: number | null;
  memWarning: boolean;
  lastActiveAt: number | null;
  tabConnected: boolean;
  idle: boolean;

  /** A human-readable problem: port conflict, crash, invalid host… */
  error: string | null;
  conflict: PortConflict | null;
  hostBlocked: boolean;
  /** Human-readable problems that don't stop it running (host blocked, port drift…), with fixes. */
  warnings: string[];
  /** Settings that affect how it runs (command, port, env…) changed since this run started. */
  restartPending: boolean;
  /** `<pm> install` is running for this project. */
  installing: boolean;
  /** Stopped explicitly by the user: visiting its URL offers a Start button instead of auto-waking. */
  stoppedByUser: boolean;
  /** Last HTTP status the readiness probe saw (null = no answer yet / not running). */
  httpStatus: number | null;
  /** A short label for the row chip, e.g. "port busy", "crashed ×4", "HTTP 500" (full text in `error`). */
  problem: string | null;
}

export interface PortConflict {
  port: number;
  pid: number;
  command: string;
  cwd: string | null;
}

export interface PortListener {
  port: number;
  address: string;
  pid: number;
  command: string;
  cwd: string | null;
  /** Project id when the port belongs to a process tree Ground Control manages. */
  projectId: string | null;
  /** What it is, so the UI never offers to kill Ground Control itself or system apps. */
  kind: "project" | "groundcontrol-core" | "groundcontrol-proxy" | "system" | "other";
}

export interface Totals {
  /** Projects that are up and answering. */
  running: number;
  starting: number;
  unhealthy: number;
  mem: number;
  cpu: number;
}

export interface HealthInfo {
  ok: boolean;
  version: string;
  pid: number;
  uptimeSec: number;
  /** Ground Control's process supervisor (runs dev servers and Caddy). */
  supervisor: { ok: boolean; error?: string };
  caddy: { ok: boolean; error?: string; httpPort: number | null; httpsPort: number | null };
  https: { enabled: boolean; trusted: boolean | null };
  config: { ok: boolean; errors: { message: string; line?: number }[]; /** Absolute path to config.yaml. */ path?: string };
  scanRoots: { path: string; exists: boolean }[];
  activeProfile: string | null;
  idleThresholdHours: number;
  dashboardUrl: string;
  rssBytes: number;
  platform: string;
}

export interface EventRecord {
  id: number;
  ts: number;
  projectId: string | null;
  type: string;
  source: string;
  payload: Record<string, unknown> | null;
}

export interface RunRecord {
  id: number;
  startedAt: number;
  stoppedAt: number | null;
  exitCode: number | null;
  stopReason: StopReason | null;
}

export interface ProjectDetail extends ProjectView {
  runs: RunRecord[];
  /** The raw config.yaml entry for this project (before defaults). */
  overrides: ProjectOverride;
}

export interface MetricPoint {
  ts: number;
  cpu: number;
  mem: number;
  memMax?: number;
}

export interface ProfileView {
  name: string;
  projects: string[];
  groups: string[];
  exclusive: boolean;
  members: string[];
  active: boolean;
}

export interface LogLine {
  projectId: string;
  stream: "out" | "err";
  line: string;
  ts: number;
}

export type WsServerMessage =
  | { type: "status"; project: ProjectView }
  | { type: "removed"; projectId: string }
  | { type: "metrics"; data: { projectId: string; cpu: number; mem: number }[]; total: Totals }
  | { type: "logs"; lines: LogLine[] }
  | { type: "event"; event: EventRecord }
  | { type: "discovery"; added: string[]; missing: string[] }
  | { type: "health"; health: HealthInfo }
  | { type: "profile"; active: string | null };

export type WsClientMessage = { subscribe?: string[]; unsubscribe?: string[] };

export interface LogEntry {
  ts: number;
  stream: "out" | "err";
  line: string;
}

export interface StartResult {
  ok: boolean;
  project: ProjectView;
  /** Present when the start failed or timed out. */
  error?: string;
  conflict?: PortConflict;
  logs?: string[];
}
