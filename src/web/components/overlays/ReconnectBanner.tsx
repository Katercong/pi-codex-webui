"use client";

import { useApp } from "../../state/AppProvider";

/**
 * 断线重连提示横幅：在连接异常或恢复校对期间展示脉冲指示灯、状态文案与手动重连按钮。
 */
export function ReconnectBanner() {
  const { reconnectBanner, connectionState, transport } = useApp();

  if (reconnectBanner === null && connectionState === "connected") {
    return null;
  }

  const stateClass =
    connectionState === "disconnected"
      ? "is-disconnected"
      : connectionState === "connected"
        ? "is-recovered"
        : "";

  const message =
    reconnectBanner ??
    (connectionState === "reconnecting"
      ? "连接中断，正在尝试重新连接"
      : "连接已断开，请点击重新连接");

  return (
    <div className={`reconnect-banner ${stateClass}`.trim()} role="status" aria-live="polite">
      <span className="reconnect-left">
        <span className="reconnect-dot" aria-hidden="true" />
        <span>{message}</span>
      </span>
      <button
        type="button"
        className="text-btn bordered"
        onClick={() => transport.reconnect()}
      >
        重新连接
      </button>
    </div>
  );
}

export default ReconnectBanner;
