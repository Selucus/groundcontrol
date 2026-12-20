import { useEffect, useMemo, useState } from "react";
import type { EventRecord } from "@groundcontrol/shared";
import { collapseRestarts, describeEvent, eventDetail, isInternalType, typeLabel } from "../lib/events";
import { api, errorMessage } from "../lib/api";
import { fmtDateTime } from "../lib/format";
import { useStore } from "../store";
import { openLogs } from "../actions";
import { IconChevron, IconClock, IconLogs, IconX } from "../components/Icons";
import { Badge, Button, Spinner, type Tone } from "../components/ui";
import { PageHeader } from "./PageHeader";

function tone(type: string): Tone {
  if (/crash|fail|error|kill|conflict|missing/.test(type)) return "red";
  if (/idle|warn|drift|mem/.test(type)) return "yellow";
  if (/start|ready|enable|restart|install_done|wake|trusted/.test(type)) return "blue";
  return "neutral";
}

const PAGE = 100;
const SELECT = "h-7 max-w-[180px] rounded-md border border-line bg-bg px-2 text-[13px]";

export function EventsView() {
  const live = useStore((s) => s.events);
  const projects = useStore((s) => s.projects);
  const [type, setType] = useState("all");
  const [project, setProject] = useState("all");
  const [shown, setShown] = useState(PAGE);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  // Older events fetched on demand ("Load more", or a project the live list has few of).
  const [older, setOlder] = useState<EventRecord[]>([]);
  const [exhausted, setExhausted] = useState<Record<string, boolean>>({});
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const all = useMemo(() => {
    const byId = new Map<number, EventRecord>();
    for (const e of older) byId.set(e.id, e);
    for (const e of live) byId.set(e.id, e);
    return [...byId.values()];
  }, [live, older]);
  const collapsed = useMemo(() => collapseRestarts(all), [all]);
  const types = useMemo(() => [...new Set(collapsed.map((e) => e.type))].filter((t) => !isInternalType(t)), [collapsed]);
  const typeOptions = useMemo(() => {
    // Several raw types share a label (stop/stopped); one option per label.
    const m = new Map<string, string[]>();
    for (const t of types) m.set(typeLabel(t), [...(m.get(typeLabel(t)) ?? []), t]);
    return [...m.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  }, [types]);
  const projectOptions = useMemo(() => {
    const ids = new Set(collapsed.map((e) => e.projectId).filter((x): x is string => !!x));
    if (project !== "all") ids.add(project);
    return [...ids].map((id) => ({ id, name: projects[id]?.name ?? id })).sort((a, b) => a.name.localeCompare(b.name));
  }, [collapsed, projects, project]);

  const filtered = collapsed.filter((e) => (type === "all" || typeLabel(e.type) === type) && (project === "all" || e.projectId === project));
  const rows = filtered.slice(0, shown);
  const key = project === "all" ? "*" : project;
  const canFetch = !exhausted[key];

  const fetchMore = async (limit: number) => {
    setLoading(true);
    try {
      const { events } = await api.events({ limit, ...(project !== "all" ? { projectId: project } : {}) });
      setOlder((o) => [...o, ...events]);
      if (events.length < limit) setExhausted((x) => ({ ...x, [key]: true }));
      setError(null);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setLoading(false);
    }
  };

  // Filtering to one project: pull its history, since the live list only keeps the latest few hundred.
  useEffect(() => {
    setShown(PAGE);
    if (project !== "all" && !exhausted[project]) void fetchMore(300);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project]);

  const loadMore = () => {
    if (filtered.length > shown) setShown((n) => n + PAGE);
    else if (canFetch) {
      const have = project === "all" ? all.length : all.filter((e) => e.projectId === project).length;
      void fetchMore(have + 300).then(() => setShown((n) => n + PAGE));
    }
  };
  const more = filtered.length > shown || canFetch;

  return (
    <div className="min-h-0 flex-1 overflow-auto">
      <PageHeader
        title="Events"
        subtitle="Starts, stops, crashes and config changes, with who triggered them. Updates live."
        actions={
          <>
            {project !== "all" && (
              <Button size="sm" variant="ghost" onClick={() => setProject("all")} title="Show every project">
                <IconX size={11} /> {projects[project]?.name ?? project}
              </Button>
            )}
            <select value={project} onChange={(e) => setProject(e.target.value)} aria-label="Project" className={SELECT}>
              <option value="all">All projects</option>
              {projectOptions.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
            <select value={type} onChange={(e) => setType(e.target.value)} aria-label="Event type" className={SELECT}>
              <option value="all">All types</option>
              {typeOptions.map(([label]) => (
                <option key={label} value={label}>
                  {label}
                </option>
              ))}
            </select>
          </>
        }
      />
      {error && <div className="mx-4 mb-3 rounded-md bg-red-bg px-3 py-2 text-[12px] text-red-fg">{error}</div>}
      {rows.length === 0 ? (
        <div className="px-6 py-16 text-center text-muted">
          {loading ? <Spinner size={16} /> : <IconClock size={20} className="mx-auto mb-2 text-faint" />}
          {!loading && (type !== "all" || project !== "all" ? "No events match these filters." : "No events yet.")}
        </div>
      ) : (
        <div className="mx-4 mb-3 overflow-hidden rounded-lg border border-line bg-surface">
          {rows.map((e) => {
            const p = e.projectId ? projects[e.projectId] : undefined;
            const detail = eventDetail(e);
            const open = !!expanded[e.key];
            const text = describeEvent(e);
            return (
              <div key={e.key} className="group border-b border-line last:border-b-0">
                <div className="grid h-8 grid-cols-[136px_150px_128px_52px_minmax(0,1fr)_24px] items-center gap-3 px-3 text-[12px] hover:bg-hover">
                  <span className="num truncate whitespace-nowrap text-faint">{fmtDateTime(e.ts)}</span>
                  <span className="truncate">
                    {e.projectId ? (
                      <button className="hover:underline" onClick={() => setProject(e.projectId!)} title={`Show only ${p?.name ?? e.projectId}`}>
                        {p?.name ?? e.projectId}
                      </button>
                    ) : (
                      <span className="text-faint">groundcontrol</span>
                    )}
                  </span>
                  <span>
                    <Badge tone={tone(e.type)} title={e.type}>
                      {typeLabel(e.type)}
                    </Badge>
                  </span>
                  <span className="text-faint">{e.source}</span>
                  {detail ? (
                    <button
                      className="flex min-w-0 items-center gap-1 text-left text-muted hover:text-fg"
                      onClick={() => setExpanded((x) => ({ ...x, [e.key]: !open }))}
                      aria-expanded={open}
                    >
                      <IconChevron size={10} className={`shrink-0 text-faint transition-transform ${open ? "rotate-90" : ""}`} />
                      <span className="truncate">{text}</span>
                    </button>
                  ) : (
                    <span className="truncate text-muted" title={text}>
                      {text}
                    </span>
                  )}
                  <span className="flex justify-end">
                    {p && (
                      <button
                        className="flex h-5 w-5 items-center justify-center rounded text-faint opacity-0 group-hover:opacity-100 hover:bg-selected hover:text-fg focus:opacity-100"
                        onClick={() => openLogs(p.id)}
                        title={`Logs for ${p.name}`}
                        aria-label={`Logs for ${p.name}`}
                      >
                        <IconLogs size={12} />
                      </button>
                    )}
                  </span>
                </div>
                {open && detail && <div className="px-3 pb-2 pl-[calc(136px+150px+128px+52px+4*12px+12px)] text-[12px] whitespace-pre-wrap text-muted max-[900px]:pl-6">{detail}</div>}
              </div>
            );
          })}
        </div>
      )}
      {rows.length > 0 && (
        <div className="mx-4 mb-6 flex items-center gap-3 text-[12px] text-faint">
          <span>
            Showing {rows.length}
            {!canFetch || filtered.length > shown ? ` of ${filtered.length}` : ""}
          </span>
          {more && (
            <Button size="sm" disabled={loading} onClick={loadMore}>
              {loading && <Spinner />} Load more
            </Button>
          )}
        </div>
      )}
    </div>
  );
}
