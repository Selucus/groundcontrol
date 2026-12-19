import { useMemo, useState } from "react";
import { rescan } from "../actions";
import { toast, useStore } from "../store";
import { DockGlyph, IconCheck, IconCopy, IconFolder, IconPlug, IconRefresh } from "../components/Icons";
import { ScanFolders } from "../components/ScanFolders";
import { TrustBanner } from "../components/TrustBanner";
import { Button, Spinner } from "../components/ui";
import { DiscoveredTable, enableMany, nest } from "./InboxView";

/** The MCP snippets. `groundcontrol-mcp` is on PATH after any install; `gctl mcp-config` prints absolute paths. */
const AGENT_SNIPPETS = {
  claude: { label: "Claude Code", code: "claude mcp add groundcontrol -- groundcontrol-mcp" },
  json: {
    label: "JSON (Cursor, Claude Desktop, …)",
    code: `{
  "mcpServers": {
    "groundcontrol": { "command": "groundcontrol-mcp" }
  }
}`,
  },
} as const;

/**
 * First run: nothing is enabled yet. Explains Ground Control in two lines and walks through
 * the four things worth doing: pick projects, check scan folders, trust HTTPS, connect an agent.
 */
export function Onboarding() {
  const projects = useStore((s) => s.projects);
  const items = useMemo(() => nest(Object.values(projects).filter((p) => p.registryStatus === "discovered")), [projects]);
  // Everything starts ticked; the user unticks what they don't want.
  const [unpicked, setUnpicked] = useState<Record<string, boolean>>({});
  const picked = useMemo(() => Object.fromEntries(items.map(({ p }) => [p.id, !unpicked[p.id]])), [items, unpicked]);
  const setPicked = (next: Record<string, boolean>) => setUnpicked(Object.fromEntries(Object.entries(next).map(([id, on]) => [id, !on])));
  const [busy, setBusy] = useState<Record<string, boolean>>({});
  const [all, setAll] = useState(false);
  const selected = items.map(({ p }) => p).filter((p) => picked[p.id]);

  const run = async (id: string, fn: () => Promise<unknown>) => {
    setBusy((b) => ({ ...b, [id]: true }));
    await fn();
    setBusy((b) => ({ ...b, [id]: false }));
  };

  const enable = async () => {
    setAll(true);
    const n = await enableMany(selected);
    setAll(false);
    if (n) toast("ok", `Enabled ${n} project${n === 1 ? "" : "s"}`, "Nothing was started. Press ▶ on one to start it.");
  };

  return (
    <div className="min-h-0 flex-1 overflow-auto">
      <div className="mx-auto max-w-[1280px] px-4 pt-8 pb-10 sm:px-6">
        <header className="mb-7 flex items-start gap-4">
          <div className="hidden shrink-0 sm:block">
            <DockGlyph size={40} />
          </div>
          <div className="min-w-0">
            <h1 className="text-[20px] font-semibold tracking-tight">Welcome to Ground Control</h1>
            <p className="mt-1 max-w-[680px] text-[13.5px] leading-relaxed text-muted">
              Ground Control runs your local dev servers in the background, each on a port that never changes and at its own{" "}
              <span className="num text-fg">https://&lt;name&gt;.localhost</span> address. Start, stop and watch them from here, the{" "}
              <span className="num text-fg">gctl</span> command or your AI agent.
            </p>
          </div>
        </header>

        <div className="grid gap-5 lg:grid-cols-[minmax(0,1fr)_minmax(320px,380px)]">
          <section aria-labelledby="pick-title" className="min-w-0">
            <div className="mb-2.5 flex flex-wrap items-end gap-x-4 gap-y-2">
              <div className="min-w-0">
                <h2 id="pick-title" className="flex items-center gap-2 text-[14px] font-semibold">
                  <Step n={1} /> Choose your projects
                </h2>
                <p className="mt-0.5 text-[12.5px] text-muted">
                  {items.length
                    ? `Found ${items.length} in your scan folders. Enabling gives each a stable port and URL; it doesn't start anything.`
                    : "Nothing found in your scan folders yet."}
                </p>
              </div>
              <div className="ml-auto flex items-center gap-2">
                <Button onClick={() => void rescan()}>
                  <IconRefresh size={12} /> Rescan
                </Button>
                {items.length > 0 && (
                  <Button variant="primary" disabled={!selected.length || all} onClick={() => void enable()}>
                    {all && <Spinner />} Enable {selected.length === items.length ? "all " : ""}
                    {selected.length} project{selected.length === 1 ? "" : "s"}
                  </Button>
                )}
              </div>
            </div>
            {items.length ? (
              <DiscoveredTable compact className="max-h-[min(620px,70vh)] overflow-y-auto" items={items} picked={picked} setPicked={setPicked} busy={busy} all={all} run={run} />
            ) : (
              <div className="rounded-lg border border-dashed border-line-strong px-6 py-10 text-center text-muted">
                <IconFolder size={18} className="mx-auto mb-2 text-faint" />
                Ground Control looks for apps (a <span className="num">package.json</span> with a dev script, or a Python web app) in your scan folders.
                <br />
                Add the folder where you keep your code in step 2.
              </div>
            )}
          </section>

          <aside className="flex min-w-0 flex-col gap-5">
            <section aria-labelledby="folders-title">
              <h2 id="folders-title" className="mb-2.5 flex items-center gap-2 text-[14px] font-semibold">
                <Step n={2} /> Scan folders
              </h2>
              <ScanFolders />
            </section>
            <section aria-labelledby="https-title">
              <h2 id="https-title" className="mb-2.5 flex items-center gap-2 text-[14px] font-semibold">
                <Step n={3} /> HTTPS
              </h2>
              <TrustBanner variant="card" />
            </section>
            <section aria-labelledby="agent-title">
              <h2 id="agent-title" className="mb-2.5 flex items-center gap-2 text-[14px] font-semibold">
                <Step n={4} /> Connect your AI agent
              </h2>
              <AgentCard />
            </section>
          </aside>
        </div>
      </div>
    </div>
  );
}

