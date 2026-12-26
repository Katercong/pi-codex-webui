import { useCallback, useEffect, useState } from "react";

import type { ExtensionUiRequest } from "@shared/index";

import { AppProvider, useApp } from "./state/AppProvider";
import { AppShell } from "./components/AppShell";
import { Sidebar } from "./components/sidebar";
import { ChatPane } from "./components/chat";
import { Composer } from "./components/composer";
import { Lightbox, ReviewDrawer } from "./components/drawer";
import {
  ExtensionUiModal,
  ModelManagerModal,
  NewSessionModal,
  PluginsModal,
  ReconnectBanner,
  SchedulesModal,
  ToastContainer,
  WorkerLimitModal,
} from "./components/overlays";

const DEMO_EXT_UI_REQUEST: ExtensionUiRequest = {
  id: "demo-ext-ui-select",
  method: "select",
  title: "扩展请求选择索引重建策略",
  message: "检测到现有会话索引结构需要更新，请选择处理方式。",
  options: [
    "重建缓存索引（保留全部原始会话）",
    "保留旧表并追加迁移列",
    "取消本次同步",
  ],
  placeholder: null,
  prefill: null,
  timeoutMs: 30_000,
  receivedAt: new Date().toISOString(),
};

function Workbench() {
  const {
    sidebarOpen,
    setSidebarOpen,
    activeSessionId,
    pendingUi,
    lightbox,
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
  const [workerLimitOpen, setWorkerLimitOpen] = useState(false);
  const [extUiOpen, setExtUiOpen] = useState(false);
  const [demoExtUi, setDemoExtUi] = useState<ExtensionUiRequest | null>(null);

  const activeExtUiRequest = pendingUi[0] ?? demoExtUi;

  const openModelManager = useCallback(() => {
    void refreshProviders();
    setModelManagerOpen(true);
  }, [refreshProviders]);

  const openExtUi = useCallback(() => {
    if (pendingUi.length === 0) {
      setDemoExtUi({ ...DEMO_EXT_UI_REQUEST, id: `demo-ui-${Date.now()}` });
      pushToast("已触发扩展弹窗演示");
    } else {
      setDemoExtUi(null);
    }
    setExtUiOpen(true);
  }, [pendingUi.length, pushToast]);

  const closeExtUi = useCallback(() => {
    setExtUiOpen(false);
    setDemoExtUi(null);
  }, []);

  /* 当切换会话后若没有待处理请求，自动清理旧的演示弹窗。 */
  useEffect(() => {
    setDemoExtUi(null);
    if (pendingUi.length === 0) setExtUiOpen(false);
  }, [activeSessionId, pendingUi.length]);

  /* 全局快捷键：Alt+N 新建会话、Ctrl/Cmd+K 搜索、Escape 分层收起。 */
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      const key = event.key.toLowerCase();

      if (event.altKey && !event.ctrlKey && !event.metaKey && key === "n") {
        event.preventDefault();
        setNewSessionOpen(true);
        return;
      }

      if ((event.ctrlKey || event.metaKey) && !event.altKey && key === "k") {
        event.preventDefault();
        if (!sidebarOpen) setSidebarOpen(true);
        setSearchOpen(true);
        return;
      }

      if (event.key !== "Escape") return;
      if (lightbox.open) return;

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
    lightbox.open,
    modelManagerOpen,
    newSessionOpen,
    pluginsOpen,
    schedulesOpen,
    searchOpen,
    setDrawerOpen,
    setSidebarOpen,
    sidebarOpen,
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
            onOpenExtUi={openExtUi}
          />
        }
        drawer={<ReviewDrawer />}
      >
        <ChatPane
          onOpenModelManager={openModelManager}
          onOpenExtUi={openExtUi}
          bannerSlot={<ReconnectBanner />}
          composerSlot={<Composer onOpenModelManager={openModelManager} />}
        />
      </AppShell>

      <NewSessionModal open={newSessionOpen} onClose={() => setNewSessionOpen(false)} />
      <PluginsModal open={pluginsOpen} onClose={() => setPluginsOpen(false)} />
      <SchedulesModal open={schedulesOpen} onClose={() => setSchedulesOpen(false)} />
      <ModelManagerModal open={modelManagerOpen} onClose={() => setModelManagerOpen(false)} />
      <ExtensionUiModal open={extUiOpen} request={activeExtUiRequest} onClose={closeExtUi} />
      <WorkerLimitModal open={workerLimitOpen} onClose={() => setWorkerLimitOpen(false)} />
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
