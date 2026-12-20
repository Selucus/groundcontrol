import type { ProjectView } from "@groundcontrol/shared";
import type { Filter, SortState } from "../store";

export type Row =
  | {
      kind: "folder";
      /** null for the "Other" section (projects not in any folder). */
      name: string | null;
      /** Runnable projects in it (including monorepo apps) and how many are up. */
      ids: string[];
      running: number;
      collapsed: boolean;
    }
  | { kind: "header"; project: ProjectView; childCount: number; collapsed: boolean }
  | { kind: "project"; project: ProjectView; depth: number; hasChildren: boolean; collapsed: boolean };

export function inMainList(p: ProjectView): boolean {
  return p.registryStatus === "enabled" || p.registryStatus === "missing";
}

/**
 * First run: the store has loaded and nothing is enabled yet, so the Projects view shows the
 * onboarding screen instead of an empty table.
 */
export function selectOnboarding(s: { loaded: boolean; projects: Record<string, ProjectView> }): boolean {
  return s.loaded && !Object.values(s.projects).some((p) => inMainList(p) && p.runnable);
}

/** Crashed, unhealthy or blocked on a port: what the "Problems" chip shows. */
export function isProblem(p: ProjectView): boolean {
  return p.status === "crashed" || p.status === "unhealthy" || (!!p.conflict && p.status !== "running");
}

export function matchesFilter(p: ProjectView, filter: Filter): boolean {
  switch (filter) {
    case "all":
      return true;
    case "running":
      // Only projects that are up and answering; starting/unhealthy ones are counted separately.
      return p.status === "running";
    case "stopped":
      return p.status === "stopped" || p.status === "stopping";
    case "idle":
      return p.idle;
    case "problems":
      return isProblem(p);
    default:
      return p.groups.includes(filter.slice(6));
  }
}

export function matchesSearch(p: ProjectView, search: string): boolean {
  const terms = search.toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return true;
  const hay = [p.name, p.id, p.framework, p.path, ...p.groups, ...p.aliases, String(p.assignedPort ?? ""), ...p.ports.map(String)]
    .join(" ")
    .toLowerCase();
  return terms.every((t) => hay.includes(t));
}

const byName = (a: ProjectView, b: ProjectView) => {
  const am = a.registryStatus === "missing" ? 1 : 0;
  const bm = b.registryStatus === "missing" ? 1 : 0;
  return am - bm || Number(b.pinned) - Number(a.pinned) || a.name.localeCompare(b.name);
};

const isLive = (p: ProjectView) => p.status === "running" || p.status === "unhealthy";

/** The value a column sorts by; null sorts last whichever way round. */
function sortValue(p: ProjectView, key: SortState["key"]): number | null {
  switch (key) {
    case "mem":
      return isLive(p) ? (p.mem ?? null) : null;
    case "cpu":
      return isLive(p) ? (p.cpu ?? null) : null;
    case "uptime":
      // Earlier start = longer uptime.
      return isLive(p) && p.startedAt ? -p.startedAt : null;
    case "active":
      return p.lastActiveAt;
    default:
      return null;
  }
}

/** Comparator for a sort choice. Missing projects stay last and pinned ones first, whatever the column. */
export function comparator(sort?: SortState): (a: ProjectView, b: ProjectView) => number {
  if (!sort || sort.key === "name") {
    if (sort?.dir !== "desc") return byName;
    return (a, b) => {
      const am = a.registryStatus === "missing" ? 1 : 0;
      const bm = b.registryStatus === "missing" ? 1 : 0;
      return am - bm || Number(b.pinned) - Number(a.pinned) || b.name.localeCompare(a.name);
    };
  }
  const sign = sort.dir === "asc" ? 1 : -1;
  return (a, b) => {
    const am = a.registryStatus === "missing" ? 1 : 0;
    const bm = b.registryStatus === "missing" ? 1 : 0;
    if (am !== bm) return am - bm;
    if (a.pinned !== b.pinned) return Number(b.pinned) - Number(a.pinned);
    const av = sortValue(a, sort.key);
    const bv = sortValue(b, sort.key);
    if (av == null || bv == null) return av == null && bv == null ? a.name.localeCompare(b.name) : av == null ? 1 : -1;
    return (av - bv) * sign || a.name.localeCompare(b.name);
  };
}

