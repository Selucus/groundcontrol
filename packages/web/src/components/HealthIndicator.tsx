import type { ReactNode } from "react";
import { useStore } from "../store";
import { fmtBytes, fmtCpu, fmtDuration, tildify } from "../lib/format";
import { Totals } from "./Totals";
import { Popover, Spinner } from "./ui";

/** "off" is a deliberate choice (e.g. HTTPS disabled), not a problem: grey, not amber. */
type Level = "ok" | "warn" | "bad" | "off";

const COLOR: Record<Level, string> = { ok: "var(--green)", warn: "var(--amber)", bad: "var(--red)", off: "var(--grey)" };

function Dot({ level }: { level: Level }) {
  return <span className="inline-block h-1.5 w-1.5 shrink-0 rounded-full" style={{ background: COLOR[level] }} aria-hidden />;
}

export function HealthIndicator() {
  const health = useStore((s) => s.health);
  const connected = useStore((s) => s.connected);
  const totals = useStore((s) => s.totals);

  if (!health) {
    return (
      <span className="inline-flex h-7 items-center gap-1.5 px-2 text-[12px] text-faint" aria-label="Loading system health">
        <Spinner size={11} />
      </span>
    );
  }

  const sup: Level = health.supervisor.ok ? "ok" : "bad";
  const caddy: Level = health.caddy.ok ? "ok" : "bad";
  const https: Level = !health.https.enabled ? "off" : health.https.trusted === false ? "warn" : "ok";
  const cfg: Level = health.config.ok ? "ok" : "bad";
  const levels = [sup, caddy, https, cfg];
  const worst: Level = !connected ? "bad" : levels.includes("bad") ? "bad" : levels.includes("warn") ? "warn" : "ok";
  const summary = worst === "ok" ? "all good" : worst === "warn" ? "needs attention" : "problem";
  const proxyPorts = [health.caddy.httpPort && `:${health.caddy.httpPort}`, health.caddy.httpsPort && `:${health.caddy.httpsPort} (HTTPS)`].filter(Boolean).join(" · ");

  return (
    <Popover
      align="right"
      width={340}
      trigger={({ open, toggle }) => (
        <button
          onClick={toggle}
          aria-label={`System health: ${summary}. Processes ${health.supervisor.ok ? "running" : "down"}, Caddy ${health.caddy.ok ? "running" : "down"}, HTTPS ${
            https === "off" ? "off" : https === "warn" ? "not trusted" : "ok"
          }${cfg === "bad" ? ", config has errors" : ""}`}
          aria-haspopup="dialog"
          aria-expanded={open}
          className={`inline-flex h-7 shrink-0 items-center gap-2 rounded-md px-2 text-[12px] text-muted transition-colors ${open ? "bg-selected" : "hover:bg-hover"}`}
          title="System health"
        >
          {/* Compact below 1600px: one dot for the worst state. */}
          <span className="flex items-center gap-1 min-[1600px]:hidden">
            <Dot level={worst} />
            <span className="hidden min-[1100px]:inline">Health</span>
          </span>
          <span className="hidden items-center gap-2 min-[1600px]:flex">
            <span className="flex items-center gap-1">
              <Dot level={sup} />
              Processes
            </span>
            <span className="flex items-center gap-1">
              <Dot level={caddy} />
              Caddy
            </span>
            <span className="flex items-center gap-1">
              <Dot level={https} />
              {https === "off" ? "HTTP only" : "HTTPS"}
            </span>
          </span>
          {cfg === "bad" && <span className="rounded bg-red-bg px-1 text-[11px] text-red-fg">config</span>}
        </button>
      )}
    >
      {() => (
        <div className="p-1.5 text-[12px]">
          <div className="mb-2 min-[1600px]:hidden">
            <Section title="Running now">
              <Totals totals={totals} full={false} className="flex min-w-0 justify-start px-1" />
              <div className="num px-1 pt-1 text-muted">
                <span className="text-fg">{fmtBytes(totals.mem)}</span> RAM · <span className="text-fg">{fmtCpu(totals.cpu)}</span> CPU
              </div>
            </Section>
          </div>
          <Section title="Services">
            <Line level={connected ? "ok" : "bad"} label="Core" value={connected ? `v${health.version} · pid ${health.pid} · up ${fmtDuration(health.uptimeSec * 1000)}` : "unreachable"} />
            <Line level={sup} label="Processes" value={health.supervisor.ok ? "running" : (health.supervisor.error ?? "down")} />
            <Line level={caddy} label="Caddy" value={health.caddy.ok ? (proxyPorts ? `proxy on ${proxyPorts}` : "running") : (health.caddy.error ?? "down")} />
            <Line
              level={https}
              label="HTTPS"
              value={!health.https.enabled ? "off · HTTP only" : health.https.trusted === false ? "CA not trusted" : health.https.trusted ? "trusted" : "unknown"}
            />
          </Section>
          {health.https.enabled && health.https.trusted === false && (
            <div className="mx-1 mb-2 rounded-md bg-yellow-bg px-2.5 py-2 text-yellow-fg">
              Browsers will warn on https://*.localhost until the local CA is trusted. Use the{" "}
              <span className="font-medium">Trust certificate</span> button in the banner, or run once:
              <code className="num mt-1 block rounded bg-surface/60 px-1.5 py-1 text-fg">gctl trust</code>
            </div>
          )}
          {!health.config.ok && (
            <Section title="Config errors">
              <div className="space-y-1 px-1">
                {health.config.errors.map((e, i) => (
                  <div key={i} className="flex gap-2 rounded bg-red-bg px-2 py-1.5 text-red-fg">
                    {e.line != null && <span className="num shrink-0 opacity-80">L{e.line}</span>}
                    <span>{e.message}</span>
                  </div>
                ))}
                <div className="pt-0.5 text-faint">~/.config/groundcontrol/config.yaml</div>
              </div>
            </Section>
          )}
          <Section title="Scan roots">
            {health.scanRoots.map((r) => (
              <Line key={r.path} level={r.exists ? "ok" : "warn"} label={tildify(r.path)} value={r.exists ? "" : "missing"} mono />
            ))}
          </Section>
          <div className="flex justify-between px-2 pt-1 text-faint">
            <span>core RSS {fmtBytes(health.rssBytes)}</span>
            <span>{health.platform}</span>
          </div>
        </div>
      )}
    </Popover>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div className="mb-2">
      <div className="px-1 pb-1 text-[11px] font-medium tracking-wide text-faint uppercase">{title}</div>
      {children}
    </div>
  );
}

function Line({ level, label, value, mono }: { level: Level; label: string; value: string; mono?: boolean }) {
  return (
    <div className="flex h-6 items-center gap-2 px-1">
      <Dot level={level} />
      <span className={mono ? "num" : "font-medium"}>{label}</span>
      <span className="ml-auto truncate text-muted">{value}</span>
    </div>
  );
}
