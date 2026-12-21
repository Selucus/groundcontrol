import type { ReactNode } from "react";
import type { ProjectView, RunStatus } from "@groundcontrol/shared";
import {
  checkProject,
  copyUrl,
  forgetProject,
  hideProject,
  existingFolders,
  installDeps,
  isActive,
  moveToFolder,
  moveToNewFolder,
  isInstalling,
  openInEditor,
  openTerminal,
  openLogs,
  openSettings,
  openUrl,
  restartProject,
  revealInFinder,
  startProject,
  stopProject,
  togglePinned,
} from "../../actions";
import {
  IconCheck,
  IconCode,
  IconCopy,
  IconDownload,
  IconExternal,
  IconEyeOff,
  IconFolder,
  IconFolderPlus,
  IconLogs,
  IconMore,
  IconPin,
  IconPlay,
  IconRestart,
  IconSettings,
  IconStop,
  IconTerminal,
  IconTrash,
  IconX,
} from "../Icons";
import { Button, IconButton, MenuItem, MenuSeparator, Popover } from "../ui";

/**
 * Start/stop (or Install deps) is always visible; the secondary actions fade in on hover,
 * keyboard focus or selection so a long list stays calm.
 */
export function RowActions({ p, status, selected }: { p: ProjectView; status: RunStatus; selected: boolean }) {
  if (p.registryStatus === "missing") {
    return (
      <div className="flex items-center justify-end">
        <Button size="sm" variant="ghost" onClick={() => void forgetProject(p)}>
          <IconTrash size={12} /> Remove
        </Button>
      </div>
    );
  }
  const busy = status === "starting" || status === "stopping" || status === "restarting";
  const active = isActive({ ...p, status });
  const installing = isInstalling(p);
  const needsInstall = p.needsInstall && !active;
  const fade = selected ? "" : "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100";

  return (
    <div className="flex items-center justify-end gap-0.5">
      <div className={`flex items-center gap-0.5 transition-opacity ${fade}`}>
        {active && (
          <IconButton label="Restart (r)" disabled={busy} onClick={() => void restartProject(p.id)}>
            <IconRestart size={13} />
          </IconButton>
        )}
        {!needsInstall && (
          <IconButton label="Open in browser (o)" disabled={!p.url && !p.directUrl} onClick={() => openUrl(p)}>
            <IconExternal size={13} />
          </IconButton>
        )}
        <IconButton label="Logs (l)" onClick={() => openLogs(p.id)}>
          <IconLogs size={13} />
        </IconButton>
        <RowMenu p={p} />
      </div>
      {active ? (
        <PrimaryAction label="Stop" reveal={selected} disabled={status === "stopping"} onClick={() => void stopProject(p.id)}>
          <IconStop size={12} />
        </PrimaryAction>
      ) : needsInstall ? (
        <Button size="sm" disabled={installing} onClick={() => void installDeps(p)} title={p.missingNode ? `Node ${p.missingNode} isn't installed. Installs it with your version manager.` : `node_modules is missing. Runs ${p.packageManager} install.`} className="ml-0.5">
          <IconDownload size={11} /> {installing ? "Installing" : p.missingNode ? `Install Node ${p.missingNode}` : "Install deps"}
        </Button>
      ) : (
        <PrimaryAction label="Start" reveal={selected} disabled={busy} onClick={() => void startProject(p.id)} tone="ok">
          <IconPlay size={13} />
        </PrimaryAction>
      )}
    </div>
  );
}

/**
 * The row's main button: a wide, full-height target at the end of the row. The icon is always
 * there; the word ("Start" / "Stop") fades in on hover or selection, without shifting anything.
 */
