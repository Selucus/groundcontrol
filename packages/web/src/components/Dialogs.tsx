import { useEffect, useMemo, useRef, useState } from "react";
import type { PortListener, ProjectView } from "@groundcontrol/shared";
import { startProject, stopThenStart } from "../actions";
import { api, errorMessage } from "../lib/api";
import { tildify, truncateMiddle } from "../lib/format";
import { toast, useStore, type ConflictState } from "../store";
import { IconWarn } from "./Icons";
import { Button, Modal, Spinner } from "./ui";

/** The managed project (if any) that holds the conflicting port: same PID, a listed port, or the deepest matching cwd. */
function localHolder(c: ConflictState, projects: Record<string, ProjectView>): string | null {
  const others = Object.values(projects).filter((p) => p.id !== c.projectId && p.runnable);
  const direct = others.find((p) => (p.pid != null && p.pid === c.pid) || p.ports.includes(c.port));
  if (direct) return direct.id;
  if (!c.cwd) return null;
  const byPath = others
    .filter((p) => c.cwd === p.path || c.cwd!.startsWith(`${p.path}/`))
    .sort((a, b) => b.path.length - a.path.length);
  return byPath[0]?.id ?? null;
}

const KIND_LABEL: Partial<Record<PortListener["kind"], string>> = {
  "groundcontrol-core": "Ground Control core",
  "groundcontrol-proxy": "Ground Control’s proxy",
  system: "a system process",
};

/** §7 port conflict: Stop that project / Kill it, use another port this time, or Cancel (default). */
export function ConflictDialog() {
  const conflict = useStore((s) => s.conflict);
  if (!conflict) return null;
  return <ConflictBody key={`${conflict.projectId}:${conflict.port}:${conflict.pid}`} conflict={conflict} />;
}

