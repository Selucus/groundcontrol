import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { EventRecord } from "@groundcontrol/shared";
import { api, errorMessage } from "../lib/api";
import { fmtAgo, fmtBytes, fmtDateTime, fmtShortDuration } from "../lib/format";
import { describeEvent } from "../lib/events";
import { useStore } from "../store";
import { inMainList } from "../lib/rows";
import { openLogs, stopIdle } from "../actions";
import { Button, Spinner, useNow } from "../components/ui";
import { PageHeader } from "./PageHeader";

type Insights = Awaited<ReturnType<typeof api.insights>>;

const PALETTE = ["#6366f1", "#14b8a6", "#f59e0b", "#ec4899", "#3b82f6", "#84cc16", "#a855f7", "#f97316"];
const OTHER = "#a1a1aa";
const MAX_SERIES = 7;

export function InsightsView() {
  const [data, setData] = useState<Insights | null>(null);
  const [error, setError] = useState<string | null>(null);
  const thresholdH = useStore((s) => s.health?.idleThresholdHours);
  const idleTitle = thresholdH ? `Most idle · idle after ${thresholdH}h` : "Most idle";

  useEffect(() => {
    let cancelled = false;
    const load = () =>
      api
        .insights()
        .then((d) => !cancelled && (setData(d), setError(null)))
        .catch((err) => !cancelled && setError(errorMessage(err)));
    void load();
    const t = setInterval(load, 60_000);
    return () => {
      cancelled = true;
      clearInterval(t);
    };
  }, []);

  return (
    <div className="min-h-0 flex-1 overflow-auto">
      <PageHeader title="Insights" subtitle="Where your RAM goes, what’s sitting idle, and what keeps crashing." />
      {error && <div className="mx-4 mb-3 rounded-md bg-red-bg px-3 py-2 text-[12px] text-red-fg">{error}</div>}
      {!data ? (
        !error && (
          <div className="flex justify-center py-12">
            <Spinner size={16} />
          </div>
        )
      ) : (
        <div className="mx-4 mb-6 space-y-3">
          <Card title={`RAM by project · ${spanLabel(data.memByProject)}`}>
            <MemChart series={data.memByProject} />
          </Card>
          <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
            <Card title={idleTitle} action={<Button size="sm" onClick={() => void stopIdle()}>Stop all idle</Button>}>
              <IdleList />
            </Card>
            <Card title="Crash history">
              <Crashes crashes={data.crashes} />
            </Card>
          </div>
        </div>
      )}
    </div>
  );
}

/** "last 24h", "last 6h", "last 40m": the span the data actually covers. */
function spanLabel(series: Insights["memByProject"]): string {
  if (series.length < 2) return "last 24h";
  const ms = series[series.length - 1]!.ts - series[0]!.ts;
  return `last ${fmtShortDuration(ms)}`;
}

/** Anything used more recently than this isn't worth listing as idle. */
const FRESH_MS = 30 * 60_000;

