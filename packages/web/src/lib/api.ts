import type { StartResult, PortConflict } from "@groundcontrol/shared";
import { ApiError, GroundControlClient } from "@groundcontrol/shared/client";

/** Every client method the UI uses. The mock implements the same surface. */
export type ApiMethod =
  | "trustHttps"
  | "rename"
  | "health"
  | "projects"
  | "project"
  | "start"
  | "stop"
  | "restart"
  | "install"
  | "update"
  | "enable"
  | "hide"
  | "forget"
  | "logs"
  | "metrics"
  | "ports"
  | "killPort"
  | "profiles"
  | "activateProfile"
  | "previewProfile"
  | "suggestPort"
  | "check"
  | "logEntries"
  | "add"
  | "deactivateProfile"
  | "groupAction"
  | "stopIdle"
  | "stopAll"
  | "scan"
  | "moveToFolder"
  | "renameFolder"
  | "scanRoots"
  | "addScanRoot"
  | "removeScanRoot"
  | "events"
  | "insights"
  | "openInEditor"
  | "openTerminal"
  | "reveal";

export type Api = Pick<GroundControlClient, ApiMethod>;

/** Minimal WebSocket surface, so the mock can supply its own. */
export interface SocketLike {
  onopen: ((ev: Event) => void) | null;
  onclose: ((ev: CloseEvent) => void) | null;
  onerror: ((ev: Event) => void) | null;
  onmessage: ((ev: MessageEvent) => void) | null;
  send(data: string): void;
  close(): void;
}

export interface Backend {
  api: Api;
  openSocket(): SocketLike;
  mock: boolean;
}

function readToken(): string {
  const meta = document.querySelector<HTMLMetaElement>('meta[name="groundcontrol-token"]');
  const fromMeta = meta?.content?.trim();
  if (fromMeta) return fromMeta;
  return import.meta.env.VITE_GROUNDCONTROL_TOKEN ?? "";
}

export let backend: Backend;
export let api: Api;

/** Must run before the app renders. `?mock=1` swaps in the in-memory fake (loaded lazily). */
export async function initBackend(): Promise<void> {
  const params = new URLSearchParams(window.location.search);
  if (params.has("mock") && params.get("mock") !== "0") {
    const { MockClient } = await import("../mock/mockClient");
    const m = new MockClient();
    backend = { api: m, openSocket: () => m.openSocket(), mock: true };
  } else {
    const client = new GroundControlClient({ baseUrl: window.location.origin, token: readToken(), source: "ui" });
    backend = { api: client, openSocket: () => new WebSocket(client.wsUrl()), mock: false };
  }
  api = backend.api;
}

export { ApiError };

/** Pulls a port conflict out of a start error (409) or a non-ok StartResult. */
export function conflictOf(err: unknown): PortConflict | null {
  if (err instanceof ApiError && err.body && typeof err.body === "object" && "conflict" in err.body) {
    const c = (err.body as Partial<StartResult>).conflict;
    if (c && typeof c.port === "number") return c;
  }
  return null;
}

export interface ValidationIssue {
  message: string;
  line?: number;
  path?: string;
}

export function validationErrorsOf(err: unknown): ValidationIssue[] {
  if (!(err instanceof ApiError) || !err.body || typeof err.body !== "object") return [];
  const errors = (err.body as { errors?: unknown }).errors;
  if (!Array.isArray(errors)) return [];
  return errors
    .filter((e): e is ValidationIssue => !!e && typeof e === "object" && typeof (e as ValidationIssue).message === "string")
    .map((e) => ({ message: e.message, line: e.line, path: e.path }));
}

export function errorMessage(err: unknown): string {
  if (err instanceof ApiError) return err.message;
  if (err instanceof Error) {
    if (err.name === "TimeoutError") return "Request timed out";
    if (err.name === "TypeError") return "Core unreachable";
    return err.message;
  }
  return String(err);
}