function ConflictBody({ conflict }: { conflict: ConflictState }) {
  const projects = useStore((s) => s.projects);
  const project = projects[conflict.projectId];
  const [mode, setMode] = useState<"choose" | "port">("choose");
  const [port, setPort] = useState("");
  const [busy, setBusy] = useState(false);
  const [listener, setListener] = useState<PortListener | null>(null);
  const portRef = useRef<HTMLInputElement>(null);

  const local = useMemo(() => localHolder(conflict, projects), [conflict, projects]);
  const holderId = listener?.projectId ?? local;
  const holder = holderId ? projects[holderId] : undefined;
  const protectedKind = listener ? KIND_LABEL[listener.kind] : undefined;

  useEffect(() => {
    let cancelled = false;
    const near = project?.assignedPort ?? conflict.port;
    api
      .suggestPort(near)
      .then(({ port: p }) => !cancelled && setPort((cur) => cur || String(p)))
      .catch(() => !cancelled && setPort((cur) => cur || String(near + 1)));
    api
      .ports()
      .then(({ ports }) => {
        if (cancelled) return;
        setListener(ports.find((l) => l.port === conflict.port && l.pid === conflict.pid) ?? ports.find((l) => l.port === conflict.port) ?? null);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (mode === "port") requestAnimationFrame(() => portRef.current?.select());
  }, [mode]);

  const close = () => useStore.setState({ conflict: null });
  const name = project?.name ?? conflict.projectId;

  const killAndStart = async () => {
    setBusy(true);
    try {
      await api.killPort(conflict.port, conflict.pid);
      toast("ok", `Killed ${conflict.command} (PID ${conflict.pid})`);
      close();
      await startProject(conflict.projectId);
    } catch (err) {
      toast("error", `Couldn't kill PID ${conflict.pid}`, errorMessage(err));
      setBusy(false);
    }
  };

  const stopHolder = async () => {
    if (!holder) return;
    setBusy(true);
    close();
    await stopThenStart(holder.id, conflict.projectId);
  };

  const useOther = async () => {
    const n = Number(port);
    if (!Number.isInteger(n) || n < 1 || n > 65535) return;
    close();
    await startProject(conflict.projectId, n);
  };

  const cwd = conflict.cwd ? tildify(conflict.cwd) : null;
  const owner = holder ? (
    <span className="font-medium text-fg">{holder.name}</span>
  ) : protectedKind ? (
    <span className="font-medium text-fg">{protectedKind}</span>
  ) : (
    <span className="font-medium text-fg">{conflict.command}</span>
  );

  return (
    <Modal onClose={close} width={520} labelledBy="gc-conflict-title">
      <div className="p-4">
        <div className="mb-3 flex items-start gap-3">
          <span className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-full bg-yellow-bg text-yellow-fg">
            <IconWarn size={14} />
          </span>
          <div className="min-w-0">
            <h2 id="gc-conflict-title" className="text-[14px] font-semibold">
              Can’t start {name}
            </h2>
            <p className="mt-1 text-muted">
              Port <span className="num text-fg">{conflict.port}</span> is in use by {owner}
              {holder ? " (a project Ground Control manages)" : null} · PID <span className="num">{conflict.pid}</span>
              {!holder && conflict.command && protectedKind ? <span className="text-faint"> ({conflict.command})</span> : null}
            </p>
            {cwd && (
              <p className="num mt-1 truncate text-[12px] text-faint" title={cwd}>
                {truncateMiddle(cwd, 56)}
              </p>
            )}
          </div>
        </div>
        {mode === "port" ? (
          <form
            className="flex items-center gap-2 rounded-lg border border-line bg-sunken p-2.5"
            onSubmit={(e) => {
              e.preventDefault();
              void useOther();
            }}
          >
            <label htmlFor="gc-conflict-port" className="text-[13px] text-muted">
              Start this time on port
            </label>
            <input
              id="gc-conflict-port"
              ref={portRef}
              value={port}
              placeholder="…"
              onChange={(e) => setPort(e.target.value.replace(/[^\d]/g, ""))}
              className="num h-7 w-24 rounded-md border border-line bg-surface px-2 focus:border-line-strong focus:outline-none"
            />
            <Button type="submit" variant="primary" className="ml-auto" disabled={!port}>
              Start
            </Button>
          </form>
        ) : (
          <p className="text-[12px] text-faint">
            {protectedKind ? `Ground Control won’t kill ${protectedKind}. ` : ""}“Another port” only applies to this run; the assigned port stays {project?.assignedPort ?? conflict.port}.
          </p>
        )}
      </div>
      <div className="flex flex-wrap justify-end gap-2 border-t border-line px-4 py-3">
        <Button onClick={close} data-autofocus>
          Cancel
        </Button>
        {mode === "choose" && (
          <Button onClick={() => setMode("port")} title="Start on a different port for this run only">
            {port ? `Use :${port} this time` : "Use another port this time"}
          </Button>
        )}
        {holder ? (
          <Button variant="primary" disabled={busy} onClick={() => void stopHolder()}>
            {busy && <Spinner />} Stop {holder.name}, start {name}
          </Button>
        ) : !protectedKind ? (
          <Button variant="danger" disabled={busy} onClick={() => void killAndStart()}>
            {busy && <Spinner />} Kill it and start
          </Button>
        ) : null}
      </div>
    </Modal>
  );
}

export function ConfirmDialog() {
  const confirm = useStore((s) => s.confirm);
  const [text, setText] = useState("");
  useEffect(() => setText(confirm?.input?.value ?? ""), [confirm]);
  if (!confirm) return null;
  const input = confirm.input;
  const submit = () => confirm.resolve(true, input ? text : undefined);
  return (
    <Modal onClose={() => confirm.resolve(false)} width={420} labelledBy="gc-confirm-title">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (!input || text.trim()) submit();
        }}
      >
        <div className="p-4">
          <h2 id="gc-confirm-title" className="text-[14px] font-semibold">
            {confirm.title}
          </h2>
          {confirm.body && <p className="mt-1.5 whitespace-pre-wrap text-muted [&]:break-words">{confirm.body}</p>}
          {input && (
            <>
              <input
                className="mt-3 h-8 w-full rounded-md border border-line bg-bg px-2.5 text-[13px] outline-none focus:border-accent"
                value={text}
                placeholder={input.placeholder}
                aria-label={confirm.title}
                maxLength={48}
                data-autofocus
                onChange={(e) => setText(e.target.value)}
              />
              {!!input.suggestions?.length && (
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {input.suggestions.map((s) => (
                    <button key={s} type="button" className="rounded-md border border-line px-2 py-0.5 text-[12px] text-muted hover:bg-hover hover:text-fg" onClick={() => setText(s)}>
                      {s}
                    </button>
                  ))}
                </div>
              )}
            </>
          )}
        </div>
        <div className="flex justify-end gap-2 border-t border-line px-4 py-3">
          {/* Destructive confirms default to Cancel; the rest to the confirm button. */}
          <Button onClick={() => confirm.resolve(false)} data-autofocus={confirm.danger ? true : undefined}>
            Cancel
          </Button>
          <Button
            type="submit"
            variant={confirm.danger ? "danger" : "primary"}
            disabled={!!input && !text.trim()}
            data-autofocus={confirm.danger || input ? undefined : true}
          >
            {confirm.confirmLabel}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
