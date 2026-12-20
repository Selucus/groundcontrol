import { tildify } from "../lib/format";
import { useEffect, useState } from "react";
import { activateProfile, deactivateProfile, openLogs, restorable } from "../actions";
import { refreshProfiles } from "../connection";
import { useShallow } from "zustand/react/shallow";
import { displayStatus, toast, useStore } from "../store";
import { inMainList } from "../lib/rows";
import { StatusDot, statusTitle } from "../components/StatusDot";
import { IconCopy, IconLayers } from "../components/Icons";
import { Badge, Button, Spinner } from "../components/ui";
import { PageHeader } from "./PageHeader";

export function ProfilesView() {
  const profiles = useStore((s) => s.profiles);
  const active = useStore((s) => s.activeProfile);
  const projects = useStore((s) => s.projects);
  const pending = useStore((s) => s.pending);
  const [busy, setBusy] = useState<string | null>(null);
  const restoreCount = useStore(() => restorable().length);

  useEffect(() => {
    void refreshProfiles();
  }, []);

  const activate = async (name: string) => {
    setBusy(name);
    await activateProfile(name);
    setBusy(null);
  };

  return (
    <div className="min-h-0 flex-1 overflow-auto">
      <PageHeader
        title="Profiles"
        subtitle={
          <>
            Named sets of projects and groups. Activating starts every member; exclusive profiles stop everything else first. Edit them under{" "}
            <code className="num">profiles:</code> in config.yaml.
          </>
        }
        actions={
          active ? (
            <>
              <Button onClick={() => void deactivateProfile()}>Deactivate {active}</Button>
              {restoreCount > 0 && (
                <Button variant="primary" onClick={() => void deactivateProfile({ restore: true })} title="Deactivate and start the projects it stopped">
                  Deactivate & restore {restoreCount}
                </Button>
              )}
            </>
          ) : undefined
        }
      />
      {profiles.length === 0 ? (
        <EmptyProfiles />
      ) : (
        <div className="mx-4 mb-6 grid grid-cols-[repeat(auto-fill,minmax(320px,1fr))] gap-3">
          {profiles.map((pr) => {
            const isActive = pr.name === active;
            const running = pr.members.filter((id) => {
              const p = projects[id];
              return p && (p.status === "running" || p.status === "unhealthy");
            }).length;
            return (
              <div key={pr.name} className={`flex flex-col rounded-lg border bg-surface ${isActive ? "border-accent" : "border-line"}`}>
                <div className="flex items-center gap-2 border-b border-line px-3 py-2">
                  <span className="font-semibold">{pr.name}</span>
                  {isActive && <Badge tone="accent">active</Badge>}
                  {pr.exclusive && <Badge tone="neutral" title="Stops every running project not in this profile">exclusive</Badge>}
                  <span className="num ml-auto text-[12px] text-faint">
                    {running}/{pr.members.length} running
                  </span>
                </div>
                <div className="px-3 py-2">
                  {(pr.groups.length > 0 || pr.projects.length > 0) && (
                    <div className="mb-2 flex flex-wrap gap-1 text-[11px] text-faint">
                      {pr.groups.map((g) => (
                        <span key={g}>#{g}</span>
                      ))}
                      {pr.projects.map((p) => (
                        <span key={p} className="num">
                          {p}
                        </span>
                      ))}
                    </div>
                  )}
                  <div className="space-y-0.5">
                    {pr.members.length === 0 && <div className="text-[12px] text-faint">No matching projects</div>}
                    {pr.members.map((id) => {
                      const p = projects[id];
                      return (
                        <button key={id} className="flex h-6 w-full items-center gap-2 rounded px-1 text-left hover:bg-hover" onClick={() => openLogs(id)}>
                          {p ? <StatusDot status={displayStatus(p, pending)} title={statusTitle(displayStatus(p, pending), p)} /> : <span className="h-2 w-2" />}
                          <span className="truncate">{p?.name ?? id}</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
                <div className="mt-auto flex justify-end border-t border-line px-3 py-2">
                  <Button size="sm" variant={isActive ? "default" : "primary"} disabled={busy === pr.name} onClick={() => void activate(pr.name)}>
                    {busy === pr.name && <Spinner />}
                    {isActive ? "Re-activate" : "Activate"}
                  </Button>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}

/** Fallback until health arrives (the core reports the real path). */
const CONFIG_PATH = "~/.config/groundcontrol/config.yaml";

async function copy(text: string, what: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
    toast("ok", `Copied ${what}`);
  } catch {
    toast("error", "Clipboard unavailable");
  }
}

/**
 * Profiles are edited in config.yaml (there's no API to create one), so the empty state hands
 * over the file path and a ready-made snippet built from whatever is running right now.
 */
function EmptyProfiles() {
  const configPath = useStore((s) => (s.health?.config.path ? tildify(s.health.config.path) : CONFIG_PATH));
  const running = useStore(
    useShallow((s) =>
      Object.values(s.projects)
        .filter((p) => inMainList(p) && (p.status === "running" || p.status === "unhealthy" || p.status === "starting"))
        .map((p) => p.id)
        .sort(),
    ),
  );
  const fromRunning = running.length > 0;
  const snippet = fromRunning
    ? `profiles:\n  my-setup:\n    projects: [${running.join(", ")}]\n    # exclusive: true   # stop everything else when activated`
    : `profiles:\n  work:\n    groups: [work]\n    exclusive: true`;
  return (
    <div className="mx-auto max-w-[520px] px-6 py-14 text-center text-muted">
      <IconLayers size={20} className="mx-auto mb-2 text-faint" />
      <div className="mb-1 text-[15px] font-semibold text-fg">No profiles yet</div>
      <p className="mb-4">
        A profile starts a set of projects in one go. {fromRunning ? `Save the ${running.length} running now by adding this` : "Add one like this"} to your config file; Ground Control
        picks it up straight away.
      </p>
      <div className="mb-3 flex items-center justify-center gap-2">
        <code className="num rounded-md border border-line bg-surface px-2 py-1 text-fg">{configPath}</code>
        <Button size="sm" onClick={() => void copy(configPath, "path")} title="Copy the config file path">
          <IconCopy size={11} /> Copy path
        </Button>
      </div>
      <div className="relative mx-auto w-fit max-w-full text-left">
        <pre className="num overflow-x-auto rounded-md border border-line bg-surface py-2 pr-20 pl-3 text-[12px] text-fg">{snippet}</pre>
        <Button size="sm" variant="ghost" className="absolute top-1.5 right-1.5" onClick={() => void copy(snippet, "snippet")}>
          <IconCopy size={11} /> Copy
        </Button>
      </div>
      {fromRunning && <p className="mt-3 text-[12px] text-faint">Rename “my-setup” to whatever you like; it shows up here and in the header’s profile menu.</p>}
    </div>
  );
}
