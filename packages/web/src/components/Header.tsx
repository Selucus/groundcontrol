import { useEffect, useRef } from "react";
import { useShallow } from "zustand/react/shallow";
import { activateProfile, deactivateProfile, restorable } from "../actions";
import { Totals } from "./Totals";
import { setTheme, useStore, type View } from "../store";
import { HealthIndicator } from "./HealthIndicator";
import { DockGlyph, IconCheck, IconChevronDown, IconCommand, IconInbox, IconLayers, IconMonitor, IconMoon, IconSearch, IconSun, IconX } from "./Icons";
import { IconButton, Kbd, MenuItem, MenuSeparator, Popover } from "./ui";

const TABS: { key: View; label: string }[] = [
  { key: "projects", label: "Projects" },
  { key: "ports", label: "Ports" },
  { key: "profiles", label: "Profiles" },
  { key: "insights", label: "Insights" },
  { key: "events", label: "Events" },
];

export function Header() {
  const { view, totals, search, theme, inbox } = useStore(
    useShallow((s) => ({
      view: s.view,
      totals: s.totals,
      search: s.search,
      theme: s.theme,
      inbox: Object.values(s.projects).filter((p) => p.registryStatus === "discovered").length,
    })),
  );
  const searchRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const focus = () => searchRef.current?.focus();
    window.addEventListener("groundcontrol:focus-search", focus);
    return () => window.removeEventListener("groundcontrol:focus-search", focus);
  }, []);

  const nextTheme = theme === "system" ? "light" : theme === "light" ? "dark" : "system";

  return (
    <header className="flex h-12 min-w-0 shrink-0 items-center gap-2 overflow-hidden border-b border-line bg-surface px-3 whitespace-nowrap min-[1200px]:gap-3">
      <div className="flex shrink-0 items-center gap-2 pr-1">
        <DockGlyph size={20} />
        <span className="hidden text-[14px] font-semibold tracking-tight min-[1200px]:inline">Ground Control</span>
      </div>

      <nav className="flex min-w-0 shrink items-center gap-0.5 overflow-hidden" aria-label="Views">
        {TABS.map((t) => (
          <button
            key={t.key}
            onClick={() => useStore.setState({ view: t.key })}
            aria-current={view === t.key ? "page" : undefined}
            className={`h-7 shrink-0 rounded-md px-2 text-[13px] min-[1100px]:px-2.5 font-medium transition-colors ${view === t.key ? "bg-selected text-fg" : "text-muted hover:bg-hover hover:text-fg"}`}
          >
            {t.label}
          </button>
        ))}
        <button
          onClick={() => useStore.setState({ view: "inbox" })}
          aria-current={view === "inbox" ? "page" : undefined}
          title="New projects"
          aria-label={`New projects${inbox ? ` (${inbox})` : ""}`}
          className={`ml-1 inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 text-[13px] min-[1100px]:px-2.5 font-medium transition-colors ${
            view === "inbox" ? "bg-selected text-fg" : inbox > 0 ? "text-accent hover:bg-accent-soft" : "text-muted hover:bg-hover hover:text-fg"
          }`}
        >
          <IconInbox size={13} />
          <span className="hidden min-[1100px]:inline">New projects</span>
          {inbox > 0 && <span className="num rounded-full bg-accent px-1.5 text-[10px] leading-4 font-semibold text-accent-fg">{inbox}</span>}
        </button>
      </nav>

      <div className="ml-auto flex min-w-0 shrink-0 items-center gap-1.5 min-[1100px]:gap-2">
        <div className="relative min-w-0 shrink">
          <IconSearch size={13} className="pointer-events-none absolute top-1/2 left-2 -translate-y-1/2 text-faint" />
          <input
            ref={searchRef}
            value={search}
            onChange={(e) => useStore.setState({ search: e.target.value, view: "projects" })}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.stopPropagation();
                if (search) useStore.setState({ search: "" });
                else e.currentTarget.blur();
              } else if (e.key === "Enter" || e.key === "ArrowDown") {
                e.currentTarget.blur();
                window.dispatchEvent(new CustomEvent("groundcontrol:select-first"));
              }
            }}
            placeholder="Search projects"
            aria-label="Search projects"
            className="h-7 w-[120px] rounded-md min-[1100px]:w-[150px] min-[1600px]:w-[200px] border border-line bg-bg pr-7 pl-7 text-[13px] placeholder:text-faint focus:border-line-strong focus:outline-none"
          />
          {search ? (
            <button className="absolute top-1/2 right-1.5 -translate-y-1/2 text-faint hover:text-fg" onClick={() => useStore.setState({ search: "" })} aria-label="Clear search">
              <IconX size={12} />
            </button>
          ) : (
            <span className="pointer-events-none absolute top-1/2 right-1.5 -translate-y-1/2">
              <Kbd>/</Kbd>
            </span>
          )}
        </div>

        <Totals totals={totals} className="hidden min-w-[11rem] justify-end min-[1360px]:flex min-[1600px]:min-w-[19rem]" />

        <span className="h-5 w-px shrink-0 bg-line" />
        <ProfileMenu />
        <HealthIndicator />
        <IconButton label={`Theme: ${theme} (click for ${nextTheme})`} onClick={() => setTheme(nextTheme)}>
          {theme === "system" ? <IconMonitor size={14} /> : theme === "light" ? <IconSun size={14} /> : <IconMoon size={14} />}
        </IconButton>
        <button
          className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-[13px] font-medium text-muted hover:bg-hover hover:text-fg"
          onClick={() => useStore.setState({ shortcutsOpen: true })}
          title="Keyboard shortcuts and status colours (?)"
          aria-label="Keyboard shortcuts"
        >
          ?
        </button>
        <button
          className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-line px-1.5 text-faint hover:bg-hover hover:text-fg"
          onClick={() => useStore.setState({ paletteOpen: true })}
          title="Command palette (⌘K)"
          aria-label="Command palette"
        >
          <IconCommand size={12} />
          <span className="text-[12px]">K</span>
        </button>
      </div>
    </header>
  );
}

