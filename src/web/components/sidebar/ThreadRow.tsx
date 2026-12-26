"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { useApp } from "../../state/AppProvider";
import { IconChevronDown, IconCopy, IconFork, IconPencil, IconPlus, IconTrash } from "../ui/Icons";
import type { SessionSummary, WorkspaceSummary } from "@shared/index";

/* -------------------------------------------------------------------------- */
/* 时间与状态格式化                                                             */
/* -------------------------------------------------------------------------- */

/** 相对时间：刚刚 / N 分钟前 / N 小时前 / N 天前 / 月-日 */
export function formatRelativeTime(iso: string): string {
  const time = new Date(iso).getTime();
  if (Number.isNaN(time)) return "";
  const diffSec = Math.max(0, Math.floor((Date.now() - time) / 1000));
  if (diffSec < 60) return "刚刚";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHour = Math.floor(diffMin / 60);
  if (diffHour < 24) return `${diffHour} 小时前`;
  const diffDay = Math.floor(diffHour / 24);
  if (diffDay < 7) return `${diffDay} 天前`;
  const date = new Date(time);
  return `${date.getMonth() + 1}-${String(date.getDate()).padStart(2, "0")}`;
}

export type ThreadIndicator = "idle" | "running" | "waitingUi" | "error" | "done";

const STATUS_META: Record<ThreadIndicator, { className: string; label: string }> = {
  idle: { className: "", label: "空闲" },
  running: { className: "running", label: "运行中" },
  waitingUi: { className: "waitingUi", label: "等待确认" },
  error: { className: "error", label: "出错" },
  done: { className: "done", label: "已完成" },
};

export function indicatorForSession(session: SessionSummary): ThreadIndicator {
  switch (session.workerStatus) {
    case "running":
    case "starting":
    case "compacting":
      return "running";
    case "waitingUi":
      return "waitingUi";
    case "error":
      return "error";
    case "idle":
      return "done";
    default:
      return "idle";
  }
}

/* -------------------------------------------------------------------------- */
/* 单行会话条目                                                                 */
/* -------------------------------------------------------------------------- */

export interface ThreadRowProps {
  session: SessionSummary;
  onSelected?: () => void;
}

export function ThreadRow({ session, onSelected }: ThreadRowProps) {
  const { activeSessionId, selectSession, renameSession, cloneSession, deleteSession } = useApp();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(session.title);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const committedRef = useRef(false);

  const active = session.id === activeSessionId;
  const indicator = indicatorForSession(session);
  const statusMeta = STATUS_META[indicator];

  useEffect(() => {
    if (!editing) return;
    const input = inputRef.current;
    if (!input) return;
    input.focus();
    input.select();
  }, [editing]);

  const startRename = useCallback(() => {
    setDraft(session.title);
    committedRef.current = false;
    setEditing(true);
  }, [session.title]);

  const commitRename = useCallback(() => {
    if (committedRef.current) return;
    committedRef.current = true;
    setEditing(false);
    const next = draft.trim();
    if (next && next !== session.title) void renameSession(session.id, next);
  }, [draft, session.id, session.title, renameSession]);

  const cancelRename = useCallback(() => {
    committedRef.current = true;
    setEditing(false);
  }, []);

  const handleSelect = useCallback(() => {
    if (editing) return;
    selectSession(session.id, session);
    onSelected?.();
  }, [editing, selectSession, session, onSelected]);

  return (
    <div
      className="thread-row"
      data-active={String(active)}
      role="button"
      tabIndex={0}
      aria-current={active ? "true" : undefined}
      title={session.title}
      onClick={handleSelect}
      onKeyDown={(event) => {
        if (editing) return;
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          handleSelect();
        }
      }}
    >
      <span
        className={`status-dot ${statusMeta.className}`.trim()}
        title={statusMeta.label}
        aria-label={statusMeta.label}
      />

      {editing ? (
        <input
          ref={inputRef}
          className="thread-rename-input"
          type="text"
          value={draft}
          aria-label="重命名会话"
          onChange={(event) => setDraft(event.target.value)}
          onClick={(event) => event.stopPropagation()}
          onKeyDown={(event) => {
            event.stopPropagation();
            if (event.key === "Enter") {
              event.preventDefault();
              commitRename();
            } else if (event.key === "Escape") {
              event.preventDefault();
              cancelRename();
            }
          }}
          onBlur={commitRename}
        />
      ) : (
        <>
          <span className="thread-title">{session.title}</span>
          {session.parentSession && <IconFork className="thread-fork-icon" aria-label="分叉会话" />}
          <span className="thread-time tnum">{formatRelativeTime(session.updatedAt)}</span>
          <span className="thread-actions">
            <button
              className="thread-mini-btn"
              type="button"
              title="重命名"
              aria-label="重命名"
              onClick={(event) => {
                event.stopPropagation();
                startRename();
              }}
            >
              <IconPencil />
            </button>
            <button
              className="thread-mini-btn"
              type="button"
              title="克隆会话"
              aria-label="克隆会话"
              onClick={(event) => {
                event.stopPropagation();
                void cloneSession(session.id);
              }}
            >
              <IconCopy />
            </button>
            <button
              className="thread-mini-btn danger"
              type="button"
              title="删除会话"
              aria-label="删除会话"
              onClick={(event) => {
                event.stopPropagation();
                void deleteSession(session.id);
              }}
            >
              <IconTrash />
            </button>
          </span>
        </>
      )}
    </div>
  );
}

/* -------------------------------------------------------------------------- */
/* 工作区分组                                                                   */
/* -------------------------------------------------------------------------- */

export interface WorkspaceGroupProps {
  workspace: WorkspaceSummary;
  sessions: SessionSummary[];
  collapsed: boolean;
  onToggleCollapsed: (path: string) => void;
}

export function WorkspaceGroup({ workspace, sessions, collapsed, onToggleCollapsed }: WorkspaceGroupProps) {
  const { createSession } = useApp();

  return (
    <div className="ws-group" data-collapsed={String(collapsed)}>
      <div className="ws-header">
        <button
          className="ws-toggle"
          type="button"
          title={workspace.path}
          aria-expanded={!collapsed}
          onClick={() => onToggleCollapsed(workspace.path)}
        >
          <IconChevronDown className="ws-caret" />
          <span className="ws-name">{workspace.name}</span>
          <span className="ws-count tnum">{sessions.length}</span>
        </button>
        <button
          className="ws-add"
          type="button"
          title="在此目录新建会话"
          aria-label="新建会话"
          onClick={() => {
            void createSession(workspace.path);
          }}
        >
          <IconPlus />
        </button>
      </div>

      <div className="ws-threads">
        <div className="ws-threads-inner">
          {sessions.length === 0 ? (
            <div className="ws-empty">暂无会话</div>
          ) : (
            sessions.map((session) => <ThreadRow key={session.id} session={session} />)
          )}
        </div>
      </div>
    </div>
  );
}
