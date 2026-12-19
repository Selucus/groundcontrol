import { useCallback, useEffect, useMemo, type ReactNode } from "react";
import { useShallow } from "zustand/react/shallow";
import { groupAction, rescan, stopIdle } from "../actions";
import { buildRows, groupsOf, inMainList, matchesFilter } from "../lib/rows";
import { displayStatus, setSort, useStore, type Filter, type SortKey, type SortState } from "../store";
import { commonPort } from "../lib/format";
import { FolderHeaderRow, GRID, GroupHeaderRow, ProjectRow, WIDE_ONLY } from "../components/ProjectRow";
import { IconRefresh, IconSearch } from "../components/Icons";
import { Button, MenuItem, Popover, Spinner, useNow } from "../components/ui";
import { ScanFolders } from "../components/ScanFolders";

const BASE_FILTERS: { key: Filter; label: string }[] = [
  { key: "all", label: "All" },
  { key: "running", label: "Running" },
  { key: "stopped", label: "Stopped" },
  { key: "idle", label: "Idle" },
  { key: "problems", label: "Problems" },
];

export function ProjectsView() {
  const { projects, filter, search, collapsed, selectedId, history, pending, loaded, sort } = useStore(
    useShallow((s) => ({
      projects: s.projects,
      filter: s.filter,
      search: s.search,
      collapsed: s.collapsed,
      selectedId: s.selectedId,
      history: s.history,
      pending: s.pending,
      loaded: s.loaded,
      sort: s.sort,
    })),
  );
  const now = useNow(10_000);
  const rows = useMemo(() => buildRows(projects, filter, search, collapsed, sort), [projects, filter, search, collapsed, sort]);
  // Every *.localhost URL goes through the same proxy port; show it once in the header.
  const proxyPort = useMemo(() => commonPort(Object.values(projects).map((p) => p.url)), [projects]);
  const groups = useMemo(() => groupsOf(projects), [projects]);
  const main = useMemo(() => Object.values(projects).filter((p) => inMainList(p) && p.runnable), [projects]);
  const counts = useMemo(() => {
    const c: Record<string, number> = {};
    for (const f of [...BASE_FILTERS.map((b) => b.key), ...groups.map((g) => `group:${g}` as Filter)]) {
      c[f] = main.filter((p) => matchesFilter(p, f)).length;
    }
    return c;
  }, [main, groups]);
  // With the log drawer open, selecting another row switches which project it shows.
  const onSelect = useCallback((id: string) => {
    const s = useStore.getState();
    const p = s.projects[id];
    const switchLogs = s.logProjectId && s.logProjectId !== id && p?.runnable;
    useStore.setState(switchLogs ? { selectedId: id, logProjectId: id, logFocus: "end" } : { selectedId: id });
  }, []);

  // Keep the keyboard selection scrolled into view.
  useEffect(() => {
    if (!selectedId) return;
    document.querySelector(`[data-row-id="${CSS.escape(selectedId)}"]`)?.scrollIntoView({ block: "nearest" });
  }, [selectedId]);

  const setFilter = (f: Filter) => useStore.setState({ filter: f });
  const groupFilter = filter.startsWith("group:") ? filter.slice(6) : null;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {/* filter chips */}
      {loaded && main.length === 0 ? (
        <div className="min-h-0 flex-1 overflow-auto">
          <EmptyProjects />
        </div>
      ) : (
        <>
      <div className="flex h-10 shrink-0 items-center gap-1 overflow-x-auto border-b border-line px-3 whitespace-nowrap" role="toolbar" aria-label="Filters">
        {BASE_FILTERS.map((f) => (
          <Chip key={f.key} active={filter === f.key} onClick={() => setFilter(f.key)} count={counts[f.key] ?? 0} tone={f.key === "problems" && (counts[f.key] ?? 0) > 0 ? "bad" : undefined}>
            {f.label}
          </Chip>
        ))}
        {groups.length > 0 && <span className="mx-1.5 h-4 w-px bg-line" />}
        {groups.map((g) => (
          <Chip key={g} active={filter === `group:${g}`} onClick={() => setFilter(`group:${g}`)} count={counts[`group:${g}`] ?? 0}>
            #{g}
          </Chip>
        ))}
        <div className="ml-auto flex items-center gap-1.5">
          {filter === "idle" && (counts.idle ?? 0) > 0 && (
            <Button size="sm" onClick={() => void stopIdle()}>
              Stop all idle
            </Button>
          )}
          {groupFilter && (
            <Popover
              align="right"
              width={180}
              trigger={({ toggle }) => (
                <Button size="sm" onClick={toggle}>
                  #{groupFilter} actions
                </Button>
              )}
            >
              {(close) => (
                <>
                  {(["start", "stop", "restart"] as const).map((a) => (
                    <MenuItem
                      key={a}
                      onClick={() => {
                        close();
                        void groupAction(groupFilter, a);
                      }}
                    >
                      {a[0]!.toUpperCase() + a.slice(1)} all in #{groupFilter}
                    </MenuItem>
                  ))}
                </>
              )}
            </Popover>
          )}
        </div>
      </div>

      {/* table */}
      <div className="min-h-0 flex-1 overflow-auto">
        <div role="grid" aria-label="Projects" aria-rowcount={rows.length}>
          <div role="row" className={`${GRID} sticky top-0 z-10 h-7 border-b border-line bg-bg/95 px-3 text-[11px] font-medium tracking-wide whitespace-nowrap text-faint uppercase backdrop-blur`}>
            <SortHeader sort={sort} k="name">
              Project
            </SortHeader>
            <div role="columnheader" title={proxyPort ? `Every URL goes through the proxy on :${proxyPort}; the port after it is the project's own.` : undefined}>
              URL{proxyPort && <span className="num normal-case"> (:{proxyPort})</span>} · Port
            </div>
            <SortHeader sort={sort} k="mem" right>
              RAM · 30m
            </SortHeader>
            <SortHeader sort={sort} k="cpu" right className={WIDE_ONLY}>
              CPU
            </SortHeader>
            <SortHeader sort={sort} k="uptime" right>
              Uptime
            </SortHeader>
            <SortHeader sort={sort} k="active" right className={WIDE_ONLY}>
              Active
            </SortHeader>
            <div role="columnheader">
              <span className="sr-only">Actions</span>
            </div>
          </div>
          {!loaded ? (
            <LoadingRows />
          ) : rows.length === 0 ? (
            <div className="px-6 py-14 text-center text-muted">
              <IconSearch className="mx-auto mb-2 text-faint" size={18} />
              No projects match{search ? ` “${search}”` : ""}{filter !== "all" ? ` in ${filter.replace("group:", "#")}` : ""}.{" "}
              <button className="text-accent hover:underline" onClick={() => useStore.setState({ search: "", filter: "all" })}>
                Clear filters
              </button>
            </div>
          ) : (
            rows.map((r) =>
              r.kind === "folder" ? (
                <FolderHeaderRow key={`folder:${r.name ?? ""}`} name={r.name} ids={r.ids} running={r.running} collapsed={r.collapsed} />
              ) : r.kind === "header" ? (
                <GroupHeaderRow key={r.project.id} project={r.project} childCount={r.childCount} collapsed={r.collapsed} onSelect={onSelect} />
              ) : (
                <ProjectRow
                  key={r.project.id}
                  project={r.project}
                  status={displayStatus(r.project, pending)}
                  depth={r.depth}
                  hasChildren={r.hasChildren}
                  collapsed={r.collapsed}
                  selected={selectedId === r.project.id}
                  history={history[r.project.id]}
                  now={now}
                  proxyPort={proxyPort}
                  onSelect={onSelect}
                />
              ),
            )
          )}
        </div>
        {loaded && main.length > 0 && (
          <p className="px-4 py-3 text-[11px] text-faint">
            Activity is tracked only through *.localhost URLs. Direct 127.0.0.1:&lt;port&gt; traffic isn’t counted. Press <kbd className="num">?</kbd> for
            keyboard shortcuts.
          </p>
        )}
      </div>
        </>
      )}
    </div>
  );
}