function Card({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  return (
    <section className="rounded-lg border border-line bg-surface">
      <div className="flex h-9 items-center border-b border-line px-3">
        <h2 className="text-[12px] font-medium text-muted">{title}</h2>
        <div className="ml-auto">{action}</div>
      </div>
      <div className="p-3">{children}</div>
    </section>
  );
}

function MemChart({ series }: { series: Insights["memByProject"] }) {
  const projects = useStore((s) => s.projects);
  const ref = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(800);
  const [hover, setHover] = useState<number | null>(null);
  const [hidden, setHidden] = useState<Record<string, boolean>>({});
  const height = 220;
  const pad = { l: 52, r: 8, t: 8, b: 22 };

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => e && setWidth(Math.max(320, e.contentRect.width)));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const { keys, colors, stacks, maxY } = useMemo(() => {
    const avg = new Map<string, number>();
    for (const pt of series) for (const [k, v] of Object.entries(pt.values)) avg.set(k, (avg.get(k) ?? 0) + v);
    const ranked = [...avg.entries()].sort((a, b) => b[1] - a[1]).map(([k]) => k);
    const top = ranked.slice(0, MAX_SERIES);
    const hasOther = ranked.length > MAX_SERIES;
    const keys = hasOther ? [...top, "__other"] : top;
    const colors: Record<string, string> = {};
    keys.forEach((k, i) => (colors[k] = k === "__other" ? OTHER : PALETTE[i % PALETTE.length]!));
    const visible = keys.filter((k) => !hidden[k]);
    let maxY = 0;
    const stacks = series.map((pt) => {
      let acc = 0;
      const layers: Record<string, [number, number]> = {};
      for (const k of visible) {
        const v = k === "__other" ? Object.entries(pt.values).filter(([id]) => !top.includes(id)).reduce((s, [, x]) => s + x, 0) : (pt.values[k] ?? 0);
        layers[k] = [acc, acc + v];
        acc += v;
      }
      maxY = Math.max(maxY, acc);
      return { ts: pt.ts, total: acc, layers };
    });
    return { keys, colors, stacks, maxY };
  }, [series, hidden]);

  if (series.length < 2) return <div className="py-10 text-center text-muted">Not enough data yet. Metrics are rolled up every minute.</div>;

  const t0 = series[0]!.ts;
  const t1 = series[series.length - 1]!.ts;
  const iw = width - pad.l - pad.r;
  const ih = height - pad.t - pad.b;
  const niceMax = niceCeil(maxY || 1);
  const x = (ts: number) => pad.l + ((ts - t0) / Math.max(1, t1 - t0)) * iw;
  const y = (v: number) => pad.t + ih - (v / niceMax) * ih;
  const visible = keys.filter((k) => !hidden[k]);

  const paths = visible.map((k) => {
    let top = "";
    let bottom = "";
    stacks.forEach((s, i) => {
      const [lo, hi] = s.layers[k] ?? [0, 0];
      top += `${i ? "L" : "M"}${x(s.ts).toFixed(1)},${y(hi).toFixed(1)}`;
      bottom = `L${x(s.ts).toFixed(1)},${y(lo).toFixed(1)}` + bottom;
    });
    return { k, d: `${top}${bottom}Z` };
  });

  const ticks = [0, 0.25, 0.5, 0.75, 1].map((f) => f * niceMax);
  const hours = [0, 6, 12, 18, 24].map((h) => t0 + ((t1 - t0) * h) / 24);
  const hp = hover != null ? stacks[hover] : undefined;
  const label = (k: string) => (k === "__other" ? "Other" : (projects[k]?.name ?? k));

  return (
    <div ref={ref} className="relative">
      <svg
        width={width}
        height={height}
        className="block"
        onMouseMove={(e) => {
          const rect = e.currentTarget.getBoundingClientRect();
          const px = e.clientX - rect.left;
          const ts = t0 + ((px - pad.l) / iw) * (t1 - t0);
          let best = 0;
          stacks.forEach((s, i) => Math.abs(s.ts - ts) < Math.abs(stacks[best]!.ts - ts) && (best = i));
          setHover(px < pad.l ? null : best);
        }}
        onMouseLeave={() => setHover(null)}
      >
        {ticks.map((t) => (
          <g key={t}>
            <line x1={pad.l} x2={width - pad.r} y1={y(t)} y2={y(t)} stroke="var(--border)" strokeDasharray={t === 0 ? undefined : "2 4"} />
            <text x={pad.l - 8} y={y(t) + 3.5} textAnchor="end" className="num" fontSize="10" fill="var(--fg-faint)">
              {t === 0 ? "0" : fmtBytes(t)}
            </text>
          </g>
        ))}
        {hours.map((ts, i) => (
          <text key={i} x={x(ts)} y={height - 6} textAnchor={i === 0 ? "start" : i === 4 ? "end" : "middle"} className="num" fontSize="10" fill="var(--fg-faint)">
            {i === 4 ? "now" : new Date(ts).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" })}
          </text>
        ))}
        {paths.map(({ k, d }) => (
          <path key={k} d={d} fill={colors[k]} fillOpacity={hover != null ? 0.55 : 0.7} stroke={colors[k]} strokeWidth={0.75} />
        ))}
        {hp && <line x1={x(hp.ts)} x2={x(hp.ts)} y1={pad.t} y2={pad.t + ih} stroke="var(--fg-muted)" strokeWidth={1} />}
      </svg>
      {hp && (
        <div
          className="pointer-events-none absolute top-2 z-10 w-[200px] rounded-md border border-line bg-surface p-2 text-[12px] shadow-pop"
          style={{ left: Math.min(x(hp.ts) + 12, width - 210) }}
        >
          <div className="mb-1 flex justify-between text-faint">
            <span>{fmtDateTime(hp.ts)}</span>
            <span className="num text-fg">{fmtBytes(hp.total)}</span>
          </div>
          {[...visible]
            .reverse()
            .filter((k) => (hp.layers[k]?.[1] ?? 0) - (hp.layers[k]?.[0] ?? 0) > 0)
            .map((k) => (
              <div key={k} className="flex items-center gap-1.5">
                <span className="h-2 w-2 rounded-sm" style={{ background: colors[k] }} />
                <span className="flex-1 truncate">{label(k)}</span>
                <span className="num text-muted">{fmtBytes((hp.layers[k]?.[1] ?? 0) - (hp.layers[k]?.[0] ?? 0))}</span>
              </div>
            ))}
        </div>
      )}
      <div className="mt-2 flex flex-wrap gap-x-3 gap-y-1 pl-[52px]">
        {keys.map((k) => (
          <button key={k} onClick={() => setHidden((h) => ({ ...h, [k]: !h[k] }))} className={`flex items-center gap-1.5 text-[12px] ${hidden[k] ? "text-faint line-through" : "text-muted hover:text-fg"}`}>
            <span className="h-2 w-2 rounded-sm" style={{ background: hidden[k] ? "var(--border-strong)" : colors[k] }} />
            {label(k)}
          </button>
        ))}
      </div>
    </div>
  );
}

function niceCeil(v: number): number {
  const mb = 1024 * 1024;
  const steps = [256, 512, 1024, 2048, 3072, 4096, 6144, 8192, 12288, 16384, 24576, 32768, 65536].map((m) => m * mb);
  return steps.find((s) => s >= v) ?? v;
}

/**
 * Running projects nobody has used lately, from the same live store the Projects table reads
 * (last activity and RAM), so the two never disagree. Bars fill up towards the idle threshold.
 */
function IdleList() {
  const projects = useStore((s) => s.projects);
  const thresholdH = useStore((s) => s.health?.idleThresholdHours ?? null);
  const now = useNow(30_000);
  const thresholdMs = (thresholdH ?? 0) * 3_600_000;
  const rows = useMemo(
    () =>
      Object.values(projects)
        .filter((p) => inMainList(p) && (p.status === "running" || p.status === "unhealthy"))
        .map((p) => ({ p, since: p.lastActiveAt ?? p.startedAt ?? now }))
        .filter((r) => now - r.since > FRESH_MS)
        .sort((a, b) => a.since - b.since),
    [projects, now],
  );
  if (!rows.length) return <div className="py-6 text-center text-muted">Everything running was used in the last 30 minutes.</div>;
  // Without a threshold, scale against the longest idle time instead.
  const scale = thresholdMs || Math.max(...rows.map((r) => now - r.since), 1);
  return (
    <div className="space-y-1">
      {rows.map(({ p, since }) => {
        const age = now - since;
        const over = thresholdMs > 0 && age >= thresholdMs;
        const pct = Math.min(1, age / scale) * 100;
        return (
          <button
            key={p.id}
            className="grid h-7 w-full grid-cols-[130px_1fr_80px_64px] items-center gap-3 rounded px-1 text-left hover:bg-hover"
            onClick={() => openLogs(p.id)}
            title={
              p.lastActiveAt
                ? `Last visited ${fmtAgo(p.lastActiveAt, now)}${thresholdH ? ` · counts as idle after ${thresholdH}h` : ""}`
                : `Not visited through its URL since it started ${fmtAgo(p.startedAt, now)}`
            }
          >
            <span className="truncate">{p.name}</span>
            <span className="h-1.5 overflow-hidden rounded-full bg-surface-2">
              <span className={`block h-full rounded-full ${over ? "bg-warn/70" : "bg-faint/50"}`} style={{ width: `${Math.max(3, pct)}%` }} />
            </span>
            <span className={`num text-right ${over ? "text-warn" : "text-muted"}`}>{p.lastActiveAt ? fmtAgo(p.lastActiveAt, now) : "—"}</span>
            <span className="num text-right text-faint">{fmtBytes(p.mem)}</span>
          </button>
        );
      })}
    </div>
  );
}

function Crashes({ crashes }: { crashes: EventRecord[] }) {
  const projects = useStore((s) => s.projects);
  const counts = useMemo(() => {
    const m = new Map<string, number>();
    for (const c of crashes) if (c.projectId) m.set(c.projectId, (m.get(c.projectId) ?? 0) + 1);
    return [...m.entries()].sort((a, b) => b[1] - a[1]);
  }, [crashes]);
  if (!crashes.length) return <div className="py-6 text-center text-muted">No crashes. Nice.</div>;
  return (
    <div>
      <div className="mb-2 flex flex-wrap gap-1.5">
        {counts.map(([id, n]) => (
          <span key={id} className="rounded bg-red-bg px-1.5 py-0.5 text-[11px] text-red-fg" title={`${n} crash event${n === 1 ? "" : "s"}`}>
            {projects[id]?.name ?? id} · {n} crash{n === 1 ? "" : "es"}
          </span>
        ))}
      </div>
      <div className="max-h-[180px] space-y-0.5 overflow-y-auto">
        {crashes.map((c) => (
          <button key={c.id} className="grid h-7 w-full grid-cols-[110px_130px_1fr] items-center gap-3 rounded px-1 text-left text-[12px] hover:bg-hover" onClick={() => c.projectId && openLogs(c.projectId)}>
            <span className="num text-faint">{fmtDateTime(c.ts)}</span>
            <span className="truncate">{c.projectId ? (projects[c.projectId]?.name ?? c.projectId) : "—"}</span>
            <span className="truncate text-muted" title={describeEvent(c)}>
              {describeEvent(c)}
            </span>
          </button>
        ))}
      </div>
    </div>
  );
}
