import { lazy, Suspense, useEffect } from "react";
import { useHashRouter } from "./router";
import { startConnection } from "./connection";
import { backend } from "./lib/api";
import { useKeyboard } from "./keyboard";
import { useStore } from "./store";
import { useApplyTheme } from "./theme";
import { CommandPalette } from "./components/CommandPalette";
import { ConfirmDialog, ConflictDialog } from "./components/Dialogs";
import { Header } from "./components/Header";
import { NewFolderDialog } from "./components/NewFolderDialog";
import { SettingsPanel } from "./components/SettingsPanel";
import { OfflineBanner, Toasts } from "./components/Toasts";
import { TrustBanner } from "./components/TrustBanner";
import { ShortcutsOverlay } from "./components/ShortcutsOverlay";
import { EventsView } from "./views/EventsView";
import { InboxView } from "./views/InboxView";
import { InsightsView } from "./views/InsightsView";
import { PortsView } from "./views/PortsView";
import { ProfilesView } from "./views/ProfilesView";
import { ProjectsView } from "./views/ProjectsView";

// xterm is the bulk of the bundle; load it with the first log drawer.
const LogDrawer = lazy(() => import("./components/LogDrawer").then((m) => ({ default: m.LogDrawer })));

export function App() {
  useApplyTheme();
  useKeyboard();
  useEffect(() => startConnection(), []);
  useHashRouter();
  const view = useStore((s) => s.view);
  const logId = useStore((s) => s.logProjectId);
  const settingsId = useStore((s) => s.settingsProjectId);

  return (
    <div className="flex h-full flex-col">
      <Header />
      <OfflineBanner />
      <TrustBanner />
      {backend.mock && (
        <div className="flex h-6 shrink-0 items-center justify-center border-b border-line bg-accent-soft text-[11px] text-accent">
          Mock mode: sample data, nothing on your machine is touched.
        </div>
      )}
      <main className="flex min-h-0 flex-1 flex-col">
        {view === "projects" && <ProjectsView />}
        {view === "inbox" && <InboxView />}
        {view === "ports" && <PortsView />}
        {view === "profiles" && <ProfilesView />}
        {view === "insights" && <InsightsView />}
        {view === "events" && <EventsView />}
      </main>
      {logId && (
        <Suspense fallback={null}>
          <LogDrawer projectId={logId} />
        </Suspense>
      )}
      {settingsId && <SettingsPanel key={settingsId} projectId={settingsId} />}
      <CommandPalette />
      <ConflictDialog />
      <ConfirmDialog />
      <NewFolderDialog />
      <ShortcutsOverlay />
      <Toasts />
    </div>
  );
}