function SortHeader({ sort, k, right, className = "", children }: { sort: SortState; k: SortKey; right?: boolean; className?: string; children: ReactNode }) {
  const on = sort.key === k;
  const dir = on ? sort.dir : null;
  return (
    <div role="columnheader" aria-sort={dir === "asc" ? "ascending" : dir === "desc" ? "descending" : "none"} className={`min-w-0 ${right ? "text-right" : ""} ${className}`}>
      <button
        type="button"
        onClick={() => setSort(k)}
        title={on ? "Click to reverse" : "Sort by this column"}
        className={`inline-flex max-w-full items-center gap-1 uppercase tracking-wide hover:text-fg ${on ? "text-muted" : ""} ${right ? "flex-row-reverse" : ""}`}
      >
        <span className="truncate">{children}</span>
        <span aria-hidden className={`text-[9px] ${on ? "" : "invisible"}`}>
          {dir === "asc" ? "▲" : "▼"}
        </span>
      </button>
    </div>
  );
}

function Chip({ active, onClick, count, children, tone }: { active: boolean; onClick: () => void; count: number; children: ReactNode; tone?: "bad" }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`inline-flex h-6 items-center gap-1.5 rounded-md px-2 text-[12px] font-medium transition-colors ${
        active ? "bg-selected text-fg" : "text-muted hover:bg-hover hover:text-fg"
      }`}
    >
      {children}
      <span className={`num text-[11px] ${tone === "bad" ? "text-bad" : "text-faint"}`}>{count}</span>
    </button>
  );
}

