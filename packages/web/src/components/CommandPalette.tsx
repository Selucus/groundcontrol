import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { ProjectView } from "@groundcontrol/shared";
import {
  activateProfile,
  checkProject,
  copyUrl,
  deactivateProfile,
  groupAction,
  installDeps,
  isActive,
  openInEditor,
  openLogs,
  openNewFolder,
  openSettings,
  openTerminal,
  openUrl,
  rescan,
  restartAllRunning,
  restartProject,
  restorable,
  startProject,
  stopIdle,
  stopProject,
} from "../actions";
import { fuzzyScore } from "../lib/fuzzy";
import { groupsOf, inMainList } from "../lib/rows";
import { displayStatus, setTheme, useStore, type View } from "../store";
import { useResolvedTheme } from "../theme";
import {
  IconCheck,
  IconChevron,
  IconCode,
  IconCopy,
  IconDownload,
  IconExternal,
  IconFolderPlus,
  IconKeyboard,
  IconLayers,
  IconLogs,
  IconPlay,
  IconRefresh,
  IconRestart,
  IconSettings,
  IconStop,
  IconSun,
  IconTerminal,
} from "./Icons";
import { StatusDot, statusTitle } from "./StatusDot";
import { Kbd } from "./ui";

interface Command {
  id: string;
  title: string;
  /** Extra text that matches but isn't shown prominently. */
  keywords?: string;
  section: string;
  icon?: ReactNode;
  hint?: string;
  /**
   * Ranking tier when several commands match equally well: navigation (open, logs, go to)
   * first, then start/stop, then everything else. Bulk actions that stop or restart many
   * projects are never highlighted by default.
   */
  tier?: "nav" | "toggle" | "other" | "bulk";
  /** Project name, so an exact name match keeps that project's commands above look-alikes. */
  project?: string;
  run: () => void;
}

const TIER_BONUS: Record<NonNullable<Command["tier"]>, number> = { nav: 3, toggle: 1.5, other: 0, bulk: -4 };

