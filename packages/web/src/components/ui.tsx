import { useEffect, useRef, useState, type ButtonHTMLAttributes, type ComponentPropsWithRef, type ReactNode, type RefObject, type KeyboardEvent as ReactKeyboardEvent } from "react";

type Variant = "default" | "primary" | "danger" | "ghost";

const VARIANTS: Record<Variant, string> = {
  default: "border border-line bg-surface hover:bg-hover text-fg",
  primary: "border border-transparent bg-accent text-accent-fg hover:opacity-90",
  danger: "border border-transparent bg-bad text-white hover:opacity-90",
  ghost: "border border-transparent hover:bg-hover text-muted hover:text-fg",
};

export function Button({
  variant = "default",
  size = "md",
  className = "",
  ...rest
}: ComponentPropsWithRef<"button"> & { variant?: Variant; size?: "sm" | "md" }) {
  const sz = size === "sm" ? "h-6 px-2 text-[12px] gap-1" : "h-7 px-2.5 text-[13px] gap-1.5";
  return (
    <button
      type="button"
      className={`inline-flex shrink-0 items-center justify-center rounded-md font-medium whitespace-nowrap transition-colors disabled:pointer-events-none disabled:opacity-40 ${sz} ${VARIANTS[variant]} ${className}`}
      {...rest}
    />
  );
}

export function IconButton({
  label,
  className = "",
  active = false,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { label: string; active?: boolean }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      className={`inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md transition-colors disabled:pointer-events-none disabled:opacity-30 ${
        active ? "bg-selected text-fg" : "text-muted hover:bg-hover hover:text-fg"
      } ${className}`}
      {...rest}
    />
  );
}

export type Tone = "neutral" | "yellow" | "red" | "purple" | "blue" | "accent";
const TONES: Record<Tone, string> = {
  neutral: "bg-surface-2 text-muted border-line",
  yellow: "bg-yellow-bg text-yellow-fg border-transparent",
  red: "bg-red-bg text-red-fg border-transparent",
  purple: "bg-purple-bg text-purple-fg border-transparent",
  blue: "bg-blue-bg text-blue-fg border-transparent",
  accent: "bg-accent-soft text-accent border-transparent",
};

export function Badge({ tone = "neutral", children, title, className = "" }: { tone?: Tone; children: ReactNode; title?: string; className?: string }) {
  return (
    <span
      title={title}
      className={`inline-flex h-[18px] shrink-0 items-center gap-1 rounded border px-1.5 text-[11px] leading-none font-medium whitespace-nowrap ${TONES[tone]} ${className}`}
    >
      {children}
    </span>
  );
}

export function Kbd({ children }: { children: ReactNode }) {
  return (
    <kbd className="inline-flex h-[18px] min-w-[18px] items-center justify-center rounded border border-line bg-surface-2 px-1 font-sans text-[11px] text-faint">
      {children}
    </kbd>
  );
}

export function useOutsideClick(ref: RefObject<HTMLElement | null>, onOutside: () => void, enabled: boolean): void {
  useEffect(() => {
    if (!enabled) return;
    const handler = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) onOutside();
    };
    const t = setTimeout(() => document.addEventListener("mousedown", handler), 0);
    return () => {
      clearTimeout(t);
      document.removeEventListener("mousedown", handler);
    };
  }, [ref, onOutside, enabled]);
}

const MENU_ITEMS = '[role="menuitem"]:not([disabled])';

/**
 * A trigger + floating panel that closes on outside click or Escape. With `menu`, the panel is
 * a role=menu: focus moves into it, arrows/Home/End move between items, Escape returns focus.
 */
