"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import type {
  ImageBudgetMb,
  MemoryTier,
  PresetMemoryTier,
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

const TIERS: Array<{ tier: PresetMemoryTier; label: string; title: string }> = [
  { tier: "low", label: "1GB", title: "1GB 低配" },
  { tier: "standard", label: "4GB", title: "4GB 标准" },
  { tier: "high", label: "16GB", title: "16GB 高配" },
];

const IMAGE_BUDGETS: Array<{ mb: number | null; label: string; title: string }> = [
  { mb: 2, label: "2 MB", title: "2 MB 上限" },
  { mb: 4, label: "4 MB", title: "4 MB 上限" },
  { mb: 8, label: "8 MB", title: "8 MB 上限" },
  { mb: null, label: "不限", title: "不限制图片上下文" },
];

const PRESET_IMAGE_BUDGETS = new Set([2, 4, 8]);
const MIN_CUSTOM_WORKERS = 1;
const MAX_CUSTOM_WORKERS = 64;
const MIN_CUSTOM_IDLE_TTL_SEC = 10;
const MAX_CUSTOM_IDLE_TTL_SEC = 86400;
const MIN_CUSTOM_IMAGE_BUDGET_MB = 0.5;

const isPresetImageBudget = (value: ImageBudgetMb): boolean =>
  value === null || PRESET_IMAGE_BUDGETS.has(value);

const normalizeMb = (value: number): number => Math.round(value * 100) / 100;

const formatImageBudgetLabel = (value: ImageBudgetMb): string =>
  value === null ? "不限制" : `${value} MB`;

