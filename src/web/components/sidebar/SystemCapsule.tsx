"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import type {
  ImageBudgetMb,
  MemoryTier,
  WebSearchProvider,
  WebUiUpdateStatus,
  WorkerSummary,
  WorkerStatus,
} from "@shared/index";

import { useApp } from "../../state/AppProvider";
import { IconClose } from "../ui/Icons";
import { Popover } from "../ui/Popover";

/* -------------------------------------------------------------------------- */
/* 内存格式化与档位表                                                           */
/* -------------------------------------------------------------------------- */

const TIERS: Array<{ tier: MemoryTier; label: string }> = [
  { tier: "low", label: "1GB 低配" },
  { tier: "standard", label: "4GB 标准" },
  { tier: "high", label: "16GB 高配" },
];

const IMAGE_BUDGETS: Array<{ mb: ImageBudgetMb; label: string }> = [
  { mb: 2, label: "2 MB" },
  { mb: 4, label: "4 MB" },
  { mb: 8, label: "8 MB" },
];

const TIER_FALLBACK_BYTES: Record<MemoryTier, number> = {
  low: 1024 ** 3,
  standard: 4 * 1024 ** 3,
  high: 16 * 1024 ** 3,
};

const WORKER_STATUS_LABEL: Record<WorkerStatus, string> = {
  starting: "启动中",
  idle: "空闲",
  running: "运行中",
  compacting: "压缩中",
  waitingUi: "等待确认",
  error: "出错",
};

export function formatMemory(bytes: number): string {
  const mb = Math.max(0, bytes) / (1024 * 1024);
  if (mb >= 1024) return `${(mb / 1024).toFixed(1)} GB`;
  return `${Math.round(mb)} MB`;
}

/* -------------------------------------------------------------------------- */
/* 系统胶囊                                                                     */
/* -------------------------------------------------------------------------- */

const SEARCH_PROVIDER_LABELS: Record<WebSearchProvider, string> = {
  auto: "自动",
  duckduckgo: "DuckDuckGo",
  tavily: "Tavily",
  brave: "Brave",
  searxng: "SearXNG",
};

export interface SystemCapsuleProps {
  onOpenWebSearch?: () => void;
  onOpenSwarmSettings?: () => void;
  onOpenFeedback?: () => void;
  onOpenWebUiUpdate?: () => void;
}

