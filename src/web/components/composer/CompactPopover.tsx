"use client";

import { useEffect, useState } from "react";

import type {
  AutoHandoffConfigResponse,
  AutoHandoffConfigUpdateRequest,
  CompactionConfigResponse,
  CompactionConfigUpdateRequest,
} from "@shared/index";

import { IconClose } from "../ui/Icons";

export interface CompactPopoverProps {
  usedTokens: number;
  contextWindow: number;
  percent: number;
  isEstimated: boolean;
  totalCostUsd: number;
  lastCompact: { tokensBefore: number | null; tokensAfter: number | null; auto: boolean } | null;
  busy: boolean;
  config: CompactionConfigResponse | null;
  handoffConfig: AutoHandoffConfigResponse | null;
  onCompactNow: (customInstructions?: string) => Promise<void>;
  onSaveConfig: (patch: CompactionConfigUpdateRequest) => Promise<void>;
  onSaveHandoffConfig: (patch: AutoHandoffConfigUpdateRequest) => Promise<void>;
  onManualHandoff: () => Promise<void>;
  onClose: () => void;
}

function fmtTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(tokens >= 100_000 ? 0 : 1)}K`;
  return String(Math.max(0, Math.round(tokens)));
}

export function CompactPopover({
  usedTokens,
  contextWindow,
  percent,
  isEstimated,
  totalCostUsd,
  lastCompact,
  busy,
  config,
  handoffConfig,
  onCompactNow,
  onSaveConfig,
  onSaveHandoffConfig,
  onManualHandoff,
  onClose,
}: CompactPopoverProps) {
  const [tab, setTab] = useState<"compact" | "handoff">("compact");
  const [instructions, setInstructions] = useState("");
  const [enabled, setEnabled] = useState(config?.enabled ?? true);
  const [reserveText, setReserveText] = useState(String(config?.reserveTokens ?? 16384));
  const [keepText, setKeepText] = useState(String(config?.keepRecentTokens ?? 20000));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [hoEnabled, setHoEnabled] = useState(handoffConfig?.enabled ?? false);
  const [hoPercentText, setHoPercentText] = useState(String(handoffConfig?.thresholdPercent ?? 65));
  const [hoMinTokensText, setHoMinTokensText] = useState(String(handoffConfig?.minTokens ?? 30000));
  const [hoMaxText, setHoMaxText] = useState(String(handoffConfig?.maxAutoHandoffs ?? 3));
  const [hoCountdownText, setHoCountdownText] = useState(String(handoffConfig?.countdownSec ?? 5));
  const [hoSyncFile, setHoSyncFile] = useState(handoffConfig?.syncWorkspaceFile ?? false);
  const [hoFilePath, setHoFilePath] = useState(handoffConfig?.workspaceFilePath ?? "HANDOFF.md");
  const [hoSaving, setHoSaving] = useState(false);
  const [hoError, setHoError] = useState<string | null>(null);

  useEffect(() => {
    if (!config) return;
    setEnabled(config.enabled);
    setReserveText(String(config.reserveTokens));
    setKeepText(String(config.keepRecentTokens));
  }, [config]);

  useEffect(() => {
    if (!handoffConfig) return;
    setHoEnabled(handoffConfig.enabled);
    setHoPercentText(String(handoffConfig.thresholdPercent));
    setHoMinTokensText(String(handoffConfig.minTokens));
    setHoMaxText(String(handoffConfig.maxAutoHandoffs));
    setHoCountdownText(String(handoffConfig.countdownSec));
    setHoSyncFile(handoffConfig.syncWorkspaceFile);
    setHoFilePath(handoffConfig.workspaceFilePath);
  }, [handoffConfig]);

  const parsedReserve = Number(reserveText);
  const parsedKeep = Number(keepText);
  const reserveValid = Number.isSafeInteger(parsedReserve) && parsedReserve >= 0 && parsedReserve <= 2_000_000;
  const keepValid = Number.isSafeInteger(parsedKeep) && parsedKeep >= 0 && parsedKeep <= 2_000_000;
  const triggerAt = reserveValid && contextWindow > 0 ? Math.max(0, contextWindow - parsedReserve) : null;

  const dirty =
    Boolean(config) &&
    (enabled !== config!.enabled ||
      (reserveValid && parsedReserve !== config!.reserveTokens) ||
      (keepValid && parsedKeep !== config!.keepRecentTokens));

  const handleCompact = async () => {
    if (busy) return;
    const trimmed = instructions.trim();
    onClose();
    await onCompactNow(trimmed || undefined);
  };

  const handleSave = async () => {
    if (!reserveValid || !keepValid) {
      setError("请填写 0 至 2000000 的整数");
      return;
    }
    setError(null);
    setSaving(true);
    try {
      await onSaveConfig({
        enabled,
        reserveTokens: parsedReserve,
        keepRecentTokens: parsedKeep,
      });
    } catch (err) {
      setError(err instanceof Error ? err.message : "保存失败");
    } finally {
      setSaving(false);
    }
  };

  const parsedHoPercent = Number(hoPercentText);
  const parsedHoMinTokens = Number(hoMinTokensText);
  const parsedHoMax = Number(hoMaxText);
  const parsedHoCountdown = Number(hoCountdownText);
  const hoPercentValid = Number.isSafeInteger(parsedHoPercent) && parsedHoPercent >= 30 && parsedHoPercent <= 95;
  const hoMinTokensValid = Number.isSafeInteger(parsedHoMinTokens) && parsedHoMinTokens >= 0 && parsedHoMinTokens <= 500_000;
  const hoMaxValid = Number.isSafeInteger(parsedHoMax) && parsedHoMax >= 1 && parsedHoMax <= 10;
  const hoCountdownValid = Number.isSafeInteger(parsedHoCountdown) && parsedHoCountdown >= 0 && parsedHoCountdown <= 30;
  const hoPathTrimmed = hoFilePath.trim();
  const hoPathValid = !hoSyncFile || (hoPathTrimmed.length > 0 && hoPathTrimmed.length <= 160);
  const hoAllValid = hoPercentValid && hoMinTokensValid && hoMaxValid && hoCountdownValid && hoPathValid;

  const hoDirty =
    Boolean(handoffConfig) &&
    (hoEnabled !== handoffConfig!.enabled ||
      (hoPercentValid && parsedHoPercent !== handoffConfig!.thresholdPercent) ||
      (hoMinTokensValid && parsedHoMinTokens !== handoffConfig!.minTokens) ||
      (hoMaxValid && parsedHoMax !== handoffConfig!.maxAutoHandoffs) ||
      (hoCountdownValid && parsedHoCountdown !== handoffConfig!.countdownSec) ||
      hoSyncFile !== handoffConfig!.syncWorkspaceFile ||
      (hoPathValid && hoPathTrimmed !== handoffConfig!.workspaceFilePath));

  const handleSaveHandoff = async () => {
    if (!hoAllValid) {
      setHoError("请检查各项取值范围及相对路径");
      return;
    }
    setHoError(null);
    setHoSaving(true);
    try {
      await onSaveHandoffConfig({
        enabled: hoEnabled,
        thresholdPercent: parsedHoPercent,
        minTokens: parsedHoMinTokens,
        maxAutoHandoffs: parsedHoMax,
        countdownSec: parsedHoCountdown,
        syncWorkspaceFile: hoSyncFile,
        workspaceFilePath: hoPathTrimmed || "HANDOFF.md",
      });
    } catch (err) {
      setHoError(err instanceof Error ? err.message : "保存失败");
    } finally {
      setHoSaving(false);
    }
  };

  return (
    <div className="composer-popover compact-popover" role="dialog" aria-label="上下文与压缩设置">
      <div className="compact-pop-head">
        <span className="compact-pop-title">上下文与接力</span>
        <button type="button" className="icon-btn compact-pop-close" aria-label="关闭" onClick={onClose}>
          <IconClose width={14} height={14} />
        </button>
      </div>

      <div className="segmented compact-tabs" role="tablist" aria-label="上下文设置分类">
        <button
          type="button"
          role="tab"
          aria-selected={tab === "compact"}
          className="seg-tab"
          onClick={() => setTab("compact")}
        >
          上下文压缩
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={tab === "handoff"}
          className="seg-tab"
          onClick={() => setTab("handoff")}
        >
          自动交接
        </button>
      </div>

      <div className="compact-stats">
        <div className="compact-stat-main tnum">
          <span className="compact-stat-num">
            {fmtTokens(usedTokens)} / {fmtTokens(contextWindow)}
          </span>
          <span className="compact-stat-pct">{Math.round(percent)}%</span>
          {isEstimated && <span className="compact-est-badge">估算</span>}
        </div>
        {totalCostUsd > 0 && (
          <div className="compact-stat-sub tnum">累计费用 ${totalCostUsd.toFixed(4)}</div>
        )}
        {tab === "compact" && lastCompact && (lastCompact.tokensBefore !== null || lastCompact.tokensAfter !== null) && (
          <div className="compact-stat-sub tnum">
            上次{lastCompact.auto ? "自动" : "手动"}压缩：
            {lastCompact.tokensBefore !== null ? fmtTokens(lastCompact.tokensBefore) : "未知"} →{" "}
            {lastCompact.tokensAfter !== null ? fmtTokens(lastCompact.tokensAfter) : "未知"}
          </div>
        )}
      </div>

      {tab === "compact" ? (
        <>
          <div className="compact-section">
            <label className="compact-field-label" htmlFor="compact-instructions-input">
              压缩侧重点（可选）
            </label>
            <input
              id="compact-instructions-input"
              type="text"
              className="ov-input compact-input"
              placeholder="例如：保留接口契约与未完成待办"
              value={instructions}
              maxLength={400}
              onChange={(e) => setInstructions(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing && !busy) {
                  e.preventDefault();
                  void handleCompact();
                }
              }}
            />
            <button
              type="button"
              className="text-btn primary compact-now-btn"
              disabled={busy}
              onClick={() => void handleCompact()}
            >
              {busy ? "正在处理…" : "立即压缩上下文"}
            </button>
          </div>

          <div className="compact-pop-divider" />

          <div className="compact-section">
            <div className="compact-toggle-row">
              <span className="compact-field-label">自动压缩</span>
              <button
                type="button"
                role="switch"
                aria-checked={enabled}
                aria-label="自动压缩开关"
                className="compact-switch"
                data-on={enabled ? "true" : "false"}
                onClick={() => setEnabled((prev) => !prev)}
              >
                <span className="compact-switch-thumb" />
              </button>
            </div>

            <div className="compact-grid">
              <label className="compact-field">
                <span className="compact-field-label">预留 Token</span>
                <input
                  type="number"
                  min={0}
                  max={2_000_000}
                  step={1024}
                  inputMode="numeric"
                  className="ov-input compact-num-input tnum"
                  aria-label="预留 Token"
                  value={reserveText}
                  onChange={(e) => {
                    setReserveText(e.target.value);
                    setError(null);
                  }}
                />
              </label>
              <label className="compact-field">
                <span className="compact-field-label">保留近期 Token</span>
                <input
                  type="number"
                  min={0}
                  max={2_000_000}
                  step={1024}
                  inputMode="numeric"
                  className="ov-input compact-num-input tnum"
                  aria-label="保留近期 Token"
                  value={keepText}
                  onChange={(e) => {
                    setKeepText(e.target.value);
                    setError(null);
                  }}
                />
              </label>
            </div>

            {triggerAt !== null && (
              <div className="compact-stat-sub tnum">
                当前模型约 {fmtTokens(triggerAt)} 时触发自动压缩
              </div>
            )}
            {error && <div className="compact-error" role="alert">{error}</div>}

            <button
              type="button"
              className="text-btn bordered compact-save-btn"
              disabled={saving || !reserveValid || !keepValid || (Boolean(config) && !dirty)}
              onClick={() => void handleSave()}
            >
              {saving ? "保存中…" : "保存压缩设置"}
            </button>
          </div>
        </>
      ) : (
        <div className="compact-section">
          <div className="compact-toggle-row">
            <span className="compact-field-label">阶段完成自动交接</span>
            <button
              type="button"
              role="switch"
              aria-checked={hoEnabled}
              aria-label="自动交接开关"
              className="compact-switch"
              data-on={hoEnabled ? "true" : "false"}
              onClick={() => setHoEnabled((prev) => !prev)}
            >
              <span className="compact-switch-thumb" />
            </button>
          </div>

          <div className="compact-grid">
            <label className="compact-field">
              <span className="compact-field-label">触发占比（%）</span>
              <input
                type="number"
                min={30}
                max={95}
                step={5}
                inputMode="numeric"
                className="ov-input compact-num-input tnum"
                aria-label="交接触发占比"
                value={hoPercentText}
                onChange={(e) => {
                  setHoPercentText(e.target.value);
                  setHoError(null);
                }}
              />
            </label>
            <label className="compact-field">
              <span className="compact-field-label">最大接力次数</span>
              <input
                type="number"
                min={1}
                max={10}
                step={1}
                inputMode="numeric"
                className="ov-input compact-num-input tnum"
                aria-label="最大接力次数"
                value={hoMaxText}
                onChange={(e) => {
                  setHoMaxText(e.target.value);
                  setHoError(null);
                }}
              />
            </label>
            <label className="compact-field">
              <span className="compact-field-label">倒计时（秒）</span>
              <input
                type="number"
                min={0}
                max={30}
                step={1}
                inputMode="numeric"
                className="ov-input compact-num-input tnum"
                aria-label="交接倒计时秒数"
                value={hoCountdownText}
                onChange={(e) => {
                  setHoCountdownText(e.target.value);
                  setHoError(null);
                }}
              />
            </label>
            <label className="compact-field">
              <span className="compact-field-label">最低 Token</span>
              <input
                type="number"
                min={0}
                max={500_000}
                step={5000}
                inputMode="numeric"
                className="ov-input compact-num-input tnum"
                aria-label="交接最低 Token"
                value={hoMinTokensText}
                onChange={(e) => {
                  setHoMinTokensText(e.target.value);
                  setHoError(null);
                }}
              />
            </label>
          </div>

          <div className="compact-toggle-row">
            <span className="compact-field-label">同步更新项目交接文件</span>
            <button
              type="button"
              role="switch"
              aria-checked={hoSyncFile}
              aria-label="同步项目交接文件开关"
              className="compact-switch"
              data-on={hoSyncFile ? "true" : "false"}
              onClick={() => setHoSyncFile((prev) => !prev)}
            >
              <span className="compact-switch-thumb" />
            </button>
          </div>

          {hoSyncFile && (
            <label className="compact-field">
              <span className="compact-field-label">项目相对路径</span>
              <input
                type="text"
                className="ov-input compact-input mono"
                aria-label="项目交接文件路径"
                placeholder="HANDOFF.md"
                maxLength={160}
                value={hoFilePath}
                onChange={(e) => {
                  setHoFilePath(e.target.value);
                  setHoError(null);
                }}
              />
            </label>
          )}

          {hoError && <div className="compact-error" role="alert">{hoError}</div>}

          <button
            type="button"
            className="text-btn bordered compact-save-btn"
            disabled={hoSaving || !hoAllValid || (Boolean(handoffConfig) && !hoDirty)}
            onClick={() => void handleSaveHandoff()}
          >
            {hoSaving ? "保存中…" : "保存交接设置"}
          </button>

          <button
            type="button"
            className="text-btn primary compact-now-btn"
            disabled={busy}
            onClick={() => {
              onClose();
              void onManualHandoff();
            }}
          >
            立即手动交接
          </button>
        </div>
      )}
    </div>
  );
}
