"use client";

import { createPortal } from "react-dom";

import { useApp } from "../../state/AppProvider";
import { IconClose } from "../ui/Icons";

/**
 * 全局通知堆叠容器：最多同时展示 3 条 Toast，带 4.2s 悬停暂停进度条及可选撤销按钮。
 */
export function ToastContainer() {
  const { toasts, dismissToast } = useApp();
  const visible = toasts.slice(-3);

  if (visible.length === 0 || typeof document === "undefined") return null;

  const content = (
    <div className="toast-stack" role="region" aria-label="系统通知" aria-live="polite">
      {visible.map((toast) => (
        <div
          key={toast.id}
          className={`toast${toast.kind !== "ok" ? ` ${toast.kind}` : ""}`}
          role="status"
        >
          <span className="toast-msg">{toast.message}</span>
          <div className="toast-actions">
            {toast.undo && (
              <button
                type="button"
                className="text-btn toast-undo"
                onClick={() => {
                  toast.undo?.();
                  dismissToast(toast.id);
                }}
              >
                撤销
              </button>
            )}
            <button
              type="button"
              className="icon-btn toast-close"
              aria-label="关闭通知"
              onClick={() => dismissToast(toast.id)}
            >
              <IconClose />
            </button>
          </div>
          <span className="toast-bar" aria-hidden="true" />
        </div>
      ))}
    </div>
  );

  return createPortal(content, document.getElementById("app") ?? document.body);
}

export default ToastContainer;
