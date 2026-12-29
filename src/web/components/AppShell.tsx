"use client";

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";

import { useApp } from "../state/AppProvider";
import { IconActivity, IconDrawerRight, IconMoon, IconSidebarLeft, IconSun } from "./ui/Icons";

const DRAWER_MIN = 380;
const DRAWER_MAX = 680;

export interface AppShellProps {
  /** 左栏插槽（Milestone 3 挂载 Sidebar）。 */
  sidebar?: ReactNode;
  /** 右栏插槽（Git 变更审查 / 文件预览）。 */
  drawer?: ReactNode;
  /** 主区插槽（Chat 消息流 + Composer）。 */
  children?: ReactNode;
  /** 顶部轻量状态栏是否显示（默认显示）。 */
  showTopbar?: boolean;
}

/**
 * 三栏浮层圆角卡片壳。
 * 桌面 (>1180px)：12px 外框留白 + 14px 圆角卡片 + 可拖拽右侧分割条（380..680px）。
 * <=1180px：右侧抽屉浮层化；<=960px：单列主区 + 侧栏/抽屉浮层 + 遮罩。
 */
export function AppShell({ sidebar, drawer, children, showTopbar = true }: AppShellProps) {
  const {
    sidebarOpen,
    drawerOpen,
    drawerWidth,
    setDrawerWidth,
    setSidebarOpen,
    setDrawerOpen,
    toggleDrawer,
    theme,
    toggleTheme,

    connectionState,
    activeSession,
    changes,
    metrics,
    jobs,
    drawerTab,
    openJobsDrawer,
  } = useApp();

  const activeJobs = jobs.filter((j) => j.status === "running" || j.status === "queued");
  const errorJobs = jobs.filter((j) => j.status === "failed" || j.status === "partial");
  const showJobsCapsule = activeJobs.length > 0 || errorJobs.length > 0 || (drawerOpen && drawerTab === "jobs");
  const primaryActiveJob = activeJobs[0];
  const jobsCapsuleLabel =
    activeJobs.length > 0
      ? primaryActiveJob && primaryActiveJob.totalItems > 0 && activeJobs.length === 1
        ? `任务 ${primaryActiveJob.completedItems}/${primaryActiveJob.totalItems}`
        : `任务 ${activeJobs.length}`
      : errorJobs.length > 0
        ? `任务异常 ${errorJobs.length}`
        : "任务";

  useEffect(() => {
    const mobile = matchMedia("(max-width: 960px)");
    const close = () => {
      if (mobile.matches) {
        setDrawerOpen(false);
        setSidebarOpen(false);
      }
    };
    mobile.addEventListener("change", close);
    return () => mobile.removeEventListener("change", close);
  }, [setDrawerOpen, setSidebarOpen]);
  const [resizing, setResizing] = useState(false);
  const dragRef = useRef<{ startX: number; startWidth: number } | null>(null);

  /* ------------------------------ 抽屉拖拽 ------------------------------ */

  const handleResizePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      event.preventDefault();
      dragRef.current = { startX: event.clientX, startWidth: drawerWidth };
      setResizing(true);
    },
    [drawerWidth],
  );

  useEffect(() => {
    if (!resizing) return;
    const handleMove = (event: PointerEvent) => {
      const state = dragRef.current;
      if (!state) return;
      const delta = state.startX - event.clientX;
      const next = Math.max(DRAWER_MIN, Math.min(DRAWER_MAX, state.startWidth + delta));
      setDrawerWidth(next);
    };
    const handleUp = () => {
      dragRef.current = null;
      setResizing(false);
    };
    document.addEventListener("pointermove", handleMove);
    document.addEventListener("pointerup", handleUp);
    document.addEventListener("pointercancel", handleUp);
    return () => {
      document.removeEventListener("pointermove", handleMove);
      document.removeEventListener("pointerup", handleUp);
      document.removeEventListener("pointercancel", handleUp);
    };
  }, [resizing, setDrawerWidth]);

  const handleResizeKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLDivElement>) => {
      if (event.key === "ArrowLeft") {
        event.preventDefault();
        setDrawerWidth(drawerWidth + 24);
      }
      if (event.key === "ArrowRight") {
        event.preventDefault();
        setDrawerWidth(drawerWidth - 24);
      }
    },
    [drawerWidth, setDrawerWidth],
  );

  /* ------------------------------ 键盘与窄屏 ------------------------------ */

  useEffect(() => {
    const viewport = window.visualViewport;
    const app = document.getElementById("app");
    const update = () => {
      if (!app) return;
      if (viewport && viewport.scale === 1 && innerWidth <= 960) {
        app.style.setProperty("--visible-height", viewport.height + "px");
        app.style.setProperty("--visible-top", viewport.offsetTop + "px");
      } else {
        app.style.removeProperty("--visible-height");
        app.style.removeProperty("--visible-top");
      }
    };
    update();
    viewport?.addEventListener("resize", update);
    viewport?.addEventListener("scroll", update);
    return () => {
      viewport?.removeEventListener("resize", update);
      viewport?.removeEventListener("scroll", update);
    };
  }, []);
  const closeOverlays = useCallback(() => {
    if (window.innerWidth <= 960) setSidebarOpen(false);
    if (window.innerWidth <= 1180) setDrawerOpen(false);
  }, [setSidebarOpen, setDrawerOpen]);

  const appStyle = { "--drawer-w": `${drawerWidth}px` } as CSSProperties;

  const connectionLabel =
    connectionState === "connected" ? "已连接" : connectionState === "reconnecting" ? "重连中" : "未连接";

  return (
    <div
      id="app"
      data-theme={theme}
      data-sidebar-open={String(sidebarOpen)}
      data-drawer-open={String(drawerOpen)}
      className={resizing ? "resizing" : undefined}
      style={appStyle}
    >
      <div className="mobile-scrim" aria-hidden="true" onClick={closeOverlays} />

      <aside inert={!sidebarOpen} className="sidebar" aria-label="工作区与会话导航">
        {sidebar}
      </aside>

      <main className="main-pane">
        {showTopbar && (
          <header className="shell-topbar">
            <div className="shell-topbar-left">
              {!sidebarOpen && (
                <button
                  className="icon-btn"
                  type="button"
                  title="展开侧栏"
                  aria-label="展开侧栏"
                  onClick={() => setSidebarOpen(true)}
                >
                  <IconSidebarLeft />
                </button>
              )}
              <span className="shell-topbar-title">{activeSession?.title ?? "pi-codex-webui"}</span>
              {activeSession && <span className="shell-topbar-cwd">{activeSession.cwd}</span>}
            </div>
            <div className="shell-topbar-right">
              <span className="text-btn" title="连接状态">
                <span className={`status-dot${connectionState === "reconnecting" ? " running" : ""}`} />
                <span className="tnum">{connectionLabel}</span>
              </span>
              {metrics && (
                <span className="text-btn tnum" title="宿主机内存档位">
                  {metrics.memoryTier === "low"
                    ? "1GB"
                    : metrics.memoryTier === "standard"
                      ? "4GB"
                      : metrics.memoryTier === "high"
                        ? "16GB"
                        : "自定义"}
                </span>
              )}
              <button
                className="icon-btn"
                type="button"
                title={theme === "dark" ? "切换浅色外观" : "切换深色外观"}
                aria-label="切换浅色或深色外观"
                onClick={toggleTheme}
              >
                {theme === "dark" ? <IconSun /> : <IconMoon />}
              </button>
              {showJobsCapsule && (
                <button
                  className={`text-btn bordered topbar-job-capsule${activeJobs.length > 0 ? " is-running" : errorJobs.length > 0 ? " is-warn" : ""}`}
                  type="button"
                  aria-pressed={drawerOpen && drawerTab === "jobs"}
                  title="打开后台任务控制面"
                  onClick={() => openJobsDrawer(primaryActiveJob?.id)}
                >
                  {activeJobs.length > 0 ? (
                    <span className="status-dot running" />
                  ) : errorJobs.length > 0 ? (
                    <span className="status-dot err" />
                  ) : (
                    <IconActivity className="topbar-job-icon" />
                  )}
                  <span className="tnum">{jobsCapsuleLabel}</span>
                </button>
              )}
              <button
                className="text-btn bordered"
                type="button"
                aria-pressed={drawerOpen}
                title="切换右侧面板"
                onClick={toggleDrawer}
              >
                <IconDrawerRight />
                <span className="drawer-toggle-label">变更</span>
                <span className="change-count tnum">{changes.length}</span>
              </button>
            </div>
          </header>
        )}
        {children}
      </main>

      <aside inert={!drawerOpen} className="drawer" aria-label="变更审查与文件预览">
        <div
          className="drawer-resizer"
          role="separator"
          aria-orientation="vertical"
          aria-valuemin={DRAWER_MIN}
          aria-valuemax={DRAWER_MAX}
          aria-valuenow={drawerWidth}
          aria-label="拖拽调整右侧面板宽度"
          tabIndex={0}
          onPointerDown={handleResizePointerDown}
          onKeyDown={handleResizeKeyDown}
        />
        {drawer}
      </aside>
    </div>
  );
}

export default AppShell;
