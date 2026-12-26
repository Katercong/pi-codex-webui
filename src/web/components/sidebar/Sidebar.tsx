"use client";

import { useEffect, useCallback, useMemo, useState } from "react";

import type { SessionSummary } from "@shared/index";

import { useApp } from "../../state/AppProvider";
import { Modal } from "../ui/Modal";
import {
  IconClose,
  IconMoon,
  IconPlus,
  IconSettings,
  IconSidebarLeft,
  IconSun,
} from "../ui/Icons";
import { SidebarShortcuts, type SidebarModalKind } from "./SidebarShortcuts";
import { WorkspaceGroup } from "./WorkspaceGroup";
import { SystemCapsule } from "./SystemCapsule";

export interface SidebarProps {
  searchOpen?: boolean;
  onSearchOpenChange?: (open: boolean) => void;
  onOpenNewSession?: () => void;
  onOpenPlugins?: () => void;
  onOpenSchedules?: () => void;
  onOpenModelManager?: () => void;
  onOpenExtUi?: () => void;
}

/**
 * 左侧导航栏：品牌头、快捷入口与内联搜索、工作区会话树、系统胶囊与底部操作。
 */
export function Sidebar({
  searchOpen: controlledSearchOpen,
  onSearchOpenChange,
  onOpenNewSession,
  onOpenPlugins,
  onOpenSchedules,
  onOpenModelManager,
  onOpenExtUi,
}: SidebarProps = {}) {
  const {
    setSidebarOpen,
    toggleTheme,
    theme, transport,
    workspaces,
    sessions,
    addWorkspace,
    refreshProviders,
    extensions,
    scheduleItems,
  } = useApp();
  const [internalSearchOpen, setInternalSearchOpen] = useState(false);
  const searchOpen = controlledSearchOpen ?? internalSearchOpen;
  const setSearchOpen = useCallback(
    (next: boolean | ((prev: boolean) => boolean)) => {
      const value = typeof next === "function" ? next(searchOpen) : next;
      if (onSearchOpenChange) onSearchOpenChange(value);
      else setInternalSearchOpen(value);
    },
    [onSearchOpenChange, searchOpen],
  );
  const [searchQuery, setSearchQuery] = useState("");
  const [collapsedMap, setCollapsedMap] = useState<Record<string, boolean>>({});
  const [modal, setModal] = useState<SidebarModalKind | null>(null);
  const [workspaceDraft, setWorkspaceDraft] = useState("");

  const query = searchQuery.trim().toLowerCase();

  const [matches,setMatches]=useState<SessionSummary[]>([]);
  useEffect(()=>{
    let current=true;
    setMatches([]);
    if(!query||!transport)return;
    const timer=setTimeout(()=>void transport.listSessions({q:query}).then(rows=>{if(current)setMatches(rows)}).catch(()=>{}),220);
    return ()=>{current=false;clearTimeout(timer)};
  },[query,transport,sessions]);
  const grouped = useMemo(() => {
    const byCwd = new Map<string, SessionSummary[]>();
    for (const session of query ? matches : sessions) {
      const list = byCwd.get(session.cwd);
      if (list) list.push(session);
      else byCwd.set(session.cwd, [session]);
    }
    const result: Array<{ path: string; name: string; sessions: SessionSummary[] }> = [];
    for (const workspace of workspaces) {
      const all = byCwd.get(workspace.path) ?? [];
      const matched = all;
      if (query && matched.length === 0) continue;
      result.push({ path: workspace.path, name: workspace.name, sessions: matched });
    }
    return result;
  }, [workspaces, sessions, query,matches]);

  const toggleCollapsed = useCallback((path: string) => {
    setCollapsedMap((prev) => ({ ...prev, [path]: !prev[path] }));
  }, []);

  const openModal = useCallback(
    (kind: SidebarModalKind) => {
      if (kind === "new" && onOpenNewSession) {
        onOpenNewSession();
        return;
      }
      if (kind === "extensions" && onOpenPlugins) {
        onOpenPlugins();
        return;
      }
      if (kind === "schedules" && onOpenSchedules) {
        onOpenSchedules();
        return;
      }
      if (kind === "models" && onOpenModelManager) {
        void refreshProviders();
        onOpenModelManager();
        return;
      }
      setModal(kind);
    },
    [onOpenModelManager, onOpenNewSession, onOpenPlugins, onOpenSchedules, refreshProviders],
  );
  const closeModal = useCallback(() => {
    setModal(null);
    setWorkspaceDraft("");
  }, []);

  const submitWorkspace = useCallback(() => {
    const path = workspaceDraft.trim();
    if (!path) return;
    void addWorkspace(path).catch(()=>{});
    setWorkspaceDraft("");
  }, [addWorkspace, workspaceDraft]);

  return (
    <>
      <header className="sidebar-head">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true">
            π
          </span>
          <span>pi-codex</span>
        </div>
        <button
          className="icon-btn"
          type="button"
          title="收起侧栏"
          aria-label="收起侧栏"
          onClick={() => setSidebarOpen(false)}
        >
          <IconSidebarLeft />
        </button>
      </header>

      <SidebarShortcuts
        searchOpen={searchOpen}
        searchQuery={searchQuery}
        onToggleSearch={() => setSearchOpen((prev) => !prev)}
        onSearchQueryChange={setSearchQuery}
        onClearSearch={() => setSearchQuery("")}
        onOpenModal={openModal}
      />

      <div className="sidebar-section-head">
        <span>工作区</span>
        <button
          className="ws-add"
          type="button"
          title="添加工作区目录"
          aria-label="添加工作区目录"
          onClick={() => {
            if (onOpenNewSession) onOpenNewSession();
            else setModal("new");
          }}
        >
          <IconPlus />
        </button>
      </div>

      <div className="sidebar-list scroll-thin" role="tree" aria-label="工作区与会话">
        {grouped.length === 0 ? (
          <div className="sidebar-empty">{query ? "未找到匹配的会话" : "暂无工作区"}</div>
        ) : (
          grouped.map((group) => (
            <WorkspaceGroup
              key={group.path}
              workspace={{
                path: group.path,
                name: group.name,
                sessionCount: group.sessions.length,
                lastUpdatedAt: null,
              }}
              sessions={group.sessions}
              collapsed={Boolean(collapsedMap[group.path]) && !query}
              onToggleCollapsed={toggleCollapsed}
            />
          ))
        )}
      </div>

      <footer className="sidebar-foot">
        <SystemCapsule onOpenExtUi={onOpenExtUi} />
        <div className="foot-actions">
          <button
            className="text-btn"
            type="button"
            title="切换浅色或深色外观"
            onClick={toggleTheme}
          >
            {theme === "dark" ? <IconSun /> : <IconMoon />}
            <span>{theme === "dark" ? "浅色外观" : "深色外观"}</span>
          </button>
          <button
            className="text-btn"
            type="button"
            title="模型管理"
            onClick={() => {
              void refreshProviders();
              if (onOpenModelManager) onOpenModelManager();
              else setModal("models");
            }}
          >
            <IconSettings />
            <span>模型管理</span>
          </button>
        </div>
      </footer>

      <Modal
        open={modal !== null}
        onClose={closeModal}
        size="sm"
        title={
          modal === "schedules"
            ? "定时任务"
            : modal === "extensions"
              ? "插件与扩展"
              : modal === "models"
                ? "模型管理"
                : "添加工作区"
        }
      >
        <div className="sidebar-modal-body">
          {modal === "extensions" &&
            (extensions.length === 0 ? (
              <p className="sidebar-modal-hint">暂无插件与扩展。</p>
            ) : (
              <ul className="mgmt-list">
                {extensions.map((item) => (
                  <li className="mgmt-row" key={item.id}>
                    <div className="mgmt-info">
                      <div className="mgmt-name">{item.name}</div>
                      <div className="mgmt-desc">{item.description}</div>
                    </div>
                    <span className={`mgmt-state${item.enabled ? " on" : ""}`}>
                      {item.enabled ? "已启用" : "已停用"}
                    </span>
                  </li>
                ))}
              </ul>
            ))}
          {modal === "schedules" &&
            (scheduleItems.length === 0 ? (
              <p className="sidebar-modal-hint">暂无定时任务。</p>
            ) : (
              <ul className="mgmt-list">
                {scheduleItems.map((item) => (
                  <li className="mgmt-row" key={item.id}>
                    <div className="mgmt-info">
                      <div className="mgmt-name">{item.name}</div>
                      <div className="mgmt-desc">
                        {item.workspacePath}
                        {item.nextRunAt ? `，下次 ${item.nextRunAt.slice(11, 16)}` : ""}
                      </div>
                    </div>
                    <span className={`mgmt-state${item.enabled ? " on" : ""}`}>
                      {item.enabled ? "已启用" : "已停用"}
                    </span>
                  </li>
                ))}
              </ul>
            ))}
          {modal === "models" && (
            <p className="sidebar-modal-hint">模型与 Provider 管理面板将在此展开。</p>
          )}
          {modal === "new" && (
            <>
              <p className="sidebar-modal-hint">输入工作区目录路径以添加并开始新会话。</p>
              <div className="search-box">
                <input
                  type="text"
                  value={workspaceDraft}
                  placeholder="例如 /home/pi/projects/demo"
                  autoComplete="off"
                  spellCheck={false}
                  aria-label="工作区目录路径"
                  onChange={(event) => setWorkspaceDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key !== "Enter") return;
                    event.preventDefault();
                    submitWorkspace();
                  }}
                />
              </div>
            </>
          )}
        </div>
        <div className="sidebar-modal-foot">
          {modal === "new" && (
            <button
              className="text-btn primary"
              type="button"
              disabled={!workspaceDraft.trim()}
              onClick={() => {
                submitWorkspace();
                closeModal();
              }}
            >
              添加工作区
            </button>
          )}
          {modal !== "new" && (
            <button className="text-btn bordered" type="button" onClick={closeModal}>
              <IconClose />
              <span>关闭</span>
            </button>
          )}
        </div>
      </Modal>
    </>
  );
}

export default Sidebar;
