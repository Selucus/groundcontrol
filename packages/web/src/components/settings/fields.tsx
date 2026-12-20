import { useId, useRef, useState, type ReactNode } from "react";

export const INPUT =
  "h-7 w-full rounded-md border border-line bg-bg px-2 text-[13px] placeholder:text-faint focus:border-line-strong focus:outline-none disabled:opacity-50";

export function Section({ title, children }: { title: string; children: ReactNode }) {
  const id = useId();
  return (
    <section className="border-b border-line px-4 py-3" aria-labelledby={id}>
      <h3 id={id} className="mb-2 text-[11px] font-medium tracking-wide text-faint uppercase">
        {title}
      </h3>
      <div className="space-y-3">{children}</div>
    </section>
  );
}

/** A labelled row. Pass `htmlFor` for a single input; group controls label themselves. */
export function Field({ label, hint, htmlFor, children }: { label: string; hint?: ReactNode; htmlFor?: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[120px_1fr] items-start gap-3">
      {htmlFor ? (
        <label htmlFor={htmlFor} className="pt-1 text-[13px] text-muted">
          {label}
        </label>
      ) : (
        <span className="pt-1 text-[13px] text-muted">{label}</span>
      )}
      <div className="min-w-0">
        {children}
        {hint && <p className="mt-1 text-[11px] text-faint">{hint}</p>}
      </div>
    </div>
  );
}

export function Toggle({ checked, onChange, label }: { checked: boolean; onChange: (v: boolean) => void; label: string }) {
  return (
    <label className="inline-flex cursor-pointer items-center gap-2 pt-1 text-[13px]">
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        aria-label={label}
        onClick={() => onChange(!checked)}
        className={`relative h-4 w-7 shrink-0 rounded-full transition-colors ${checked ? "bg-accent" : "bg-line-strong"}`}
      >
        <span className={`absolute top-0.5 h-3 w-3 rounded-full bg-white shadow transition-all ${checked ? "left-3.5" : "left-0.5"}`} />
      </button>
      <span className="text-fg">{label}</span>
    </label>
  );
}

/**
 * Comma-separated list input with suggestions for the token being typed
 * (existing groups, project ids…). ↑/↓ to move, Enter or Tab to complete.
 */
export function ListInput({
  id,
  value,
  onChange,
  options,
  placeholder,
}: {
  id: string;
  value: string;
  onChange: (v: string) => void;
  options: string[];
  placeholder?: string;
}) {
  const [open, setOpen] = useState(false);
  const [hi, setHi] = useState(0);
  const [up, setUp] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const openList = () => {
    // Open upwards when there's no room below (e.g. near the panel's footer).
    const r = wrapRef.current?.getBoundingClientRect();
    setUp(!!r && window.innerHeight - r.bottom < 240);
    setOpen(true);
  };
  const listId = `${id}-list`;
  const tokens = value.split(",");
  const current = (tokens[tokens.length - 1] ?? "").trim().toLowerCase();
  const chosen = new Set(tokens.slice(0, -1).map((t) => t.trim()));
  const suggestions = options.filter((o) => !chosen.has(o) && o !== current && o.toLowerCase().includes(current)).slice(0, 8);
  const show = open && suggestions.length > 0;

  const pick = (o: string) => {
    const head = tokens
      .slice(0, -1)
      .map((t) => t.trim())
      .filter(Boolean);
    onChange([...head, o].join(", ") + ", ");
    setHi(0);
  };

  return (
    <div ref={wrapRef} className="relative">
      <input
        id={id}
        value={value}
        placeholder={placeholder}
        autoComplete="off"
        role="combobox"
        aria-expanded={show}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={show ? `${listId}-${hi}` : undefined}
        onChange={(e) => {
          onChange(e.target.value);
          openList();
          setHi(0);
        }}
        onFocus={openList}
        onBlur={() => setTimeout(() => setOpen(false), 120)}
        onKeyDown={(e) => {
          if (!show) return;
          if (e.key === "ArrowDown") {
            e.preventDefault();
            setHi((i) => Math.min(suggestions.length - 1, i + 1));
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            setHi((i) => Math.max(0, i - 1));
          } else if ((e.key === "Enter" || (e.key === "Tab" && current)) && suggestions[hi]) {
            e.preventDefault();
            pick(suggestions[hi]!);
          } else if (e.key === "Escape") {
            e.stopPropagation();
            setOpen(false);
          }
        }}
        className={INPUT}
      />
      {show && (
        <ul id={listId} role="listbox" className={`absolute right-0 left-0 z-10 max-h-48 ${up ? "bottom-full mb-1" : "top-full mt-1"} overflow-y-auto rounded-md border border-line bg-surface p-1 shadow-pop`}>
          {suggestions.map((o, i) => (
            <li
              key={o}
              id={`${listId}-${i}`}
              role="option"
              aria-selected={i === hi}
              onMouseDown={(e) => {
                e.preventDefault();
                pick(o);
              }}
              onMouseMove={() => setHi(i)}
              className={`cursor-pointer rounded px-2 py-1 text-[12px] ${i === hi ? "bg-selected text-fg" : "text-muted"}`}
            >
              {o}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
