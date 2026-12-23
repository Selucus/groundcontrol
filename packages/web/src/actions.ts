import type { ProjectView } from "@groundcontrol/shared";
import { api, conflictOf, errorMessage } from "./lib/api";
import { refreshProfiles, refreshProjects } from "./connection";
import { askConfirm, askText, batchToast, renameCollapsed, setPending, setProfileRestore, toast, upsertProject, useStore, type LogFocus } from "./store";

const get = useStore.getState;

function name(id: string): string {
  return get().projects[id]?.name ?? id;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** "blog, shop, analytics +2" */
export function nameList(ids: string[], max = 3): string {
  const names = ids.map(name);
  return names.length <= max ? names.join(", ") : `${names.slice(0, max).join(", ")} +${names.length - max}`;
}

export async function startProject(id: string, port?: number): Promise<void> {
  setPending(id, "starting");
  try {
    const res = await api.start(id, port ? { port, waitUntilReady: false } : { waitUntilReady: false });
    upsertProject(res.project);
    if (!res.ok) {
      if (res.conflict) {
        useStore.setState({ conflict: { projectId: id, ...res.conflict } });
      } else toast("error", `${name(id)} failed to start`, res.error, { action: { label: "Logs", run: () => openLogs(id, "lastError") } });
    } else if (port) toast("pending", `Starting ${name(id)} on port ${port}`);
    else batchToast("start", "pending", name(id), (s) => `Starting ${s}`);
  } catch (err) {
    const c = conflictOf(err);
    if (c) useStore.setState({ conflict: { projectId: id, ...c } });
    else toast("error", `Couldn't start ${name(id)}`, errorMessage(err));
    void refreshProjects();
  } finally {
    setPending(id, null);
  }
}

export async function stopProject(id: string, quiet = false): Promise<boolean> {
  setPending(id, "stopping");
  try {
    const res = await api.stop(id);
    upsertProject(res.project);
    if (!quiet) batchToast("stop", "ok", name(id), (s) => `Stopped ${s}`);
    return true;
  } catch (err) {
    toast("error", `Couldn't stop ${name(id)}`, errorMessage(err));
    return false;
  } finally {
    setPending(id, null);
  }
}

export async function restartProject(id: string): Promise<void> {
  setPending(id, "restarting");
  try {
    const res = await api.restart(id, { waitUntilReady: false });
    upsertProject(res.project);
    if (!res.ok) {
      if (res.conflict) useStore.setState({ conflict: { projectId: id, ...res.conflict } });
      else toast("error", `${name(id)} failed to restart`, res.error, { action: { label: "Logs", run: () => openLogs(id, "lastError") } });
    } else batchToast("restart", "pending", name(id), (s) => `Restarting ${s}`);
  } catch (err) {
    const c = conflictOf(err);
    if (c) useStore.setState({ conflict: { projectId: id, ...c } });
    else toast("error", `Couldn't restart ${name(id)}`, errorMessage(err));
  } finally {
    setPending(id, null);
  }
}

/** Conflict flow when the port is held by another managed project: stop that one, then start this one. */
export async function stopThenStart(holderId: string, id: string): Promise<void> {
  if (!(await stopProject(holderId, true))) return;
  toast("ok", `Stopped ${name(holderId)}`, `Port freed for ${name(id)}`);
  await startProject(id);
}

export function isActive(p: ProjectView): boolean {
  return p.status === "running" || p.status === "starting" || p.status === "unhealthy" || p.status === "restarting";
}

/** The dependency install is running (core reports it through `error`). */
export function isInstalling(p: ProjectView): boolean {
  return p.installing ?? (!!p.error && /^Installing dependencies/i.test(p.error));
}

export function toggleProject(p: ProjectView): Promise<void> {
  if (!p.runnable || p.registryStatus === "missing") return Promise.resolve();
  if (isActive(p)) return stopProject(p.id).then(() => undefined);
  if (p.needsInstall && !isInstalling(p)) return installDeps(p).then(() => undefined);
  return startProject(p.id);
}

export function openUrl(p: ProjectView): void {
  const url = p.url ?? p.directUrl;
  if (!url) {
    toast("info", `${p.name} has no URL yet`, "Start it first.");
    return;
  }
  window.open(url, "_blank", "noopener");
}

export function openLogs(id: string, focus: LogFocus = "end"): void {
  useStore.setState({ logProjectId: id, logFocus: focus, settingsProjectId: null, selectedId: id });
}

export function openSettings(id: string, focus: "name" | null = null): void {
  useStore.setState({ settingsProjectId: id, settingsFocus: focus, logProjectId: null, selectedId: id });
}

async function simple(label: string, fn: () => Promise<unknown>, success?: string): Promise<boolean> {
  try {
    await fn();
    if (success) toast("ok", success);
    return true;
  } catch (err) {
    toast("error", label, errorMessage(err));
    return false;
  }
}

export async function installDeps(p: ProjectView): Promise<boolean> {
  try {
    await api.install(p.id);
    toast("pending", p.missingNode ? `Installing Node ${p.missingNode} for ${p.name}…` : `Installing dependencies for ${p.name}…`, p.missingNode ? "via your Node version manager" : `${p.packageManager} install`, { action: { label: "Logs", run: () => openLogs(p.id) } });
    return true;
  } catch (err) {
    toast("error", `Install failed for ${p.name}`, errorMessage(err), { action: { label: "Logs", run: () => openLogs(p.id, "lastError") } });
    return false;
  }
}

export const openInEditor = (p: ProjectView) => simple("Couldn't open editor", () => api.openInEditor(p.id));
export const openTerminal = (p: ProjectView) => simple("Couldn't open a terminal", () => api.openTerminal(p.id));
export const revealInFinder = (p: ProjectView) => simple("Couldn't reveal folder", () => api.reveal(p.id));

export async function copyUrl(p: ProjectView): Promise<void> {
  const url = p.url ?? p.directUrl;
  if (!url) return void toast("info", "No URL to copy", "Enable or start it first.");
  try {
    await navigator.clipboard.writeText(url);
    toast("ok", "Copied URL", url);
  } catch {
    toast("error", "Clipboard unavailable");
  }
}

export async function hideProject(p: ProjectView): Promise<void> {
  try {
    upsertProject(await api.hide(p.id));
    batchToast("hide", "ok", p.name, (s) => `Hid ${s}`, "Listed under Hidden in New projects.", {
      item: p,
      action: (ps: ProjectView[]) => ({ label: "Undo", run: () => void Promise.all(ps.map((x) => unhideProject(x, true))) }),
    });
  } catch (err) {
    toast("error", `Couldn't hide ${p.name}`, errorMessage(err));
  }
}

export async function unhideProject(p: ProjectView, quiet = false): Promise<boolean> {
  try {
    upsertProject(await api.enable(p.id));
    if (!quiet) batchToast("unhide", "ok", p.name, (s) => `${s === p.name ? `${s} is` : `${s} are`} back in Projects`);
    return true;
  } catch (err) {
    toast("error", `Couldn't unhide ${p.name}`, errorMessage(err));
    return false;
  }
}

export async function enableProject(p: ProjectView): Promise<boolean> {
  try {
    upsertProject(await api.enable(p.id));
    return true;
  } catch (err) {
    toast("error", `Couldn't enable ${p.name}`, errorMessage(err));
    return false;
  }
}

export async function forgetProject(p: ProjectView): Promise<void> {
  const ok = await askConfirm({
    title: `Remove ${p.name}?`,
    body: `Ground Control will forget ${p.path}. If the folder comes back, it will be rediscovered.`,
    confirmLabel: "Remove",
    danger: true,
  });
  if (!ok) return;
  if (await simple(`Couldn't remove ${p.name}`, () => api.forget(p.id), `Removed ${p.name}`)) {
    void refreshProjects();
  }
}

export async function stopIdle(): Promise<void> {
  try {
    const { stopped } = await api.stopIdle();
    if (!stopped.length) return void toast("info", "Nothing idle to stop");
    toast("ok", `Stopped ${plural(stopped.length, "idle project")}`, nameList(stopped, 6), {
      action: { label: "Undo", run: () => void startMany(stopped) },
    });
  } catch (err) {
    toast("error", "Couldn't stop idle projects", errorMessage(err));
  }
}

export async function rescan(): Promise<void> {
  try {
    const { added, missing } = await api.scan();
    toast("ok", "Rescan complete", `${added.length} new · ${missing.length} missing`);
    void refreshProjects();
  } catch (err) {
    toast("error", "Rescan failed", errorMessage(err));
  }
}

/** Starts each project that isn't already up. */
export async function startMany(ids: string[]): Promise<void> {
  const todo = ids.filter((id) => {
    const p = get().projects[id];
    return p && !isActive(p);
  });
  if (!todo.length) return void toast("info", "Nothing to restore", "Those projects are already running.");
  await Promise.all(todo.map((id) => startProject(id)));
}

export async function activateProfile(profile: string): Promise<void> {
  try {
    const preview = await api.previewProfile(profile).catch(() => null);
    if (preview && preview.stop.length > 0) {
      const ok = await askConfirm({
        title: `Activate ${profile}?`,
        body: `Activating ${profile} stops ${nameList(preview.stop)}${preview.start.length ? ` and starts ${nameList(preview.start)}` : ""}.`,
        confirmLabel: `Stop ${preview.stop.length} and activate`,
      });
      if (!ok) return;
    }
    const { started, stopped, previouslyRunning } = await api.activateProfile(profile);
    useStore.setState({ activeProfile: profile });
    const restore = previouslyRunning.filter((id) => stopped.includes(id));
    setProfileRestore(restore.length ? { profile, ids: restore } : null);
    const detail = [started.length && `${started.length} started`, stopped.length && `${stopped.length} stopped`].filter(Boolean).join(" · ") || "Everything was already in place";
    toast("ok", `Activated ${profile}`, detail, restore.length ? { action: { label: "Undo", run: () => void undoActivate(restore) } } : undefined);
    void refreshProfiles();
  } catch (err) {
    toast("error", `Couldn't activate ${profile}`, errorMessage(err));
  }
}

async function undoActivate(ids: string[]): Promise<void> {
  try {
    await api.deactivateProfile();
    useStore.setState({ activeProfile: null });
    setProfileRestore(null);
    void refreshProfiles();
  } catch {
    /* still restart what was stopped */
  }
  await startMany(ids);
}

/** Projects the active exclusive profile stopped, still known and not running now. */
export function restorable(): string[] {
  const s = get();
  if (!s.profileRestore || s.profileRestore.profile !== s.activeProfile) return [];
  return s.profileRestore.ids.filter((id) => s.projects[id] && !isActive(s.projects[id]));
}

export async function deactivateProfile(opts: { restore?: boolean } = {}): Promise<void> {
  const ids = restorable();
  const profile = get().activeProfile;
  try {
    await api.deactivateProfile();
  } catch (err) {
    toast("error", "Couldn't deactivate profile", errorMessage(err));
    return;
  }
  useStore.setState({ activeProfile: null });
  setProfileRestore(null);
  void refreshProfiles();
  if (opts.restore && ids.length) {
    await startMany(ids);
    return;
  }
  toast(
    "ok",
    `Deactivated ${profile ?? "profile"}`,
    ids.length ? `${plural(ids.length, "project")} it stopped can be started again.` : undefined,
    ids.length ? { action: { label: `Restore ${ids.length}`, run: () => void startMany(ids) } } : undefined,
  );
}

export async function groupAction(group: string, action: "start" | "stop" | "restart"): Promise<void> {
  try {
    const { projects } = await api.groupAction(group, action);
    const verb = action === "start" ? "Starting" : action === "stop" ? "Stopping" : "Restarting";
    toast(action === "stop" ? "ok" : "pending", `${verb} ${plural(projects.length, "project")} in #${group}`, projects.join(", ") || undefined);
  } catch (err) {
    toast("error", `Couldn't ${action} #${group}`, errorMessage(err));
  }
}

export async function restartAllRunning(): Promise<void> {
  const ids = Object.values(get().projects)
    .filter((p) => p.status === "running" || p.status === "unhealthy")
    .map((p) => p.id);
  if (!ids.length) return void toast("info", "Nothing is running");
  await Promise.all(ids.map((id) => restartProject(id)));
}

/** "Pin to :5174": make the port the server actually uses its assigned port. */
export async function pinToActualPort(p: ProjectView): Promise<void> {
  if (p.primaryPort == null) return;
  try {
    upsertProject(await api.update(p.id, { port: p.primaryPort }));
    toast("ok", `Pinned ${p.name} to :${p.primaryPort}`, "Written to config.yaml.");
  } catch (err) {
    toast("error", `Couldn't pin ${p.name}`, errorMessage(err));
  }
}

export async function checkProject(p: ProjectView): Promise<void> {
  try {
    const r = await api.check(p.id);
    const http = r.http ? `HTTP ${r.http.status ?? "no answer"} via ${r.http.via}` : "no HTTP check";
    const lines = [
      `${r.status} · ${http}${r.restarts ? ` · ${plural(r.restarts, "restart")}` : ""}`,
      ...(r.error ? [r.error] : []),
      ...r.warnings,
      ...r.recentErrors.slice(-3).map((e) => `› ${e}`),
    ];
    toast(r.healthy ? "ok" : "error", `${p.name} ${r.healthy ? "looks healthy" : "has problems"}`, lines.join("\n"), {
      ttl: 10_000,
      action: r.healthy ? undefined : { label: "Logs", run: () => openLogs(p.id, "lastError") },
    });
  } catch (err) {
    toast("error", `Couldn't check ${p.name}`, errorMessage(err));
  }
}

// ---- folders & pins -----------------------------------------------------------------

/** File projects under a folder (null unfiles them). */
export async function moveToFolder(ids: string[], folder: string | null): Promise<void> {
  try {
    const r = await api.moveToFolder(ids, folder);
    r.projects.forEach(upsertProject);
    const what = ids.length === 1 ? name(ids[0]!) : plural(ids.length, "project");
    toast("ok", folder ? `Moved ${what} to ${folder}` : `Took ${what} out of its folder`);
  } catch (err) {
    toast("error", "Couldn't move", errorMessage(err));
  }
}

export function existingFolders(): string[] {
  const set = new Set<string>();
  for (const p of Object.values(get().projects)) if (p.folder) set.add(p.folder);
  return [...set].sort((a, b) => a.localeCompare(b));
}

/** Open the "New folder" dialog, with these projects ticked. */
export function openNewFolder(ids: string[] = []): void {
  useStore.setState({ newFolder: { ids } });
}

/** Drop a project on a folder (null: "Other projects"). Monorepo apps move with their root. */
export async function dropOnFolder(id: string, folder: string | null): Promise<void> {
  const root = topLevelId(id);
  if (!root || !dropMoves(id, folder)) return;
  await moveToFolder([root], folder);
}

/** Would dropping `dragged` on a row in `folder` (null: unfiled) move it? */
export function dropMoves(dragged: string, folder: string | null): boolean {
  const root = topLevelId(dragged);
  return !!root && (get().projects[root]?.folder ?? null) !== folder;
}

/** The folder a row is shown in: its top-level project's. */
export function folderOfRow(id: string): string | null {
  const root = topLevelId(id);
  return (root && get().projects[root]?.folder) || null;
}

/** The top-level project a row belongs to (folders hold top-level projects only). */
export function topLevelId(id: string): string | null {
  const projects = get().projects;
  let p = projects[id];
  while (p?.parentId && projects[p.parentId]) p = projects[p.parentId];
  return p?.id ?? null;
}

/** Ask for a folder name, then file the projects there. */
export async function moveToNewFolder(ids: string[]): Promise<void> {
  const folder = await askText({
    title: "New folder",
    body: ids.length === 1 ? `Move ${name(ids[0]!)} into a new folder.` : `Move ${plural(ids.length, "project")} into a new folder.`,
    confirmLabel: "Create",
    placeholder: "e.g. University, Work, Side projects",
  });
  if (folder) await moveToFolder(ids, folder);
}

export async function renameFolder(from: string): Promise<void> {
  const to = await askText({ title: `Rename “${from}”`, body: "Using an existing folder's name merges the two.", confirmLabel: "Rename", value: from });
  if (!to || to === from) return;
  try {
    const r = await api.renameFolder(from, to);
    r.projects.forEach(upsertProject);
    renameCollapsed(from, to);
  } catch (err) {
    toast("error", "Couldn't rename folder", errorMessage(err));
  }
}

export async function deleteFolder(folder: string): Promise<void> {
  const ok = await askConfirm({
    title: `Delete folder “${folder}”?`,
    body: "Its projects stay in Ground Control; they just move out of the folder. Nothing is stopped or deleted on disk.",
    confirmLabel: "Delete folder",
  });
  if (!ok) return;
  try {
    const r = await api.renameFolder(folder, null);
    r.projects.forEach(upsertProject);
    toast("ok", `Deleted folder ${folder}`, `${plural(r.projects.length, "project")} unfiled`, {
      action: { label: "Undo", run: () => void moveToFolder(r.projects.map((p) => p.id), folder) },
    });
  } catch (err) {
    toast("error", "Couldn't delete folder", errorMessage(err));
  }
}

export async function togglePinned(p: ProjectView): Promise<void> {
  try {
    upsertProject(await api.update(p.id, { pinned: p.pinned ? null : true }));
  } catch (err) {
    toast("error", `Couldn't ${p.pinned ? "unpin" : "pin"} ${p.name}`, errorMessage(err));
  }
}

/** Stop every running project in a list (a folder's "Stop all"). */
export async function stopMany(ids: string[]): Promise<void> {
  const todo = ids.filter((id) => {
    const p = get().projects[id];
    return p && isActive(p);
  });
  if (!todo.length) return;
  await Promise.all(todo.map((id) => stopProject(id, true)));
  toast("ok", `Stopped ${todo.length === 1 ? name(todo[0]!) : plural(todo.length, "project")}`);
}
