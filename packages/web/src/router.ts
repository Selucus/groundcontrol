import { useEffect } from "react";
import { openLogs, openSettings } from "./actions";
import { useStore, type Filter, type View } from "./store";

/**
 * The view (and the project filter) live in the URL hash, so reload restores them and the
 * browser's Back/Forward move between views:
 *   #/                    projects        #/?filter=running   projects, filtered
 *   #/ports  #/insights  #/events  #/inbox  #/profiles
 * Deep links from the tray / CLI, #/logs/<id> and #/settings/<id>, open that panel and then
 * settle on the projects view.
 */
const VIEWS: View[] = ["projects", "inbox", "ports", "profiles", "insights", "events"];
const FILTERS = new Set(["all", "running", "stopped", "idle", "problems"]);

function parseFilter(raw: string | null): Filter {
  if (!raw) return "all";
  if (FILTERS.has(raw)) return raw as Filter;
  if (raw.startsWith("group:") && raw.length > 6) return raw as Filter;
  return "all";
}

/** The hash for a view + filter; "" for the default (projects, all). */
export function hashFor(view: View, filter: Filter): string {
  if (view !== "projects") return `#/${view}`;
  return filter === "all" ? "" : `#/?filter=${encodeURIComponent(filter)}`;
}

function currentHash(): string {
  const h = window.location.hash;
  return h === "#" || h === "#/" ? "" : h;
}

function urlWith(hash: string): string {
  return window.location.pathname + window.location.search + hash;
}

/** Reads the hash into the store. Returns false for a hash it doesn't understand. */
function applyHash(): void {
  const hash = currentHash();
  const deep = /^#\/(logs|settings)\/([a-z0-9-]+)$/.exec(hash);
  if (deep) {
    if (deep[1] === "logs") openLogs(deep[2]!);
    else openSettings(deep[2]!);
    useStore.setState({ view: "projects" });
    const s = useStore.getState();
    history.replaceState(null, "", urlWith(hashFor("projects", s.filter)));
    return;
  }
  const m = /^#\/([a-z]*)(?:\?(.*))?$/.exec(hash);
  if (!m) {
    if (hash) history.replaceState(null, "", urlWith(hashFor(useStore.getState().view, useStore.getState().filter)));
    return;
  }
  const name = m[1] || "projects";
  const view = (VIEWS as string[]).includes(name) ? (name as View) : "projects";
  const filter = view === "projects" ? parseFilter(new URLSearchParams(m[2] ?? "").get("filter")) : useStore.getState().filter;
  const s = useStore.getState();
  if (s.view !== view || s.filter !== filter) useStore.setState({ view, filter });
}

export function useHashRouter(): void {
  useEffect(() => {
    applyHash();
    window.addEventListener("hashchange", applyHash);
    // Store → URL: a new view is a history entry (Back returns to it); a filter change just replaces.
    const unsub = useStore.subscribe((s, prev) => {
      if (s.view === prev.view && s.filter === prev.filter) return;
      const next = hashFor(s.view, s.filter);
      if (next === currentHash()) return;
      if (s.view !== prev.view) history.pushState(null, "", urlWith(next));
      else history.replaceState(null, "", urlWith(next));
    });
    // pushState to a hash-less URL fires no hashchange on Back to it, so listen for popstate too.
    window.addEventListener("popstate", applyHash);
    return () => {
      unsub();
      window.removeEventListener("hashchange", applyHash);
      window.removeEventListener("popstate", applyHash);
    };
  }, []);
}