function ProfileMenu() {
  const { profiles, active } = useStore(useShallow((s) => ({ profiles: s.profiles, active: s.activeProfile })));
  // Re-read when projects change so the restore count stays right.
  const restoreCount = useStore(() => restorable().length);
  return (
    <Popover
      align="right"
      width={260}
      menu
      label="Profiles"
      trigger={({ open, toggle }) => (
        <button
          onClick={toggle}
          aria-haspopup="menu"
          aria-expanded={open}
          className={`inline-flex h-7 shrink-0 items-center gap-1.5 rounded-md px-2 text-[13px] transition-colors ${open ? "bg-selected" : "hover:bg-hover"}`}
          title="Active profile"
        >
          <IconLayers size={13} className="text-faint" />
          <span className={`max-w-[110px] truncate ${active ? "font-medium text-fg" : "hidden text-muted min-[1200px]:inline"} ${active ? "max-[1099px]:max-w-[70px]" : ""}`}>{active ?? "No profile"}</span>
          <IconChevronDown size={11} className="text-faint" />
        </button>
      )}
    >
      {(close) => (
        <>
          <div className="px-2 pt-1 pb-1.5 text-[11px] font-medium tracking-wide text-faint uppercase">Profiles</div>
          {profiles.length === 0 && <div className="px-2 pb-2 text-[12px] text-muted">No profiles in config.yaml</div>}
          {profiles.map((p) => (
            <MenuItem
              key={p.name}
              icon={p.name === active ? <IconCheck size={13} className="text-ok" /> : null}
              hint={`${p.members.length} project${p.members.length === 1 ? "" : "s"}${p.exclusive ? " · exclusive" : ""}`}
              onClick={() => {
                close();
                if (p.name !== active) void activateProfile(p.name);
              }}
            >
              {p.name}
            </MenuItem>
          ))}
          {active && (
            <>
              <MenuSeparator />
              <MenuItem
                onClick={() => {
                  close();
                  void deactivateProfile();
                }}
              >
                Deactivate {active}
              </MenuItem>
              {restoreCount > 0 && (
                <MenuItem
                  onClick={() => {
                    close();
                    void deactivateProfile({ restore: true });
                  }}
                >
                  Deactivate & restore {restoreCount} stopped
                </MenuItem>
              )}
            </>
          )}
          <MenuSeparator />
          <MenuItem
            onClick={() => {
              close();
              useStore.setState({ view: "profiles" });
            }}
          >
            Manage profiles…
          </MenuItem>
        </>
      )}
    </Popover>
  );
}
