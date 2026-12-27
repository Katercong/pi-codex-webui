"use client";

import { useEffect, useState } from "react";

import type { ConnectionState, WorkerStatus } from "@shared/index";

import { useApp, type RunStage } from "../../state/AppProvider";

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
  if (connectionState !== "connected") return "重连中…";
  switch (runStage) {
    case "connecting":
      return "连接中…";
    case "starting":
      return "启动会话中…";
    case "waiting":
      return "等待模型响应…";
    case "thinking":
      return "思考中…";
    case "tools":
      return "正在处理工具…";
    case "answering":
      return "生成中…";
    case "stopping":
      return "正在停止…";
    case "compacting":
      return "压缩上下文中…";
    default:
      return streamingStatus === "compacting" ? "压缩上下文中…" : "等待模型响应…";
  }
}

export function RunStatusRow() {
  const { runStage, runStartedAt, streamingStatus, connectionState } = useApp();
  const label = getRunStageLabel(runStage, streamingStatus, connectionState);
  const subtle = runStage === "answering" && connectionState === "connected";

  return (
    <div
      className="run-status-row"
      data-stage={runStage ?? "waiting"}
      data-subtle={subtle ? "true" : "false"}
      role="status"
      aria-live="polite"
    >
      <span className="proc-spin" aria-hidden="true" />
      <span className="run-status-label shimmer-text">{label}</span>
      <ElapsedTimer startedAt={runStartedAt} />
    </div>
  );
}
