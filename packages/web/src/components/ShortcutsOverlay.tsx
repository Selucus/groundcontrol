import { useStore } from "../store";
import { Kbd, Modal } from "./ui";
import { STATUS_KEY, StatusDot } from "./StatusDot";

const GROUPS: { title: string; keys: [string[], string][] }[] = [
  {
    title: "Anywhere",
    keys: [
      [["⌘", "K"], "Command palette"],
      [["/"], "Search projects"],
      [["?"], "This list"],
      [["Esc"], "Close the top panel or dialog"],
    ],
  },
  {
    title: "Project list",
    keys: [
      [["j"], "Next project (also switches open logs)"],
      [["k"], "Previous project"],
      [["s"], "Start / stop"],
      [["r"], "Restart"],
      [["o"], "Open in browser"],
      [["l"], "Logs"],
      [["t"], "Open terminal in project"],
      [["⏎"], "Logs"],
      [["e"], "Settings"],
    ],
  },
  {
    title: "Logs",
    keys: [
      [["⌘", "F"], "Find"],
      [["⏎"], "Next match"],
      [["⇧", "⏎"], "Previous match"],
    ],
  },
];

export function ShortcutsOverlay() {
  const open = useStore((s) => s.shortcutsOpen);
  if (!open) return null;
  const close = () => useStore.setState({ shortcutsOpen: false });
  return (
    <Modal onClose={close} width={580} labelledBy="gc-shortcuts-title">
      <div className="flex items-center border-b border-line px-4 py-3">
        <h2 id="gc-shortcuts-title" className="text-[14px] font-semibold">
          Keyboard shortcuts
        </h2>
        <button className="ml-auto text-[12px] text-muted hover:text-fg" onClick={close} data-autofocus>
          Close <Kbd>esc</Kbd>
        </button>
      </div>
      <div className="grid grid-cols-2 gap-x-6 gap-y-4 p-4">
        {GROUPS.map((g) => (
          <section key={g.title} className={g.title === "Project list" ? "row-span-2" : ""}>
            <h3 className="mb-1.5 text-[11px] font-medium tracking-wide text-faint uppercase">{g.title}</h3>
            <dl className="space-y-1">
              {g.keys.map(([keys, label]) => (
                <div key={label + keys.join()} className="flex items-center gap-2 text-[12px]">
                  <dt className="flex w-14 shrink-0 gap-0.5">
                    {keys.map((k) => (
                      <Kbd key={k}>{k}</Kbd>
                    ))}
                  </dt>
                  <dd className="text-muted">{label}</dd>
                </div>
              ))}
            </dl>
          </section>
        ))}
      </div>
      <section className="border-t border-line px-4 py-3">
        <h3 className="mb-1.5 text-[11px] font-medium tracking-wide text-faint uppercase">Status colours</h3>
        <dl className="grid grid-cols-2 gap-x-6 gap-y-1">
          {STATUS_KEY.map((k) => (
            <div key={k.status} className="flex items-center gap-2 text-[12px]">
              <dt className="flex w-[88px] shrink-0 items-center gap-2">
                <StatusDot status={k.status} title={k.label} />
                <span>{k.label}</span>
              </dt>
              <dd className="truncate text-muted">{k.meaning}</dd>
            </div>
          ))}
        </dl>
        <p className="mt-2 text-[11px] text-faint">Hover a project’s dot for the details, e.g. “Unhealthy · HTTP 503”.</p>
      </section>
    </Modal>
  );
}
