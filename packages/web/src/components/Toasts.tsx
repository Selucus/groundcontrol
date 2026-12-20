import { useEffect, useState } from "react";
import { dismissToast, useStore } from "../store";
import { reconnectNow } from "../connection";
import { IconCheck, IconInfo, IconWarn, IconX } from "./Icons";
import { Spinner } from "./ui";

export function Toasts() {
  const toasts = useStore((s) => s.toasts);
  // Side panels own the bottom-right corner (Save buttons); move toasts out of their way.
  const panelOpen = useStore((s) => !!(s.logProjectId || s.settingsProjectId));
  return (
    <div className={`pointer-events-none fixed bottom-4 z-[60] ${panelOpen ? "left-4" : "right-4"} flex w-[340px] max-w-[calc(100vw-32px)] flex-col gap-2`} role="status" aria-live="polite">
      {toasts.map((t) => (
        <div key={t.id} className="pop-in pointer-events-auto flex items-start gap-2.5 rounded-lg border border-line bg-surface px-3 py-2.5 shadow-pop">
          <span className={`mt-0.5 ${t.kind === "ok" ? "text-ok" : t.kind === "error" ? "text-bad" : t.kind === "pending" ? "text-faint" : "text-accent"}`}>
            {t.kind === "error" ? <IconWarn size={13} /> : t.kind === "pending" ? <Spinner size={13} /> : t.kind === "info" ? <IconInfo size={13} /> : <IconCheck size={13} />}
          </span>
          <div className="min-w-0 flex-1">
            <div className="text-[13px] font-medium">{t.text}</div>
            {t.detail && <div className="mt-0.5 text-[12px] break-words whitespace-pre-line text-muted">{t.detail}</div>}
          </div>
          {t.action && (
            <button
              className="-my-0.5 h-6 shrink-0 rounded-md border border-line px-2 text-[12px] font-medium text-fg hover:bg-hover"
              onClick={() => {
                dismissToast(t.id);
                t.action!.run();
              }}
            >
              {t.action.label}
            </button>
          )}
          <button className="mt-0.5 text-faint hover:text-fg" onClick={() => dismissToast(t.id)} aria-label="Dismiss">
            <IconX size={12} />
          </button>
        </div>
      ))}
    </div>
  );
}

export function OfflineBanner() {
  const connected = useStore((s) => s.connected);
  const ever = useStore((s) => s.everConnected);
  // Don't flash the banner during the first quick connect.
  const [grace, setGrace] = useState(true);
  useEffect(() => {
    const t = setTimeout(() => setGrace(false), 1500);
    return () => clearTimeout(t);
  }, []);
  // Ignore blips: only show once the connection has been down for 2s.
  const [down, setDown] = useState(false);
  useEffect(() => {
    if (connected) return setDown(false);
    const t = setTimeout(() => setDown(true), 2000);
    return () => clearTimeout(t);
  }, [connected]);
  if (connected || !down || (!ever && grace)) return null;
  return (
    <div className="flex h-8 shrink-0 items-center justify-center gap-2 border-b border-line bg-red-bg text-[12px] text-red-fg">
      <Spinner size={11} />
      {ever ? "Core unreachable. Reconnecting…" : "Connecting to Ground Control core…"}
      <span className="text-red-fg/70">Is it running? Try</span>
      <code className="num rounded bg-surface/50 px-1">groundcontrol status</code>
      <button className="ml-2 underline hover:no-underline" onClick={reconnectNow}>
        Retry now
      </button>
    </div>
  );
}
