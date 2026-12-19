import type { MouseEvent } from "react";
import type { ProjectView, RunStatus } from "@groundcontrol/shared";
import { isInstalling, openLogs, openSettings, restartProject } from "../../actions";
import { fmtBytes, fmtShortDuration } from "../../lib/format";
import { useStore } from "../../store";
import { IconRestart, IconWarn } from "../Icons";
import { Badge, Spinner } from "../ui";

const CHIP = "inline-flex h-[18px] shrink-0 items-center gap-1 rounded px-1.5 text-[11px] leading-none font-medium whitespace-nowrap hover:opacity-80";

function stop(e: { stopPropagation: () => void }) {
  e.stopPropagation();
}

/** Tooltip text: the full error first, then each warning on its own line. */
function details(p: ProjectView): string | undefined {
  const parts = [p.error, ...p.warnings.map((w) => `• ${w}`)].filter(Boolean);
  return parts.length ? parts.join("\n") : undefined;
}

/** Short label for the problem chip, when core didn't send one. */
function problemLabel(p: ProjectView, status: RunStatus): string | null {
  if (p.problem) return p.problem;
  if (p.conflict && status !== "running") return "port busy";
  if (status === "crashed") return p.restarts ? `crashed ×${p.restarts}` : "crashed";
  if (status === "unhealthy") return p.httpStatus ? `HTTP ${p.httpStatus}` : "unhealthy";
  return null;
}

/** Status line next to the name: compact chips, never the raw error text. */
export function RowChips({ p, status, idleFor, missing }: { p: ProjectView; status: RunStatus; idleFor: number; missing: boolean }) {
  const transitional = status === "starting" || status === "restarting";
  const installing = isInstalling(p);
  const rawProblem = installing ? null : problemLabel(p, status);
  // The dedicated "host blocked" chip (with its fix) covers this; don't show it twice.
  const problem = p.hostBlocked && rawProblem === "host blocked" ? null : rawProblem;
  const warnings = p.hostBlocked ? p.warnings.filter((w) => !/Host header/i.test(w)) : p.warnings;
  const tip = details(p);
  // While starting, a non-2xx answer is the useful signal ("Starting · HTTP 500"); a 2xx means ready is imminent.
  const failing = transitional && p.httpStatus != null && p.httpStatus >= 300;

  const openProblem = (e: MouseEvent) => {
    stop(e);
    if (p.conflict && status !== "running") useStore.setState({ conflict: { projectId: p.id, ...p.conflict } });
    else openLogs(p.id, status === "crashed" || status === "unhealthy" ? "lastError" : "end");
  };

  return (
    <span className="flex min-w-0 items-center gap-1 overflow-hidden">
      {missing && <Badge title={`${p.path} no longer exists`}>missing</Badge>}
      {p.worktreeOf && (
        <Badge title={`Git worktree of ${p.worktreeOf}: same settings, its own port and URL. Stops when idle; removed when the worktree is deleted.\n${p.path}`}>
          worktree
        </Badge>
      )}

      {installing && (
        <span className="inline-flex shrink-0 items-center gap-1.5 text-[11px] text-muted">
          <Spinner size={10} /> Installing…
          <button className="text-accent hover:underline" onClick={(e) => (stop(e), openLogs(p.id))} onMouseDown={stop}>
            logs
          </button>
        </span>
      )}

      {transitional && !installing && (
        <button
          className={`${CHIP} ${failing ? "bg-yellow-bg text-yellow-fg" : "bg-surface-2 text-muted"}`}
          title={tip ?? "Waiting for the server to answer. Click for logs."}
          onMouseDown={stop}
          onClick={(e) => (stop(e), openLogs(p.id))}
        >
          {status === "restarting" ? "Restarting" : "Starting"}
          {failing ? ` · HTTP ${p.httpStatus}` : "…"}
        </button>
      )}

      {problem && !transitional && (
        <button
          className={`${CHIP} bg-red-bg text-red-fg`}
          title={`${tip ?? problem}\n\n${p.conflict && status !== "running" ? "Click to resolve the port conflict." : "Click for logs."}`}
          onMouseDown={stop}
          onClick={openProblem}
        >
          {problem}
        </button>
      )}

      {p.restartPending && !transitional && (
        <button
          className={`${CHIP} bg-blue-bg text-blue-fg`}
          title="Settings changed since this run started. Click to restart and apply them."
          onMouseDown={stop}
          onClick={(e) => (stop(e), void restartProject(p.id))}
        >
          <IconRestart size={10} /> restart to apply
        </button>
      )}

      {p.hostBlocked && (
        <button
          className={`${CHIP} bg-yellow-bg text-yellow-fg`}
          title="The dev server rejected the *.localhost Host header. Click to open settings and turn off Preserve Host."
          onMouseDown={stop}
          onClick={(e) => (stop(e), openSettings(p.id))}
        >
          host blocked
        </button>
      )}

      {warnings.length > 0 && (
        <Badge tone="yellow" title={warnings.map((w) => `• ${w}`).join("\n")} className="gap-0.5">
          <IconWarn size={10} />
          <span className="num text-[11px]">{warnings.length}</span>
          <span className="sr-only">{warnings.length === 1 ? "warning" : "warnings"}</span>
        </Badge>
      )}

      {p.idle && (
        <Badge tone="purple" title="No requests through the *.localhost URL for longer than the idle threshold">
          idle {fmtShortDuration(idleFor)} · {fmtBytes(p.mem)}
        </Badge>
      )}
      {p.memWarning && (
        <Badge tone="yellow" title="Memory has stayed above the warning threshold for 10 minutes. Dev servers sometimes leak; a restart usually helps.">
          high mem
        </Badge>
      )}
    </span>
  );
}
