"use client";

import { useEffect, useMemo, useState } from "react";

import type { ConnectionState, ToolExecutionItem, WorkerStatus } from "@shared/index";

import { useApp, type RunStage } from "../../state/AppProvider";
import { describeLiveActivity } from "./stageModel";

export function formatElapsed(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const min = Math.floor(totalSec / 60);
  const rem = totalSec % 60;
  return `${min}m ${rem}s`;
}

export function ElapsedTimer({ startedAt, className }: { startedAt: number | null; className?: string }) {
  const [fallbackStart] = useState(() => performance.now());
  const origin = startedAt ?? fallbackStart;
  const [elapsedMs, setElapsedMs] = useState(() => Math.max(0, performance.now() - origin));

  useEffect(() => {
    setElapsedMs(Math.max(0, performance.now() - origin));
    const timer = window.setInterval(() => {
      setElapsedMs(Math.max(0, performance.now() - origin));
    }, 250);
    return () => window.clearInterval(timer);
  }, [origin]);

  return (
    <span className={className ? `run-timer tnum ${className}` : "run-timer tnum"} role="timer">
      {formatElapsed(elapsedMs)}
    </span>
  );
}

export function getRunStageLabel(
  runStage: RunStage | null,
  streamingStatus: WorkerStatus | null,
  connectionState: ConnectionState,
): string {
  return describeLiveActivity({
    connectionState,
    runStage,
    streamingStatus,
    retryState: null,
    preparingToolName: null,
    compactionReason: null,
    runningTools: [],
  }).label;
}

export interface LiveActivityBarProps {
  onJumpToActive?: () => void;
}

export function LiveActivityBar({ onJumpToActive }: LiveActivityBarProps) {
  const {
    messages,
    runStage,
    runStartedAt,
    stageStartedAt,
    retryState,
    preparingToolName,
    preparingToolTarget,
    preparingToolBytes,
    thinkingChars,
    turnCount,
    activePhysicalModel,
    orchestratorState,
    pendingUi,
    compactionReason,
    streamingStatus,
    connectionState,
  } = useApp();

  const [nowMs, setNowMs] = useState(() => Date.now());
  const [perfNow, setPerfNow] = useState(() => performance.now());
  const needsSilentTick =
    runStage === "model_connected" ||
    runStage === "submitting_tools" ||
    runStage === "waiting" ||
    (runStage === "thinking" && thinkingChars === 0);
  useEffect(() => {
    if (!retryState && !needsSilentTick) return;
    setNowMs(Date.now());
    setPerfNow(performance.now());
    const id = window.setInterval(() => {
      setNowMs(Date.now());
      setPerfNow(performance.now());
    }, retryState ? 500 : 1000);
    return () => window.clearInterval(id);
  }, [retryState, needsSilentTick, stageStartedAt]);

  const runningTools = useMemo<ToolExecutionItem[]>(() => {
    const out: ToolExecutionItem[] = [];
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const m = messages[i];
      if (!m || m.role === "user") break;
      if (m.role !== "assistant") continue;
      for (const tool of m.tools) {
        if (tool.status === "running") out.push(tool);
      }
    }
    return out;
  }, [messages]);

  const retryRemainingSec = useMemo(() => {
    if (!retryState) return null;
    const started = Date.parse(retryState.startedAt);
    if (!Number.isFinite(started)) return null;
    const leftMs = started + retryState.delayMs - nowMs;
    return Math.max(0, Math.ceil(leftMs / 1000));
  }, [retryState, nowMs]);

  const stageElapsedMs = stageStartedAt !== null ? Math.max(0, perfNow - stageStartedAt) : 0;

  const activity = describeLiveActivity({
    connectionState,
    runStage,
    streamingStatus,
    retryState,
    preparingToolName,
    preparingToolTarget,
    preparingToolBytes,
    compactionReason,
    runningTools,
    retryRemainingSec,
    thinkingChars,
    stageElapsedMs,
    turnCount,
    waitingUiTitle: pendingUi[0]?.title ?? null,
    activePhysicalModel,
    orchestratorState,
  });

  const busy =
    streamingStatus === "running" ||
    streamingStatus === "compacting" ||
    runStage !== null ||
    retryState !== null;

  const content = (
    <>
      <span className="live-activity-indicator" aria-hidden="true">
        {activity.tone === "warn" ? (
          <span className="activity-warn-dot" />
        ) : (
          <span className="proc-spin" />
        )}
      </span>
      <span className="run-status-label shimmer-text">{activity.label}</span>
      {activity.target && (
        <span className="live-activity-target mono" title={activity.target}>
          {activity.target}
        </span>
      )}
      {activity.detail && (
        <span className="live-activity-detail tnum" title={activity.detail}>
          {activity.detail}
        </span>
      )}
      {busy && <ElapsedTimer startedAt={runStartedAt} className="live-activity-timer" />}
    </>
  );

  if (onJumpToActive) {
    return (
      <div className="live-activity-bar-wrap">
        <button
          type="button"
          className="live-activity-bar run-status-row"
          data-tone={activity.tone}
          data-stage={runStage ?? "waiting"}
          data-subtle={activity.tone === "subtle" ? "true" : "false"}
          role="status"
          aria-live="polite"
          title="定位到当前活跃阶段"
          onClick={onJumpToActive}
        >
          {content}
        </button>
      </div>
    );
  }

  return (
    <div className="live-activity-bar-wrap">
      <div
        className="live-activity-bar run-status-row"
        data-tone={activity.tone}
        data-stage={runStage ?? "waiting"}
        data-subtle={activity.tone === "subtle" ? "true" : "false"}
        role="status"
        aria-live="polite"
      >
        {content}
      </div>
    </div>
  );
}

export function RunStatusRow() {
  return <LiveActivityBar />;
}