export function SystemCapsule({
  onOpenWebSearch,
  onOpenSwarmSettings,
  onOpenFeedback,
  onOpenWebUiUpdate,
}: SystemCapsuleProps = {}) {
  const { metrics, health, setTier, transport, pushToast, activeSessionId, selectSession } = useApp();
  const [open, setOpen] = useState(false);
  const [imageBudgetMb, setImageBudgetMb] = useState<ImageBudgetMb>(4);
  const [searchProvider, setSearchProvider] = useState<WebSearchProvider>("auto");
  const [updateStatus, setUpdateStatus] = useState<WebUiUpdateStatus | null>(null);
  const anchorRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!transport) return;
    let active = true;
    void transport
      .getWebUiUpdateStatus()
      .then((next) => {
        if (active) setUpdateStatus(next);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [transport]);

  useEffect(() => {
    if (!open || !transport) return;
    let active = true;
    void transport
      .getImageBudget()
      .then((cfg) => {
        if (active) setImageBudgetMb(cfg.budgetMb);
      })
      .catch(() => {});
    void transport
      .getWebSearchConfig()
      .then((cfg) => {
        if (active) setSearchProvider(cfg.provider);
      })
      .catch(() => {});
    void transport
      .getWebUiUpdateStatus()
      .then((next) => {
        if (active) setUpdateStatus(next);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [open, transport]);

  const handleImageBudget = useCallback(
    (next: ImageBudgetMb) => {
      if (!transport || next === imageBudgetMb) return;
      setImageBudgetMb(next);
      void transport
        .setImageBudget(next)
        .then((cfg) => {
          setImageBudgetMb(cfg.budgetMb);
          pushToast(`图片上限已设为 ${cfg.budgetMb} MB`);
        })
        .catch(() => pushToast("保存图片上限失败", "err"));
    },
    [transport, imageBudgetMb, pushToast],
  );

  const close = useCallback(() => setOpen(false), []);

  const handleStopWorker = useCallback(
    async (worker: WorkerSummary) => {
      try {
        if (worker.status !== "idle" && !confirm("此进程仍在工作，确定终止任务？")) return;
        await transport.stopWorker(worker.sessionId);
        pushToast(`已回收 Worker：${worker.title}`, "warn");
      } catch (error) {
        pushToast(error instanceof Error ? error.message : "回收失败", "err");
      }
    },
    [transport, pushToast],
  );

  const tier = metrics?.memoryTier ?? "standard";
  const totalBytes = metrics?.hostTotalBytes ?? TIER_FALLBACK_BYTES[tier];
  const workers = metrics?.workers ?? [];
  const workerBytes = workers.reduce((sum, worker) => sum + (worker.rssBytes ?? 0), 0);
  const usedBytes = Math.min(totalBytes, (metrics?.serverRssBytes ?? 0) + workerBytes);
  const usedPct = totalBytes > 0 ? Math.round((usedBytes / totalBytes) * 100) : 0;
  const fillClass = usedPct >= 80 ? "err" : usedPct >= 60 ? "warn" : "";
  const activeCount = metrics?.activeWorkerCount ?? workers.length;
  const maxWorkers = metrics?.maxWorkers ?? 0;
  const availableBytes = metrics?.hostAvailableBytes ?? Math.max(0, totalBytes - usedBytes);
  const idleTtlSec = metrics?.idleTtlSec ?? 0;
  const piNeedsAttention = Boolean(health && (!health.piAvailable || health.piCompatible === false));

  const handleTier = useCallback(
    (next: MemoryTier) => {
      if (next === tier) return;
      void setTier(next);
    },
    [setTier, tier],
  );

  return (
    <div className="system-capsule-wrap">
      <button
        ref={anchorRef}
        className={`vps-capsule${open ? " is-open" : ""}`}
        type="button"
        aria-expanded={open}
        aria-controls="vps-popover"
        title="查看内存与活跃进程"
        onClick={() => setOpen((prev) => !prev)}
      >
        <span className="vps-capsule-top">
          <span className="tnum">
            内存 {formatMemory(usedBytes)} / {formatMemory(totalBytes)}
          </span>
          <span className="vps-capsule-sub tnum">
            {(updateStatus?.updateAvailable || piNeedsAttention) && (
              <span
                className="vps-update-dot"
                aria-label={piNeedsAttention ? "内核需处理" : "有新版本可用"}
              />
            )}
            {activeCount}/{maxWorkers} 进程
          </span>
        </span>
        <span className="mem-track">
          <span className={`mem-fill ${fillClass}`.trim()} style={{ width: `${usedPct}%` }} />
        </span>
      </button>

      <Popover
        open={open}
        onClose={close}
        anchor={anchorRef.current}
        placement="top-end"
        className="vps-popover"
        role="dialog"
        aria-label="内存与活跃进程"
      >
        <div className="pop-title">
          <span>内存与活跃进程</span>
          <button className="icon-btn" type="button" aria-label="关闭" onClick={close}>
            <IconClose />
          </button>
        </div>

        <div className="segmented" role="tablist" aria-label="内存档位">
          {TIERS.map((item) => (
            <button
              key={item.tier}
              className="seg-tab tnum"
              type="button"
              role="tab"
              aria-selected={item.tier === tier}
              onClick={() => handleTier(item.tier)}
            >
              {item.label}
            </button>
          ))}
        </div>

        <div className="vps-kv-list" style={{ marginTop: 8 }}>
          <div className="kv-row">
            <span>图片上下文上限</span>
          </div>
        </div>
        <div className="segmented" role="tablist" aria-label="图片上下文上限">
          {IMAGE_BUDGETS.map((item) => (
            <button
              key={item.mb}
              className="seg-tab tnum"
              type="button"
              role="tab"
              aria-selected={item.mb === imageBudgetMb}
              onClick={() => handleImageBudget(item.mb)}
            >
              {item.label}
            </button>
          ))}
        </div>

        <div className="vps-kv-list">
          {onOpenWebSearch && (
            <div className="kv-row">
              <span>联网搜索</span>
              <button
                className="text-btn"
                type="button"
                onClick={() => {
                  close();
                  onOpenWebSearch();
                }}
              >
                {SEARCH_PROVIDER_LABELS[searchProvider] ?? "自动"} · 配置
              </button>
            </div>
          )}
          {onOpenSwarmSettings && (
            <div className="kv-row">
              <span>多代理协同</span>
              <button
                className="text-btn"
                type="button"
                onClick={() => {
                  close();
                  onOpenSwarmSettings();
                }}
              >
                护栏配置
              </button>
            </div>
          )}
          {onOpenWebUiUpdate && (
            <div className="kv-row">
              <span>
                WebUI{" "}
                <span className="mono tnum">
                  v{updateStatus?.currentVersion ?? health?.version ?? "0.18.0"}
                </span>
                {updateStatus?.updateAvailable && (
                  <span className="ov-badge warn" style={{ marginLeft: 6 }}>
                    有新版
                  </span>
                )}
                {piNeedsAttention && (
                  <span className="ov-badge warn" style={{ marginLeft: 6 }}>
                    {health?.piAvailable ? "内核过低" : "缺内核"}
                  </span>
                )}
              </span>
              <button
                className="text-btn"
                type="button"
                onClick={() => {
                  close();
                  onOpenWebUiUpdate();
                }}
              >
                版本与内核
              </button>
            </div>
          )}
          {onOpenFeedback && (
            <div className="kv-row">
              <span>问题反馈</span>
              <button
                className="text-btn"
                type="button"
                onClick={() => {
                  close();
                  onOpenFeedback();
                }}
              >
                反馈
              </button>
            </div>
          )}
          <div className="kv-row">
            <span>服务端 RSS</span>
            <strong className="tnum">{formatMemory(metrics?.serverRssBytes ?? 0)}</strong>
          </div>
          <div className="kv-row">
            <span>可用宿主机内存</span>
            <strong className="tnum">{formatMemory(availableBytes)}</strong>
          </div>
          <div className="kv-row">
            <span>空闲回收 TTL</span>
            <strong className="tnum">{idleTtlSec} 秒</strong>
          </div>
        </div>

        <div className="vps-worker-list">
          {workers.length === 0 ? (
            <div className="worker-empty">当前无活跃进程</div>
          ) : (
            workers.map((worker) => (
              <div className="worker-row" key={worker.sessionId}>
                <button
                  className="worker-info"
                  type="button"
                  title={worker.cwd}
                  onClick={() => {
                    selectSession(worker.sessionId);
                    if (window.innerWidth <= 960) close();
                  }}
                >
                  <span className={`worker-name${worker.sessionId === activeSessionId ? " is-active" : ""}`}>
                    {worker.title}
                  </span>
                  <span className="worker-sub tnum">
                    {WORKER_STATUS_LABEL[worker.status] ?? worker.status} ·{" "}
                    {formatMemory(worker.rssBytes ?? 0)} RSS
                  </span>
                </button>
                <button
                  className="text-btn danger"
                  type="button"
                  onClick={() => void handleStopWorker(worker)}
                >
                  回收
                </button>
              </div>
            ))
          )}
        </div>
      </Popover>
    </div>
  );
}

export default SystemCapsule;
