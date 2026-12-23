import { memo, type ReactNode } from "react";
import type { MetricPoint, ProjectView, RunStatus } from "@groundcontrol/shared";
import { deleteFolder, dropMoves, dropOnFolder, folderOfRow, openLogs, pinToActualPort, renameFolder, startMany, stopMany } from "../actions";
import { projectDragProps, useProjectDrop } from "../lib/dnd";
import { folderKey } from "../lib/rows";
import { fmtAgo, fmtBytes, fmtCpu, fmtDuration, splitUrl, tildify } from "../lib/format";
import { toggleCollapsed, useStore } from "../store";
import { FrameworkMark } from "./FrameworkMark";
import { IconChevron, IconFolder, IconMore, IconNote, IconPin, IconPlay, IconStop } from "./Icons";
import { Button, IconButton, MenuItem, Popover } from "./ui";
import { GRID, WIDE_ONLY } from "./row/grid";
import { RowActions } from "./row/RowActions";
import { RowChips } from "./row/RowChips";
import { Sparkline } from "./Sparkline";
import { STATUS_LABEL, StatusDot, statusTitle } from "./StatusDot";

export { GRID, WIDE_ONLY };

interface Props {
  project: ProjectView;
  status: RunStatus;
  depth: number;
  hasChildren: boolean;
  collapsed: boolean;
  selected: boolean;
  history: MetricPoint[] | undefined;
  now: number;
  /** The shared proxy port (e.g. "8443"), left out of each URL since the column header shows it. */
  proxyPort: string | null;
  onSelect: (id: string) => void;
}

export const ProjectRow = memo(function ProjectRow({ project: p, status, depth, hasChildren, collapsed, selected, history, now, proxyPort, onSelect }: Props) {
  const missing = p.registryStatus === "missing";
  const live = status === "running" || status === "unhealthy";
  const idleFor = p.lastActiveAt ? now - p.lastActiveAt : p.startedAt ? now - p.startedAt : 0;
  const drop = useRowDrop(p.id);
  const beingDragged = useStore((s) => s.dragging === p.id);

  return (
    <div
      role="row"
      aria-selected={selected}
      aria-label={`${p.name}, ${STATUS_LABEL[status]}`}
      data-row-id={p.id}
      onMouseDown={() => onSelect(p.id)}
      onDoubleClick={() => !missing && openLogs(p.id)}
      {...(depth === 0 ? projectDragProps(p.id) : {})}
      {...drop.props}
      className={`${GRID} group relative h-[34px] border-b border-line px-3 ${drop.over ? "bg-accent-soft" : selected ? "bg-selected" : "hover:bg-hover"} ${missing || beingDragged ? "opacity-55" : ""}`}
    >
      {selected && <span className="absolute inset-y-0 left-0 w-[2px] bg-accent" />}
      {/* name */}
      <div role="gridcell" className="flex min-w-0 items-center gap-2" style={{ paddingLeft: depth * 18 }}>
        {hasChildren ? (
          <button
            className="-ml-1 flex h-4 w-4 shrink-0 items-center justify-center text-faint hover:text-fg"
            onClick={() => toggleCollapsed(p.id)}
            aria-label={collapsed ? `Expand ${p.name}` : `Collapse ${p.name}`}
            aria-expanded={!collapsed}
          >
            <IconChevron size={11} className={`transition-transform ${collapsed ? "" : "rotate-90"}`} />
          </button>
        ) : depth > 0 ? (
          <span className="-ml-1 w-4 shrink-0 text-center text-faint" aria-hidden>
            └
          </span>
        ) : null}
        <StatusDot status={status} dim={missing} title={statusTitle(status, p)} />
        <span
          className={`max-w-[16rem] min-w-[4.5rem] shrink-0 truncate font-medium ${missing ? "line-through decoration-faint" : ""}`}
          title={`${p.name}\n${tildify(p.path)}${p.packageName && p.packageName !== p.name ? `\npackage: ${p.packageName}` : ""}`}
        >
          {p.name}
        </span>
        {p.pinned && <IconPin size={11} className="shrink-0 text-faint" aria-label="Pinned" />}
        <FrameworkMark framework={p.framework} />
        {p.notes && (
          <span className="shrink-0 cursor-help text-faint" title={p.notes} aria-label={`Notes: ${p.notes}`}>
            <IconNote size={12} />
          </span>
        )}
        {p.groups.map((g) => (
          <span key={g} className="hidden shrink-0 text-[11px] text-faint min-[1400px]:inline">
            #{g}
          </span>
        ))}
        <RowChips p={p} status={status} idleFor={idleFor} missing={missing} />
      </div>

      {/* url + port */}
      <div role="gridcell" className="flex min-w-0 items-center gap-1.5">
        {p.url && !missing ? (
          <UrlLink url={p.url} live={live} proxyPort={proxyPort} />
        ) : (
          <span className="text-[12px] text-faint">—</span>
        )}
        <PortCell p={p} />
      </div>

      {/* ram */}
      <div role="gridcell" className="flex items-center justify-end gap-2">
        {live && <Sparkline points={history} warn={p.memWarning} />}
        <span className={`num w-[52px] shrink-0 text-right ${p.memWarning ? "text-warn" : live ? "text-fg" : "text-faint"}`}>{live ? fmtBytes(p.mem) : "—"}</span>
      </div>
      {/* cpu */}
      <div role="gridcell" className={`num text-right ${WIDE_ONLY} ${live ? "text-muted" : "text-faint"}`}>
        {live ? fmtCpu(p.cpu) : "—"}
      </div>
      {/* uptime */}
      <div role="gridcell" className={`num text-right ${live ? "text-muted" : "text-faint"}`}>
        {live && p.startedAt ? fmtDuration(now - p.startedAt) : "—"}
      </div>
      {/* last active */}
      <div role="gridcell" className={`truncate text-right text-[12px] text-muted ${WIDE_ONLY}`}>
        {p.tabConnected && live ? <span className="text-ok">tab open</span> : p.lastActiveAt ? <span className="text-faint">{fmtAgo(p.lastActiveAt, now)}</span> : <span className="text-faint">—</span>}
      </div>

      {/* actions */}
      <div role="gridcell">
        <RowActions p={p} status={status} selected={selected} />
      </div>
    </div>
  );
});