export function Popover({
  trigger,
  children,
  align = "left",
  width = 220,
  menu = false,
  label,
}: {
  trigger: (props: { open: boolean; toggle: () => void }) => ReactNode;
  children: (close: () => void) => ReactNode;
  align?: "left" | "right";
  width?: number;
  menu?: boolean;
  label?: string;
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const returnTo = useRef<HTMLElement | null>(null);
  useOutsideClick(ref, () => setOpen(false), open);
  const close = (refocus = false) => {
    setOpen(false);
    if (refocus) requestAnimationFrame(() => returnTo.current?.focus());
  };
  useEffect(() => {
    if (!open) return;
    returnTo.current = document.activeElement as HTMLElement | null;
    // The panel is mounted in this commit, so focus can move in right away (before any arrow key lands on the page).
    if (menu) panelRef.current?.querySelector<HTMLElement>(MENU_ITEMS)?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        close(true);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, menu]);

  const onMenuKey = (e: ReactKeyboardEvent) => {
    if (!menu) return;
    const items = [...(panelRef.current?.querySelectorAll<HTMLElement>(MENU_ITEMS) ?? [])];
    if (!items.length) return;
    const i = items.indexOf(document.activeElement as HTMLElement);
    let next = -1;
    if (e.key === "ArrowDown") next = (i + 1) % items.length;
    else if (e.key === "ArrowUp") next = (i - 1 + items.length) % items.length;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = items.length - 1;
    else if (e.key === "Tab") return close();
    if (next >= 0) {
      e.preventDefault();
      e.stopPropagation();
      items[next]!.focus();
    }
  };

  return (
    <div ref={ref} className="relative">
      {trigger({ open, toggle: () => setOpen((o) => !o) })}
      {open && (
        <div
          ref={panelRef}
          role={menu ? "menu" : undefined}
          aria-label={label}
          onKeyDown={onMenuKey}
          className={`pop-in absolute top-full z-40 mt-1 rounded-lg border border-line bg-surface p-1 whitespace-normal shadow-pop ${align === "right" ? "right-0" : "left-0"}`}
          style={{ width }}
        >
          {children(() => close(menu))}
        </div>
      )}
    </div>
  );
}

export function MenuItem({
  icon,
  children,
  onClick,
  danger,
  hint,
  disabled,
}: {
  icon?: ReactNode;
  children: ReactNode;
  onClick: () => void;
  danger?: boolean;
  hint?: ReactNode;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="menuitem"
      disabled={disabled}
      onClick={onClick}
      className={`flex h-7 w-full items-center gap-2 rounded-md px-2 text-left text-[13px] hover:bg-hover focus:bg-hover focus:outline-none disabled:opacity-40 ${danger ? "text-bad" : "text-fg"}`}
    >
      <span className="flex w-4 justify-center text-muted">{icon}</span>
      <span className="flex-1 truncate">{children}</span>
      {hint && <span className="text-[11px] text-faint">{hint}</span>}
    </button>
  );
}

export function MenuSeparator() {
  return <div role="separator" className="my-1 h-px bg-line" />;
}

export function Spinner({ size = 12 }: { size?: number }) {
  return (
    <svg className="spin text-faint" width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden>
      <circle cx="8" cy="8" r="6" stroke="currentColor" strokeOpacity=".25" strokeWidth="2" />
      <path d="M14 8a6 6 0 0 0-6-6" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
    </svg>
  );
}

/** Re-renders the caller every `ms`, for relative times. */
export function useNow(ms = 15_000): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

const FOCUSABLE = 'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])';

/**
 * Keeps Tab inside `ref` while mounted, focuses `[data-autofocus]` (or the first control),
 * and gives focus back to whatever had it before on unmount.
 */
export function useFocusTrap(ref: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const prev = document.activeElement as HTMLElement | null;
    const items = () => [...el.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((x) => x.offsetParent !== null);
    const raf = requestAnimationFrame(() => {
      const target = el.querySelector<HTMLElement>("[data-autofocus]") ?? items()[0] ?? el;
      target.focus();
    });
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Tab") return;
      const f = items();
      if (!f.length) return void e.preventDefault();
      const first = f[0]!;
      const last = f[f.length - 1]!;
      const cur = document.activeElement;
      if (!el.contains(cur)) {
        e.preventDefault();
        first.focus();
      } else if (e.shiftKey && cur === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && cur === last) {
        e.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKey, true);
    return () => {
      cancelAnimationFrame(raf);
      document.removeEventListener("keydown", onKey, true);
      if (prev && document.contains(prev)) prev.focus();
    };
  }, [ref]);
}

/** Centered modal shell with overlay. Focus is trapped inside while it's open. */
export function Modal({ children, onClose, width = 440, labelledBy }: { children: ReactNode; onClose: () => void; width?: number; labelledBy?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useFocusTrap(ref);
  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-[var(--overlay)] pt-[14vh]" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div
        ref={ref}
        tabIndex={-1}
        className="pop-in max-w-[calc(100vw-32px)] rounded-xl border border-line bg-surface shadow-pop focus:outline-none"
        style={{ width }}
        role="dialog"
        aria-modal
        aria-labelledby={labelledBy}
      >
        {children}
      </div>
    </div>
  );
}
