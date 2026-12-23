import { useEffect } from "react";
import { isActive, openLogs, openSettings, openTerminal, openUrl, restartProject, toggleProject } from "./actions";
import { buildRows } from "./lib/rows";
import { closeTopmost, displayStatus, useStore } from "./store";

function isTyping(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.closest(".xterm")) return false;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
}

/** Selectable (runnable) project ids in on-screen order. */
function visibleIds(): string[] {
  const s = useStore.getState();
  return buildRows(s.projects, s.filter, s.search, s.collapsed, s.sort)
    .filter((r) => r.kind === "project")
    .map((r) => r.project.id);
}

function move(delta: number): void {
  const ids = visibleIds();
  if (!ids.length) return;
  const cur = useStore.getState().selectedId;
  const i = cur ? ids.indexOf(cur) : -1;
  const next = i === -1 ? (delta > 0 ? 0 : ids.length - 1) : Math.max(0, Math.min(ids.length - 1, i + delta));
  const id = ids[next]!;
  // With the log drawer open, j/k switch which project it shows.
  useStore.setState(useStore.getState().logProjectId ? { selectedId: id, logProjectId: id, logFocus: "end" } : { selectedId: id });
}

export function useKeyboard(): void {
  useEffect(() => {
    const onSelectFirst = () => {
      const ids = visibleIds();
      if (ids.length) useStore.setState({ selectedId: ids[0]! });
    };
    window.addEventListener("groundcontrol:select-first", onSelectFirst);

    const onKey = (e: KeyboardEvent) => {
      const s = useStore.getState();
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        useStore.setState({ paletteOpen: !s.paletteOpen });
        return;
      }
      if (e.key === "Escape") {
        if (closeTopmost()) e.preventDefault();
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey || isTyping(e.target)) return;
      if (s.paletteOpen || s.confirm || s.conflict || s.newFolder) return;
      if (e.key === "?") {
        e.preventDefault();
        useStore.setState({ shortcutsOpen: !s.shortcutsOpen });
        return;
      }
      if (s.shortcutsOpen) return;

      if (e.key === "/") {
        e.preventDefault();
        window.dispatchEvent(new CustomEvent("groundcontrol:focus-search"));
        return;
      }
      if (s.view !== "projects") return;
      const sel = s.selectedId ? s.projects[s.selectedId] : undefined;
      switch (e.key) {
        case "j":
        case "ArrowDown":
          e.preventDefault();
          move(1);
          break;
        case "k":
        case "ArrowUp":
          e.preventDefault();
          move(-1);
          break;
        case "s":
          if (sel) void toggleProject({ ...sel, status: displayStatus(sel, s.pending) });
          break;
        case "r":
          if (sel && isActive({ ...sel, status: displayStatus(sel, s.pending) })) void restartProject(sel.id);
          break;
        case "o":
          if (sel) openUrl(sel);
          break;
        case "l":
          if (sel) openLogs(sel.id);
          break;
        case "t":
          if (sel) void openTerminal(sel);
          break;
        case "e":
        case ",":
          if (sel) openSettings(sel.id);
          break;
        case "Enter":
          if (sel) openLogs(sel.id);
          break;
      }
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("groundcontrol:select-first", onSelectFirst);
    };
  }, []);
}
