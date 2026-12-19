import { useEffect, useMemo, useRef, useState } from "react";
import type { ProjectOverride } from "@groundcontrol/shared";
import { useShallow } from "zustand/react/shallow";
import { isActive, restartProject, startProject } from "../actions";
import { api, errorMessage, validationErrorsOf, type ValidationIssue } from "../lib/api";
import { groupsOf } from "../lib/rows";
import { fmtBytes, tildify } from "../lib/format";
import { askConfirm, toast, upsertProject, useStore } from "../store";
import { frameworkLabel } from "./FrameworkMark";
import { IconRestart, IconX } from "./Icons";
import { EnvEditor } from "./settings/EnvEditor";
import { Field, INPUT, ListInput, Section, Toggle } from "./settings/fields";
import { defaultScript, diff, localErrors, needsRestart, toForm, type Form } from "./settings/form";
import { RenameField } from "./settings/RenameField";
import { Button, IconButton, Spinner } from "./ui";

/** Raw config overrides, if core includes them on the detail response. */
type DetailWithOverrides = { overrides?: ProjectOverride };

/** Fallback when core doesn't report the idle threshold. */

export function SettingsPanel({ projectId }: { projectId: string }) {
  const project = useStore((s) => s.projects[projectId]);
  const focus = useStore((s) => s.settingsFocus);
  const allIds = useStore(useShallow((s) => Object.keys(s.projects).filter((id) => s.projects[id]!.runnable && s.projects[id]!.registryStatus === "enabled")));
  const allGroups = useStore(useShallow((s) => groupsOf(s.projects)));
  const [initial, setInitial] = useState<Form | null>(null);
  const [form, setForm] = useState<Form | null>(null);
  const [saving, setSaving] = useState(false);
  const [serverErrors, setServerErrors] = useState<ValidationIssue[]>([]);
  const [serverMessage, setServerMessage] = useState<string | null>(null);
  const panelRef = useRef<HTMLElement>(null);

  useEffect(() => {
    let cancelled = false;
    setInitial(null);
    setForm(null);
    setServerErrors([]);
    setServerMessage(null);
    const snapshot = useStore.getState().projects[projectId];
    api
      .project(projectId)
      .then((d) => {
        if (cancelled) return;
        const f = toForm(d, (d as DetailWithOverrides).overrides);
        setInitial(f);
        setForm(f);
      })
      .catch(() => {
        if (cancelled || !snapshot) return;
        const f = toForm(snapshot, undefined);
        setInitial(f);
        setForm(f);
      });
    return () => {
      cancelled = true;
    };
  }, [projectId]);

  // Move focus into the panel when it opens (unless Rename asked for its own field).
  useEffect(() => {
    if (focus !== "name") requestAnimationFrame(() => panelRef.current?.focus());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId]);

  const patch = useMemo(() => (initial && form ? diff(initial, form) : {}), [initial, form]);
  const dirty = Object.keys(patch).length > 0;
  const errors = form ? localErrors(form) : [];

  if (!project) return null;
  const close = () => useStore.setState({ settingsProjectId: null, settingsFocus: null });
  const up = <K extends keyof Form>(k: K, v: Form[K]) => setForm((f) => (f ? { ...f, [k]: v } : f));
  const live = isActive(project);
  const titleId = "gc-settings-title";

  const save = async (andRestart = false) => {
    if (!form || !dirty || errors.length) return;
    // Custom commands still get an explicit confirm. Env changes only show an inline warning,
    // but the API requires confirmCommand for them too.
    if (patch.command) {
      const ok = await askConfirm({
        title: "Run a custom command?",
        body: `This command will run in a shell on your machine whenever ${project.name} starts:\n\n${patch.command}`,
        confirmLabel: "Save",
        danger: true,
      });
      if (!ok) return;
    }
    const envChanged = patch.env !== undefined;
    setSaving(true);
    setServerErrors([]);
    setServerMessage(null);
    try {
      const updated = await api.update(projectId, patch, { confirmCommand: Boolean(patch.command) || envChanged });
      upsertProject(updated);
      setInitial(form);
      if (andRestart && live) {
        void restartProject(projectId);
      } else if (live && (updated.restartPending || needsRestart(patch))) {
        toast("ok", `Saved ${project.name}`, "Restart to apply the new settings.", { action: { label: "Restart", run: () => void restartProject(projectId) } });
      } else if (!live) {
        toast("ok", `Saved ${project.name}`, "Written to config.yaml.", { action: { label: "Start", run: () => void startProject(projectId) } });
      } else {
        toast("ok", `Saved ${project.name}`, "Written to config.yaml.");
      }
    } catch (err) {
      const issues = validationErrorsOf(err);
      setServerErrors(issues);
      setServerMessage(issues.length ? null : errorMessage(err));
    } finally {
      setSaving(false);
    }
  };

  const scripts = Object.entries(project.scripts);
  const defName = defaultScript(project);

  return (
    <aside
      ref={panelRef}
      tabIndex={-1}
      role="dialog"
      aria-labelledby={titleId}
      className="slide-in fixed top-12 right-0 bottom-0 z-30 flex w-[min(520px,94vw)] flex-col border-l border-line bg-surface shadow-pop focus:outline-none"
    >
      <div className="flex h-11 shrink-0 items-center gap-2 border-b border-line px-4">
        <h2 id={titleId} className="font-semibold">
          {project.name} <span className="text-[12px] font-normal text-faint">settings</span>
        </h2>
        {project.restartPending && (
          <button
            className="ml-1 inline-flex h-[18px] items-center gap-1 rounded bg-blue-bg px-1.5 text-[11px] font-medium text-blue-fg hover:opacity-80"
            onClick={() => void restartProject(projectId)}
            title="Saved settings take effect on the next start"
          >
            <IconRestart size={10} /> restart to apply
          </button>
        )}
        <div className="ml-auto">
          <IconButton label="Close (Esc)" onClick={close}>
            <IconX size={14} />
          </IconButton>
        </div>
      </div>

      {!form ? (
        <div className="flex flex-1 items-center justify-center text-faint">
          <Spinner size={16} />
        </div>
      ) : (
        <form
          className="min-h-0 flex-1 overflow-y-auto"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
        >
          <div className="border-b border-line bg-sunken px-4 py-2.5 text-[12px] text-muted">
            <div className="num truncate">{tildify(project.path)}</div>
            <div className="mt-0.5 text-faint">
              {frameworkLabel(project.framework)} · {project.packageManager}
              {project.nodeVersion ? ` · Node ${project.nodeVersion}` : ""} · assigned port {project.assignedPort ?? "—"}
            </div>
            {project.command && (
              <div className="num mt-1 truncate text-faint" title={project.command}>
                $ {project.command}
              </div>
            )}
            {project.detectedFrom && <div className="mt-0.5 text-faint">detected from {project.detectedFrom}</div>}
          </div>

          <RenameField project={project} autoFocus={focus === "name"} />

          <Section title="Notes">
            <textarea
              id="gc-set-notes"
              className="min-h-[64px] w-full resize-y rounded-md border border-line bg-bg px-2.5 py-1.5 text-[13px] outline-none focus:border-accent"
              placeholder="Anything to remember: what it needs running, test logins, TODOs…"
              aria-label="Notes"
              maxLength={4000}
              value={form.notes}
              onChange={(e) => up("notes", e.target.value)}
            />
          </Section>

          <Section title="Command">
            <Field label="Script" htmlFor="gc-set-script" hint="Which package.json script to run.">
              <select id="gc-set-script" value={form.script} onChange={(e) => up("script", e.target.value)} disabled={form.useCommand} className={INPUT}>
                <option value="">{defName ? `${defName} — ${project.scripts[defName]} (default)` : "Default (dev)"}</option>
                {scripts
                  .filter(([name]) => name !== defName)
                  .map(([name, cmd]) => (
                    <option key={name} value={name}>
                      {name} — {cmd}
                    </option>
                  ))}
              </select>
            </Field>
            <Field label="Custom command" hint="Runs in a shell instead of a script. PORT is set in its environment.">
              <div className="space-y-1.5">
                <Toggle checked={form.useCommand} onChange={(v) => up("useCommand", v)} label="Use a custom command" />
                {form.useCommand && (
                  <input
                    value={form.command}
                    onChange={(e) => up("command", e.target.value)}
                    placeholder="e.g. bun run serve"
                    aria-label="Custom command"
                    className={`${INPUT} num`}
                  />
                )}
              </div>
            </Field>
            <Field label="Port flag" hint="Append the framework’s --port flag. Turn off if your script handles PORT itself.">
              <Toggle checked={form.portFlag} onChange={(v) => up("portFlag", v)} label="Append port flag" />
            </Field>
          </Section>

          <Section title="Network">
            <Field label="Pinned port" htmlFor="gc-set-port" hint={`Leave empty to use the assigned port (${project.assignedPort ?? "none yet"}).`}>
              <input
                id="gc-set-port"
                value={form.port}
                onChange={(e) => up("port", e.target.value.replace(/[^\d]/g, ""))}
                inputMode="numeric"
                placeholder="e.g. 3000"
                className={`${INPUT} num w-28`}
              />
            </Field>
            <Field label="Aliases" htmlFor="gc-set-aliases" hint="Extra hostnames: alias.localhost. Comma-separated.">
              <input id="gc-set-aliases" value={form.aliases} onChange={(e) => up("aliases", e.target.value)} placeholder="e.g. docs, admin" className={INPUT} />
            </Field>
            <Field label="Preserve Host" hint="Pass the *.localhost Host header through. Turn off if the dev server blocks unknown hosts.">
              <Toggle checked={form.preserveHost} onChange={(v) => up("preserveHost", v)} label="Preserve Host header" />
              {project.hostBlocked && form.preserveHost && <p className="mt-1 text-[12px] text-warn">This server is rejecting the Host header. Turning this off should fix it.</p>}
            </Field>
            <Field label="Ready pattern" htmlFor="gc-set-ready" hint="Regex matched against log lines to mark the server ready.">
              <input id="gc-set-ready" value={form.readyPattern} onChange={(e) => up("readyPattern", e.target.value)} placeholder="e.g. ready in \d+ ms" className={`${INPUT} num`} />
            </Field>
            <Field label="Health path" htmlFor="gc-set-health" hint="GET this path to check readiness and health.">
              <input id="gc-set-health" value={form.healthPath} onChange={(e) => up("healthPath", e.target.value)} placeholder="e.g. /healthz" className={`${INPUT} num`} />
            </Field>
          </Section>

          <Section title="Environment">
            <EnvEditor rows={form.env} onChange={(env) => up("env", env)} />
            <p className="mt-1.5 text-[12px] text-faint">
              Link to other projects with <code className="num">{"${api.url}"}</code>, <code className="num">{"${api.port}"}</code> or{" "}
              <code className="num">{"${api.direct}"}</code>. Every project also gets <code className="num">GROUNDCONTROL_URL</code>, plus{" "}
              <code className="num">GROUNDCONTROL_&lt;DEP&gt;_URL</code> for each project it depends on.
            </p>
          </Section>

          <Section title="Organisation">
            <Field label="Groups" htmlFor="gc-set-groups" hint="Comma-separated tags for filters, group actions and profiles.">
              <ListInput id="gc-set-groups" value={form.groups} onChange={(v) => up("groups", v)} options={allGroups} placeholder="e.g. work, client-x" />
            </Field>
            <Field label="Depends on" htmlFor="gc-set-deps" hint="Started first, when this project starts. Their URLs are passed in as GROUNDCONTROL_<NAME>_URL.">
              <ListInput id="gc-set-deps" value={form.dependsOn} onChange={(v) => up("dependsOn", v)} options={allIds.filter((id) => id !== projectId)} placeholder="e.g. api" />
            </Field>
          </Section>

          <Section title="Lifecycle">
            <Field label="Autostart" hint="Start when Ground Control starts (e.g. after reboot).">
              <Toggle checked={form.autostart} onChange={(v) => up("autostart", v)} label="Start automatically" />
            </Field>
            <Field label="When idle" hint={`Idle means no requests through its *.localhost URL; applies after ${useStore.getState().health?.idleThresholdHours ?? 24}h idle.`}>
              <div className="inline-flex rounded-md border border-line p-0.5" role="radiogroup" aria-label="When idle">
                {(["notify", "stop", "never"] as const).map((p) => (
                  <button
                    key={p}
                    type="button"
                    role="radio"
                    aria-checked={form.idlePolicy === p}
                    onClick={() => up("idlePolicy", p)}
                    className={`rounded px-2.5 py-0.5 text-[12px] font-medium ${form.idlePolicy === p ? "bg-selected text-fg" : "text-muted hover:text-fg"}`}
                  >
                    {p === "notify" ? "Notify" : p === "stop" ? "Stop (wakeable)" : "Never"}
                  </button>
                ))}
              </div>
            </Field>
            <Field
              label="Memory limit"
              htmlFor="gc-set-mem"
              hint={
                <>
                  Ground Control restarts {project.name} when its memory (the whole process tree) goes over this. Leave empty for no limit.
                  {live && project.mem != null && <> Using {fmtBytes(project.mem)} now.</>}
                </>
              }
            >
              <div className="flex items-center gap-2">
                <input
                  id="gc-set-mem"
                  value={form.memoryRestartMB}
                  onChange={(e) => up("memoryRestartMB", e.target.value.replace(/[^\d]/g, ""))}
                  inputMode="numeric"
                  placeholder="no limit"
                  className={`${INPUT} num w-28`}
                />
                <span className="text-[12px] text-faint">MB</span>
              </div>
            </Field>
            <Field label="Agent protected" hint="AI agents (MCP) can’t stop or restart this project.">
              <Toggle checked={form.agentProtected} onChange={(v) => up("agentProtected", v)} label="Protect from agents" />
            </Field>
          </Section>
          <div className="h-4" />
        </form>
      )}

      {form && (
        <div className="shrink-0 border-t border-line bg-surface px-4 py-3">
          {(errors.length > 0 || serverErrors.length > 0 || serverMessage) && (
            <div className="mb-2.5 space-y-1" role="alert">
              {errors.map((e) => (
                <div key={e} className="rounded bg-red-bg px-2 py-1 text-[12px] text-red-fg">
                  {e}
                </div>
              ))}
              {serverErrors.map((e, i) => (
                <div key={i} className="flex gap-2 rounded bg-red-bg px-2 py-1 text-[12px] text-red-fg">
                  {e.line != null && <span className="num shrink-0 opacity-80">config.yaml:{e.line}</span>}
                  <span>{e.message}</span>
                </div>
              ))}
              {serverMessage && <div className="rounded bg-red-bg px-2 py-1 text-[12px] text-red-fg">{serverMessage}</div>}
            </div>
          )}
          <div className="flex items-center gap-2">
            <span className="text-[12px] text-faint">{dirty ? `${Object.keys(patch).length} change${Object.keys(patch).length === 1 ? "" : "s"}` : "No changes"}</span>
            <div className="ml-auto flex gap-2">
              <Button onClick={() => (dirty && initial ? setForm(initial) : close())}>{dirty ? "Reset" : "Close"}</Button>
              <Button variant={live ? "default" : "primary"} disabled={!dirty || errors.length > 0 || saving} onClick={() => void save()}>
                {saving && !live ? <Spinner /> : null} Save
              </Button>
              {live && (
                <Button variant="primary" disabled={!dirty || errors.length > 0 || saving} onClick={() => void save(true)}>
                  {saving ? <Spinner /> : <IconRestart size={12} />} Save & restart
                </Button>
              )}
            </div>
          </div>
        </div>
      )}
    </aside>
  );
}