function LoadingRows() {
  return (
    <div>
      {Array.from({ length: 8 }, (_, i) => (
        <div key={i} className={`${GRID} h-[34px] border-b border-line px-3`}>
          <div className="flex items-center gap-2">
            <span className="h-2 w-2 rounded-full bg-line" />
            <span className="h-2.5 rounded bg-surface-2" style={{ width: 80 + ((i * 37) % 90) }} />
          </div>
          <span className="h-2.5 w-28 rounded bg-surface-2" />
          <span className="ml-auto h-2.5 w-20 rounded bg-surface-2" />
          <span className={`ml-auto h-2.5 w-8 rounded bg-surface-2 ${WIDE_ONLY}`} />
          <span />
          <span className={WIDE_ONLY} />
          <span />
        </div>
      ))}
      <div className="flex items-center justify-center gap-2 py-4 text-[12px] text-faint">
        <Spinner /> Loading projects…
      </div>
    </div>
  );
}

function EmptyProjects() {
  const inbox = useStore((s) => Object.values(s.projects).filter((p) => p.registryStatus === "discovered").length);
  if (inbox > 0) {
    return (
      <div className="mx-auto max-w-[460px] px-6 py-20 text-center">
        <div className="mb-1 text-[17px] font-semibold tracking-tight">
          {inbox} project{inbox === 1 ? "" : "s"} found
        </div>
        <p className="mb-5 text-muted">
          Ground Control found these in your scan folders. Pick the ones you want; each gets a stable port and a *.localhost URL. Enabling doesn’t start anything.
        </p>
        <div className="flex justify-center gap-2">
          <Button variant="primary" data-autofocus onClick={() => useStore.setState({ view: "inbox" })}>
            Review {inbox} project{inbox === 1 ? "" : "s"}
          </Button>
          <Button onClick={() => void rescan()}>
            <IconRefresh size={13} /> Rescan
          </Button>
        </div>
      </div>
    );
  }
  return (
    <div className="mx-auto max-w-[460px] px-6 py-16 text-center">
      <div className="mb-1 text-[15px] font-semibold">No projects yet</div>
      <p className="mb-4 text-muted">
        Ground Control looks for apps (a <code className="num">package.json</code> with a dev script, or a Python app) in your scan folders and lists them here once enabled.
      </p>
      <ScanFolders className="mb-4" />
      <div className="flex justify-center gap-2">
        <Button variant="primary" onClick={() => void rescan()}>
          <IconRefresh size={13} /> Rescan
        </Button>
      </div>
    </div>
  );
}
