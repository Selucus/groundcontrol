import { useCallback, useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SearchAddon } from "@xterm/addon-search";
import type { LogLine } from "@groundcontrol/shared";
import { subscribeLogs } from "../connection";
import { api, errorMessage } from "../lib/api";
import { stripAnsi } from "../lib/ansi";
import { hostOf } from "../lib/format";
import { displayStatus, toast, useStore } from "../store";
import { useResolvedTheme } from "../theme";
import { isActive, restartProject, startProject, stopProject } from "../actions";
import { IconClock, IconCopy, IconPause, IconPlay, IconRestart, IconSearch, IconStop, IconTrash, IconX } from "./Icons";
import { LogSearch } from "./logs/LogSearch";
import { DARK, LIGHT } from "./logs/themes";
import { formatEntry, isVisible, type Entry, type StreamFilter, type ViewOpts } from "./logs/view";
import { STATUS_LABEL, StatusDot, statusTitle } from "./StatusDot";
import { Button, IconButton, Kbd, Spinner } from "./ui";

const MAX_BUFFER = 5000;
const SEED_LINES = 2000;

const DECORATIONS = {
  matchBackground: "#facc1566",
  activeMatchBackground: "#f97316",
  matchOverviewRuler: "#facc15",
  activeMatchColorOverviewRuler: "#f97316",
};

/**
 * Live logs for one project. The terminal is a projection of a client-side buffer, so
 * stream / "only matching" / timestamp toggles re-render instantly and keep streaming.
 * Switching projects (j/k, row click) reuses the same terminal.
 */
