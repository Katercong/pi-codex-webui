"use client";

import { useCallback, useEffect, useState } from "react";

import type { SystemMetrics, WorkerStatus, WorkerSummary } from "@shared/index";

import { useApp } from "../../state/AppProvider";
import { Modal } from "../ui/Modal";

export interface WorkerLimitModalProps {
  open: boolean;
  onClose: () => void;
}

const STATUS_LABEL: Record<WorkerStatus, string> = {
  starting: "启动中",
  idle: "空闲",
  running: "运行中",
  compacting: "压缩中",
  waitingUi: "等待确认",
  error: "出错",
};

function formatMemory(bytes: number | null): string {
  if (bytes == null || bytes <= 0) return "0 MB";
  const mb = bytes / (1024 * 1024);
  if (mb >= 1024) return `${(mb / 1024).toFixed(1)} GB`;
  return `${Math.round(mb)} MB`;
}

function formatIdle(idleSec: number): string {
  if (idleSec < 5) return "刚刚活跃";
  if (idleSec < 60) return `空闲 ${Math.round(idleSec)} 秒`;
  const mins = Math.floor(idleSec / 60);
  if (mins < 60) return `空闲 ${mins} 分钟`;
  const hours = Math.floor(mins / 60);
  return `空闲 ${hours} 小时`;
}

function statusBadgeClass(status: WorkerStatus): string {
  if (status === "running" || status === "compacting" || status === "starting") return "running";
  if (status === "waitingUi") return "warn";
  if (status === "error") return "err";
  return "";
}

/**
 * 进程限额与资源回收弹窗：查看活跃会话进程状态、RSS 内存与空闲时长，并支持一键回收。
 */
export function WorkerLimitModal({ open, onClose }: WorkerLimitModalProps) {
  const { metrics, transport, pushToast } = useApp();
  const [snapshot, setSnapshot] = useState<SystemMetrics | null>(null);
  const [stoppingId, setStoppingId] = useState<string | null>(null);

  useEffect(() => {
    setSnapshot(metrics);
  }, [metrics]);

  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    void transport
      .getSystemMetrics()
      .then((next) => {
        if (!cancelled) setSnapshot(next);
      })
      .catch(() => {
        /* 保持已有指标快照 */
      });
    return () => {
      cancelled = true;
    };
  }, [open, transport]);

  const current = snapshot ?? metrics;
  const workers = current?.workers ?? [];

  const handleReclaim = useCallback(
    async (worker: WorkerSummary) => {
      if (stoppingId || (worker.status !== "idle" && !confirm("终止正在运行的任务？"))) return;
      setStoppingId(worker.sessionId);
      try {
        await transport.stopWorker(worker.sessionId);
        const next = await transport.getSystemMetrics();
        setSnapshot(next);
        pushToast(`已回收进程：${worker.title}`, "warn");
      } catch (error) {
        pushToast(error instanceof Error ? error.message : "回收进程失败", "err");
      } finally {
        setStoppingId(null);
      }
    },
    [stoppingId, transport, pushToast],
  );

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="进程与内存管理"
      size="sm"
      footer={
        <div className="ov-foot-bar">
          <button className="text-btn bordered" type="button" onClick={onClose}>
            关闭
          </button>
        </div>
      }
    >
      <div className="ov-stack">
        <p className="ov-hint">当前活跃会话较多时，可一键回收闲置进程以释放宿主机内存。</p>

        {current && (
          <div className="ov-worker-summary tnum">
            <span>
              活跃进程：{current.activeWorkerCount} / {current.maxWorkers}
            </span>
            <span>服务内存：{formatMemory(current.serverRssBytes)}</span>
          </div>
        )}

        {workers.length === 0 ? (
          <div className="ov-empty">暂无活跃进程</div>
        ) : (
          <div className="ov-stack">
            {workers.map((worker) => (
              <div className="ov-row-card" key={worker.sessionId}>
                <div className="ov-row-main">
                  <div className="ov-row-title">
                    <span className={`status-dot ${worker.status}`} aria-hidden="true" />
                    <span>{worker.title}</span>
                    <span className={`ov-badge ${statusBadgeClass(worker.status)}`}>
                      {STATUS_LABEL[worker.status] ?? worker.status}
                    </span>
                  </div>
                  <div className="ov-row-desc mono">{worker.cwd}</div>
                  <div className="ov-row-meta tnum">
                    <span>RSS：{formatMemory(worker.rssBytes)}</span>
                    <span>{formatIdle(worker.idleSec)}</span>
                  </div>
                </div>
                <div className="ov-row-actions">
                  <button
                    className="text-btn bordered danger"
                    type="button"
                    disabled={stoppingId === worker.sessionId}
                    onClick={() => void handleReclaim(worker)}
                  >
                    {stoppingId === worker.sessionId ? "回收中..." : "回收"}
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </Modal>
  );
}

export default WorkerLimitModal;
