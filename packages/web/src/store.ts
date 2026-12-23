import { create } from "zustand";
import type { EventRecord, HealthInfo, MetricPoint, ProfileView, ProjectView, RunStatus, Totals } from "@groundcontrol/shared";

export const HISTORY_MS = 30 * 60 * 1000;

export type View = "projects" | "inbox" | "ports" | "profiles" | "insights" | "events";
export type Filter = "all" | "running" | "stopped" | "idle" | "problems" | `group:${string}`;
export type ThemePref = "system" | "light" | "dark";
export type SortKey = "name" | "mem" | "cpu" | "uptime" | "active";
export interface SortState {
  key: SortKey;
  dir: "asc" | "desc";
}

export interface ToastAction {
  label: string;
  run: () => void;
}

export interface Toast {
  id: number;
  /** "pending": something has started but not finished (spinner, not a tick). */
  kind: "ok" | "error" | "info" | "pending";
  text: string;
  detail?: string;
  action?: ToastAction;
}

export interface ToastOptions {
  action?: ToastAction;
  /** How long it stays, in ms. Defaults by kind; longer when there's an action. */
  ttl?: number;
}

/** Where the log drawer should land when it opens. */
export type LogFocus = "end" | "lastError";

export interface ConflictState {
  projectId: string;
  port: number;
  pid: number;
  command: string;
  cwd: string | null;
}

export interface ConfirmState {
  title: string;
  body: string;
  confirmLabel: string;
  danger?: boolean;
  /** Ask for a line of text too (askText). */
  input?: { value: string; placeholder?: string; suggestions?: string[] };
  resolve: (ok: boolean, value?: string) => void;
}

interface State {
  // data
  projects: Record<string, ProjectView>;
  loaded: boolean;
  totals: Totals;
  health: HealthInfo | null;
  profiles: ProfileView[];
  activeProfile: string | null;
  history: Record<string, MetricPoint[]>;
  events: EventRecord[];
  connected: boolean;
  everConnected: boolean;
  /** Projects with a request in flight; value is the optimistic status shown meanwhile. */
  pending: Record<string, RunStatus>;

  // ui
  view: View;
  filter: Filter;
  search: string;
  selectedId: string | null;
  logProjectId: string | null;
  settingsProjectId: string | null;
  /** Field to focus when the settings panel opens (e.g. "name" for Rename…). */
  settingsFocus: "name" | null;
  logFocus: LogFocus;
  paletteOpen: boolean;
  shortcutsOpen: boolean;
  /** Projects an exclusive profile stopped, so deactivating can offer to start them again. */
  profileRestore: { profile: string; ids: string[] } | null;
  collapsed: Record<string, boolean>;
  /** Project table sort; applies within folders and monorepo groups. */
  sort: SortState;
  theme: ThemePref;
  toasts: Toast[];
  conflict: ConflictState | null;
  confirm: ConfirmState | null;
  /** The "New folder" dialog, with the projects to start with ticked. */
  newFolder: { ids: string[] } | null;
  /** Id of the project being dragged onto a folder, while a drag is in progress. */
  dragging: string | null;
}

const THEME_KEY = "groundcontrol.theme";
const COLLAPSE_KEY = "groundcontrol.collapsed";
const RESTORE_KEY = "groundcontrol.profileRestore";
const SORT_KEY = "groundcontrol.sort";
const DEFAULT_SORT: SortState = { key: "name", dir: "asc" };

function load<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function save(key: string, value: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* storage unavailable */
  }
}

export const useStore = create<State>()(() => ({
  projects: {},
  loaded: false,
  totals: { running: 0, starting: 0, unhealthy: 0, mem: 0, cpu: 0 },
  health: null,
  profiles: [],
  activeProfile: null,
  history: {},
  events: [],
  connected: false,
  everConnected: false,
  pending: {},

  view: "projects",
  filter: "all",
  search: "",
  selectedId: null,
  logProjectId: null,
  settingsProjectId: null,
  settingsFocus: null,
  logFocus: "end",
  paletteOpen: false,
  shortcutsOpen: false,
  profileRestore: load<{ profile: string; ids: string[] } | null>(RESTORE_KEY, null),
  collapsed: load<Record<string, boolean>>(COLLAPSE_KEY, {}),
  sort: load<SortState>(SORT_KEY, DEFAULT_SORT),
  theme: load<ThemePref>(THEME_KEY, "system"),
  toasts: [],
  conflict: null,
  confirm: null,
  newFolder: null,
  dragging: null,
}));

