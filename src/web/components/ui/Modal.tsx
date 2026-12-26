"use client";

import {
  useEffect,
  useRef,
  type ReactNode,
} from "react";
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

  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        onClose();
      }
    };
    document.addEventListener("keydown", handleKeyDown);
    const previous = document.activeElement as HTMLElement | null;
    dialogRef.current?.focus();
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
      previous?.focus?.();
    };
  }, [open, onClose]);

  if (typeof document === "undefined") return null;

  const content = (
    <div
      className={`modal-backdrop${open ? " open" : ""}`}
      aria-hidden={!open}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget && closeOnBackdrop) onClose();
      }}
    >
      <div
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
