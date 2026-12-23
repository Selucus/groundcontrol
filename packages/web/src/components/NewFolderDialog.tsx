import { useMemo, useState } from "react";
import { moveToFolder } from "../actions";
import { foldersOf, inMainList } from "../lib/rows";
import { tildify } from "../lib/format";
import { useStore } from "../store";
import { IconFolderPlus, IconSearch } from "./Icons";
import { Button, Modal } from "./ui";

/** "New folder": a name and the projects to put in it (folders exist only while they hold projects). */
export function NewFolderDialog() {
  const state = useStore((s) => s.newFolder);
  if (!state) return null;
  return <NewFolderBody initial={state.ids} />;
}

function NewFolderBody({ initial }: { initial: string[] }) {
  const projects = useStore((s) => s.projects);
  const [name, setName] = useState("");
  const [filter, setFilter] = useState("");
  const [picked, setPicked] = useState<Set<string>>(() => new Set(initial));
  const [busy, setBusy] = useState(false);

  // Top-level projects only: monorepo apps move with their root.
  const candidates = useMemo(() => {
    const all = Object.values(projects).filter(inMainList);
    const ids = new Set(all.map((p) => p.id));
    return all.filter((p) => !p.parentId || !ids.has(p.parentId)).sort((a, b) => a.name.localeCompare(b.name));
  }, [projects]);
  const existing = useMemo(() => foldersOf(projects), [projects]);
  const shown = useMemo(() => {
    const q = filter.trim().toLowerCase();
    return q ? candidates.filter((p) => `${p.name} ${p.path} ${p.folder ?? ""}`.toLowerCase().includes(q)) : candidates;
  }, [candidates, filter]);

  const trimmed = name.trim();
  const merging = existing.find((f) => f.toLowerCase() === trimmed.toLowerCase());
  const close = () => useStore.setState({ newFolder: null });
  const toggle = (id: string) =>
    setPicked((cur) => {
      const next = new Set(cur);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  const canCreate = trimmed.length > 0 && picked.size > 0 && !busy;

  const submit = async () => {
    if (!canCreate) return;
    setBusy(true);
    // Keep the existing folder's spelling when the name matches one case-insensitively.
    await moveToFolder([...picked], merging ?? trimmed);
    close();
  };

  return (
    <Modal onClose={close} width={480} labelledBy="gc-new-folder-title">
      <form
        className="p-4"
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <div className="mb-3 flex items-center gap-2">
          <IconFolderPlus size={15} className="text-muted" />
          <h2 id="gc-new-folder-title" className="text-[14px] font-semibold">
            New folder
          </h2>
        </div>
        <label htmlFor="gc-new-folder-name" className="mb-1 block text-[12px] font-medium text-muted">
          Name
        </label>
        <input
          id="gc-new-folder-name"
          autoFocus
          value={name}
          onChange={(e) => setName(e.target.value)}
          placeholder="e.g. University, Work, Side projects"
          maxLength={60}
          className="h-8 w-full rounded-md border border-line bg-sunken px-2.5 text-[13px] outline-none focus:border-accent"
        />
        {merging && <p className="mt-1 text-[12px] text-faint">A folder called “{merging}” exists; the projects you pick are added to it.</p>}

        <div className="mt-3 mb-1 flex items-center justify-between">
          <span className="text-[12px] font-medium text-muted">
            Projects <span className="num text-faint">· {picked.size} selected</span>
          </span>
          {candidates.length > 8 && (
            <span className="relative">
              <IconSearch size={11} className="pointer-events-none absolute top-1/2 left-2 -translate-y-1/2 text-faint" />
              <input
                aria-label="Filter projects"
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
                placeholder="Filter"
                className="h-6 w-36 rounded-md border border-line bg-sunken pr-2 pl-6 text-[12px] outline-none focus:border-accent"
              />
            </span>
          )}
        </div>
        <div role="group" aria-label="Projects to put in the folder" className="max-h-[38vh] overflow-auto rounded-lg border border-line">
          {shown.length === 0 ? (
            <p className="px-3 py-4 text-center text-[12px] text-faint">{candidates.length ? "No projects match." : "No projects yet."}</p>
          ) : (
            shown.map((p) => (
              <label key={p.id} className="flex h-8 cursor-pointer items-center gap-2.5 border-b border-line px-3 text-[13px] last:border-b-0 hover:bg-hover">
                <input type="checkbox" checked={picked.has(p.id)} onChange={() => toggle(p.id)} className="accent-[var(--accent)]" />
                <span className="truncate font-medium">{p.name}</span>
                <span className="min-w-0 flex-1 truncate text-[11px] text-faint" title={tildify(p.path)}>
                  {tildify(p.path)}
                </span>
                {p.folder && <span className="shrink-0 rounded bg-surface-2 px-1.5 text-[11px] text-muted">in {p.folder}</span>}
              </label>
            ))
          )}
        </div>

        <div className="mt-4 flex items-center gap-2">
          <p className="mr-auto text-[11px] text-faint">Tip: drag a project onto a folder to move it.</p>
          <Button onClick={close}>Cancel</Button>
          <Button type="submit" variant="primary" disabled={!canCreate}>
            {merging ? "Add to folder" : "Create folder"}
          </Button>
        </div>
      </form>
    </Modal>
  );
}
