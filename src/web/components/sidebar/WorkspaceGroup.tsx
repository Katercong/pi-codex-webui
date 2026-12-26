"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import type { SessionSummary, WorkspaceSummary } from "@shared/index";

import { useApp } from "../../state/AppProvider";
import { IconChevronDown, IconPlus } from "../ui/Icons";
import { ThreadRow } from "./ThreadRow";

export interface WorkspaceGroupProps {
  workspace: WorkspaceSummary;
  onSelected?: () => void;
  sessions: SessionSummary[];
  collapsed: boolean;
  onToggleCollapsed: (path: string) => void;
}

/**
 * 工作区分组：折叠头（caret 旋转 + 名称 + 悬浮完整路径）+ 新建会话 + 会话列表。
 * 列表展开/收起使用 CSS Grid 1fr 到 0fr 过渡，不改变布局高度。
 */
export function WorkspaceGroup({
  workspace,
  onSelected,
  sessions,
  collapsed,
  onToggleCollapsed,
}: WorkspaceGroupProps) {
  const { createSession, loadMoreSessions } = useApp();
  const [loading, setLoading] = useState(false);
  const [pathTipOpen, setPathTipOpen] = useState(false);
  const pathTipTimer = useRef<number | null>(null);
  const nameRef = useRef<HTMLSpanElement | null>(null);

  const clearPathTipTimer = useCallback(() => {
    if (pathTipTimer.current !== null) {
      window.clearTimeout(pathTipTimer.current);
      pathTipTimer.current = null;
    }
  }, []);

  useEffect(() => () => clearPathTipTimer(), [clearPathTipTimer]);

  const openPathTip = useCallback(() => {
    clearPathTipTimer();
    pathTipTimer.current = window.setTimeout(() => setPathTipOpen(true), 320);
  }, [clearPathTipTimer]);

  const closePathTip = useCallback(() => {
    clearPathTipTimer();
    setPathTipOpen(false);
  }, [clearPathTipTimer]);

  const handleCreate = useCallback(() => {
    void createSession(workspace.path);
  }, [createSession, workspace.path]);

  return (
    <div className="ws-group" data-collapsed={String(collapsed)} role="treeitem" aria-expanded={!collapsed}>
      <div className="ws-header">
        <button
          className="ws-toggle"
          type="button"
          aria-expanded={!collapsed}
          onClick={() => onToggleCollapsed(workspace.path)}
        >
          <IconChevronDown className="ws-caret" />
          <span
            className="ws-name"
            ref={nameRef}
            onMouseEnter={openPathTip}
            onMouseLeave={closePathTip}
            onFocus={openPathTip}
            onBlur={closePathTip}
          >
            {workspace.name}
          </span>
          <span className="ws-count tnum">{workspace.sessionCount}</span>
        </button>
        <button
          className="ws-add"
          type="button"
          title="在此目录新建会话"
          aria-label="在此目录新建会话"
          onClick={handleCreate}
        >
          <IconPlus />
        </button>
      </div>

      {pathTipOpen && (
        <div className="ws-path-tip mono" role="tooltip">
          {workspace.path}
        </div>
      )}

      <div className="ws-threads" inert={collapsed}>
        <div className="ws-threads-inner">
          {workspace.sessionCount === 0 ? (
            <div className="ws-empty">暂无会话</div>
          ) : (
            sessions.map((session) => (
              <ThreadRow key={session.id} session={session} onSelected={onSelected} />
            ))
          )}
          {sessions.length < workspace.sessionCount && (
            <button
              className="text-btn"
              disabled={loading}
              onClick={() => {
                setLoading(true);
                void loadMoreSessions(workspace.path).finally(() => setLoading(false));
              }}
            >
              {loading ? "加载中…" : "加载更多会话"}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

export default WorkspaceGroup;
