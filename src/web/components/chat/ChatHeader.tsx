"use client";

import { useCallback, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";

import { SessionTitleInput } from "../ui/SessionTitleInput";
import { useApp } from "../../state/AppProvider";
import { IconDrawerRight, IconNewSession, IconSidebarLeft } from "../ui/Icons";

export interface ChatHeaderProps {
  onOpenNewSession?: () => void;
}

function RunTimer({ label }: { label: string }) {
  const [start] = useState(() => performance.now());
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const timer = window.setInterval(() => setSeconds(Math.floor((performance.now() - start) / 1000)), 250);
    return () => window.clearInterval(timer);
  }, [start]);
  return (
    <span className="tnum" role="timer">
      {label} {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}
    </span>
  );
}

export function ChatHeader({ onOpenNewSession }: ChatHeaderProps) {
  const {
    sidebarOpen,
    setSidebarOpen,
    drawerOpen,
    toggleDrawer,
    activeSession,

    streamingStatus,
    subscribedId,
    connectionState,

    changes,
  } = useApp();

  const [editing, setEditing] = useState(false);
  const [savedFlash, setSavedFlash] = useState(false);

  const flashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    setEditing(false);
    setSavedFlash(false);
  }, [activeSession?.id]);

  useEffect(() => {
    return () => {
      if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
    };
  }, []);

  const triggerSavedFlash = useCallback(() => {
    setSavedFlash(true);
    if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
    flashTimerRef.current = setTimeout(() => setSavedFlash(false), 900);
  }, []);

  const busy = streamingStatus === "running" || streamingStatus === "compacting";
  const sshLabel =
    connectionState === "connected"
      ? activeSession
        ? activeSession.id === subscribedId
          ? "会话已连接"
          : "同步中"
        : "服务已连接"
      : connectionState === "reconnecting"
        ? "重连中"
        : "服务已断开";

  return (
    <header className="chat-header">
      <div className="chat-header-left">
        {!sidebarOpen && (
          <button
            type="button"
            className="icon-btn"
            title="展开侧栏"
            aria-label="展开侧栏"
            onClick={() => setSidebarOpen(true)}
          >
            <IconSidebarLeft />
          </button>
        )}

        {!sidebarOpen && onOpenNewSession && (
          <button
            type="button"
            className="icon-btn"
            title="新建会话"
            aria-label="新建会话"
            onClick={onOpenNewSession}
          >
            <IconNewSession />
          </button>
        )}

        {activeSession ? (
          editing ? (
            <SessionTitleInput
              key={activeSession.id}
              id={activeSession.id}
              title={activeSession.title}
              header
              onFinish={(saved) => {
                setEditing(false);
                if (saved) triggerSavedFlash();
              }}
            />
          ) : (
            <button
              type="button"
              className={`session-title-btn${savedFlash ? " is-saved" : ""}`}
              title="点击重命名会话"
              onClick={() => setEditing(true)}
            >
              <span className="session-title-text">{activeSession.title}</span>
            </button>
          )
        ) : (
          <span className="session-title-static">pi-codex-webui</span>
        )}

        {activeSession && (
          <span className="topbar-cwd mono" title={activeSession.cwd}>
            {activeSession.cwd}
          </span>
        )}
      </div>

      <div className="chat-header-right">
        <span className="ssh-pill" data-state={connectionState} data-busy={busy} title={sshLabel}>
          <span className={`ssh-dot ${connectionState}`} aria-hidden="true" />
          {busy ? (
            <RunTimer
              key={activeSession?.id}
              label={connectionState !== "connected" ? sshLabel : streamingStatus === "compacting" ? "压缩中" : "处理中"}
            />
          ) : (
            <span className="ssh-label">{sshLabel}</span>
          )}
        </span>

        <button
          type="button"
          className="text-btn bordered drawer-toggle-btn"
          aria-pressed={drawerOpen}
          title="切换右侧变更与文件面板"
          onClick={toggleDrawer}
        >
          <IconDrawerRight />
          <span className="drawer-toggle-label">变更</span>
          <span className="change-count tnum">{changes.length}</span>
        </button>
      </div>
    </header>
  );
}