function PrimaryAction({
  label,
  reveal,
  disabled,
  onClick,
  tone,
  children,
}: {
  label: "Start" | "Stop";
  reveal: boolean;
  disabled?: boolean;
  onClick: () => void;
  tone?: "ok";
  children: ReactNode;
}) {
  const show = reveal ? "opacity-100" : "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-100";
  return (
    <button
      type="button"
      title={`${label} (s)`}
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
      className={`ml-0.5 inline-flex h-7 w-[58px] shrink-0 flex-row-reverse items-center gap-1.5 rounded-md px-2 text-[12px] font-medium transition-colors disabled:pointer-events-none disabled:opacity-30 ${
        tone === "ok" ? "text-ok hover:bg-ok/12" : "text-muted hover:bg-hover hover:text-fg"
      } ${reveal ? (tone === "ok" ? "bg-ok/12" : "bg-hover") : ""}`}
    >
      <span className="flex w-3.5 justify-center">{children}</span>
      <span className={`transition-opacity ${show}`}>{label}</span>
    </button>
  );
}

function RowMenu({ p }: { p: ProjectView }) {
  return (
    <Popover
      align="right"
      width={210}
      menu
      label={`${p.name} actions`}
      trigger={({ open, toggle }) => (
        <IconButton label="More actions" aria-haspopup="menu" aria-expanded={open} active={open} onClick={toggle}>
          <IconMore size={13} />
        </IconButton>
      )}
    >
      {(close) => {
        const run = (fn: () => unknown) => () => {
          close();
          fn();
        };
        return (
          <>
            <MenuItem icon={<IconCode size={13} />} onClick={run(() => openInEditor(p))}>
              Open in editor
            </MenuItem>
            <MenuItem icon={<IconTerminal size={13} />} hint="t" onClick={run(() => openTerminal(p))}>
              Open terminal
            </MenuItem>
            <MenuItem icon={<IconFolder size={13} />} onClick={run(() => revealInFinder(p))}>
              Reveal in Finder
            </MenuItem>
            <MenuItem icon={<IconCopy size={13} />} onClick={run(() => copyUrl(p))} disabled={!p.url && !p.directUrl}>
              Copy URL
            </MenuItem>
            <MenuItem icon={<IconCheck size={13} />} onClick={run(() => checkProject(p))}>
              Check health
            </MenuItem>
            {!p.needsInstall && (
              <MenuItem icon={<IconDownload size={13} />} onClick={run(() => installDeps(p))} disabled={isInstalling(p)}>
                Install deps
              </MenuItem>
            )}
            <MenuSeparator />
            {!p.parentId && <FolderItems p={p} run={run} />}
            <MenuItem icon={<IconSettings size={13} />} hint="e" onClick={run(() => openSettings(p.id))}>
              Settings
            </MenuItem>
            <MenuItem icon={<IconEyeOff size={13} />} onClick={run(() => hideProject(p))}>
              Hide
            </MenuItem>
          </>
        );
      }}
    </Popover>
  );
}

/** Pin and "Move to folder" entries (top-level projects only; monorepo apps follow their root). */
function FolderItems({ p, run }: { p: ProjectView; run: (fn: () => unknown) => () => void }) {
  const others = existingFolders().filter((f) => f !== p.folder);
  return (
    <>
      <MenuItem icon={<IconPin size={13} />} onClick={run(() => togglePinned(p))}>
        {p.pinned ? "Unpin" : "Pin to top"}
      </MenuItem>
      <div className="px-2 pt-1.5 pb-0.5 text-[11px] font-medium tracking-wide text-faint uppercase">Move to folder</div>
      {others.slice(0, 8).map((f) => (
        <MenuItem key={f} icon={<IconFolder size={13} />} onClick={run(() => moveToFolder([p.id], f))}>
          {f}
        </MenuItem>
      ))}
      <MenuItem icon={<IconFolderPlus size={13} />} onClick={run(() => moveToNewFolder([p.id]))}>
        New folder…
      </MenuItem>
      {p.folder && (
        <MenuItem icon={<IconX size={13} />} onClick={run(() => moveToFolder([p.id], null))}>
          Remove from {p.folder}
        </MenuItem>
      )}
      <MenuSeparator />
    </>
  );
}