function Step({ n }: { n: number }) {
  return (
    <span className="num inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-accent-soft text-[11px] font-semibold text-accent" aria-hidden>
      {n}
    </span>
  );
}

function AgentCard() {
  const [tab, setTab] = useState<keyof typeof AGENT_SNIPPETS>("claude");
  const [copied, setCopied] = useState(false);
  const snippet = AGENT_SNIPPETS[tab];
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(snippet.code);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      toast("error", "Couldn't copy", "Select the text and copy it instead.");
    }
  };
  return (
    <div className="overflow-hidden rounded-lg border border-line bg-surface">
      <div className="flex items-start gap-2 px-4 pt-3.5 pb-3">
        <IconPlug size={13} className="mt-0.5 shrink-0 text-muted" />
        <p className="text-[12.5px] text-muted">Let Claude Code, Cursor and other MCP clients start a project and get a working URL in one call.</p>
      </div>
      <div className="flex gap-1 border-y border-line bg-sunken px-2 pt-1.5" role="tablist" aria-label="Agent">
        {(Object.keys(AGENT_SNIPPETS) as (keyof typeof AGENT_SNIPPETS)[]).map((k) => (
          <button
            key={k}
            role="tab"
            aria-selected={tab === k}
            className={`-mb-px rounded-t-md border px-2.5 py-1 text-[12px] ${tab === k ? "border-line border-b-surface bg-surface font-medium text-fg" : "border-transparent text-muted hover:text-fg"}`}
            onClick={() => setTab(k)}
          >
            {AGENT_SNIPPETS[k].label}
          </button>
        ))}
      </div>
      <div className="relative">
        <pre className="num px-4 py-3 pr-11 text-[12px] leading-relaxed whitespace-pre-wrap text-fg [overflow-wrap:anywhere]" role="tabpanel">
          {snippet.code}
        </pre>
        <button
          className="absolute top-2 right-2 inline-flex h-6 w-6 items-center justify-center rounded-md text-muted hover:bg-hover hover:text-fg"
          aria-label="Copy"
          title="Copy"
          onClick={() => void copy()}
        >
          {copied ? <IconCheck size={13} className="text-ok" /> : <IconCopy size={13} />}
        </button>
      </div>
      <p className="border-t border-line px-4 py-2 text-[12px] text-faint">
        App can't find <span className="num">groundcontrol-mcp</span>? Run <span className="num text-muted">gctl mcp-config</span> for a version with full paths.
      </p>
    </div>
  );
}
