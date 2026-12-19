import { useEffect, useRef, useState } from "react";
import type { ProjectView } from "@groundcontrol/shared";
import { api, errorMessage } from "../../lib/api";
import { removeProject, toast, upsertProject, useStore } from "../../store";
import { stopProject } from "../../actions";
import { IconLock } from "../Icons";
import { Button } from "../ui";
import { Field, INPUT, Section } from "./fields";

/** Change the project's ID, which is also its hostname (<id>.localhost) and CLI name. */
export function RenameField({ project, autoFocus }: { project: ProjectView; autoFocus: boolean }) {
  const [value, setValue] = useState(project.id);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => setValue(project.id), [project.id]);
  useEffect(() => {
    if (autoFocus) requestAnimationFrame(() => inputRef.current?.select());
  }, [autoFocus]);
  const clean = value.trim().toLowerCase();
  const changed = clean !== project.id;
  const live = project.status !== "stopped" && project.status !== "crashed";
  const host = project.hostnames[0]?.split(".").slice(1).join(".") || "localhost";

  const rename = async () => {
    if (!changed || busy || live) return;
    setBusy(true);
    setError(null);
    try {
      const updated = await api.rename(project.id, clean);
      removeProject(project.id);
      upsertProject(updated);
      useStore.setState({ settingsProjectId: updated.id, selectedId: updated.id });
      toast("ok", `Renamed to ${updated.id}`, updated.url ?? undefined);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Section title="Name">
      <Field
        label="ID"
        htmlFor="gc-set-id"
        hint={
          live ? (
            <>
              Read-only while {project.name} runs: the ID is its URL and process name, so it can only change while stopped.{" "}
              <button type="button" className="text-accent hover:underline" onClick={() => void stopProject(project.id)}>
                Stop it to rename
              </button>
            </>
          ) : (
            `Used for its URL (${clean || "…"}.${host}), the CLI and agents.${project.packageName !== project.id ? ` Package name: ${project.packageName}.` : ""}`
          )
        }
      >
        <div className="relative flex gap-2">
          {live && <IconLock size={12} className="pointer-events-none absolute top-1/2 left-2 -translate-y-1/2 text-faint" aria-label="Locked" />}
          <input
            id="gc-set-id"
            ref={inputRef}
            value={value}
            readOnly={live}
            aria-readonly={live}
            disabled={busy}
            onChange={(e) => setValue(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                void rename();
              }
            }}
            spellCheck={false}
            title={live ? "Stop the project to rename it" : undefined}
            className={`${INPUT} num ${live ? "cursor-not-allowed border-dashed bg-sunken pl-6 text-muted focus:border-line" : ""}`}
          />
          {!live && (
            <Button size="sm" disabled={!changed || busy || !clean} onClick={() => void rename()}>
              Rename
            </Button>
          )}
        </div>
        {error && <div className="mt-1 text-[12px] text-red-fg">{error}</div>}
      </Field>
    </Section>
  );
}
