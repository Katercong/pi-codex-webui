"use client";

import { useCallback, useState } from "react";

import { useApp } from "../../state/AppProvider";

export interface PiRuntimeBannerProps {
  onOpenRuntimeModal: () => void;
}

/**
 * pi 内核缺失或版本低于兼容下限时的顶部可操作引导条。
 */
export function PiRuntimeBanner({ onOpenRuntimeModal }: PiRuntimeBannerProps) {
  const { health, transport, refreshHealth, pushToast } = useApp();
  const [busy, setBusy] = useState<"checking" | "installing" | null>(null);

  const needsAttention = Boolean(health && (!health.piAvailable || health.piCompatible === false));

  const handleRecheck = useCallback(async () => {
    if (!transport || busy) return;
    setBusy("checking");
    try {
      await transport.checkPiRuntime();
      await refreshHealth();
      pushToast("已重新检测 pi 内核状态");
    } catch (err) {
      pushToast(err instanceof Error ? err.message : "检测失败", "err");
    } finally {
      setBusy(null);
    }
  }, [transport, busy, refreshHealth, pushToast]);

  const handleInstall = useCallback(async () => {
    if (!transport || busy || !health) return;
    const isUpgrade = health.piAvailable;
    const actionLabel = isUpgrade ? "升级" : "安装";
    if (!window.confirm(`确定${actionLabel}官方 @earendil-works/pi-coding-agent 到最新版本？`)) return;
    setBusy("installing");
    try {
      const res = await transport.installPiRuntime("latest");
      await refreshHealth();
      pushToast(res.message || `${actionLabel}完成`, "ok");
    } catch (err) {
      pushToast(err instanceof Error ? err.message : `${actionLabel}失败`, "err");
      onOpenRuntimeModal();
    } finally {
      setBusy(null);
    }
  }, [transport, busy, health, refreshHealth, pushToast, onOpenRuntimeModal]);

  if (!needsAttention || !health) return null;

  const isMissing = !health.piAvailable;
  const minVer = health.piMinVersion ?? "1.12.0";
  const message = isMissing
    ? "未检测到 pi 内核，请安装后开始对话"
    : `当前 pi 内核版本 ${health.piVersion ?? "未知"} 低于要求 ${minVer}`;

  return (
    <div
      className={`reconnect-banner pi-runtime-banner${isMissing ? " is-disconnected" : ""}`}
      role="status"
      aria-live="polite"
    >
      <span className="reconnect-left">
        <span className="reconnect-dot" aria-hidden="true" />
        <span>{message}</span>
      </span>
      <span className="pi-runtime-banner-actions">
        <button
          type="button"
          className="text-btn primary"
          disabled={busy !== null}
          onClick={() => void handleInstall()}
        >
          {busy === "installing" ? "处理中…" : isMissing ? "安装" : "升级"}
        </button>
        <button
          type="button"
          className="text-btn bordered"
          disabled={busy !== null}
          onClick={() => void handleRecheck()}
        >
          {busy === "checking" ? "检测中…" : "重新检测"}
        </button>
        <button
          type="button"
          className="text-btn"
          disabled={busy !== null}
          onClick={onOpenRuntimeModal}
        >
          详情
        </button>
      </span>
    </div>
  );
}

export default PiRuntimeBanner;
