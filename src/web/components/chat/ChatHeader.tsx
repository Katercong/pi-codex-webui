"use client";

import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";

import { useApp } from "../../state/AppProvider";
import { IconDrawerRight, IconNewSession, IconSidebarLeft } from "../ui/Icons";

export interface ChatHeaderProps {
  onOpenNewSession?: () => void;
  onSimulateReconnect?: () => void;
}

export function ChatHeader({ onOpenNewSession, onSimulateReconnect }: ChatHeaderProps) {
  const {
    sidebarOpen,
    setSidebarOpen,
    drawerOpen,
    toggleDrawer,
    activeSession,
    renameSession,
    mode,
    switchMode,
    connectionState,
    simulateReconnect,
    changes,
  } = useApp();

  const [editing, setEditing] = useState(false);
  const [draftTitle, setDraftTitle] = useState("");
  const [savedFlash, setSavedFlash] = useState(false);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const skipBlurRef = useRef(false);
  const flashTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    setEditing(false);
    setDraftTitle("");
  }, [activeSession?.id]);

  useEffect(() => {
    return () => {
      if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (!editing) return;
    const input = inputRef.current;
    if (!input) return;
    input.focus();
    input.select();
  }, [editing]);

  const beginEdit = useCallback(() => {
    if (!activeSession) return;
    skipBlurRef.current = false;
    setDraftTitle(activeSession.title);
    setEditing(true);
  }, [activeSession]);

  const triggerSavedFlash = useCallback(() => {
    setSavedFlash(true);
    if (flashTimerRef.current) clearTimeout(flashTimerRef.current);
    flashTimerRef.current = setTimeout(() => setSavedFlash(false), 900);
  }, []);

  const commitTitle = useCallback(() => {
    if (!activeSession) {
      setEditing(false);
      return;
    }
    const trimmed = draftTitle.trim();
    setEditing(false);
    if (!trimmed || trimmed === activeSession.title) return;
    void renameSession(activeSession.id, trimmed).then(() => {
      triggerSavedFlash();
    });
  }, [activeSession, draftTitle, renameSession, triggerSavedFlash]);

  const cancelEdit = useCallback(() => {
    skipBlurRef.current = true;
    setEditing(false);
    setDraftTitle("");
  }, []);

  const handleTitleKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLInputElement>) => {
      if (event.key === "Enter") {
        event.preventDefault();
        skipBlurRef.current = true;
        commitTitle();
      } else if (event.key === "Escape") {
        event.preventDefault();
        cancelEdit();
      }
    },
    [commitTitle, cancelEdit],
  );

  const handleTitleBlur = useCallback(() => {
    if (skipBlurRef.current) {
      skipBlurRef.current = false;
      return;
    }
    commitTitle();
  }, [commitTitle]);

  const handleReconnectClick = useCallback(() => {
    if (onSimulateReconnect) onSimulateReconnect();
    else simulateReconnect();
  }, [onSimulateReconnect, simulateReconnect]);

  const sshLabel =
    connectionState === "connected"
      ? "SSH 已连接"
      : connectionState === "reconnecting"
        ? "SSH 重连中"
        : "SSH 已断开";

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
            <input
              ref={inputRef}
              type="text"
              className="session-title-input"
              value={draftTitle}
              aria-label="编辑会话标题"
              onChange={(event) => setDraftTitle(event.target.value)}
              onKeyDown={handleTitleKeyDown}
              onBlur={handleTitleBlur}
            />
          ) : (
            <button
              type="button"
              className={`session-title-btn${savedFlash ? " is-saved" : ""}`}
              title="点击重命名会话"
              onClick={beginEdit}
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
        <button
          type="button"
          className="text-btn bordered mode-toggle-btn"
          data-mode={mode}
          title="切换数据源"
          onClick={() => switchMode(mode === "mock" ? "live" : "mock")}
        >
          {mode === "mock" ? "演示数据" : "实时服务"}
        </button>

        <button
          type="button"
          className="ssh-pill"
          data-state={connectionState}
          title="点击模拟断线重连"
          onClick={handleReconnectClick}
        >
          <span className={`ssh-dot ${connectionState}`} aria-hidden="true" />
          <span className="ssh-label">{sshLabel}</span>
        </button>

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