/** Hostname with its end kept visible: the name part truncates, ".localhost" never does. */
function UrlLink({ url, live, proxyPort }: { url: string; live: boolean; proxyPort: string | null }) {
  const { name, suffix } = splitUrl(url, proxyPort);
  return (
    <a
      href={url}
      target="_blank"
      rel="noreferrer"
      title={url}
      // Dragging the row (to a folder) beats dragging the link's URL.
      draggable={false}
      className={`flex min-w-0 text-[12px] hover:underline ${live ? "text-fg" : "text-muted"}`}
      onClick={(e) => e.stopPropagation()}
    >
      {/* When space runs out the ".localhost" suffix gives way first, then the name. */}
      <span className="max-w-[calc(100%-2.25rem)] shrink-0 truncate">{name}</span>
      <span className="min-w-0 truncate text-faint">{suffix}</span>
    </a>
  );
}

function PortCell({ p }: { p: ProjectView }) {
  const port = p.primaryPort ?? p.assignedPort;
  if (port == null) return null;
  const extra = p.ports.filter((x) => x !== port);
  const why = p.portFlag
    ? "This server ignores --port and PORT."
    : "The port flag is off, so it chose its own port (turn it on in settings to keep the assigned one).";
  return (
    <span className="flex shrink-0 items-center gap-1">
      <span className="num text-faint" title={extra.length ? `Also listening on ${extra.join(", ")}` : undefined}>
        :{port}
      </span>
      {p.portDrift && p.primaryPort != null && (
        <button
          className="inline-flex h-[18px] shrink-0 items-center rounded bg-yellow-bg px-1.5 text-[11px] leading-none font-medium whitespace-nowrap text-yellow-fg hover:opacity-80"
          title={`Assigned :${p.assignedPort}, but the server listens on :${p.primaryPort}. ${why} The proxy follows the real port.\n\nClick to pin :${p.primaryPort} as its port from now on.`}
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            void pinToActualPort(p);
          }}
        >
          Pin to :{p.primaryPort}
        </button>
      )}
    </span>
  );
}

export function GroupHeaderRow({ project: p, childCount, collapsed, onSelect }: { project: ProjectView; childCount: number; collapsed: boolean; onSelect: (id: string) => void }) {
  return (
    <GroupHeaderShell p={p} onSelect={onSelect}>
      <button
        className="-ml-1 flex h-4 w-4 shrink-0 items-center justify-center text-faint hover:text-fg"
        onClick={() => toggleCollapsed(p.id)}
        aria-label={collapsed ? `Expand ${p.name}` : `Collapse ${p.name}`}
        aria-expanded={!collapsed}
      >
        <IconChevron size={11} className={`transition-transform ${collapsed ? "" : "rotate-90"}`} />
      </button>
      <span role="gridcell" className="shrink-0 font-semibold text-muted">
        {p.name}
      </span>
      <span className="shrink-0 text-faint">
        monorepo · {childCount} app{childCount === 1 ? "" : "s"}
      </span>
      <span className="min-w-0 truncate text-faint">{tildify(p.path)}</span>
    </GroupHeaderShell>
  );
}

