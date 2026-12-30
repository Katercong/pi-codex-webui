import { useCallback, useEffect, useState } from "react";

import { AppProvider, useApp } from "./state/AppProvider";
import { AppShell } from "./components/AppShell";
import { Sidebar } from "./components/sidebar";
import { ChatPane } from "./components/chat";
import { Composer } from "./components/composer";
import { ArtifactStudioModal, Lightbox, ReviewDrawer } from "./components/drawer";
import {
  AnalyticsModal,
  ExtensionUiModal,
  FeedbackModal,
  ModelManagerModal,
  NewSessionModal,
  PiRuntimeBanner,
  PluginsModal,
  ReconnectBanner,
  ReleaseNotesModal,
  RewindModal,
  SchedulesModal,
  SwarmSettingsModal,
  ToastContainer,
  WebSearchSettingsModal,
  WebUiUpdateModal,
  WorkerLimitModal,
} from "./components/overlays";

function Workbench() {
  const {
    sidebarOpen,
    setSidebarOpen,
    activeSessionId,
    widgets,
    statusItems,
    pendingUi,
    lightbox,
    artifactStudioOpen,
    closeArtifactStudio,
    analyticsOpen,
    closeAnalyticsModal,
    releaseNoteModal,
    dismissReleaseNotesModal,
    refreshProviders,
    setDrawerOpen,
    drawerOpen,
    pushToast,
  } = useApp();

  const [searchOpen, setSearchOpen] = useState(false);
  const [newSessionOpen, setNewSessionOpen] = useState(false);
  const [pluginsOpen, setPluginsOpen] = useState(false);
  const [schedulesOpen, setSchedulesOpen] = useState(false);
  const [modelManagerOpen, setModelManagerOpen] = useState(false);
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const [webSearchOpen, setWebSearchOpen] = useState(false);
  const [swarmSettingsOpen, setSwarmSettingsOpen] = useState(false);
  const [webUiUpdateOpen, setWebUiUpdateOpen] = useState(false);
  const [workerLimitOpen, setWorkerLimitOpen] = useState(false);
  useEffect(() => {
    const show = () => setWorkerLimitOpen(true);
    window.addEventListener("workerLimit", show);
    return () => window.removeEventListener("workerLimit", show);
  }, []);
  const [extUiOpen, setExtUiOpen] = useState(false);

  const standardPendingUi = pendingUi.filter((item) => item.kind !== "askQuestion");
  const activeExtUiRequest = standardPendingUi[0] ?? null;

  const openModelManager = useCallback(() => {
    void refreshProviders();
    setModelManagerOpen(true);
  }, [refreshProviders]);

  const openExtUi = useCallback(() => setExtUiOpen(true), []);
  const closeExtUi = useCallback(() => setExtUiOpen(false), []);
  useEffect(() => {
    setExtUiOpen(standardPendingUi.length > 0);
  }, [activeSessionId, standardPendingUi.length]);

  /* 全局快捷键：Alt+N 新建会话、Ctrl/Cmd+K 搜索、Escape 分层收起。 */
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.keyCode === 229 ||
        document.querySelector(".modal-backdrop.open, .action-list:popover-open")
      )
        return;
      const key = event.key.toLowerCase();

      if (event.altKey && !event.ctrlKey && !event.metaKey && key === "n") {
        event.preventDefault();
        setNewSessionOpen(true);
        return;
      }

      if ((event.ctrlKey || event.metaKey) && !event.altKey && key === "k") {
        event.preventDefault();
        if (!sidebarOpen) setSidebarOpen(true);
        setSearchOpen((prev) => !prev);
        return;
      }

      if (event.key !== "Escape") return;
      if (lightbox.open) return;
      if (releaseNoteModal.open) {
        dismissReleaseNotesModal();
        return;
      }
      if (analyticsOpen) {
        closeAnalyticsModal();
        return;
      }
      if (artifactStudioOpen) {
        closeArtifactStudio();
        return;
      }

      if (extUiOpen) {
        closeExtUi();
        return;
      }
      if (workerLimitOpen) {
        setWorkerLimitOpen(false);
        return;
      }
      if (modelManagerOpen) {
        setModelManagerOpen(false);
        return;
      }
      if (webSearchOpen) {
        setWebSearchOpen(false);
        return;
      }
      if (swarmSettingsOpen) {
        setSwarmSettingsOpen(false);
        return;
      }
      if (webUiUpdateOpen) {
        setWebUiUpdateOpen(false);
        return;
      }
      if (feedbackOpen) {
        setFeedbackOpen(false);
        return;
      }
      if (schedulesOpen) {
        setSchedulesOpen(false);
        return;
      }
      if (pluginsOpen) {
        setPluginsOpen(false);
        return;
      }
      if (newSessionOpen) {
        setNewSessionOpen(false);
        return;
      }
      if (searchOpen) {
        setSearchOpen(false);
        return;
      }
      if (window.innerWidth <= 1180 && drawerOpen) {
        setDrawerOpen(false);
        return;
      }
      if (window.innerWidth <= 960 && sidebarOpen) {
        setSidebarOpen(false);
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [
    closeExtUi,
    drawerOpen,
    extUiOpen,
    feedbackOpen,
    lightbox.open,
    artifactStudioOpen,
    closeArtifactStudio,
    analyticsOpen,
    closeAnalyticsModal,
    releaseNoteModal.open,
    dismissReleaseNotesModal,
    modelManagerOpen,
    newSessionOpen,
    pluginsOpen,
    schedulesOpen,
    searchOpen,
    setDrawerOpen,
    setSidebarOpen,
    sidebarOpen,
    swarmSettingsOpen,
    webUiUpdateOpen,
    webSearchOpen,
    workerLimitOpen,
  ]);

  return (
    <>
      <AppShell
        showTopbar={false}
        sidebar={
          <Sidebar
            searchOpen={searchOpen}
            onSearchOpenChange={setSearchOpen}
            onOpenNewSession={() => setNewSessionOpen(true)}
            onOpenPlugins={() => setPluginsOpen(true)}
            onOpenSchedules={() => setSchedulesOpen(true)}
            onOpenModelManager={openModelManager}
            onOpenFeedback={() => setFeedbackOpen(true)}
            onOpenWebSearch={() => setWebSearchOpen(true)}
            onOpenSwarmSettings={() => setSwarmSettingsOpen(true)}
            onOpenWebUiUpdate={() => setWebUiUpdateOpen(true)}
          />
        }
        drawer={<ReviewDrawer />}
      >
        <ChatPane
          onOpenModelManager={openModelManager}
          onOpenExtUi={openExtUi}
          bannerSlot={
            <>
              <ReconnectBanner />
              <PiRuntimeBanner onOpenRuntimeModal={() => setWebUiUpdateOpen(true)} />
            </>
          }
          composerSlot={
            <Composer
              onOpenModelManager={openModelManager}
              statusItems={statusItems}
              aboveWidgets={Object.values(widgets)
                .filter((w) => w.placement === "aboveEditor")
                .map((w) => w.lines)}
              belowWidgets={Object.values(widgets)
                .filter((w) => w.placement === "belowEditor")
                .map((w) => w.lines)}
            />
          }
        />
      </AppShell>

      <NewSessionModal open={newSessionOpen} onClose={() => setNewSessionOpen(false)} />
      <PluginsModal open={pluginsOpen} onClose={() => setPluginsOpen(false)} />
      <SchedulesModal open={schedulesOpen} onClose={() => setSchedulesOpen(false)} />
      <ModelManagerModal open={modelManagerOpen} onClose={() => setModelManagerOpen(false)} />
      <FeedbackModal open={feedbackOpen} onClose={() => setFeedbackOpen(false)} />
      <WebSearchSettingsModal open={webSearchOpen} onClose={() => setWebSearchOpen(false)} />
      <SwarmSettingsModal open={swarmSettingsOpen} onClose={() => setSwarmSettingsOpen(false)} />
      <WebUiUpdateModal open={webUiUpdateOpen} onClose={() => setWebUiUpdateOpen(false)} />
      <ExtensionUiModal open={extUiOpen} request={activeExtUiRequest} onClose={closeExtUi} />
      <WorkerLimitModal open={workerLimitOpen} onClose={() => setWorkerLimitOpen(false)} />
      <RewindModal />
      <ArtifactStudioModal />
      <AnalyticsModal />
      <ReleaseNotesModal />
      <Lightbox />
      <ToastContainer />
    </>
  );
}

/**
 * 入口：挂载 AppProvider 与三栏浮层工作台。
 */
export default function App() {
  return (
    <AppProvider>
      <Workbench />
    </AppProvider>
  );
}
