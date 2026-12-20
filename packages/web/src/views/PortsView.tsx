import { useCallback, useEffect, useMemo, useState } from "react";
import type { PortListener, ProjectView } from "@groundcontrol/shared";
import { api, errorMessage } from "../lib/api";
import { tildify, truncateMiddle } from "../lib/format";
import { askConfirm, toast, useStore } from "../store";
import { openLogs, stopProject } from "../actions";
import { IconRefresh, IconSearch } from "../components/Icons";
import { Badge, Button, Spinner } from "../components/ui";
import { PageHeader } from "./PageHeader";

const COLS = "grid-cols-[64px_minmax(72px,100px)_64px_minmax(100px,140px)_minmax(140px,1fr)_minmax(140px,180px)_96px]";

const KIND_LABEL: Record<PortListener["kind"], string | null> = {
  project: null,
  "groundcontrol-core": "Ground Control core",
  "groundcontrol-proxy": "Ground Control proxy",
  system: "System",
  other: null,
};

/**
 * The managed project whose folder an unmanaged listener runs in: a dev server started by hand
 * (or left over from a terminal) next to the copy Ground Control runs. Deepest folder wins.
 */
function strayOf(l: PortListener, projects: ProjectView[]): ProjectView | undefined {
  if (l.projectId || l.kind !== "other" || !l.cwd) return undefined;
  const cwd = l.cwd.replace(/\/+$/, "");
  let best: ProjectView | undefined;
  for (const p of projects) {
    const root = p.path.replace(/\/+$/, "");
    if ((cwd === root || cwd.startsWith(`${root}/`)) && (!best || root.length > best.path.length)) best = p;
  }
  return best;
}

/** Kill is only offered for processes Ground Control doesn't own or depend on. */
function killable(l: PortListener, project: ProjectView | undefined): boolean {
  return l.kind === "other" && !l.projectId && !project;
}

