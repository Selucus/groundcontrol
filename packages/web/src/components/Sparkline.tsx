import { memo } from "react";
import type { MetricPoint } from "@groundcontrol/shared";
import { HISTORY_MS } from "../store";

/** 30-minute memory sparkline. X is wall-clock time so gaps read as gaps. */
export const Sparkline = memo(function Sparkline({
  points,
  width = 56,
  height = 18,
  warn = false,
}: {
  points: MetricPoint[] | undefined;
  width?: number;
  height?: number;
  warn?: boolean;
}) {
  if (!points || points.length < 2) {
    return (
      <svg width={width} height={height} aria-hidden>
        <line x1="0" x2={width} y1={height - 1.5} y2={height - 1.5} stroke="var(--border)" strokeDasharray="2 3" />
      </svg>
    );
  }
  const end = Date.now();
  const start = end - HISTORY_MS;
  let max = 0;
  let min = Infinity;
  for (const p of points) {
    if (p.mem > max) max = p.mem;
    if (p.mem < min) min = p.mem;
  }
  // Keep a little headroom; don't exaggerate flat lines.
  const lo = Math.max(0, min - (max - min) * 0.3 - max * 0.05);
  const span = Math.max(max - lo, max * 0.1, 1);
  const x = (ts: number) => ((Math.max(ts, start) - start) / HISTORY_MS) * width;
  const y = (m: number) => height - 1.5 - ((m - lo) / span) * (height - 3);
  let d = "";
  points.forEach((p, i) => {
    d += `${i ? "L" : "M"}${x(p.ts).toFixed(1)},${y(p.mem).toFixed(1)}`;
  });
  const first = points[0]!;
  const last = points[points.length - 1]!;
  const area = `${d}L${x(last.ts).toFixed(1)},${height}L${x(first.ts).toFixed(1)},${height}Z`;
  const color = warn ? "var(--amber)" : "var(--accent)";
  return (
    <svg width={width} height={height} aria-hidden className="overflow-visible">
      <path d={area} fill={color} fillOpacity={0.12} />
      <path d={d} fill="none" stroke={color} strokeWidth={1.25} strokeLinejoin="round" />
      <circle cx={x(last.ts)} cy={y(last.mem)} r={1.6} fill={color} />
    </svg>
  );
});