/** Key in the collapsed map for a folder section. */
export const folderKey = (name: string | null) => `folder:${name ?? ""}`;

/** Builds the nested row list for the main table. */
export function buildRows(
  projects: Record<string, ProjectView>,
  filter: Filter,
  search: string,
  collapsed: Record<string, boolean>,
  sort?: SortState,
): Row[] {
  const order = comparator(sort);
  const all = Object.values(projects).filter(inMainList);
  const ids = new Set(all.map((p) => p.id));
  const children = new Map<string, ProjectView[]>();
  const roots: ProjectView[] = [];
  for (const p of all) {
    if (p.parentId && ids.has(p.parentId)) {
      const list = children.get(p.parentId) ?? [];
      list.push(p);
      children.set(p.parentId, list);
    } else roots.push(p);
  }
  const searching = search.trim().length > 0;
  const matches = (p: ProjectView) => p.runnable && matchesFilter(p, filter) && matchesSearch(p, search);
  const rows: Row[] = [];

  const visit = (p: ProjectView, depth: number) => {
    const kids = (children.get(p.id) ?? []).sort(order);
    const matchingKids = kids.filter((k) => matches(k) || (children.get(k.id)?.some(matches) ?? false));
    // Non-runnable roots only show when at least one child does.
    if (!matches(p) && matchingKids.length === 0) return;
    const isCollapsed = !!collapsed[p.id] && !searching;
    if (!p.runnable) {
      rows.push({ kind: "header", project: p, childCount: kids.length, collapsed: isCollapsed });
    } else {
      rows.push({ kind: "project", project: p, depth, hasChildren: kids.length > 0, collapsed: isCollapsed });
    }
    if (isCollapsed) return;
    for (const k of matchingKids) visit(k, depth + 1);
  };

  // File top-level projects into folders; monorepo apps follow their root.
  const folders = new Map<string | null, ProjectView[]>();
  for (const r of roots.sort(order)) {
    const list = folders.get(r.folder) ?? [];
    list.push(r);
    folders.set(r.folder, list);
  }
  const named = [...folders.keys()].filter((k): k is string => k !== null).sort((a, b) => a.localeCompare(b));
  if (!named.length) {
    for (const r of roots) visit(r, 0);
    return rows;
  }
  const subtree = (p: ProjectView): ProjectView[] => [p, ...(children.get(p.id) ?? []).flatMap(subtree)];
  for (const name of [...named, null]) {
    const members = folders.get(name);
    if (!members?.length) continue;
    const all = members.flatMap(subtree).filter((p) => p.runnable);
    const header: Row = {
      kind: "folder",
      name,
      ids: all.map((p) => p.id),
      running: all.filter((p) => p.status === "running" || p.status === "unhealthy" || p.status === "starting").length,
      collapsed: !!collapsed[folderKey(name)] && !searching,
    };
    const at = rows.length;
    rows.push(header);
    if (header.collapsed) {
      // Still hide a collapsed folder when the filter matches none of its projects.
      if (!all.some(matches)) rows.length = at;
      continue;
    }
    for (const r of members) visit(r, 0);
    if (rows.length === at + 1) rows.length = at; // nothing in it matches the filter
  }
  return rows;
}

/** Folder names in use, alphabetically. */
export function foldersOf(projects: Record<string, ProjectView>): string[] {
  const set = new Set<string>();
  for (const p of Object.values(projects)) if (inMainList(p) && p.folder) set.add(p.folder);
  return [...set].sort((a, b) => a.localeCompare(b));
}

export function groupsOf(projects: Record<string, ProjectView>): string[] {
  const set = new Set<string>();
  for (const p of Object.values(projects)) if (inMainList(p)) p.groups.forEach((g) => set.add(g));
  return [...set].sort();
}