export function LogDrawer({ projectId }: { projectId: string }) {
  const project = useStore((s) => s.projects[projectId]);
  const status = useStore((s) => (s.projects[projectId] ? displayStatus(s.projects[projectId], s.pending) : "stopped"));
  const theme = useResolvedTheme();
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const searchRef = useRef<SearchAddon | null>(null);
  const bufferRef = useRef<Entry[]>([]);
  const queuedRef = useRef<Entry[]>([]);
  const seededRef = useRef(false);
  const [paused, setPaused] = useState(false);
  const pausedRef = useRef(false);
  const [queued, setQueued] = useState(0);
  const [stream, setStream] = useState<StreamFilter>("both");
  const [timestamps, setTimestamps] = useState(false);
  const [onlyMatching, setOnlyMatching] = useState(false);
  const [loading, setLoading] = useState(true);
  const [query, setQuery] = useState("");
  const [searchOpen, setSearchOpen] = useState(false);
  const [results, setResults] = useState<{ index: number; count: number } | null>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);

  const filter = onlyMatching && searchOpen ? query.trim() : "";
  const optsRef = useRef<ViewOpts>({ stream, filter, timestamps });
  optsRef.current = { stream, filter, timestamps };
  const queryRef = useRef(query);
  queryRef.current = searchOpen ? query : "";

  // Create the terminal once per drawer.
  useEffect(() => {
    const term = new Terminal({
      convertEol: true,
      disableStdin: true,
      cursorBlink: false,
      cursorStyle: "bar",
      cursorInactiveStyle: "none",
      fontFamily: '"JetBrains Mono", "SF Mono", ui-monospace, Menlo, monospace',
      fontSize: 12,
      lineHeight: 1.25,
      scrollback: 10000,
      allowProposedApi: true,
      theme: theme === "dark" ? DARK : LIGHT,
    });
    const fit = new FitAddon();
    const search = new SearchAddon();
    term.loadAddon(fit);
    term.loadAddon(search);
    term.open(hostRef.current!);
    termRef.current = term;
    searchRef.current = search;
    const sub = search.onDidChangeResults((r) => setResults({ index: r.resultIndex, count: r.resultCount }));
    requestAnimationFrame(() => fit.fit());
    const ro = new ResizeObserver(() => {
      try {
        fit.fit();
      } catch {
        /* not visible */
      }
    });
    ro.observe(hostRef.current!);
    return () => {
      ro.disconnect();
      sub.dispose();
      term.dispose();
      termRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (termRef.current) termRef.current.options.theme = theme === "dark" ? DARK : LIGHT;
  }, [theme]);

  const highlight = useCallback((backwards = false, incremental = true) => {
    const s = searchRef.current;
    const q = queryRef.current;
    if (!s) return;
    if (!q) {
      s.clearDecorations();
      setResults(null);
      return;
    }
    const opts = { incremental: incremental && !backwards, decorations: DECORATIONS };
    if (backwards) s.findPrevious(q, opts);
    else s.findNext(q, opts);
  }, []);

  /** Re-renders the whole terminal from the buffer. `lastError` lands on the last stderr line. */
  const redraw = useCallback(
    (focus: "end" | "lastError" = "end") => {
      const t = termRef.current;
      if (!t) return;
      t.reset();
      const o = optsRef.current;
      const lines = bufferRef.current.filter((e) => isVisible(e, o));
      if (!lines.length) {
        t.write(`\x1b[2m${o.filter ? `No lines match “${o.filter}”.` : "No logs yet."}\x1b[0m\r\n`);
        return;
      }
      let errAt = -1;
      if (focus === "lastError") for (let i = lines.length - 1; i >= 0 && errAt < 0; i--) if (lines[i]!.stream === "err") errAt = i;
      const text = (xs: Entry[]) => xs.map((e) => formatEntry(e, o)).join("\r\n") + "\r\n";
      if (errAt < 0) {
        t.write(text(lines), () => queryRef.current && highlight(false, false));
        return;
      }
      // Write up to the error, note the row, write the rest, then scroll back to it.
      t.write(errAt > 0 ? text(lines.slice(0, errAt)) : "", () => {
        const row = t.buffer.active.baseY + t.buffer.active.cursorY;
        t.write(text(lines.slice(errAt)), () => t.scrollToLine(Math.max(0, row - 4)));
      });
    },
    [highlight],
  );

  const append = useCallback((entries: Entry[]) => {
    const t = termRef.current;
    bufferRef.current.push(...entries);
    if (bufferRef.current.length > MAX_BUFFER) bufferRef.current.splice(0, bufferRef.current.length - MAX_BUFFER);
    if (!t) return;
    const o = optsRef.current;
    const visible = entries.filter((e) => isVisible(e, o));
    if (visible.length) t.write(visible.map((e) => formatEntry(e, o)).join("\r\n") + "\r\n");
  }, []);

  // Seed + stream for the current project.
  useEffect(() => {
    let cancelled = false;
    const term = termRef.current!;
    term.reset();
    bufferRef.current = [];
    queuedRef.current = [];
    seededRef.current = false;
    pausedRef.current = false;
    setPaused(false);
    setQueued(0);
    setLoading(true);
    const early: Entry[] = [];
    const toEntry = (l: LogLine): Entry => ({ ts: l.ts, stream: l.stream, line: l.line });

    const unsubscribe = subscribeLogs(projectId, (lines) => {
      const entries = lines.map(toEntry);
      if (!seededRef.current) return void early.push(...entries);
      if (pausedRef.current) {
        queuedRef.current.push(...entries);
        setQueued(queuedRef.current.length);
        return;
      }
      append(entries);
    });

    const seed = api
      .logEntries(projectId, { lines: SEED_LINES })
      .then(({ entries }) => entries as Entry[])
      .catch(() => api.logs(projectId, { lines: SEED_LINES }).then(({ lines }) => lines.map((line): Entry => ({ ts: 0, stream: "out", line }))));

    seed
      .then((entries) => {
        if (cancelled) return;
        bufferRef.current = entries.slice(-MAX_BUFFER);
        const lastTs = entries[entries.length - 1]?.ts ?? 0;
        bufferRef.current.push(...early.filter((e) => e.ts > lastTs));
        seededRef.current = true;
        redraw(useStore.getState().logFocus);
      })
      .catch((err) => {
        if (cancelled) return;
        seededRef.current = true;
        term.write(`\x1b[31mCouldn't load logs: ${errorMessage(err)}\x1b[0m\r\n`);
      })
      .finally(() => !cancelled && setLoading(false));

    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [projectId, append, redraw]);

  // View option changes re-render from the buffer (debounced while typing a filter).
  useEffect(() => {
    if (!seededRef.current) return;
    const t = setTimeout(() => redraw(), filter ? 120 : 0);
    return () => clearTimeout(t);
  }, [stream, filter, timestamps, redraw]);

  const togglePause = () => {
    const next = !pausedRef.current;
    pausedRef.current = next;
    setPaused(next);
    if (!next && queuedRef.current.length) {
      const lines = queuedRef.current.splice(0);
      setQueued(0);
      append(lines);
    }
  };

  const clearView = () => {
    termRef.current?.clear();
    termRef.current?.write("\x1b[2J\x1b[H");
  };

  const copyLast = async () => {
    const o = optsRef.current;
    const lines = bufferRef.current
      .filter((e) => isVisible(e, o))
      .slice(-100)
      .map((e) => stripAnsi(e.line));
    try {
      await navigator.clipboard.writeText(lines.join("\n"));
      toast("ok", `Copied last ${lines.length} lines`, "ANSI colours stripped");
    } catch {
      toast("error", "Clipboard unavailable");
    }
  };

  const openSearch = () => {
    setSearchOpen(true);
    requestAnimationFrame(() => searchInputRef.current?.select());
  };
  const closeSearch = () => {
    setSearchOpen(false);
    setQuery("");
    setResults(null);
    searchRef.current?.clearDecorations();
  };

  // Re-highlight as the query changes (after a filter redraw, the redraw does it).
  useEffect(() => {
    if (!searchOpen) return;
    if (!onlyMatching) highlight();
  }, [query, searchOpen, onlyMatching, highlight]);

  // ⌘F / Ctrl+F opens search inside the drawer.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "f") {
        e.preventDefault();
        openSearch();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  if (!project) return null;
  const active = isActive({ ...project, status });
  const transitional = status === "starting" || status === "restarting";
  const statusText = transitional && (project.httpStatus ?? 0) >= 300 ? `${status === "restarting" ? "Restarting" : "Starting"} · HTTP ${project.httpStatus}` : STATUS_LABEL[status];

  return (
    <aside aria-label={`Logs for ${project.name}`} className="slide-in fixed top-12 right-0 bottom-0 z-30 flex w-[min(760px,92vw)] flex-col border-l border-line bg-surface shadow-pop">
      <div className="flex h-11 shrink-0 items-center gap-2 border-b border-line px-3 whitespace-nowrap">
        <StatusDot status={status} title={statusTitle(status, project)} />
        <span className="shrink-0 font-semibold">{project.name}</span>
        <span className={`shrink-0 text-[12px] ${transitional && (project.httpStatus ?? 0) >= 300 ? "text-warn" : "text-faint"}`}>{statusText}</span>
        {project.problem && !transitional && <span className="shrink-0 rounded bg-red-bg px-1.5 text-[11px] leading-[18px] font-medium text-red-fg">{project.problem}</span>}
        {project.url && (
          <a href={project.url} target="_blank" rel="noreferrer" className="min-w-0 truncate text-[12px] text-muted hover:underline">
            {hostOf(project.url)}
          </a>
        )}
        <div className="ml-auto flex shrink-0 items-center gap-1">
          <span className="mr-1 hidden items-center gap-1 text-[11px] text-faint min-[1200px]:flex" title="Switch project with j / k">
            <Kbd>j</Kbd>
            <Kbd>k</Kbd>
          </span>
          {active ? (
            <>
              <IconButton label="Restart" onClick={() => void restartProject(projectId)}>
                <IconRestart size={13} />
              </IconButton>
              <IconButton label="Stop" onClick={() => void stopProject(projectId)}>
                <IconStop size={12} />
              </IconButton>
            </>
          ) : (
            <IconButton label="Start" onClick={() => void startProject(projectId)} className="text-ok">
              <IconPlay size={13} />
            </IconButton>
          )}
          <span className="mx-1 h-4 w-px bg-line" />
          <IconButton label="Close (Esc)" onClick={() => useStore.setState({ logProjectId: null })}>
            <IconX size={14} />
          </IconButton>
        </div>
      </div>

      <div className="flex h-10 shrink-0 items-center gap-1.5 border-b border-line px-3 whitespace-nowrap">
        <Button size="sm" variant={paused ? "primary" : "default"} onClick={togglePause} title="Pause the live stream">
          {paused ? <IconPlay size={11} /> : <IconPause size={11} />}
          {paused ? `Resume${queued ? ` (${queued})` : ""}` : "Pause"}
        </Button>
        <Button size="sm" onClick={clearView} title="Clear the view (logs on disk are kept)">
          <IconTrash size={11} /> Clear
        </Button>
        <div className="ml-1 inline-flex h-6 rounded-md border border-line p-0.5" role="radiogroup" aria-label="Stream">
          {(["both", "out", "err"] as const).map((s) => (
            <button
              key={s}
              role="radio"
              aria-checked={stream === s}
              onClick={() => setStream(s)}
              className={`rounded px-2 text-[11px] font-medium ${stream === s ? "bg-selected text-fg" : "text-muted hover:text-fg"}`}
            >
              {s === "both" ? "All" : s === "out" ? "stdout" : "stderr"}
            </button>
          ))}
        </div>
        <Button size="sm" variant={timestamps ? "primary" : "default"} aria-pressed={timestamps} onClick={() => setTimestamps((v) => !v)} title="Show when each line arrived">
          <IconClock size={11} /> Time
        </Button>
        {loading && (
          <span className="ml-1">
            <Spinner />
          </span>
        )}
        <div className="ml-auto flex items-center gap-1.5">
          {!searchOpen && (
            <Button size="sm" onClick={openSearch} title="Search (⌘F)">
              <IconSearch size={11} /> Find
            </Button>
          )}
          <Button size="sm" onClick={() => void copyLast()} title="Copy the last 100 visible lines without colour codes">
            <IconCopy size={11} /> Copy last 100
          </Button>
        </div>
      </div>

      {searchOpen && (
        <LogSearch
          ref={searchInputRef}
          query={query}
          onQuery={setQuery}
          onNext={(back) => highlight(back, false)}
          onClose={closeSearch}
          results={results}
          onlyMatching={onlyMatching}
          onOnlyMatching={setOnlyMatching}
        />
      )}

      <div className="relative min-h-0 flex-1" style={{ background: theme === "dark" ? DARK.background : LIGHT.background }}>
        <div ref={hostRef} className="absolute inset-0" />
      </div>
    </aside>
  );
}
