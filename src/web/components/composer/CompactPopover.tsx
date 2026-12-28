"use client";

import { useEffect, useState } from "react";

import type { CompactionConfigResponse, CompactionConfigUpdateRequest } from "@shared/index";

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
  onCompactNow: (customInstructions?: string) => Promise<void>;
  onSaveConfig: (patch: CompactionConfigUpdateRequest) => Promise<void>;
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
  onCompactNow,
  onSaveConfig,
  onClose,
}: CompactPopoverProps) {
  const [instructions, setInstructions] = useState("");
  const [enabled, setEnabled] = useState(config?.enabled ?? true);
  const [reserveText, setReserveText] = useState(String(config?.reserveTokens ?? 16384));
  const [keepText, setKeepText] = useState(String(config?.keepRecentTokens ?? 20000));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!config) return;
    setEnabled(config.enabled);
    setReserveText(String(config.reserveTokens));
    setKeepText(String(config.keepRecentTokens));
  }, [config]);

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

  return (
    <div className="composer-popover compact-popover" role="dialog" aria-label="上下文与压缩设置">
      <div className="compact-pop-head">
        <span className="compact-pop-title">上下文与压缩</span>
        <button type="button" className="icon-btn compact-pop-close" aria-label="关闭" onClick={onClose}>
          <IconClose width={14} height={14} />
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
        {lastCompact && (lastCompact.tokensBefore !== null || lastCompact.tokensAfter !== null) && (
          <div className="compact-stat-sub tnum">
            上次{lastCompact.auto ? "自动" : "手动"}压缩：
            {lastCompact.tokensBefore !== null ? fmtTokens(lastCompact.tokensBefore) : "未知"} →{" "}
            {lastCompact.tokensAfter !== null ? fmtTokens(lastCompact.tokensAfter) : "未知"}
          </div>
        )}
      </div>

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

      <div className="compact-divider" />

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
    </div>
  );
}
