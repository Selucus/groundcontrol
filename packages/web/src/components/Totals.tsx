import type { Totals as TotalsData } from "@groundcontrol/shared";
import { fmtBytes, fmtCpu } from "../lib/format";
import { useStore } from "../store";

/**
 * "3 running · +1 starting · 1 unhealthy · 2.1 GB · 12% CPU". Tabular numbers and a min width
 * so the header doesn't jiggle as values tick. Clicking a count filters the list.
 */
export function Totals({ totals, className = "", full = false }: { totals: TotalsData; className?: string; full?: boolean }) {
  // In the header, memory and CPU only fit from 1600px; in the health popover they always show.
  const res = full ? "inline-flex" : "hidden min-[1600px]:inline-flex";
  const go = (filter: "running" | "problems" | "all") => useStore.setState({ view: "projects", filter });
  return (
    <div className={`num shrink-0 items-center justify-end gap-1.5 text-muted ${className}`} aria-label="Totals across running projects">
      <button className="hover:text-fg" onClick={() => go("running")} title="Projects up and answering">
        <span className="text-fg">{totals.running}</span> running
      </button>
      {totals.starting > 0 && <span className="text-faint">·</span>}
      {totals.starting > 0 && (
        <button className="text-warn hover:underline" onClick={() => go("all")} title="Starting or restarting">
          +{totals.starting} starting
        </button>
      )}
      {totals.unhealthy > 0 && <span className="text-faint">·</span>}
      {totals.unhealthy > 0 && (
        <button className="text-sick hover:underline" onClick={() => go("problems")} title="Running but failing health checks">
          {totals.unhealthy} unhealthy
        </button>
      )}
      <span className={`${res} items-center gap-1.5`}>
        <span className="text-faint">·</span>
        <span className="inline-block min-w-[3.5rem] text-right text-fg">{fmtBytes(totals.mem)}</span>
        <span className="text-faint">·</span>
        <span>
          <span className="inline-block min-w-[2.4rem] text-right text-fg">{fmtCpu(totals.cpu)}</span> CPU
        </span>
      </span>
    </div>
  );
}
