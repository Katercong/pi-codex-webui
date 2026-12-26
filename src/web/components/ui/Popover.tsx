"use client";

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";

/**
 * 自定义浮层。
 * 支持 scale + opacity 动效、点击外部关闭、Escape 关闭与视口边界避让。
 * 所有下拉与档位选择均使用本组件，不使用浏览器原生下拉控件。
 */

export interface PopoverProps {
  open: boolean;
  onClose: () => void;
  /** 锚点元素，浮层按锚点位置与视口边界自动避让。 */
  anchor?: HTMLElement | null;
  /** 优先方向：向下的菜单或向上的弹出。 */
  placement?: "bottom-start" | "top-end" | "bottom-end";
  className?: string;
  children: ReactNode;
  /** 点击浮层内部是否不关闭（默认 true）。 */
  keepOpenOnInsideClick?: boolean;
  role?: string;
  "aria-label"?: string;
}

interface PopoverPosition {
  top: number;
  left: number;
  transformOrigin: string;
}

const VIEWPORT_MARGIN = 12;

export function Popover({
  open,
  onClose,
  anchor,
  placement = "bottom-start",
  className,
  children,
  role = "menu",
  "aria-label": ariaLabel,
}: PopoverProps) {
  const layerRef = useRef<HTMLDivElement | null>(null);
  const [position, setPosition] = useState<PopoverPosition>({
    top: 0,
    left: 0,
    transformOrigin: "bottom left",
  });

  const reposition = useCallback(() => {
    const layer = layerRef.current;
    if (!layer || !anchor) return;

    const anchorRect = anchor.getBoundingClientRect();
    const layerRect = layer.getBoundingClientRect();
    const viewportW = window.innerWidth;
    const viewportH = window.innerHeight;

    let left = anchorRect.left;
    if (placement === "bottom-end" || placement === "top-end") {
      left = anchorRect.right - layerRect.width;
    }
    if (left + layerRect.width > viewportW - VIEWPORT_MARGIN) {
      left = viewportW - layerRect.width - VIEWPORT_MARGIN;
    }
    if (left < VIEWPORT_MARGIN) left = VIEWPORT_MARGIN;

    let top = anchorRect.bottom + 8;
    let originY: "top" | "bottom" = "bottom";
    if (placement === "top-end" || top + layerRect.height > viewportH - VIEWPORT_MARGIN) {
      top = Math.max(VIEWPORT_MARGIN, anchorRect.top - layerRect.height - 8);
      originY = "bottom";
    }
    if (top + layerRect.height > viewportH - VIEWPORT_MARGIN) {
      top = Math.max(VIEWPORT_MARGIN, viewportH - layerRect.height - VIEWPORT_MARGIN);
    }

    setPosition({
      top,
      left,
      transformOrigin: `${originY} left`,
    });
  }, [anchor, placement]);

  useLayoutEffect(() => {
    if (!open) return;
    reposition();
    const frame = requestAnimationFrame(reposition);
    return () => cancelAnimationFrame(frame);
  }, [open, reposition]);

  useEffect(() => {
    if (!open) return;
    const handleScrollOrResize = () => reposition();
    window.addEventListener("resize", handleScrollOrResize);
    window.addEventListener("scroll", handleScrollOrResize, true);
    return () => {
      window.removeEventListener("resize", handleScrollOrResize);
      window.removeEventListener("scroll", handleScrollOrResize, true);
    };
  }, [open, reposition]);

  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (!target) return;
      if (layerRef.current?.contains(target)) return;
      if (anchor && (anchor === target || anchor.contains(target))) return;
      onClose();
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        onClose();
      }
    };
    document.addEventListener("mousedown", handlePointerDown, true);
    document.addEventListener("keydown", handleKeyDown, true);
    return () => {
      document.removeEventListener("mousedown", handlePointerDown, true);
      document.removeEventListener("keydown", handleKeyDown, true);
    };
  }, [open, onClose, anchor]);

  if (!open || typeof document === "undefined") return null;

  const style: CSSProperties = {
    top: position.top,
    left: position.left,
    transformOrigin: position.transformOrigin,
  };

  return createPortal(
    <div
      ref={layerRef}
      className={`popover-layer scroll-thin${open ? " open" : ""}${className ? ` ${className}` : ""}`}
      style={style}
      role={role}
      aria-label={ariaLabel}
    >
      {children}
    </div>,
    document.getElementById("app") ?? document.body,
  );
}

export default Popover;