function projectCommands(p: ProjectView, status: ProjectView["status"]): Command[] {
  const on = isActive({ ...p, status });
  const kw = [p.id, ...p.aliases, ...p.groups].join(" ");
  const out: Command[] = [];
  // Navigation first: typing a project's name should land on "Open", not on "Stop".
  if (p.url || p.directUrl)
    out.push({ id: `open:${p.id}`, title: `Open ${p.name}`, keywords: `${kw} browser url`, section: "Projects", tier: "nav", icon: <IconExternal size={12} />, hint: p.url?.replace(/^https?:\/\//, ""), run: () => openUrl(p) });
  out.push({ id: `logs:${p.id}`, title: `Logs ${p.name}`, keywords: kw, section: "Projects", tier: "nav", icon: <IconLogs size={12} />, run: () => openLogs(p.id) });
  if (on) {
    out.push({ id: `stop:${p.id}`, title: `Stop ${p.name}`, keywords: kw, section: "Projects", tier: "toggle", icon: <IconStop size={11} />, run: () => void stopProject(p.id) });
    out.push({ id: `restart:${p.id}`, title: `Restart ${p.name}`, keywords: kw, section: "Projects", tier: "toggle", icon: <IconRestart size={12} />, run: () => void restartProject(p.id) });
  } else {
    out.push({ id: `start:${p.id}`, title: `Start ${p.name}`, keywords: kw, section: "Projects", tier: "toggle", icon: <IconPlay size={12} />, run: () => void startProject(p.id) });
  }
  out.push({ id: `term:${p.id}`, title: `Terminal in ${p.name}`, keywords: `${kw} shell cd console`, section: "Projects", icon: <IconTerminal size={12} />, run: () => void openTerminal(p) });
  out.push({ id: `editor:${p.id}`, title: `Open ${p.name} in editor`, keywords: `${kw} code cursor vscode`, section: "Projects", icon: <IconCode size={12} />, run: () => void openInEditor(p) });
  out.push({ id: `settings:${p.id}`, title: `Settings ${p.name}`, keywords: kw, section: "Projects", icon: <IconSettings size={12} />, run: () => openSettings(p.id) });
  out.push({ id: `rename:${p.id}`, title: `Rename ${p.name}…`, keywords: `${kw} id name`, section: "Projects", icon: <IconSettings size={12} />, run: () => openSettings(p.id, "name") });
  out.push({ id: `copy:${p.id}`, title: `Copy URL of ${p.name}`, keywords: `${kw} clipboard link`, section: "Projects", icon: <IconCopy size={12} />, run: () => void copyUrl(p) });
  out.push({ id: `check:${p.id}`, title: `Check ${p.name}`, keywords: `${kw} health doctor`, section: "Projects", icon: <IconCheck size={12} />, run: () => void checkProject(p) });
  out.push({
    id: `install:${p.id}`,
    title: `Install deps for ${p.name}`,
    keywords: `${kw} npm pnpm yarn node_modules`,
    section: "Projects",
    icon: <IconDownload size={12} />,
    hint: p.needsInstall ? "needed" : undefined,
    run: () => void installDeps(p),
  });
  return out.map((c) => ({ ...c, project: p.name.toLowerCase() }));
}

export function CommandPalette() {
  const open = useStore((s) => s.paletteOpen);
  if (!open) return null;
  return <Palette />;
}

function Palette() {
  const projects = useStore((s) => s.projects);
  const pending = useStore((s) => s.pending);
  const profiles = useStore((s) => s.profiles);
  const activeProfile = useStore((s) => s.activeProfile);
  const currentView = useStore((s) => s.view);
  const resolvedTheme = useResolvedTheme();
  const [query, setQuery] = useState("");
  const [index, setIndex] = useState(0);
  const listRef = useRef<HTMLDivElement>(null);

  const commands = useMemo(() => {
    const cmds: Command[] = [];
    const go = (view: View, title: string) =>
      view !== currentView &&
      cmds.push({ id: `view:${view}`, title, section: "Navigate", tier: "nav", icon: <IconChevron size={11} />, run: () => useStore.setState({ view }) });
    go("projects", "Go to Projects");
    go("inbox", "Go to Inbox (new projects)");
    go("ports", "Go to Ports");
    go("profiles", "Go to Profiles");
    go("insights", "Go to Insights");
    go("events", "Go to Events");
    cmds.push({ id: "new-folder", title: "New folder…", keywords: "folder organise organize group move", section: "Actions", icon: <IconFolderPlus size={12} />, run: () => openNewFolder() });
    cmds.push({ id: "rescan", title: "Rescan projects", keywords: "scan discover refresh", section: "Actions", icon: <IconRefresh size={12} />, run: () => void rescan() });
    cmds.push({ id: "stop-idle", title: "Stop all idle", keywords: "idle sleep", section: "Actions", tier: "bulk", icon: <IconStop size={11} />, run: () => void stopIdle() });
    cmds.push({ id: "restart-all", title: "Restart all running", keywords: "restart running reload", section: "Actions", tier: "bulk", icon: <IconRestart size={12} />, run: () => void restartAllRunning() });
    for (const pr of profiles) {
      if (pr.name !== activeProfile)
        cmds.push({
          id: `profile:${pr.name}`,
          title: `Activate ${pr.name}`,
          keywords: "profile up",
          section: "Profiles",
          icon: <IconLayers size={12} />,
          hint: `${pr.members.length} project${pr.members.length === 1 ? "" : "s"}${pr.exclusive ? " · exclusive" : ""}`,
          run: () => void activateProfile(pr.name),
        });
    }
    if (activeProfile) {
      cmds.push({ id: "profile:off", title: `Deactivate ${activeProfile}`, keywords: "profile", section: "Profiles", icon: <IconLayers size={12} />, run: () => void deactivateProfile() });
      const n = restorable().length;
      if (n)
        cmds.push({
          id: "profile:off-restore",
          title: `Deactivate ${activeProfile} and restore ${n} stopped`,
          keywords: "profile undo",
          section: "Profiles",
          icon: <IconLayers size={12} />,
          run: () => void deactivateProfile({ restore: true }),
        });
    }
    for (const g of groupsOf(projects)) {
      for (const a of ["start", "stop", "restart"] as const) {
        const verb = a === "start" ? "Start" : a === "stop" ? "Stop" : "Restart";
        const icon = a === "start" ? <IconPlay size={12} /> : a === "stop" ? <IconStop size={11} /> : <IconRestart size={12} />;
        cmds.push({ id: `group:${a}:${g}`, title: `${verb} group ${g}`, keywords: `#${g} group`, section: "Groups", tier: a === "start" ? "other" : "bulk", icon, run: () => void groupAction(g, a) });
      }
    }
    const list = Object.values(projects)
      .filter((p) => inMainList(p) && p.runnable && p.registryStatus !== "missing")
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const p of list) cmds.push(...projectCommands(p, displayStatus(p, pending)));
    cmds.push({ id: "theme", title: "Toggle theme", keywords: "dark light appearance", section: "Navigate", icon: <IconSun size={12} />, hint: `now ${resolvedTheme}`, run: () => setTheme(resolvedTheme === "dark" ? "light" : "dark") });
    cmds.push({ id: "shortcuts", title: "Keyboard shortcuts", keywords: "help keys ?", section: "Navigate", icon: <IconKeyboard size={12} />, hint: "?", run: () => useStore.setState({ shortcutsOpen: true }) });
    return cmds;
  }, [projects, pending, profiles, activeProfile, resolvedTheme, currentView]);

  const results = useMemo(() => {
    const q = query.trim();
    if (!q) {
      // Without a query: navigation, actions, profiles, then each project's start/stop.
      const order = ["Navigate", "Actions", "Profiles", "Groups", "Projects"];
      return commands
        .filter((c) => (c.section !== "Projects" && c.section !== "Groups") || /^(start|stop):/.test(c.id))
        .map((c, i) => ({ c, i }))
        .sort((a, b) => order.indexOf(a.c.section) - order.indexOf(b.c.section) || a.i - b.i)
        .map((r) => r.c)
        .slice(0, 60);
    }
    const ql = q.toLowerCase();
    const bonus = (c: Command) => TIER_BONUS[c.tier ?? "other"] + (c.project && (c.project === ql || ql.endsWith(` ${c.project}`)) ? 4 : 0);
    // "start blog" style: allow the verb to match the title prefix and the rest to fuzzy-match.
    return commands
      .map((c) => {
        const s1 = fuzzyScore(q, c.title);
        const s2 = c.keywords ? fuzzyScore(q, `${c.title} ${c.keywords}`) : null;
        const score = Math.max(s1 ?? -Infinity, (s2 ?? -Infinity) - 2) + bonus(c);
        return { c, score };
      })
      .filter((r) => r.score > -Infinity)
      .sort((a, b) => b.score - a.score)
      .slice(0, 50)
      .map((r) => r.c);
  }, [commands, query]);

  // Never pre-select a bulk action (Enter right after ⌘K must not stop things).
  const firstSafe = Math.max(
    0,
    results.findIndex((c) => c.tier !== "bulk"),
  );
  useEffect(() => setIndex(firstSafe), [query, firstSafe]);
  useEffect(() => {
    listRef.current?.querySelector(`[data-idx="${index}"]`)?.scrollIntoView({ block: "nearest" });
  }, [index]);

  const close = () => useStore.setState({ paletteOpen: false });
  const run = (c: Command | undefined) => {
    if (!c) return;
    close();
    c.run();
  };

  let lastSection = "";
  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-[var(--overlay)] pt-[12vh]" onMouseDown={(e) => e.target === e.currentTarget && close()}>
      <div className="pop-in w-[560px] max-w-[calc(100vw-32px)] overflow-hidden rounded-xl border border-line bg-surface shadow-pop" role="dialog" aria-modal aria-label="Command palette">
        <input
          autoFocus
          role="combobox"
          aria-expanded
          aria-controls="gc-palette-list"
          aria-activedescendant={results[index] ? `gc-cmd-${index}` : undefined}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown" || (e.ctrlKey && e.key === "n")) {
              e.preventDefault();
              setIndex((i) => Math.min(results.length - 1, i + 1));
            } else if (e.key === "ArrowUp" || (e.ctrlKey && e.key === "p")) {
              e.preventDefault();
              setIndex((i) => Math.max(0, i - 1));
            } else if (e.key === "Enter") {
              e.preventDefault();
              run(results[index]);
            } else if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              close();
            }
          }}
          placeholder="Type a project or command…  e.g. “start blog”, “activate work”"
          className="h-12 w-full border-b border-line bg-transparent px-4 text-[14px] placeholder:text-faint focus:outline-none"
        />
        <div ref={listRef} id="gc-palette-list" role="listbox" className="max-h-[50vh] overflow-y-auto p-1.5">
          {results.length === 0 && <div className="px-3 py-6 text-center text-muted">No matches</div>}
          {results.map((c, i) => {
            const header = !query.trim() && c.section !== lastSection ? c.section : null;
            lastSection = c.section;
            const pid = c.id.includes(":") && c.section === "Projects" ? c.id.split(":")[1]! : null;
            const p = pid ? projects[pid] : undefined;
            return (
              <div key={c.id}>
                {header && <div className="px-2.5 pt-2 pb-1 text-[11px] font-medium tracking-wide text-faint uppercase">{header}</div>}
                <button
                  id={`gc-cmd-${i}`}
                  role="option"
                  aria-selected={i === index}
                  tabIndex={-1}
                  data-idx={i}
                  onMouseMove={() => setIndex(i)}
                  onClick={() => run(c)}
                  className={`flex h-8 w-full items-center gap-2.5 rounded-md px-2.5 text-left text-[13px] ${i === index ? "bg-selected" : ""}`}
                >
                  <span className="flex w-4 justify-center text-muted">{c.icon}</span>
                  <span className="flex-1 truncate">{c.title}</span>
                  {p && <StatusDot status={displayStatus(p, pending)} title={statusTitle(displayStatus(p, pending), p)} />}
                  {c.hint && <span className="truncate text-[12px] text-faint">{c.hint}</span>}
                </button>
              </div>
            );
          })}
        </div>
        <div className="flex items-center gap-3 border-t border-line px-3 py-2 text-[11px] text-faint">
          <span className="flex items-center gap-1">
            <Kbd>↑</Kbd>
            <Kbd>↓</Kbd> move
          </span>
          <span className="flex items-center gap-1">
            <Kbd>⏎</Kbd> run
          </span>
          <span className="flex items-center gap-1">
            <Kbd>esc</Kbd> close
          </span>
        </div>
      </div>
    </div>
  );
}
