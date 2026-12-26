"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { SessionTitleInput } from "../ui/SessionTitleInput";
import { ActionMenu } from "../ui/ActionMenu";
import { recall } from "../../state/tabMemory";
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
  const {
    activeSessionId,
    selectSession,
    cloneSession,
    deleteSession,
    draftBySession,
    composerText,
    composerAttachments,
  } = useApp();
  const [editing, setEditing] = useState(false);
  const active = session.id === activeSessionId;
  const indicator = indicatorForSession(session);
  const statusMeta = STATUS_META[indicator];

  const hasDraft = active
    ? !!(composerText || composerAttachments.length)
    : !!(draftBySession[session.id] ?? recall("draft." + session.id));
  const handleSelect = useCallback(() => {
    if (editing) return;
    selectSession(session.id, session);
    onSelected?.();
  }, [editing, selectSession, session, onSelected]);

  return (
    <div className="thread-row" data-active={String(active)}>
      {editing ? (
        <SessionTitleInput id={session.id} title={session.title} onFinish={() => setEditing(false)} />
      ) : (
        <>
          <button
            className="thread-select"
            aria-current={active ? "true" : undefined}
            title={session.title}
            onClick={handleSelect}
          >
            <span
              className={`status-dot ${statusMeta.className}`}
              title={statusMeta.label}
              aria-label={statusMeta.label}
            />
            <span className="thread-title">{session.title}</span>
            {session.parentSession && <IconFork className="thread-fork-icon" aria-label="分叉会话" />}
            {hasDraft ? (
              <small className="thread-draft">草稿</small>
            ) : (
              <span className="thread-time tnum">{formatRelativeTime(session.updatedAt)}</span>
            )}
          </button>
          <ActionMenu label="会话操作">
            <div className="action-caption">
              {session.title}
              <small>{session.cwd}</small>
            </div>
            <button onClick={() => setEditing(true)}>
              <IconPencil />
              重命名
            </button>
            <button onClick={() => void cloneSession(session.id)}>
              <IconCopy />
              克隆会话
            </button>
            <button className="danger" onClick={() => void deleteSession(session.id)}>
              <IconTrash />
              删除会话
            </button>
          </ActionMenu>
        </>
      )}
    </div>
  );
}