const set = useStore.setState;
const get = useStore.getState;

// ---------- data mutations ----------

export function setProjects(list: ProjectView[], totals: Totals): void {
  const projects: Record<string, ProjectView> = {};
  for (const p of list) projects[p.id] = p;
  set({ projects, totals, loaded: true });
}

export function upsertProject(p: ProjectView): void {
  set((s) => ({ projects: { ...s.projects, [p.id]: p } }));
}

export function removeProject(id: string): void {
  set((s) => {
    const projects = { ...s.projects };
    delete projects[id];
    return { projects, selectedId: s.selectedId === id ? null : s.selectedId };
  });
}

export function applyMetrics(data: { projectId: string; cpu: number; mem: number }[], totals: Totals): void {
  const ts = Date.now();
  set((s) => {
    const history = { ...s.history };
    const projects = { ...s.projects };
    for (const d of data) {
      const prev = history[d.projectId] ?? [];
      const cutoff = ts - HISTORY_MS;
      let start = 0;
      while (start < prev.length && prev[start]!.ts < cutoff) start++;
      history[d.projectId] = [...prev.slice(start), { ts, cpu: d.cpu, mem: d.mem }];
      const p = projects[d.projectId];
      if (p) projects[d.projectId] = { ...p, cpu: d.cpu, mem: d.mem };
    }
    return { history, projects, totals };
  });
}

export function seedHistory(id: string, points: MetricPoint[]): void {
  const cutoff = Date.now() - HISTORY_MS;
  set((s) => {
    const existing = s.history[id] ?? [];
    const firstLive = existing[0]?.ts ?? Infinity;
    const seeded = points.filter((p) => p.ts >= cutoff && p.ts < firstLive);
    return { history: { ...s.history, [id]: [...seeded, ...existing] } };
  });
}

export function pushEvent(e: EventRecord): void {
  set((s) => ({ events: [e, ...s.events.filter((x) => x.id !== e.id)].slice(0, 500) }));
}

export function setPending(id: string, status: RunStatus | null): void {
  set((s) => {
    const pending = { ...s.pending };
    if (status) pending[id] = status;
    else delete pending[id];
    return { pending };
  });
}

// ---------- ui ----------

let toastSeq = 1;
const toastTimers = new Map<number, ReturnType<typeof setTimeout>>();

function ttlFor(kind: Toast["kind"], opts?: ToastOptions): number {
  if (opts?.ttl) return opts.ttl;
  if (opts?.action) return 8000;
  return kind === "error" ? 7000 : 3500;
}

function arm(id: number, ms: number): void {
  clearTimeout(toastTimers.get(id));
  toastTimers.set(
    id,
    setTimeout(() => dismissToast(id), ms),
  );
}

export function toast(kind: Toast["kind"], text: string, detail?: string, opts?: ToastOptions): number {
  const id = toastSeq++;
  set((s) => {
    const kept = s.toasts.slice(-(MAX_TOASTS - 1));
    for (const t of s.toasts) if (!kept.includes(t)) clearTimeout(toastTimers.get(t.id));
    return { toasts: [...kept, { id, kind, text, detail, action: opts?.action }] };
  });
  arm(id, ttlFor(kind, opts));
  return id;
}

export function dismissToast(id: number): void {
  clearTimeout(toastTimers.get(id));
  toastTimers.delete(id);
  set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
}

const batches = new Map<string, { id: number; names: string[]; items: unknown[]; at: number }>();
/** Merge window, counted from the latest addition, while the toast is still on screen. */
const BATCH_WINDOW_MS = 8000;
/** At most this many toasts on screen; the oldest drop off. */
const MAX_TOASTS = 3;

/**
 * A toast that merges with the previous one of the same key while it's still
 * showing: "Starting blog" then "Starting 4 projects" (names in the detail).
 * `item` values accumulate and are handed to `action`, so one "Undo" can cover
 * every project in the batch.
 */
