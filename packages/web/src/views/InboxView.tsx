import { useMemo, useState, type ReactNode } from "react";
import type { ProjectView } from "@groundcontrol/shared";
import { enableProject, hideProject, rescan, unhideProject } from "../actions";
import { tildify, truncateMiddle } from "../lib/format";
import { batchToast, toast, useStore } from "../store";
import { FrameworkMark } from "../components/FrameworkMark";
import { IconChevron, IconInbox, IconRefresh } from "../components/Icons";
import { Badge, Button, Spinner } from "../components/ui";
import { PageHeader } from "./PageHeader";
import { ScanFolders } from "../components/ScanFolders";

const COLS = "grid-cols-[16px_minmax(150px,1fr)_minmax(160px,1.4fr)_minmax(150px,1.2fr)_64px_128px]";
/** Without the Port and per-row action columns (the first-run view enables by checkbox). */
const COLS_COMPACT = "grid-cols-[16px_minmax(190px,1.2fr)_minmax(150px,1fr)_minmax(150px,1.1fr)]";
const CHECK = "h-3.5 w-3.5 accent-[var(--accent)]";

/** The command Ground Control would run, as shown in the Runs column. */
function runText(p: ProjectView): string {
  const script = p.script && p.scripts[p.script] ? p.script : Object.keys(p.scripts).find((s) => s === "dev" || s === "start");
  return script ? (p.scripts[script] ?? "") : (p.command ?? "");
}

/**
 * A gentle heads-up when the command probably isn't a plain web server Ground Control can proxy,
 * or would pop a browser tab every time it starts.
 */
export function commandWarning(cmd: string): { label: string; tip: string } | null {
  if (/\bexpo\s+start\b|\breact-native\b/.test(cmd)) return { label: "mobile app", tip: "Looks like a React Native / Expo app: it serves a bundler, not a website you can open at its URL." };
  if (/\belectron\b|\btauri\s+dev\b/.test(cmd)) return { label: "desktop app", tip: "Looks like a desktop (Electron/Tauri) app: it opens a window rather than serving a website." };
  if (/(^|\s)--open\b|(^|\s)-o(\s|$)|\bopen-browser\b|\bBROWSER=(?!none)/.test(cmd))
    return { label: "opens a browser", tip: "This command opens a browser tab each time it starts. Remove --open (or set BROWSER=none) to avoid surprise tabs." };
  if (/\btsc\b.*(--watch|\s-w\b)/.test(cmd) && !/\b(vite|next|serve|server)\b/.test(cmd))
    return { label: "not a server?", tip: "This looks like a watcher/build step, not a web server. It may never answer on its port." };
  return null;
}

/** Enable projects a few at a time: fast, without flooding core with dozens of config writes at once. */
export async function enableMany(list: ProjectView[]): Promise<number> {
  let n = 0;
  const queue = [...list];
  await Promise.all(
    Array.from({ length: 4 }, async () => {
      for (let p = queue.shift(); p; p = queue.shift()) if (await enableProject(p)) n++;
    }),
  );
  return n;
}

/** Monorepo apps nested under their root; each root's apps follow it. */
export function nest(items: ProjectView[]): { p: ProjectView; depth: number }[] {
  const ids = new Set(items.map((p) => p.id));
  const kids = new Map<string, ProjectView[]>();
  const roots: ProjectView[] = [];
  for (const p of items) {
    if (p.parentId && ids.has(p.parentId)) kids.set(p.parentId, [...(kids.get(p.parentId) ?? []), p]);
    else roots.push(p);
  }
  const out: { p: ProjectView; depth: number }[] = [];
  const visit = (p: ProjectView, depth: number) => {
    out.push({ p, depth });
    for (const k of (kids.get(p.id) ?? []).sort((a, b) => a.path.localeCompare(b.path))) visit(k, depth + 1);
  };
  for (const r of roots.sort((a, b) => a.path.localeCompare(b.path))) visit(r, 0);
  return out;
}

