import { useCallback, useEffect, useState } from "react";
import { api, errorMessage } from "../lib/api";
import { refreshProjects } from "../connection";
import { toast, useStore } from "../store";
import { IconX } from "./Icons";
import { Button, Spinner } from "./ui";

type Data = Awaited<ReturnType<typeof api.scanRoots>>;

/**
 * The folders Ground Control scans, with one-click "Add" for folders elsewhere under ~
 * that look like they hold projects, and a field for any other path.
 */
export function ScanFolders({ className = "" }: { className?: string }) {
  const [data, setData] = useState<Data | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [custom, setCustom] = useState("");

  const load = useCallback(() => {
    api.scanRoots().then(setData, () => setData(null));
  }, []);
  useEffect(load, [load]);

  const add = async (dir: string) => {
    setBusy(dir);
    try {
      const r = await api.addScanRoot(dir);
      setCustom("");
      const n = r.found.length;
      const detail = r.pending
        ? "Still scanning. If macOS asks whether node can access this folder, allow it; new projects will appear in the inbox."
        : n
          ? `Found ${n} new project${n === 1 ? "" : "s"}`
          : "No new projects found there";
      toast("ok", `Now scanning ${dir}`, detail, {
        action: n ? { label: "Review", run: () => useStore.setState({ view: "inbox" }) } : undefined,
      });
      void refreshProjects();
      load();
    } catch (err) {
      toast("error", "Couldn't add folder", errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  const remove = async (dir: string) => {
    setBusy(dir);
    try {
      await api.removeScanRoot(dir);
      toast("ok", `Stopped scanning ${dir}`, "Projects already enabled there keep working only if added by path.");
      void refreshProjects();
      load();
    } catch (err) {
      toast("error", "Couldn't remove folder", errorMessage(err));
    } finally {
      setBusy(null);
    }
  };

  if (!data) return null;
  return (
    <section className={`overflow-hidden rounded-lg border border-line bg-surface text-left ${className}`} aria-label="Scan folders">
      <div className="border-b border-line px-3 py-1.5 text-[11px] font-medium tracking-wide text-faint uppercase">Scan folders</div>
      {data.roots.map((r) => (
        <div key={r.path} className="group flex h-8 items-center gap-2 border-b border-line px-3 last:border-b-0">
          <span className="num min-w-0 flex-1 truncate">{r.path}</span>
          {!r.exists && <span className="text-[12px] text-bad">not found</span>}
          {data.roots.length > 1 && (
            <button
              className="rounded p-0.5 text-faint opacity-0 group-hover:opacity-100 hover:text-fg focus:opacity-100"
              title={`Stop scanning ${r.path}`}
              aria-label={`Stop scanning ${r.path}`}
              disabled={busy !== null}
              onClick={() => void remove(r.path)}
            >
              {busy === r.path ? <Spinner size={11} /> : <IconX size={11} />}
            </button>
          )}
        </div>
      ))}
      {data.suggestions.length > 0 && (
        <>
          <div className="border-y border-line bg-sunken px-3 py-1.5 text-[12px] text-muted">Not scanned yet, but these look like they hold projects:</div>
          {data.suggestions.map((s) => (
            <div key={s.path} className="flex items-center gap-3 border-b border-line px-3 py-1.5 last:border-b-0">
              <div className="min-w-0 flex-1">
                <div className="num truncate">{s.path}</div>
                <div className="truncate text-[12px] text-faint">
                  {s.projects} projects · {s.examples.join(", ")}
                  {s.projects > s.examples.length ? ", …" : ""}
                </div>
              </div>
              <Button size="sm" disabled={busy !== null} onClick={() => void add(s.path)}>
                {busy === s.path && <Spinner />} Add
              </Button>
            </div>
          ))}
        </>
      )}
      <form
        className="flex items-center gap-2 border-t border-line px-3 py-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (custom.trim()) void add(custom.trim());
        }}
      >
        <input
          className="num h-7 min-w-0 flex-1 rounded-md border border-line bg-bg px-2 text-[12px] outline-none focus:border-accent"
          placeholder="~/path/to/folder"
          aria-label="Folder to scan"
          value={custom}
          onChange={(e) => setCustom(e.target.value)}
        />
        <Button size="sm" type="submit" disabled={!custom.trim() || busy !== null}>
          {busy === custom.trim() && <Spinner />} Add folder
        </Button>
      </form>
    </section>
  );
}