export function batchToast<T = unknown>(
  key: string,
  kind: Toast["kind"],
  name: string,
  phrase: (subject: string) => string,
  detail?: string,
  opts?: { item?: T; action?: (items: T[]) => ToastAction },
): void {
  const b = batches.get(key);
  const now = Date.now();
  if (b && now - b.at < BATCH_WINDOW_MS && get().toasts.some((t) => t.id === b.id)) {
    if (!b.names.includes(name)) {
      b.names.push(name);
      if (opts?.item !== undefined) b.items.push(opts.item);
    }
    b.at = now;
    const text = phrase(`${b.names.length} projects`);
    const action = opts?.action?.(b.items as T[]);
    set((s) => ({
      toasts: s.toasts.map((t) => (t.id === b.id ? { ...t, text, detail: b.names.join(", "), ...(action ? { action } : {}) } : t)),
    }));
    arm(b.id, ttlFor(kind, { action }));
    return;
  }
  const items = opts?.item !== undefined ? [opts.item] : [];
  const id = toast(kind, phrase(name), detail, { action: opts?.action?.(items as T[]) });
  batches.set(key, { id, names: [name], items, at: now });
}

export function setProfileRestore(v: { profile: string; ids: string[] } | null): void {
  save(RESTORE_KEY, v);
  set({ profileRestore: v });
}

export function setTheme(theme: ThemePref): void {
  save(THEME_KEY, theme);
  set({ theme });
}

/** Click a column header: same column flips direction, a new one starts at its natural direction. */
export function setSort(key: SortKey): void {
  const cur = get().sort;
  const natural: SortState["dir"] = key === "name" ? "asc" : "desc";
  const sort: SortState = cur.key === key ? { key, dir: cur.dir === "asc" ? "desc" : "asc" } : { key, dir: natural };
  save(SORT_KEY, sort);
  set({ sort });
}

export function toggleCollapsed(id: string): void {
  const collapsed = { ...get().collapsed, [id]: !get().collapsed[id] };
  save(COLLAPSE_KEY, collapsed);
  set({ collapsed });
}

/** Keep a folder's collapsed state when it is renamed. */
export function renameCollapsed(from: string, to: string): void {
  const c = { ...get().collapsed };
  if (c[`folder:${from}`]) c[`folder:${to}`] = true;
  delete c[`folder:${from}`];
  save(COLLAPSE_KEY, c);
  set({ collapsed: c });
}

export function askConfirm(opts: Omit<ConfirmState, "resolve">): Promise<boolean> {
  return new Promise((resolve) => {
    get().confirm?.resolve(false);
    set({
      confirm: {
        ...opts,
        resolve: (ok) => {
          set({ confirm: null });
          resolve(ok);
        },
      },
    });
  });
}

/** Ask for a line of text in a dialog. Resolves to the trimmed text, or null if cancelled/empty. */
export function askText(opts: Omit<ConfirmState, "resolve" | "input"> & { value?: string; placeholder?: string; suggestions?: string[] }): Promise<string | null> {
  const { value = "", placeholder, suggestions, ...rest } = opts;
  return new Promise((resolve) => {
    get().confirm?.resolve(false);
    set({
      confirm: {
        ...rest,
        input: { value, placeholder, suggestions },
        resolve: (ok, v) => {
          set({ confirm: null });
          const t = v?.trim();
          resolve(ok && t ? t : null);
        },
      },
    });
  });
}

/** Closes the top-most overlay. Returns true if something closed. */
export function closeTopmost(): boolean {
  const s = get();
  if (s.confirm) {
    s.confirm.resolve(false);
    return true;
  }
  if (s.conflict) return set({ conflict: null }), true;
  if (s.newFolder) return set({ newFolder: null }), true;
  if (s.shortcutsOpen) return set({ shortcutsOpen: false }), true;
  if (s.paletteOpen) return set({ paletteOpen: false }), true;
  if (s.settingsProjectId) return set({ settingsProjectId: null }), true;
  if (s.logProjectId) return set({ logProjectId: null }), true;
  return false;
}

/** Status to display: an in-flight optimistic status wins over the last known one. */
export function displayStatus(p: ProjectView, pending: Record<string, RunStatus>): RunStatus {
  return pending[p.id] ?? p.status;
}