function GroupHeaderShell({ p, onSelect, children }: { p: ProjectView; onSelect: (id: string) => void; children: ReactNode }) {
  const drop = useRowDrop(p.id);
  return (
    <div
      role="row"
      aria-label={`${p.name} monorepo`}
      data-row-id={p.id}
      {...projectDragProps(p.id)}
      {...drop.props}
      className={`flex h-[30px] items-center gap-2 overflow-hidden border-b border-line px-3 text-[12px] whitespace-nowrap ${drop.over ? "bg-accent-soft" : "bg-sunken"}`}
      onMouseDown={() => onSelect(p.id)}
    >
      {children}
    </div>
  );
}

/** Dropping a project on any row moves it into that row's folder. */
function useRowDrop(rowId: string) {
  return useProjectDrop(
    (id) => void dropOnFolder(id, folderOfRow(rowId)),
    (id) => dropMoves(id, folderOfRow(rowId)),
  );
}

/** A folder section on the home page: collapse, counts, and start/stop everything in it. */
export function FolderHeaderRow({ name, ids, running, collapsed }: { name: string | null; ids: string[]; running: number; collapsed: boolean }) {
  const key = folderKey(name);
  const label = name ?? "Other projects";
  const stopped = ids.length - running;
  const drop = useProjectDrop(
    (id) => void dropOnFolder(id, name),
    (id) => dropMoves(id, name),
  );
  return (
    <div
      role="row"
      aria-label={`${label} folder`}
      {...drop.props}
      className={`group flex h-[34px] items-center gap-2 overflow-hidden border-b px-3 text-[12px] whitespace-nowrap transition-colors ${
        drop.over ? "border-accent bg-accent-soft" : "border-line bg-sunken"
      }`}
    >
      <button
        className="-ml-1 flex min-w-0 items-center gap-2 text-left hover:text-fg"
        onClick={() => toggleCollapsed(key)}
        aria-label={collapsed ? `Expand ${label}` : `Collapse ${label}`}
        aria-expanded={!collapsed}
      >
        <IconChevron size={11} className={`shrink-0 text-faint transition-transform ${collapsed ? "" : "rotate-90"}`} />
        <IconFolder size={13} className="shrink-0 text-muted" />
        <span role="gridcell" className="truncate font-semibold text-fg">
          {label}
        </span>
      </button>
      <span className="shrink-0 text-faint">
        {ids.length} project{ids.length === 1 ? "" : "s"}
        {running > 0 && <span className="text-ok"> · {running} running</span>}
      </span>
      {drop.over && <span className="shrink-0 text-accent">{name ? `Move to ${name}` : "Take out of its folder"}</span>}
      <div className="ml-auto flex shrink-0 items-center gap-1 opacity-0 transition-opacity group-focus-within:opacity-100 group-hover:opacity-100">
        {stopped > 0 && (
          <Button size="sm" variant="ghost" onClick={() => void startMany(ids)} title={`Start everything in ${label}`}>
            <IconPlay size={11} /> Start all
          </Button>
        )}
        {running > 0 && (
          <Button size="sm" variant="ghost" onClick={() => void stopMany(ids)} title={`Stop everything in ${label}`}>
            <IconStop size={11} /> Stop all
          </Button>
        )}
        {name && (
          <Popover
            align="right"
            width={170}
            menu
            label={`${name} folder actions`}
            trigger={({ open, toggle }) => (
              <IconButton label={`${name} folder actions`} aria-haspopup="menu" aria-expanded={open} active={open} onClick={toggle}>
                <IconMore size={13} />
              </IconButton>
            )}
          >
            {(close) => (
              <>
                <MenuItem
                  onClick={() => {
                    close();
                    void renameFolder(name);
                  }}
                >
                  Rename folder…
                </MenuItem>
                <MenuItem
                  danger
                  onClick={() => {
                    close();
                    void deleteFolder(name);
                  }}
                >
                  Delete folder
                </MenuItem>
              </>
            )}
          </Popover>
        )}
      </div>
    </div>
  );
}