export function InboxView() {
  const projects = useStore((s) => s.projects);
  const items = useMemo(() => nest(Object.values(projects).filter((p) => p.registryStatus === "discovered")), [projects]);
  const hidden = useMemo(
    () =>
      Object.values(projects)
        .filter((p) => p.registryStatus === "hidden")
        .sort((a, b) => a.name.localeCompare(b.name)),
    [projects],
  );
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const [all, setAll] = useState(false);
  const [justEnabled, setJustEnabled] = useState(0);
  const [showHidden, setShowHidden] = useState(false);
  const [picked, setPicked] = useState<Record<string, boolean>>({});
  const selectable = items.map(({ p }) => p);
  const selected = selectable.filter((p) => picked[p.id]);

  const run = async (id: string, fn: () => Promise<unknown>) => {
    setBusy((b) => ({ ...b, [id]: true }));
    await fn();
    setBusy((b) => ({ ...b, [id]: false }));
  };

  const enableAll = async (list: ProjectView[] = selectable) => {
    setAll(true);
    const n = await enableMany(list);
    setAll(false);
    setPicked({});
    setJustEnabled(n);
    toast("ok", `Enabled ${n} project${n === 1 ? "" : "s"}`, "Nothing was started.", {
      action: { label: "Go to projects", run: () => useStore.setState({ view: "projects" }) },
    });
  };

  const hideSelected = async () => {
    setAll(true);
    for (const p of selected) await hideProject(p);
    setAll(false);
    setPicked({});
  };

  const goProjects = () => useStore.setState({ view: "projects" });

  return (
    <div className="min-h-0 flex-1 overflow-auto">
      <PageHeader
        title="New projects"
        subtitle="Found in your scan folders. Enabling gives each a stable port and a *.localhost URL; it doesn’t start anything. Hide the ones you don’t want."
        actions={
          <>
            <Button onClick={() => void rescan()}>
              <IconRefresh size={12} /> Rescan
            </Button>
            {items.length > 0 || !justEnabled ? (
              <Button variant="primary" disabled={!items.length || all} onClick={() => void enableAll()} className={selected.length ? "hidden" : ""}>
                {all && <Spinner />} Enable all{items.length ? ` (${items.length})` : ""}
              </Button>
            ) : (
              <Button variant="primary" onClick={goProjects}>
                Go to projects →
              </Button>
            )}
          </>
        }
      />
      {items.length === 0 ? (
        <div className="px-6 py-14 text-center text-muted">
          <IconInbox size={20} className="mx-auto mb-2 text-faint" />
          {justEnabled ? (
            <>
              <div className="mb-3">
                Enabled {justEnabled} project{justEnabled === 1 ? "" : "s"}. Start them from the Projects list.
              </div>
              <Button variant="primary" onClick={goProjects}>
                Go to projects →
              </Button>
            </>
          ) : (
            "Inbox zero. New projects in your scan folders show up here. Missing one? Add the folder it lives in below."
          )}
        </div>
      ) : (
        <DiscoveredTable
          className="mx-4 mb-4"
          items={items}
          picked={picked}
          setPicked={setPicked}
          busy={busy}
          all={all}
          run={run}
          toolbar={
            selected.length > 0 && (
              <div className="flex h-9 items-center gap-2 border-b border-line bg-accent-soft px-3 text-[12px]">
                <span className="font-medium text-accent">{selected.length} selected</span>
                <Button size="sm" variant="primary" disabled={all} onClick={() => void enableAll(selected)}>
                  {all && <Spinner />} Enable {selected.length}
                </Button>
                <Button size="sm" disabled={all} onClick={() => void hideSelected()}>
                  Hide {selected.length}
                </Button>
                <button className="ml-auto text-muted hover:text-fg" onClick={() => setPicked({})}>
                  Clear selection
                </button>
              </div>
            )
          }
        />
      )}

      {hidden.length > 0 && (
        <section className="mx-4 mb-6">
          <button
            className="mb-2 flex items-center gap-1.5 text-[12px] font-medium text-muted hover:text-fg"
            onClick={() => setShowHidden((v) => !v)}
            aria-expanded={showHidden}
          >
            <IconChevron size={11} className={`transition-transform ${showHidden ? "rotate-90" : ""}`} />
            Hidden ({hidden.length})
          </button>
          {showHidden && (
            <div className="overflow-hidden rounded-lg border border-line bg-surface">
              {hidden.map((p) => (
                <div key={p.id} className="flex h-9 items-center gap-3 border-b border-line px-3 last:border-b-0">
                  <span className="w-[160px] shrink-0 truncate font-medium text-muted">{p.name}</span>
                  <FrameworkMark framework={p.framework} />
                  <span className="num min-w-0 flex-1 truncate text-muted" title={p.path}>
                    {truncateMiddle(tildify(p.path), 60)}
                  </span>
                  <Button size="sm" disabled={busy[p.id]} onClick={() => void run(p.id, () => unhideProject(p))}>
                    Unhide
                  </Button>
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      <div className="mx-4 mb-6 max-w-[640px]">
        <ScanFolders />
      </div>
    </div>
  );
}

/** The discovered-projects table with checkboxes, shared by the inbox and the first-run view. */
export function DiscoveredTable({
  items,
  picked,
  setPicked,
  busy,
  all,
  run,
  toolbar,
  compact = false,
  className = "",
}: {
  compact?: boolean;
  items: { p: ProjectView; depth: number }[];
  picked: Record<string, boolean>;
  setPicked: (next: Record<string, boolean>) => void;
  busy: Record<string, boolean>;
  all: boolean;
  run: (id: string, fn: () => Promise<unknown>) => Promise<void>;
  toolbar?: ReactNode;
  className?: string;
}) {
  const selectable = items.map(({ p }) => p);
  const selectedCount = selectable.filter((p) => picked[p.id]).length;
  const allPicked = selectable.length > 0 && selectedCount === selectable.length;
  const cols = compact ? COLS_COMPACT : COLS;
  return (
    <div className={`overflow-x-auto rounded-lg border border-line bg-surface ${className}`}>
      <div className={compact ? "min-w-[560px]" : "min-w-[720px]"} role="table" aria-label="Discovered projects">
        {toolbar}
        <div role="row" className={`sticky top-0 z-10 grid h-7 ${cols} items-center gap-4 border-b border-line bg-surface px-3 text-[11px] font-medium tracking-wide text-faint uppercase`}>
          <div role="columnheader" className="flex">
            <input
              type="checkbox"
              aria-label="Select all"
              className={CHECK}
              checked={allPicked}
              ref={(el) => {
                if (el) el.indeterminate = selectedCount > 0 && !allPicked;
              }}
              onChange={() => setPicked(allPicked ? Object.fromEntries(selectable.map((p) => [p.id, false])) : Object.fromEntries(selectable.map((p) => [p.id, true])))}
            />
          </div>
          <div role="columnheader">Project</div>
          <div role="columnheader">Path</div>
          <div role="columnheader">Runs</div>
          {!compact && (
            <>
              <div role="columnheader">Port</div>
              <div role="columnheader">
                <span className="sr-only">Actions</span>
              </div>
            </>
          )}
        </div>
        {items.map(({ p, depth }) => (
          <InboxRow key={p.id} cols={cols} compact={compact} p={p} depth={depth} busy={!!busy[p.id] || all} run={run} picked={!!picked[p.id]} onPick={() => setPicked({ ...picked, [p.id]: !picked[p.id] })} />
        ))}
      </div>
    </div>
  );
}

function InboxRow({
  cols,
  compact,
  p,
  depth,
  busy,
  run,
  picked,
  onPick,
}: {
  cols: string;
  compact: boolean;
  p: ProjectView;
  depth: number;
  busy: boolean;
  run: (id: string, fn: () => Promise<unknown>) => Promise<void>;
  picked: boolean;
  onPick: () => void;
}) {
  const script = p.script && p.scripts[p.script] ? p.script : Object.keys(p.scripts).find((s) => s === "dev" || s === "start");
  const warning = p.runnable ? commandWarning(runText(p)) : null;
  return (
    <div role="row" className={`grid ${cols} items-center gap-4 border-b border-line px-3 py-2 last:border-b-0 ${picked ? "bg-accent-soft/50" : !p.runnable ? "bg-sunken" : ""}`}>
      <div className="flex">
        <input type="checkbox" aria-label={`Select ${p.name}`} className={CHECK} checked={picked} onChange={onPick} />
      </div>
      <div className="flex min-w-0 items-center gap-2 overflow-hidden" style={{ paddingLeft: depth * 18 }}>
        {depth > 0 && (
          <span className="-ml-1 w-3 shrink-0 text-faint" aria-hidden>
            └
          </span>
        )}
        <span className={`min-w-[6ch] truncate font-medium ${p.runnable ? "" : "text-muted"}`}>{p.name}</span>
        {p.runnable ? <FrameworkMark framework={p.framework} /> : <span className="shrink-0 text-[11px] text-faint">monorepo</span>}
        {p.groups.map((g) => (
          <span key={g} className="shrink-0 text-[11px] text-faint">
            #{g}
          </span>
        ))}
        {warning && (
          <Badge tone="yellow" title={warning.tip} className="cursor-help">
            {warning.label}
          </Badge>
        )}
      </div>
      <div className="num truncate text-muted" title={p.path}>
        {truncateMiddle(tildify(p.path), 52)}
      </div>
      <div className="num truncate text-[12px] text-muted">
        {script ? (
          <>
            <span className="text-fg">
              {p.packageManager} run {script}
            </span>
            <span className="text-faint"> · {p.scripts[script]}</span>
          </>
        ) : p.runnable && p.command ? (
          <span className="text-fg" title={p.detectedFrom ? `from ${p.detectedFrom}` : undefined}>
            {p.command.replace(/\s+--?(?:p|port)[= ]\S+/g, "")}
          </span>
        ) : (
          <span className="text-faint">{p.runnable ? "no dev script" : "group only"}</span>
        )}
      </div>
      {!compact && (
      <>
      <div className="num text-[12px] text-muted" title={p.assignedPort ? undefined : "A free port is picked when you enable it"}>
        {p.runnable ? (p.assignedPort ?? <span className="text-faint">auto</span>) : <span className="text-faint">—</span>}
      </div>
      <div className="flex justify-end gap-1.5">
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => void run(p.id, () => hideProject(p))}>
          Hide
        </Button>
        <Button
          size="sm"
          disabled={busy}
          onClick={() => void run(p.id, () => enableProject(p).then((ok) => ok && batchToast("enable", "ok", p.name, (s) => `Enabled ${s}`, "Nothing was started.")))}
        >
          Enable
        </Button>
      </div>
      </>
      )}
    </div>
  );
}
