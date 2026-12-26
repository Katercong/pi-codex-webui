"use client";

import { useEffect, useRef, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { IconCloseCircle } from "./Icons";

/**
 * 通用居中模态框。
 * 动效为 scale(.92) translateY(8px) → 1，支持 Escape 关闭与遮罩点击关闭。
 */

export interface ModalProps {
  open: boolean;
  onClose: () => void;
  title?: ReactNode;
  size?: "sm" | "md";
  showClose?: boolean;
  footer?: ReactNode;
  className?: string;
  children: ReactNode;
  /** 点击遮罩是否关闭（默认 true）。 */
  closeOnBackdrop?: boolean;
}

export function Modal({
  open,
  onClose,
  title,
  size = "md",
  showClose = true,
  footer,
  className,
  children,
  closeOnBackdrop = true,
}: ModalProps) {
  const dialogRef = useRef<HTMLDivElement | null>(null);

  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!open || !dialog) return;
    const previous = document.activeElement as HTMLElement | null;
    const topmost = () =>
      Array.from(document.querySelectorAll(".modal-backdrop.open .modal")).at(-1) === dialog;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (!topmost() || event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape") {
        event.stopPropagation();
        event.preventDefault();
        closeRef.current();
      }
      if (event.key !== "Tab") return;
      const items = Array.from(
        dialog.querySelectorAll<HTMLElement>("button,input,select,textarea,a[href],[tabindex]"),
      ).filter(
        (el) =>
          el.tabIndex >= 0 &&
          !el.matches(":disabled") &&
          el.getClientRects().length &&
          !el.closest("[inert]"),
      );
      const index = items.indexOf(document.activeElement as HTMLElement);
      if (index < 0 || (event.shiftKey ? index === 0 : index === items.length - 1)) {
        event.preventDefault();
        (event.shiftKey ? items.at(-1) : items[0])?.focus();
      }
    };
    document.addEventListener("keydown", handleKeyDown);
    if (!dialog.contains(document.activeElement)) dialog.focus({ preventScroll: true });
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
      if (previous?.isConnected) previous.focus({ preventScroll: true });
    };
  }, [open]);

  if (typeof document === "undefined") return null;

  const content = (
    <div
      className={`modal-backdrop${open ? " open" : ""}`}
      aria-hidden={!open}
      inert={!open}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && closeOnBackdrop) onClose();
      }}
    >
      <div
        onKeyDownCapture={(event) => {
          if (event.key === "Enter" && (event.nativeEvent.isComposing || event.keyCode === 229))
            event.stopPropagation();
        }}
        ref={dialogRef}
        className={`modal${size === "sm" ? " modal-sm" : ""}${className ? ` ${className}` : ""}`}
        role="dialog"
        aria-modal="true"
        aria-label={typeof title === "string" ? title : undefined}
        tabIndex={-1}
      >
        {(title || showClose) && (
          <div className="modal-head">
            <h2>{title}</h2>
            {showClose && (
              <button className="icon-btn" type="button" aria-label="关闭弹窗" onClick={onClose}>
                <IconCloseCircle />
              </button>
            )}
          </div>
        )}
        <div className="modal-body scroll-thin">{children}</div>
        {footer && <div className="modal-foot">{footer}</div>}
      </div>
    </div>
  );

  return createPortal(content, document.getElementById("app") ?? document.body);
}

export default Modal;
