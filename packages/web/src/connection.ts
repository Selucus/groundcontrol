import type { EventRecord, LogLine, WsServerMessage } from "@groundcontrol/shared";
import { api, backend, errorMessage, type SocketLike } from "./lib/api";
// Circular with actions.ts, but only used inside handlers (after both modules load).
import { openLogs, startProject } from "./actions";
import {
  applyMetrics,
  HISTORY_MS,
  pushEvent,
  removeProject,
  seedHistory,
  setProjects,
  toast,
  upsertProject,
  useStore,
} from "./store";

const BASE_TOPICS = ["status", "metrics", "events", "discovery", "health", "profile"];

type LogListener = (lines: LogLine[]) => void;

let socket: SocketLike | null = null;
let open = false;
let attempt = 0;
let retryTimer: ReturnType<typeof setTimeout> | undefined;
let started = false;
const logTopics = new Map<string, number>();
const logListeners = new Set<LogListener>();
const seeded = new Set<string>();

export function startConnection(): void {
  if (started) return;
  started = true;
  connect();
  // Even with the socket down, try a REST load so the page isn't empty if only WS is broken.
  void refreshAll();
}

function connect(): void {
  clearTimeout(retryTimer);
  let s: SocketLike;
  try {
    s = backend.openSocket();
  } catch {
    scheduleReconnect();
    return;
  }
  socket = s;
  s.onopen = () => {
    open = true;
    attempt = 0;
    useStore.setState({ connected: true, everConnected: true });
    send({ subscribe: [...BASE_TOPICS, ...[...logTopics.keys()].map((id) => `logs:${id}`)] });
    void refreshAll();
  };
  s.onmessage = (ev) => {
    let msg: WsServerMessage;
    try {
      msg = JSON.parse(String(ev.data)) as WsServerMessage;
    } catch {
      return;
    }
    handle(msg);
  };
  s.onerror = () => {
    /* onclose follows */
  };
  s.onclose = () => {
    if (socket !== s) return;
    open = false;
    socket = null;
    useStore.setState({ connected: false });
    scheduleReconnect();
  };
}

function scheduleReconnect(): void {
  clearTimeout(retryTimer);
  const delay = Math.min(15_000, 500 * 2 ** attempt) * (0.8 + Math.random() * 0.4);
  attempt++;
  retryTimer = setTimeout(connect, delay);
}

/** Reconnect immediately (used by the banner's "Retry now"). */
export function reconnectNow(): void {
  attempt = 0;
  if (socket) {
    const s = socket;
    socket = null;
    s.close();
  }
  connect();
}

function send(msg: { subscribe?: string[]; unsubscribe?: string[] }): void {
  if (socket && open) socket.send(JSON.stringify(msg));
}

function handle(msg: WsServerMessage): void {
  switch (msg.type) {
    case "status":
      upsertProject(msg.project);
      if (msg.project.status === "running" && !seeded.has(msg.project.id)) void seed(msg.project.id);
      break;
    case "removed":
      removeProject(msg.projectId);
      break;
    case "metrics":
      applyMetrics(msg.data, msg.total);
      break;
    case "logs":
      for (const l of logListeners) l(msg.lines);
      break;
    case "event":
      pushEvent(msg.event);
      onEvent(msg.event);
      break;
    case "discovery":
      if (msg.added.length)
        toast(
          "info",
          `Found ${msg.added.length} new project${msg.added.length === 1 ? "" : "s"}`,
          msg.added.length > 6 ? `${msg.added.slice(0, 5).join(", ")} +${msg.added.length - 5} more` : msg.added.join(", "),
          { action: { label: "Review", run: () => useStore.setState({ view: "inbox" }) } },
        );
      void refreshProjects();
      break;
    case "health":
      useStore.setState({ health: msg.health, activeProfile: msg.health.activeProfile });
      break;
    case "profile":
      useStore.setState({ activeProfile: msg.active });
      void refreshProfiles();
      break;
  }
}

/** Events that deserve a toast with a follow-up action. */
function onEvent(e: EventRecord): void {
  if (!e.projectId) return;
  const id = e.projectId;
  const name = useStore.getState().projects[id]?.name ?? id;
  if (e.type === "install_done") {
    toast("ok", `Installed ${name}`, "Start now?", {
      action: {
        label: "Start",
        run: () => void startProject(id),
      },
    });
  } else if (e.type === "install_failed") {
    const why = e.payload && typeof e.payload.error === "string" ? e.payload.error : "See the logs for details.";
    toast("error", `Install failed for ${name}`, why, {
      action: { label: "Logs", run: () => openLogs(id, "lastError") },
    });
  }
}

export async function refreshProjects(): Promise<void> {
  try {
    const { projects, totals } = await api.projects();
    setProjects(projects, totals);
  } catch (err) {
    if (useStore.getState().connected) toast("error", "Couldn't load projects", errorMessage(err));
  }
}

export async function refreshHealth(): Promise<void> {
  try {
    const health = await api.health();
    useStore.setState({ health, activeProfile: health.activeProfile });
  } catch {
    /* banner covers it */
  }
}

export async function refreshProfiles(): Promise<void> {
  try {
    const { profiles, active } = await api.profiles();
    useStore.setState({ profiles, activeProfile: active });
  } catch {
    /* ignore */
  }
}

async function refreshEvents(): Promise<void> {
  try {
    const { events } = await api.events({ limit: 300 });
    useStore.setState({ events: [...events].sort((a, b) => b.ts - a.ts) });
  } catch {
    /* ignore */
  }
}

async function seed(id: string): Promise<void> {
  seeded.add(id);
  try {
    const { points } = await api.metrics(id, "1h");
    const cutoff = Date.now() - HISTORY_MS;
    seedHistory(
      id,
      points.filter((p) => p.ts >= cutoff),
    );
  } catch {
    seeded.delete(id);
  }
}

export async function refreshAll(): Promise<void> {
  await Promise.all([refreshProjects(), refreshHealth(), refreshProfiles(), refreshEvents()]);
  const { projects } = useStore.getState();
  for (const p of Object.values(projects)) {
    if ((p.status === "running" || p.status === "unhealthy") && !seeded.has(p.id)) void seed(p.id);
  }
}

/** Subscribe to a project's live log stream. Returns an unsubscribe function. */
export function subscribeLogs(projectId: string, listener: LogListener): () => void {
  const wrapped: LogListener = (lines) => {
    const mine = lines.filter((l) => l.projectId === projectId);
    if (mine.length) listener(mine);
  };
  logListeners.add(wrapped);
  const n = logTopics.get(projectId) ?? 0;
  logTopics.set(projectId, n + 1);
  if (n === 0) send({ subscribe: [`logs:${projectId}`] });
  return () => {
    logListeners.delete(wrapped);
    const left = (logTopics.get(projectId) ?? 1) - 1;
    if (left <= 0) {
      logTopics.delete(projectId);
      send({ unsubscribe: [`logs:${projectId}`] });
    } else logTopics.set(projectId, left);
  };
}
