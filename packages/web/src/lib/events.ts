import type { EventRecord } from "@groundcontrol/shared";

export interface EventRow extends EventRecord {
  key: string;
}

const RESTART_WINDOW_MS = 60_000;
const READY_WINDOW_MS = 120_000;

/** Collapses stop → start (→ ready) for one project into a single "restarted" row. */
export function collapseRestarts(events: EventRecord[]): EventRow[] {
  const asc = [...events].sort((a, b) => a.ts - b.ts || a.id - b.id);
  const used = new Set<number>();
  const out: EventRow[] = [];
  for (let i = 0; i < asc.length; i++) {
    const e = asc[i]!;
    if (used.has(e.id)) continue;
    if (e.type === "stop" && e.projectId) {
      let start: EventRecord | undefined;
      for (let k = i + 1; k < asc.length && asc[k]!.ts - e.ts < RESTART_WINDOW_MS; k++) {
        const f = asc[k]!;
        if (f.projectId !== e.projectId || used.has(f.id)) continue;
        if (f.type === "start" || f.type === "started") start = f;
        break;
      }
      if (start) {
        used.add(start.id);
        let readyMs: number | undefined;
        for (let k = asc.indexOf(start) + 1; k < asc.length && asc[k]!.ts - start.ts < READY_WINDOW_MS; k++) {
          const f = asc[k]!;
          if (f.projectId !== e.projectId || used.has(f.id)) continue;
          if (f.type === "ready") {
            used.add(f.id);
            readyMs = f.ts - start.ts;
          }
          break;
        }
        out.push({ ...start, key: `restart-${e.id}`, type: "restarted", source: e.source, payload: readyMs != null ? { readyMs } : null });
        continue;
      }
    }
    out.push({ ...e, key: String(e.id) });
  }
  return out.sort((a, b) => b.ts - a.ts);
}

const num = (v: unknown) => (typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" && !Number.isNaN(Number(v)) ? Number(v) : undefined);
const str = (v: unknown) => (typeof v === "string" ? v : undefined);
const secs = (ms: number) => (ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)}s`);
const words = (k: string) => k.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_-]/g, " ").toLowerCase();

function fallback(p: Record<string, unknown>): string {
  return Object.entries(p)
    .map(([k, v]) => `${words(k)}: ${Array.isArray(v) ? v.join(", ") : typeof v === "object" && v ? JSON.stringify(v) : String(v)}`)
    .join(" · ");
}

const list = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : []);
const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? "" : "s"}`;

const TYPE_LABELS: Record<string, string> = {
  crash: "Crashed",
  start: "Started",
  started: "Started",
  stop: "Stopped",
  stopped: "Stopped",
  ready: "Ready",
  restart: "Restarted",
  restarted: "Restarted",
  idle: "Went idle",
  wake: "Woke up",
  discovery: "Discovery",
  scan: "Scan",
  added: "Added",
  missing: "Folder missing",
  relinked: "Relinked",
  renamed: "Renamed",
  enabled: "Enabled",
  hidden: "Hidden",
  unhidden: "Unhidden",
  forgotten: "Removed",
  settings_changed: "Settings changed",
  "config-updated": "Settings changed",
  port_conflict: "Port conflict",
  port_drift: "Port drift",
  "port-drift": "Port drift",
  port_killed: "Process killed",
  "port-killed": "Process killed",
  orphan_killed: "Orphan killed",
  memory_warning: "High memory",
  "mem-warning": "High memory",
  install: "Installing deps",
  install_started: "Installing deps",
  install_done: "Deps installed",
  install_failed: "Install failed",
  profile_activated: "Profile on",
  profile_deactivated: "Profile off",
  https_trusted: "HTTPS trusted",
  https_trust_failed: "HTTPS trust failed",
};

/** "port_drift" → "Port drift", for the badge and the type filter. */
export function typeLabel(type: string): string {
  if (TYPE_LABELS[type]) return TYPE_LABELS[type];
  if (type.startsWith("notify:")) return "Notification";
  const w = words(type);
  return w.charAt(0).toUpperCase() + w.slice(1);
}

/** Longer text behind an expandable row (e.g. every project a scan found), or null. */
export function eventDetail(e: EventRecord): string | null {
  const p = e.payload ?? {};
  if (e.type === "discovery") {
    const sections: [string, string[]][] = [
      ["New", list(p.added)],
      ["Missing", list(p.missing)],
      ["Restored", list(p.restored)],
    ];
    const parts = sections.filter(([, ids]) => ids.length).map(([label, ids]) => `${label}: ${ids.join(", ")}`);
    const total = list(p.added).length + list(p.missing).length + list(p.restored).length;
    return total > 1 ? parts.join("\n") : null;
  }
  if (e.type === "profile_activated") {
    const members = list(p.members);
    const stopped = list(p.stopped);
    const parts = [members.length && `Members: ${members.join(", ")}`, stopped.length && `Stopped: ${stopped.join(", ")}`].filter(Boolean);
    return parts.length ? parts.join("\n") : null;
  }
  const err = str(p.error);
  if (err && err.length > 80) return err;
  return null;
}