const TIER_FALLBACK_BYTES: Record<PresetMemoryTier, number> = {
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
  const {
    metrics,
    health,
    setTier,
    transport,
    pushToast,
    activeSessionId,
    selectSession,
    openAnalyticsModal,
  } = useApp();
  const [open, setOpen] = useState(false);
  const [imageBudgetMb, setImageBudgetMb] = useState<ImageBudgetMb>(4);
  const [tierCustomOpen, setTierCustomOpen] = useState(false);
  const [customWorkersText, setCustomWorkersText] = useState("4");
  const [customIdleText, setCustomIdleText] = useState("420");
  const [tierError, setTierError] = useState<string | null>(null);
  const [savingTier, setSavingTier] = useState(false);

  const [imageCustomOpen, setImageCustomOpen] = useState(false);
  const [customImageMbText, setCustomImageMbText] = useState("16");
  const [imageError, setImageError] = useState<string | null>(null);
  const [savingImage, setSavingImage] = useState(false);

  const [searchProvider, setSearchProvider] = useState<WebSearchProvider>("auto");
  const [updateStatus, setUpdateStatus] = useState<WebUiUpdateStatus | null>(null);
  const anchorRef = useRef<HTMLButtonElement | null>(null);

  const tier: MemoryTier = metrics?.memoryTier ?? "standard";
  const maxWorkers = metrics?.maxWorkers ?? 0;
  const idleTtlSec = metrics?.idleTtlSec ?? 0;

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
    setTierError(null);
    setImageError(null);
    if (tier === "custom") {
      setTierCustomOpen(true);
      if (maxWorkers > 0) setCustomWorkersText(String(maxWorkers));
      if (idleTtlSec > 0) setCustomIdleText(String(idleTtlSec));
    } else {
      setTierCustomOpen(false);
      if (maxWorkers > 0) setCustomWorkersText(String(maxWorkers));
      if (idleTtlSec > 0) setCustomIdleText(String(idleTtlSec));
    }

    let active = true;
    void transport
      .getImageBudget()
      .then((cfg) => {
        if (!active) return;
        setImageBudgetMb(cfg.budgetMb);
        if (cfg.budgetMb !== null && !PRESET_IMAGE_BUDGETS.has(cfg.budgetMb)) {
          setImageCustomOpen(true);
          setCustomImageMbText(String(cfg.budgetMb));
        } else {
          setImageCustomOpen(false);
          if (cfg.budgetMb !== null) setCustomImageMbText(String(cfg.budgetMb));
        }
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
      if (!transport || savingImage) return;
      setImageCustomOpen(false);
      setImageError(null);
      if (next === imageBudgetMb) return;
      const prev = imageBudgetMb;
      setImageBudgetMb(next);
      setSavingImage(true);
      void transport
        .setImageBudget(next)
        .then((cfg) => {
          setImageBudgetMb(cfg.budgetMb);
          pushToast(`图片上限已设为${cfg.budgetMb === null ? "不限制" : ` ${cfg.budgetMb} MB`}`);
        })
        .catch((err) => {
          setImageBudgetMb(prev);
          pushToast(err instanceof Error ? err.message : "保存图片上限失败", "err");
        })
        .finally(() => setSavingImage(false));
    },
    [transport, imageBudgetMb, savingImage, pushToast],
  );

  const handleApplyCustomImageBudget = useCallback(async () => {
    if (!transport || savingImage) return;
    const raw = Number(customImageMbText.trim());
    if (!customImageMbText.trim() || !Number.isFinite(raw) || raw < MIN_CUSTOM_IMAGE_BUDGET_MB) {
      setImageError("请输入不小于 0.5 的数字");
      return;
    }
    const normalized = normalizeMb(raw);
    setImageError(null);
    setSavingImage(true);
    try {
      const cfg = await transport.setImageBudget(normalized);
      setImageBudgetMb(cfg.budgetMb);
      if (cfg.budgetMb !== null) setCustomImageMbText(String(cfg.budgetMb));
      pushToast(`图片上限已设为 ${cfg.budgetMb} MB`);
    } catch (err) {
      setImageError(err instanceof Error ? err.message : "保存失败");
    } finally {
      setSavingImage(false);
    }
  }, [transport, savingImage, customImageMbText, pushToast]);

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

  const fallbackTier: PresetMemoryTier =
    tier === "custom" ? (maxWorkers <= 2 ? "low" : maxWorkers <= 4 ? "standard" : "high") : tier;
  const totalBytes = metrics?.hostTotalBytes ?? TIER_FALLBACK_BYTES[fallbackTier];
  const workers = metrics?.workers ?? [];
  const workerBytes = workers.reduce((sum, worker) => sum + (worker.rssBytes ?? 0), 0);
  const usedBytes = Math.min(totalBytes, (metrics?.serverRssBytes ?? 0) + workerBytes);
  const usedPct = totalBytes > 0 ? Math.round((usedBytes / totalBytes) * 100) : 0;
  const fillClass = usedPct >= 80 ? "err" : usedPct >= 60 ? "warn" : "";
  const activeCount = metrics?.activeWorkerCount ?? workers.length;
  const availableBytes = metrics?.hostAvailableBytes ?? Math.max(0, totalBytes - usedBytes);
  const piNeedsAttention = Boolean(health && (!health.piAvailable || health.piCompatible === false));

  const handleTier = useCallback(
    (next: PresetMemoryTier) => {
      if (savingTier) return;
      setTierCustomOpen(false);
      setTierError(null);
      if (next === tier) return;
      setSavingTier(true);
      void setTier(next)
        .catch((err) => {
          pushToast(err instanceof Error ? err.message : "切换内存档位失败", "err");
        })
        .finally(() => setSavingTier(false));
    },
    [setTier, tier, savingTier, pushToast],
  );

  const handleApplyCustomTier = useCallback(async () => {
    if (savingTier) return;
    const workersNum = Number(customWorkersText.trim());
    const idleNum = Number(customIdleText.trim());
    if (
      !customWorkersText.trim() ||
      !Number.isSafeInteger(workersNum) ||
      workersNum < MIN_CUSTOM_WORKERS ||
      workersNum > MAX_CUSTOM_WORKERS
    ) {
      setTierError("进程数须为 1 至 64 的整数");
      return;
    }
    if (
      !customIdleText.trim() ||
      !Number.isSafeInteger(idleNum) ||
      idleNum < MIN_CUSTOM_IDLE_TTL_SEC ||
      idleNum > MAX_CUSTOM_IDLE_TTL_SEC
    ) {
      setTierError("回收秒数须为 10 至 86400 的整数");
      return;
    }
    setTierError(null);
    setSavingTier(true);
    try {
      await setTier({ memoryTier: "custom", maxWorkers: workersNum, idleTtlSec: idleNum });
    } catch (err) {
      setTierError(err instanceof Error ? err.message : "保存失败");
    } finally {
      setSavingTier(false);
    }
  }, [savingTier, customWorkersText, customIdleText, setTier]);

  const isTierCustomSelected = tierCustomOpen || tier === "custom";
  const isImageCustomSelected = imageCustomOpen || !isPresetImageBudget(imageBudgetMb);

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

        <div className="vps-kv-list">
          <div className="kv-row">
            <span>内存档位</span>
            <strong className="tnum">
              {maxWorkers} 进程 · {idleTtlSec} 秒
            </strong>
          </div>
        </div>
        <div className="segmented" role="tablist" aria-label="内存档位">
          {TIERS.map((item) => (
            <button
              key={item.tier}
              className="seg-tab tnum"
              type="button"
              role="tab"
              title={item.title}
              aria-selected={!tierCustomOpen && item.tier === tier}
              disabled={savingTier}
              onClick={() => handleTier(item.tier)}
            >
              {item.label}
            </button>
          ))}
          <button
            className="seg-tab"
            type="button"
            role="tab"
            title="自定义进程数与空闲回收秒数"
            aria-selected={isTierCustomSelected}
            disabled={savingTier}
            onClick={() => {
              setTierError(null);
              if (!tierCustomOpen) {
                if (maxWorkers > 0) setCustomWorkersText(String(maxWorkers));
                if (idleTtlSec > 0) setCustomIdleText(String(idleTtlSec));
              }
              setTierCustomOpen(true);
            }}
          >
            自定义
          </button>
        </div>
        {tierCustomOpen && (
          <div className="vps-custom-panel">
            <div className="vps-custom-grid">
              <label className="vps-custom-field">
                <span>最大进程数</span>
                <input
                  type="number"
                  min={MIN_CUSTOM_WORKERS}
                  max={MAX_CUSTOM_WORKERS}
                  step={1}
                  inputMode="numeric"
                  className="vps-num-input tnum"
                  aria-label="自定义最大进程数"
                  value={customWorkersText}
                  onChange={(e) => {
                    setCustomWorkersText(e.target.value);
                    setTierError(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.nativeEvent.isComposing && !savingTier) {
                      e.preventDefault();
                      void handleApplyCustomTier();
                    }
                  }}
                />
              </label>
              <label className="vps-custom-field">
                <span>空闲回收（秒）</span>
                <input
                  type="number"
                  min={MIN_CUSTOM_IDLE_TTL_SEC}
                  max={MAX_CUSTOM_IDLE_TTL_SEC}
                  step={10}
                  inputMode="numeric"
                  className="vps-num-input tnum"
                  aria-label="自定义空闲回收秒数"
                  value={customIdleText}
                  onChange={(e) => {
                    setCustomIdleText(e.target.value);
                    setTierError(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && !e.nativeEvent.isComposing && !savingTier) {
                      e.preventDefault();
                      void handleApplyCustomTier();
                    }
                  }}
                />
              </label>
            </div>
            <div className="vps-custom-foot">
              <span className="vps-custom-err" role={tierError ? "alert" : undefined}>
                {tierError ?? ""}
              </span>
              <button
                type="button"
                className="text-btn primary"
                disabled={savingTier}
                onClick={() => void handleApplyCustomTier()}
              >
                {savingTier ? "保存中…" : "应用"}
              </button>
            </div>
          </div>
        )}

        <div className="vps-kv-list">
          <div className="kv-row">
            <span>图片上下文上限</span>
            <strong className="tnum">{formatImageBudgetLabel(imageBudgetMb)}</strong>
          </div>
        </div>
        <div className="segmented" role="tablist" aria-label="图片上下文上限">
          {IMAGE_BUDGETS.map((item) => (
            <button
              key={item.mb === null ? "unlimited" : item.mb}
              className="seg-tab tnum"
              type="button"
              role="tab"
              title={item.title}
              aria-selected={!imageCustomOpen && item.mb === imageBudgetMb}
              disabled={savingImage}
              onClick={() => handleImageBudget(item.mb)}
            >
              {item.label}
            </button>
          ))}
          <button
            className="seg-tab"
            type="button"
            role="tab"
            title="自定义图片上下文上限（MB）"
            aria-selected={isImageCustomSelected}
            disabled={savingImage}
            onClick={() => {
              setImageError(null);
              if (!imageCustomOpen && imageBudgetMb !== null) {
                setCustomImageMbText(String(imageBudgetMb));
              }
              setImageCustomOpen(true);
            }}
          >
            自定义
          </button>
        </div>
        {imageCustomOpen && (
          <div className="vps-custom-panel">
            <div className="vps-custom-row">
              <input
                type="number"
                min={MIN_CUSTOM_IMAGE_BUDGET_MB}
                step="any"
                inputMode="decimal"
                className="vps-num-input tnum"
                aria-label="自定义图片上限 MB"
                placeholder="至少 0.5"
                value={customImageMbText}
                onChange={(e) => {
                  setCustomImageMbText(e.target.value);
                  setImageError(null);
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.nativeEvent.isComposing && !savingImage) {
                    e.preventDefault();
                    void handleApplyCustomImageBudget();
                  }
                }}
              />
              <span className="vps-custom-unit tnum">MB</span>
              <button
                type="button"
                className="text-btn primary"
                disabled={savingImage}
                onClick={() => void handleApplyCustomImageBudget()}
              >
                {savingImage ? "保存中…" : "应用"}
              </button>
            </div>
            {imageError && (
              <div className="vps-custom-err" role="alert">
                {imageError}
              </div>
            )}
          </div>
        )}

        <div className="vps-kv-list">
          <div className="kv-row">
            <span>评测看板</span>
            <button
              className="text-btn"
              type="button"
              onClick={() => {
                close();
                openAnalyticsModal();
              }}
            >
              查看指标
            </button>
          </div>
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
                  v{updateStatus?.currentVersion ?? health?.version ?? "0.21.0"}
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