export function PortsView() {
  const projects = useStore((s) => s.projects);
  const [ports, setPorts] = useState<PortListener[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [q, setQ] = useState("");
  const [onlyUnmanaged, setOnlyUnmanaged] = useState(true);
  const [showSystem, setShowSystem] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setPorts((await api.ports()).ports);
      setError(null);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), 10_000);
    return () => clearInterval(t);
  }, [load]);

  const known = useMemo(() => Object.values(projects).filter((p) => p.registryStatus === "enabled" || p.registryStatus === "missing"), [projects]);
  const assigned = useMemo(() => {
    const m = new Map<number, string>();
    for (const p of Object.values(projects)) if (p.assignedPort) m.set(p.assignedPort, p.id);
    return m;
  }, [projects]);

  const { rows, hiddenCount } = useMemo(() => {
    const terms = q.toLowerCase().trim();
    let hidden = 0;
    const rows = (ports ?? []).filter((l) => {
      const managed = !!l.projectId || l.kind === "project" || l.kind === "groundcontrol-core" || l.kind === "groundcontrol-proxy";
      if ((onlyUnmanaged && managed) || (!showSystem && l.kind === "system")) {
        hidden++;
        return false;
      }
      if (!terms) return true;
      return `${l.port} ${l.command} ${l.pid} ${l.cwd ?? ""} ${l.projectId ?? ""} ${KIND_LABEL[l.kind] ?? ""}`.toLowerCase().includes(terms);
    });
    return { rows, hiddenCount: hidden };
  }, [ports, q, onlyUnmanaged, showSystem]);

  const kill = async (l: PortListener, stray?: ProjectView) => {
    const ok = await askConfirm({
      title: `Kill ${l.command} on port ${l.port}?`,
      body: `PID ${l.pid}${l.cwd ? `\ncwd ${tildify(l.cwd)}` : ""}\n\n${
        stray ? `It runs in ${stray.name}'s folder but isn't the copy Ground Control manages (probably started from a terminal). ` : ""
      }This sends SIGTERM to a process Ground Control doesn't manage. Unsaved work in it may be lost.`,
      confirmLabel: "Kill process",
      danger: true,
    });
    if (!ok) return;
    try {
      await api.killPort(l.port, l.pid);
      toast("ok", `Killed ${l.command} (PID ${l.pid})`, `Port ${l.port} is free`);
      void load();
    } catch (err) {
      toast("error", `Couldn't kill PID ${l.pid}`, errorMessage(err));
    }
  };

  const stop = async (p: ProjectView) => {
    if (await stopProject(p.id)) void load();
  };

  return (
    <div className="min-h-0 flex-1 overflow-auto">
      <PageHeader
        title="Ports"
        subtitle="Listening TCP ports on this machine. Handy for hunting stray dev servers."
        actions={
          <>
            <label className="flex items-center gap-1.5 text-[12px] text-muted">
              <input type="checkbox" checked={onlyUnmanaged} onChange={(e) => setOnlyUnmanaged(e.target.checked)} className="accent-[var(--accent)]" />
              Unmanaged only
            </label>
            <label className="flex items-center gap-1.5 text-[12px] text-muted">
              <input type="checkbox" checked={showSystem} onChange={(e) => setShowSystem(e.target.checked)} className="accent-[var(--accent)]" />
              Show system
            </label>
            <div className="relative">
              <IconSearch size={12} className="pointer-events-none absolute top-1/2 left-2 -translate-y-1/2 text-faint" />
              <input
                value={q}
                onChange={(e) => setQ(e.target.value)}
                placeholder="Filter"
                aria-label="Filter ports"
                className="h-7 w-[140px] rounded-md border border-line bg-bg pr-2 pl-6 text-[13px] focus:border-line-strong focus:outline-none"
              />
            </div>
            <Button onClick={() => void load()} disabled={loading}>
              {loading ? <Spinner /> : <IconRefresh size={12} />} Refresh
            </Button>
          </>
        }
      />
      {error && <div className="mx-4 mb-3 rounded-md bg-red-bg px-3 py-2 text-[12px] text-red-fg">{error}</div>}
      {!ports ? (
        <div className="flex justify-center py-12">
          <Spinner size={16} />
        </div>
      ) : (
        <div className="mx-4 mb-6 overflow-hidden rounded-lg border border-line bg-surface" role="table" aria-label="Listening ports">
          <div role="row" className={`grid h-7 ${COLS} items-center gap-3 border-b border-line px-3 text-[11px] font-medium tracking-wide text-faint uppercase`}>
            <div role="columnheader" className="text-right">
              Port
            </div>
            <div role="columnheader">Address</div>
            <div role="columnheader" className="text-right">
              PID
            </div>
            <div role="columnheader">Command</div>
            <div role="columnheader">Cwd</div>
            <div role="columnheader">Owner</div>
            <div role="columnheader">
              <span className="sr-only">Actions</span>
            </div>
          </div>
          {rows.length === 0 && <div className="px-3 py-8 text-center text-muted">No listeners match.</div>}
          {rows.map((l) => {
            const p = l.projectId ? projects[l.projectId] : undefined;
            const label = KIND_LABEL[l.kind];
            const squatting = !l.projectId && l.kind === "other" && assigned.get(l.port);
            const stray = strayOf(l, known);
            return (
              <div role="row" key={`${l.port}-${l.address}-${l.pid}`} className={`grid h-8 ${COLS} items-center gap-3 border-b border-line px-3 last:border-b-0 hover:bg-hover`}>
                <div className="num text-right font-medium">{l.port}</div>
                <div className="num truncate text-muted">{l.address}</div>
                <div className="num text-right text-muted">{l.pid}</div>
                <div className="truncate">{l.command}</div>
                <div className="num truncate text-muted" title={l.cwd ?? undefined}>
                  {l.cwd ? truncateMiddle(tildify(l.cwd), 44) : <span className="text-faint">—</span>}
                </div>
                <div className="flex min-w-0 items-center gap-1.5">
                  {p ? (
                    <button className="truncate text-accent hover:underline" onClick={() => openLogs(p.id)}>
                      {p.name}
                    </button>
                  ) : label ? (
                    <Badge tone={l.kind === "system" ? "neutral" : "accent"}>{label}</Badge>
                  ) : stray ? (
                    <Badge tone="yellow" title={`Runs inside ${tildify(stray.path)} but isn't managed by Ground Control: probably a copy started by hand.`}>
                      stray copy of {stray.name}
                    </Badge>
                  ) : (
                    <Badge tone="neutral">unmanaged</Badge>
                  )}
                  {squatting && squatting !== stray?.id && (
                    <Badge tone="yellow" title={`Assigned to ${squatting}`}>
                      blocks {squatting}
                    </Badge>
                  )}
                </div>
                <div className="flex justify-end">
                  {p ? (
                    <Button size="sm" variant="ghost" onClick={() => void stop(p)}>
                      Stop project
                    </Button>
                  ) : killable(l, p) ? (
                    <Button size="sm" variant="ghost" className="text-bad" onClick={() => void kill(l, stray)}>
                      Kill
                    </Button>
                  ) : null}
                </div>
              </div>
            );
          })}
        </div>
      )}
      {ports && hiddenCount > 0 && (
        <p className="mx-4 -mt-3 mb-6 text-[11px] text-faint">
          {hiddenCount} hidden ({[onlyUnmanaged && "Ground Control and its projects", !showSystem && "system processes"].filter(Boolean).join(", ")}).{" "}
          <button
            className="text-accent hover:underline"
            onClick={() => {
              setOnlyUnmanaged(false);
              setShowSystem(true);
            }}
          >
            Show all
          </button>
        </p>
      )}
    </div>
  );
}
