"use client";

import { useEffect, useCallback, useMemo, useState } from "react";

import type { SessionSummary } from "@shared/index";

import { useApp } from "../../state/AppProvider";

import { IconFeedback, IconMoon, IconPlus, IconSettings, IconSidebarLeft, IconSun } from "../ui/Icons";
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
  onOpenFeedback?: () => void;
  onOpenWebSearch?: () => void;
  onOpenSwarmSettings?: () => void;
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
  onOpenFeedback,
  onOpenWebSearch,
  onOpenSwarmSettings,
}: SidebarProps = {}) {
  const {
    sidebarOpen,
    setSidebarOpen,
    toggleTheme,
    theme,
    transport,
    workspaces,
    sessions,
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

  const query = searchOpen ? searchQuery.trim().toLowerCase() : "";
  const [searchLimit, setSearchLimit] = useState(200);
  useEffect(() => {
    if (!sidebarOpen && searchOpen) setSearchOpen(false);
  }, [sidebarOpen, searchOpen, setSearchOpen]);
  useEffect(() => {
    if (!searchOpen) setSearchQuery("");
    setSearchLimit(200);
  }, [searchOpen, query]);

  const [searchState, setSearchState] = useState<"loading" | "failed" | "ready">("ready");
  const [retry, setRetry] = useState(0);
  const [matches, setMatches] = useState<SessionSummary[]>([]);
  useEffect(() => {
    let current = true;
    if (!query || !transport) {
      setMatches([]);
      setSearchState("ready");
      return;
    }
    setSearchState("loading");
    const timer = setTimeout(
      () =>
        void transport
          .listSessions({ q: query, limit: searchLimit + 1 })
          .then((rows) => {
            if (current) {
              setMatches(rows);
              setSearchState("ready");
            }
          })
          .catch(() => {
            if (current) setSearchState("failed");
          }),
      220,
    );
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [query, transport, sessions, retry, searchLimit]);
  const grouped = useMemo(() => {
    const byCwd = new Map<string, SessionSummary[]>();
    for (const session of query ? matches.slice(0, searchLimit) : sessions) {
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
  }, [workspaces, sessions, query, matches, searchLimit]);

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
    },
    [onOpenModelManager, onOpenNewSession, onOpenPlugins, onOpenSchedules, refreshProviders],
  );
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
          }}
        >
          <IconPlus />
        </button>
      </div>

      {query && searchState !== "ready" && (
        <div className="ov-hint" role="status" style={{ padding: "4px 12px" }}>
          {searchState === "loading" ? (
            matches.length ? (
              "正在更新结果…"
            ) : (
              "正在搜索…"
            )
          ) : (
            <>
              {matches.length ? "更新失败，保留上次结果" : "搜索失败"}{" "}
              <button className="text-btn" onClick={() => setRetry((n) => n + 1)}>
                重试
              </button>
            </>
          )}
        </div>
      )}
      <div className="sidebar-list scroll-thin" role="tree" aria-label="工作区与会话">
        {query && searchState !== "ready" && !grouped.length ? null : grouped.length === 0 ? (
          <div className="sidebar-empty">{query ? "未找到匹配的会话" : "暂无工作区"}</div>
        ) : (
          grouped.map((group) => (
            <WorkspaceGroup
              key={group.path}
              workspace={{
                path: group.path,
                name: group.name,
                sessionCount: query
                  ? group.sessions.length
                  : Math.max(
                      group.sessions.length,
                      workspaces.find((w) => w.path === group.path)?.sessionCount ?? 0,
                    ),
                lastUpdatedAt: null,
              }}
              sessions={group.sessions}
              collapsed={Boolean(collapsedMap[group.path]) && !query}
              onSelected={
                searchOpen
                  ? () => {
                      setSearchOpen(false);
                      setCollapsedMap((m) => ({ ...m, [group.path]: false }));
                    }
                  : undefined
              }
              onToggleCollapsed={toggleCollapsed}
            />
          ))
        )}
        {query && matches.length > searchLimit && (
          <button className="text-btn" onClick={() => setSearchLimit((n) => n + 200)}>
            加载更多结果
          </button>
        )}
      </div>
      <footer className="sidebar-foot">
        <SystemCapsule onOpenWebSearch={onOpenWebSearch} onOpenSwarmSettings={onOpenSwarmSettings} />
        <div className="foot-actions">
          <button className="text-btn" type="button" title="切换浅色或深色外观" onClick={toggleTheme}>
            {theme === "dark" ? <IconSun /> : <IconMoon />}
            <span>{theme === "dark" ? "浅色外观" : "深色外观"}</span>
          </button>
          {onOpenFeedback && (
            <button className="text-btn" type="button" title="提交反馈" onClick={onOpenFeedback}>
              <IconFeedback />
              <span>反馈</span>
            </button>
          )}
          <button
            className="text-btn"
            type="button"
            title="模型管理"
            onClick={() => {
              void refreshProviders();
              if (onOpenModelManager) onOpenModelManager();
            }}
          >
            <IconSettings />
            <span>模型管理</span>
          </button>
        </div>
      </footer>
    </>
  );
}

export default Sidebar;
