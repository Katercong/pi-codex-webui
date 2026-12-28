"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { SessionSummary, WorkspaceSummary } from "@shared/index";

import { useApp } from "../../state/AppProvider";
import { IconChevronDown, IconPencil, IconPlus } from "../ui/Icons";
import { ThreadRow } from "./ThreadRow";

const DEFAULT_VISIBLE_SESSIONS = 3;

export interface WorkspaceGroupProps {
  workspace: WorkspaceSummary;
  onSelected?: () => void;
  sessions: SessionSummary[];
  isSearching?: boolean;
  collapsed: boolean;
  onToggleCollapsed: (path: string) => void;
}

/**
 * 工作区分组：折叠头（caret 旋转 + 显示别名/行内重命名 + 悬浮完整路径）+ 新建会话 + 最近 3 条会话（支持展开全部）。
 * 列表展开/收起使用 CSS Grid 1fr 到 0fr 过渡，不改变布局高度。
 */
export function WorkspaceGroup({
  workspace,
  onSelected,
  sessions,
  isSearching = false,
  collapsed,
  onToggleCollapsed,
}: WorkspaceGroupProps) {
  const { activeSessionId, createSession, loadMoreSessions, renameWorkspace } = useApp();
  const [loading, setLoading] = useState(false);
  const [expandedAll, setExpandedAll] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draftName, setDraftName] = useState(workspace.name);
  const [savingName, setSavingName] = useState(false);
  const [pathTipOpen, setPathTipOpen] = useState(false);
  const pathTipTimer = useRef<number | null>(null);
  const nameRef = useRef<HTMLSpanElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const cancelEditRef = useRef(false);

  const clearPathTipTimer = useCallback(() => {
    if (pathTipTimer.current !== null) {
      window.clearTimeout(pathTipTimer.current);
      pathTipTimer.current = null;
    }
  }, []);

  useEffect(() => () => clearPathTipTimer(), [clearPathTipTimer]);

  useEffect(() => {
    if (!editing) setDraftName(workspace.name);
  }, [workspace.name, editing]);

  useEffect(() => {
    if (editing) {
      cancelEditRef.current = false;
      requestAnimationFrame(() => {
        inputRef.current?.focus();
        inputRef.current?.select();
      });
    }
  }, [editing]);

  const openPathTip = useCallback(() => {
    if (editing) return;
    clearPathTipTimer();
    pathTipTimer.current = window.setTimeout(() => setPathTipOpen(true), 320);
  }, [clearPathTipTimer, editing]);

  const closePathTip = useCallback(() => {
    clearPathTipTimer();
    setPathTipOpen(false);
  }, [clearPathTipTimer]);

  const handleCreate = useCallback(() => {
    void createSession(workspace.path);
  }, [createSession, workspace.path]);

  const commitRename = useCallback(async () => {
    if (cancelEditRef.current) {
      cancelEditRef.current = false;
      setEditing(false);
      setDraftName(workspace.name);
      return;
    }
    if (savingName) return;
    const trimmed = draftName.trim();
    if (trimmed === workspace.name) {
      setEditing(false);
      return;
    }
    setSavingName(true);
    try {
      const ok = await renameWorkspace(workspace.path, trimmed);
      if (ok) setEditing(false);
    } finally {
      setSavingName(false);
    }
  }, [draftName, renameWorkspace, savingName, workspace.name, workspace.path]);

  const totalCount = Math.max(sessions.length, workspace.sessionCount);
  const visibleSessions = useMemo(() => {
    if (isSearching || expandedAll || sessions.length <= DEFAULT_VISIBLE_SESSIONS) {
      return sessions;
    }
    const top = sessions.slice(0, DEFAULT_VISIBLE_SESSIONS);
    if (activeSessionId && !top.some((s) => s.id === activeSessionId)) {
      const activeRow = sessions.find((s) => s.id === activeSessionId);
      if (activeRow) return [...top, activeRow];
    }
    return top;
  }, [isSearching, expandedAll, sessions, activeSessionId]);

  const hasHiddenSessions = !isSearching && totalCount > DEFAULT_VISIBLE_SESSIONS;

  return (
    <div className="ws-group" data-collapsed={String(collapsed)} role="treeitem" aria-expanded={!collapsed}>
      <div className="ws-header">
        {editing ? (
          <div className="ws-rename-wrap">
            <IconChevronDown className="ws-caret" />
            <input
              ref={inputRef}
              type="text"
              className="ws-rename-input"
              aria-label="重命名工作区输入"
              value={draftName}
              maxLength={80}
              disabled={savingName}
              placeholder="留空恢复默认目录名"
              onChange={(event) => setDraftName(event.target.value)}
              onBlur={() => void commitRename()}
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing) return;
                if (event.key === "Escape") {
                  event.preventDefault();
                  event.stopPropagation();
                  cancelEditRef.current = true;
                  setEditing(false);
                  setDraftName(workspace.name);
                } else if (event.key === "Enter") {
                  event.preventDefault();
                  event.stopPropagation();
                  void commitRename();
                }
              }}
            />
          </div>
        ) : (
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
        )}
        <div className="ws-actions">
          {!editing && (
            <button
              className="ws-add ws-rename-btn"
              type="button"
              title="重命名工作区"
              aria-label="重命名工作区"
              onClick={(event) => {
                event.stopPropagation();
                closePathTip();
                setDraftName(workspace.name);
                setEditing(true);
              }}
            >
              <IconPencil />
            </button>
          )}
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
            visibleSessions.map((session) => (
              <ThreadRow key={session.id} session={session} onSelected={onSelected} />
            ))
          )}
          {hasHiddenSessions && !expandedAll && (
            <button
              type="button"
              className="ws-more-btn tnum"
              disabled={loading}
              onClick={() => {
                setExpandedAll(true);
                if (sessions.length < workspace.sessionCount) {
                  setLoading(true);
                  void loadMoreSessions(workspace.path).finally(() => setLoading(false));
                }
              }}
            >
              {loading ? "加载中…" : `展开全部 (${totalCount})`}
            </button>
          )}
          {hasHiddenSessions && expandedAll && (
            <div className="ws-more-actions">
              {sessions.length < workspace.sessionCount && (
                <button
                  type="button"
                  className="ws-more-btn"
                  disabled={loading}
                  onClick={() => {
                    setLoading(true);
                    void loadMoreSessions(workspace.path).finally(() => setLoading(false));
                  }}
                >
                  {loading ? "加载中…" : "加载更多会话"}
                </button>
              )}
              <button
                type="button"
                className="ws-more-btn"
                onClick={() => setExpandedAll(false)}
              >
                收起至最近 3 条
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export default WorkspaceGroup;
