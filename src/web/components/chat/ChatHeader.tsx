"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { SessionTitleInput } from "../ui/SessionTitleInput";
import { useApp } from "../../state/AppProvider";
import { IconActivity, IconDrawerRight, IconGrid, IconNewSession, IconSidebarLeft } from "../ui/Icons";

export interface ChatHeaderProps {
  onOpenNewSession?: () => void;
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
    jobs,
    artifacts,
    artifactStudioOpen,
    drawerTab,
    openJobsDrawer,
    openArtifactStudio,
  } = useApp();

  const activeJobs = jobs.filter((j) => j.status === "running" || j.status === "queued");
  const errorJobs = jobs.filter((j) => j.status === "failed" || j.status === "partial");
  const showJobsCapsule = activeJobs.length > 0 || errorJobs.length > 0 || (drawerOpen && drawerTab === "jobs");
  const reviseArtifactCount = artifacts.filter((a) => a.latestVerdict === "revise").length;
  const showArtifactsCapsule = artifacts.length > 0 || artifactStudioOpen;
  const primaryActiveJob = activeJobs[0];
  const jobsCapsuleLabel =
    activeJobs.length > 0
      ? primaryActiveJob && primaryActiveJob.totalItems > 0 && activeJobs.length === 1
        ? `任务 ${primaryActiveJob.completedItems}/${primaryActiveJob.totalItems}`
        : `任务 ${activeJobs.length}`
      : errorJobs.length > 0
        ? `任务异常 ${errorJobs.length}`
        : "任务";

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
        <span className="ssh-pill" data-state={connectionState} data-busy={busy} title={sshLabel} aria-label={sshLabel}>
          <span className={`ssh-dot ${connectionState}`} aria-hidden="true" />
          <span className="ssh-label">{sshLabel}</span>
        </span>

        {showJobsCapsule && (
          <button
            type="button"
            className={`text-btn bordered topbar-job-capsule${activeJobs.length > 0 ? " is-running" : errorJobs.length > 0 ? " is-warn" : ""}`}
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

        {showArtifactsCapsule && (
          <button
            type="button"
            className={`text-btn bordered topbar-artifact-capsule${reviseArtifactCount > 0 ? " is-warn" : ""}`}
            aria-pressed={artifactStudioOpen}
            title="打开宽屏产物评审台"
            onClick={() => openArtifactStudio()}
          >
            <IconGrid className="topbar-artifact-icon" />
            <span>评审台</span>
            <span className="tnum">{artifacts.length}</span>
          </button>
        )}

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
