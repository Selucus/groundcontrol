import { useState } from "react";
import { api, errorMessage } from "../lib/api";
import { selectOnboarding } from "../lib/rows";
import { toast, useStore } from "../store";
import { IconCheck, IconLock } from "./Icons";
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
export function TrustBanner({ variant = "bar" }: { variant?: "bar" | "card" }) {
  const health = useStore((s) => s.health);
  // The first-run view shows the card version instead of the bar.
  const onboarding = useStore((s) => s.view === "projects" && selectOnboarding(s));
  const [hidden, setHidden] = useState(dismissed);
  const [busy, setBusy] = useState(false);
  if (variant === "card") return health ? <TrustCard busy={busy} trusted={health.https.enabled ? health.https.trusted : null} onTrust={() => void trust()} /> : null;
  if (!health || !health.https.enabled || health.https.trusted !== false || hidden || onboarding) return null;

  async function trust() {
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
  }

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

/** The HTTPS step of the first-run view. `trusted` is null when HTTPS is off. */
function TrustCard({ busy, trusted, onTrust }: { busy: boolean; trusted: boolean | null; onTrust: () => void }) {
  return (
    <section className="rounded-lg border border-line bg-surface p-4" aria-labelledby="trust-title">
      <div className="mb-1 flex items-center gap-2">
        <IconLock size={13} className="text-muted" />
        <h2 id="trust-title" className="text-[13px] font-semibold">
          Trust HTTPS
        </h2>
        {trusted && (
          <span className="ml-auto flex items-center gap-1 text-[12px] text-ok">
            <IconCheck size={12} /> Trusted
          </span>
        )}
      </div>
      {trusted === null ? (
        <p className="text-[12.5px] text-muted">HTTPS is off, so projects use plain http:// URLs.</p>
      ) : trusted ? (
        <p className="text-[12.5px] text-muted">Every https://*.localhost project opens without a warning. Firefox keeps its own list: restart it if it still warns.</p>
      ) : (
        <>
          <p className="mb-3 text-[12.5px] text-muted">
            Your browser warns on project URLs until it trusts Ground Control's local certificate. One approval covers every project, now and later.
          </p>
          <div className="flex items-center gap-3">
            <Button variant="primary" size="sm" disabled={busy} onClick={onTrust}>
              {busy && <Spinner size={11} />} Trust certificate
            </Button>
            {busy ? <span className="text-[12px] text-muted">Approve the macOS prompt…</span> : <span className="num text-faint">or: gctl trust</span>}
          </div>
        </>
      )}
    </section>
  );
}
