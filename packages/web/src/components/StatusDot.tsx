import type { ProjectView, RunStatus } from "@groundcontrol/shared";

export const STATUS_COLOR: Record<RunStatus, string> = {
  stopped: "var(--grey)",
  starting: "var(--amber)",
  stopping: "var(--amber)",
  restarting: "var(--amber)",
  running: "var(--green)",
  crashed: "var(--red)",
  unhealthy: "var(--purple)",
};

export const STATUS_LABEL: Record<RunStatus, string> = {
  stopped: "Stopped",
  starting: "Starting…",
  stopping: "Stopping…",
  restarting: "Restarting…",
  running: "Running",
  crashed: "Crashed",
  unhealthy: "Unhealthy",
};

/** What the colours mean, for the legend in the shortcuts overlay. */
export const STATUS_KEY: { status: RunStatus; label: string; meaning: string }[] = [
  { status: "running", label: "Running", meaning: "Up and answering HTTP" },
  { status: "starting", label: "Busy", meaning: "Starting or stopping" },
  { status: "unhealthy", label: "Unhealthy", meaning: "HTTP checks failing" },
  { status: "crashed", label: "Crashed", meaning: "Exited unexpectedly" },
  { status: "stopped", label: "Stopped", meaning: "Not running" },
];

/** "Unhealthy · HTTP 503", "Crashed · exit code 1", "Running · idle 3h"… for the dot's tooltip. */
export function statusTitle(status: RunStatus, p?: ProjectView): string {
  const base = STATUS_LABEL[status];
  if (!p) return base;
  const firstLine = (s: string | null) => (s ? s.split("\n")[0]!.slice(0, 120) : null);
  let extra: string | null = null;
  if (p.registryStatus === "missing") extra = "folder is missing";
  else if (status === "unhealthy") extra = p.httpStatus != null ? `HTTP ${p.httpStatus}` : (p.problem ?? "no HTTP answer");
  else if (status === "crashed") extra = firstLine(p.error) ?? p.problem;
  else if (status === "running") extra = p.idle ? "idle" : p.restartPending ? "restart to apply settings" : null;
  else if (status === "stopped") extra = p.conflict ? `port :${p.conflict.port} busy` : p.missingNode ? `Node ${p.missingNode} not installed` : p.needsInstall ? "dependencies not installed" : null;
  return extra ? `${base} · ${extra}` : base;
}

export function StatusDot({ status, dim = false, title }: { status: RunStatus; dim?: boolean; title?: string }) {
  const transitional = status === "starting" || status === "stopping" || status === "restarting";
  const glow = status === "running" || status === "crashed" || status === "unhealthy";
  const label = title ?? STATUS_LABEL[status];
  return (
    // Padding widens the hover target for the tooltip without moving the dot.
    <span className="relative -m-1 inline-flex shrink-0 cursor-default p-1" title={label} aria-label={label} role="img">
      <span
        className={`h-2 w-2 rounded-full ${transitional ? "pulse" : ""}`}
        style={{
          background: dim ? "var(--grey)" : STATUS_COLOR[status],
          boxShadow: glow && !dim ? `0 0 0 3px color-mix(in srgb, ${STATUS_COLOR[status]} 18%, transparent)` : undefined,
        }}
      />
    </span>
  );
}
