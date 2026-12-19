import { useState } from "react";
import { api, errorMessage } from "../lib/api";
import { toast, useStore } from "../store";
import { Button, Spinner } from "./ui";

const DISMISS_KEY = "groundcontrol.trustBanner.dismissed";

function dismissed(): boolean {
  try {
    return sessionStorage.getItem(DISMISS_KEY) === "1";
  } catch {
    return false;
  }
}

/**
 * Shown while HTTPS is on but the local CA isn't trusted: every project URL would
 * otherwise show a browser warning. One click (plus macOS's own approval) fixes all
 * current and future projects.
 */
export function TrustBanner() {
  const health = useStore((s) => s.health);
  const [hidden, setHidden] = useState(dismissed);
  const [busy, setBusy] = useState(false);
  if (!health || !health.https.enabled || health.https.trusted !== false || hidden) return null;

  const trust = async () => {
    setBusy(true);
    try {
      const r = await api.trustHttps();
      if (r.ok) {
        toast("ok", "HTTPS trusted", "Every *.localhost project now loads without a warning. Restart Firefox if it still warns.");
        useStore.setState((s) => (s.health ? { health: { ...s.health, https: { ...s.health.https, trusted: true } } } : {}));
      }
    } catch (err) {
      const body = (err as { body?: { error?: string; manual?: string } }).body;
      toast("error", body?.error ?? "Couldn't trust the certificate", body?.manual ? `You can also run: ${body.manual}` : errorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div role="status" className="flex shrink-0 items-center gap-3 border-b border-line bg-yellow-bg px-4 py-2 text-[12.5px] text-yellow-fg">
      <span className="min-w-0 flex-1">
        <span className="font-medium">HTTPS isn't trusted yet,</span> so your browser warns on every project URL. Trust Ground Control's local
        certificate once and it covers every project, including new ones.
      </span>
      {busy && (
        <span className="flex shrink-0 items-center gap-1.5 text-[12px]">
          <Spinner size={11} /> Approve the macOS prompt…
        </span>
      )}
      <Button size="sm" disabled={busy} onClick={() => void trust()}>
        Trust certificate
      </Button>
      <button
        className="shrink-0 text-[12px] opacity-70 hover:opacity-100"
        onClick={() => {
          try {
            sessionStorage.setItem(DISMISS_KEY, "1");
          } catch {
            /* ignore */
          }
          setHidden(true);
        }}
      >
        Later
      </button>
    </div>
  );
}