/** A readable sentence for an event, instead of raw JSON. */
export function describeEvent(e: EventRecord): string {
  const p = e.payload ?? {};
  switch (e.type) {
    case "crash": {
      const code = num(p.exitCode);
      const restarts = num(p.restarts);
      const sig = str(p.signal);
      const why = str(p.error);
      return [
        `Crashed${sig ? ` (${sig})` : code != null ? ` with exit code ${code}` : ""}${restarts ? ` after ${restarts} restart${restarts === 1 ? "" : "s"}` : ""}`,
        why,
      ]
        .filter(Boolean)
        .join(": ");
    }
    case "restarted":
      return num(p.readyMs) != null ? `Restarted, ready in ${secs(num(p.readyMs)!)}` : "Restarted";
    case "restart":
      return "Restarted";
    case "start":
    case "started":
      return "Started";
    case "ready":
      return num(p.ms) != null ? `Ready in ${secs(num(p.ms)!)}` : "Ready";
    case "stop":
    case "stopped":
      return str(p.reason) ? `Stopped (${str(p.reason)})` : "Stopped";
    case "idle":
      return num(p.hours) != null ? `Idle for ${num(p.hours)}h` : "Not used for a while";
    case "discovery": {
      const added = list(p.added);
      const missing = list(p.missing);
      const restored = list(p.restored);
      const one = (ids: string[]) => (ids.length === 1 ? ` (${ids[0]})` : "");
      const parts = [
        added.length && `Found ${plural(added.length, "new project")}${one(added)}`,
        missing.length && `${plural(missing.length, "project")} missing${one(missing)}`,
        restored.length && `${plural(restored.length, "project")} restored${one(restored)}`,
      ].filter(Boolean);
      return parts.length ? parts.join(" · ") : "Scan found no changes";
    }
    case "added":
      return str(p.path) ? `Added from ${str(p.path)!.replace(/^\/(Users|home)\/[^/]+/, "~")}` : "Added";
    case "missing":
      return "Its folder is gone";
    case "relinked":
      return str(p.to) ? `Found again at ${str(p.to)!.replace(/^\/(Users|home)\/[^/]+/, "~")}` : "Found again";
    case "renamed":
      return str(p.from) && str(p.to) ? `Renamed ${str(p.from)} → ${str(p.to)}` : "Renamed";
    case "wake":
      return str(p.path) ? `Woken by a visit to ${str(p.path)}` : "Woken by a visit";
    case "unhidden":
      return "Back in Projects";
    case "forgotten":
      return "Removed from Ground Control";
    case "settings_changed":
      return Array.isArray(p.fields) ? `Changed ${p.fields.map((f) => words(String(f))).join(", ")}` : "Settings changed";
    case "port_conflict":
      return num(p.port) != null ? `Port :${num(p.port)} was taken${str(p.command) ? ` by ${str(p.command)}` : ""}${num(p.pid) != null ? ` (PID ${num(p.pid)})` : ""}` : "Port conflict";
    case "port_drift":
      return num(p.actual) != null ? `Listening on :${num(p.actual)} instead of :${num(p.expected)}` : "Port drift";
    case "orphan_killed":
    case "port_killed":
      return `Killed ${str(p.command) ? `${str(p.command)} ` : ""}PID ${num(p.pid) ?? "?"} on :${num(p.port) ?? "?"}`;
    case "memory_warning":
      return num(p.mem) != null ? `Memory above the limit (${Math.round(num(p.mem)! / 1048576)} MB)` : "High memory";
    case "install":
      return str(p.command) ? `Running ${str(p.command)}` : "Installing dependencies";
    case "profile_activated":
      return str(p.name) ? `Activated profile ${str(p.name)}${list(p.stopped).length ? `, stopped ${plural(list(p.stopped).length, "project")}` : ""}` : "Profile activated";
    case "profile_deactivated":
      return "Profile deactivated";
    case "https_trusted":
      return "Trusted the local HTTPS certificate";
    case "https_trust_failed":
      return str(p.error) ? `Couldn't trust the HTTPS certificate: ${str(p.error)}` : "Couldn't trust the HTTPS certificate";
    case "scan":
      return num(p.added) != null ? `Scan found ${num(p.added)} new project${num(p.added) === 1 ? "" : "s"}` : "Scanned for projects";
    case "mem-warning":
      return num(p.mb) != null ? `Memory stayed above the limit (${num(p.mb)} MB)` : "High memory";
    case "port-drift":
      return num(p.actual) != null ? `Listening on :${num(p.actual)} instead of :${num(p.assigned)}` : "Port drift";
    case "port-killed":
      return `Killed PID ${num(p.pid) ?? "?"} on :${num(p.port) ?? "?"}`;
    case "config-updated":
      return Array.isArray(p.fields) ? `Changed ${p.fields.map((f) => words(String(f))).join(", ")}` : "Settings changed";
    case "enabled":
      return "Enabled";
    case "hidden":
      return "Hidden";
    case "install_started":
      return "Installing dependencies";
    case "install_done":
      return num(p.durationMs) != null ? `Installed dependencies in ${secs(num(p.durationMs)!)}` : "Installed dependencies";
    case "install_failed":
      return str(p.error) ? `Install failed: ${str(p.error)}` : "Install failed";
    default:
      if (e.type.startsWith("notify:")) return `Sent notification: ${words(e.type.slice(7))}${str(p.channel) ? ` (${str(p.channel)})` : ""}`;
      return e.payload ? fallback(p) : "";
  }
}

/** Internal bookkeeping types that don't belong in the filter. */
export const isInternalType = (t: string) => t.startsWith("notify:");
