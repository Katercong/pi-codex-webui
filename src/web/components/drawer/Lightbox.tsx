"use client";

import "../../styles/drawer.css";

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { createPortal } from "react-dom";

import { withImagePreviewWidth } from "../chat/imagePaths";
import { useApp } from "../../state/AppProvider";
import {
  IconChevronLeft,
  IconChevronRight,
  IconCloseCircle,
  IconCopy,
  IconDownload,
} from "../ui/Icons";

const FIT_PADDING = 32;

function useProgressiveImage(src?: string, previewSrc?: string) {
  const [finished, setFinished] = useState<{ src: string; loaded: boolean }>();
  const preview = previewSrc ?? (src && withImagePreviewWidth(src, 720));
  const upgrading = !!src && !!preview && preview !== src && finished?.src !== src;
  useEffect(() => {
    if (!src || !upgrading) return;
    const image = new Image();
    image.onload = () => setFinished({ src, loaded: true });
    image.onerror = () => setFinished({ src, loaded: false });
    image.src = src;
    return () => {
      image.onload = image.onerror = null;
      image.removeAttribute("src");
    };
  }, [src, upgrading]);
  const displaySrc = finished?.src === src && finished?.loaded ? src : preview || src;
  return { displaySrc, upgrading };
}

/**
 * 全屏图片灯箱：
 * - 精简顶栏（仅保留「复制路径」「下载原图」「关闭」）
 * - GPU `transform` 缩放与平移（彻底移除 width/height 过渡）
 * - 非被动 `wheel` 与 Safari `gesture*` 接管，拦截触控板捏合与 Ctrl+滚轮（不触发原生浏览器缩放）
 * - 以光标/双指中点为中心平滑缩放，边界柔限平移
 * - 预览图升级原图时按自然尺寸比例无感换算缩放，零画面跳变
 */
export function Lightbox() {
  const { lightbox, closeLightbox, shiftLightbox, setLightboxIndex, pushToast } = useApp();
  const { open, items, index } = lightbox;
  const current = items[index] ?? null;

  const backdropRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const pointersRef = useRef<Map<number, { x: number; y: number }>>(new Map());
  const pinchRef = useRef<{
    distance: number;
    scale: number;
    panX: number;
    panY: number;
    midX: number;
    midY: number;
  } | null>(null);
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    startPanX: number;
    startPanY: number;
  } | null>(null);
  const didDragRef = useRef(false);
  const animTimerRef = useRef<number | null>(null);
  const prevNatWidthRef = useRef<{ src: string; width: number } | null>(null);

  const [stageSize, setStageSize] = useState({ width: 0, height: 0 });
  const [natSize, setNatSize] = useState({ width: 0, height: 0 });
  const [fitMode, setFitMode] = useState(true);
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [interacting, setInteracting] = useState(false);
  const [animating, setAnimating] = useState(false);
  const [portalTarget, setPortalTarget] = useState<HTMLElement | null>(() =>
    typeof document !== "undefined" ? document.getElementById("app") ?? document.body : null,
  );

  const main = useProgressiveImage(open ? current?.src : undefined, current?.previewSrc);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const appRoot = document.getElementById("app");
    if (appRoot && appRoot !== portalTarget) setPortalTarget(appRoot);
  }, [open, portalTarget]);

  const triggerSmoothTransition = useCallback(() => {
    if (animTimerRef.current !== null) window.clearTimeout(animTimerRef.current);
    setAnimating(true);
    animTimerRef.current = window.setTimeout(() => {
      setAnimating(false);
      animTimerRef.current = null;
    }, 180);
  }, []);

  useEffect(() => {
    return () => {
      if (animTimerRef.current !== null) window.clearTimeout(animTimerRef.current);
    };
  }, []);

  /* 切换图片或重新打开时复位缩放平移 */
  useEffect(() => {
    if (!open) return;
    prevNatWidthRef.current = null;
    pointersRef.current.clear();
    pinchRef.current = null;
    dragRef.current = null;
    setFitMode(true);
    setZoom(1);
    setPan({ x: 0, y: 0 });
    setNatSize({ width: 0, height: 0 });
    setInteracting(false);
  }, [open, index, current?.src]);

  /* 测量舞台可用尺寸 */
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage || !open) return;
    const measure = () => {
      const rect = stage.getBoundingClientRect();
      setStageSize({ width: rect.width, height: rect.height });
    };
    measure();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", measure);
      return () => window.removeEventListener("resize", measure);
    }
    const observer = new ResizeObserver(measure);
    observer.observe(stage);
    return () => observer.disconnect();
  }, [open]);

  const fitScale = useMemo(() => {
    if (natSize.width <= 0 || natSize.height <= 0 || stageSize.width <= 0 || stageSize.height <= 0) {
      return 1;
    }
    const availW = Math.max(80, stageSize.width - FIT_PADDING);
    const availH = Math.max(80, stageSize.height - FIT_PADDING);
    const rawFit = Math.min(availW / natSize.width, availH / natSize.height);
    return rawFit < 1 ? rawFit : 1;
  }, [natSize, stageSize]);

  const minScale = useMemo(() => Math.min(0.1, fitScale * 0.5), [fitScale]);
  const maxScale = useMemo(() => Math.max(8, fitScale * 8), [fitScale]);

  const clampScale = useCallback(
    (value: number) => Math.min(maxScale, Math.max(minScale, value)),
    [minScale, maxScale],
  );

  const clampPan = useCallback(
    (x: number, y: number, scale: number) => {
      if (natSize.width <= 0 || natSize.height <= 0 || stageSize.width <= 0 || stageSize.height <= 0) {
        return { x, y };
      }
      const scaledW = natSize.width * scale;
      const scaledH = natSize.height * scale;
      const maxX = Math.max(0, (scaledW - stageSize.width) / 2) + 80;
      const maxY = Math.max(0, (scaledH - stageSize.height) / 2) + 80;
      if (scaledW <= stageSize.width && scaledH <= stageSize.height) {
        return { x: Math.max(-40, Math.min(40, x)), y: Math.max(-40, Math.min(40, y)) };
      }
      return {
        x: Math.max(-maxX, Math.min(maxX, x)),
        y: Math.max(-maxY, Math.min(maxY, y)),
      };
    },
    [natSize, stageSize],
  );

  const effectiveScale = fitMode ? fitScale : zoom;

  // Keep latest values in refs for native non-passive wheel listener
  const stateRef = useRef({
    effectiveScale,
    pan,
    fitMode,
    fitScale,
    clampScale,
    clampPan,
  });
  stateRef.current = { effectiveScale, pan, fitMode, fitScale, clampScale, clampPan };

  const zoomAtPoint = useCallback(
    (targetScale: number, clientX: number, clientY: number, smooth = false) => {
      const stage = stageRef.current;
      const st = stateRef.current;
      const nextScale = st.clampScale(targetScale);
      const prevScale = st.effectiveScale || 1;
      if (!stage) {
        setFitMode(false);
        setZoom(nextScale);
        return;
      }
      const rect = stage.getBoundingClientRect();
      const ox = clientX - (rect.left + rect.width / 2);
      const oy = clientY - (rect.top + rect.height / 2);
      const ratio = nextScale / prevScale;
      const nextPan = st.clampPan(
        ox - (ox - st.pan.x) * ratio,
        oy - (oy - st.pan.y) * ratio,
        nextScale,
      );
      if (smooth) triggerSmoothTransition();
      else setAnimating(false);
      setFitMode(false);
      setZoom(nextScale);
      setPan(nextPan);
    },
    [triggerSmoothTransition],
  );

  /* 非被动滚轮拦截（接管触控板双指捏合与 Ctrl+滚轮）与 Safari gesture 事件 */
  useEffect(() => {
    if (!open) return;
    const stage = stageRef.current;
    const backdrop = backdropRef.current;
    if (!stage || !backdrop) return;

    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      event.stopPropagation();
      const delta = event.ctrlKey ? event.deltaY * 1.6 : event.deltaY;
      const factor = Math.exp(-delta * 0.0028);
      const st = stateRef.current;
      zoomAtPoint(st.effectiveScale * factor, event.clientX, event.clientY, false);
    };
    const preventGesture = (event: Event) => {
      event.preventDefault();
    };

    stage.addEventListener("wheel", onWheel, { passive: false });
    backdrop.addEventListener("gesturestart", preventGesture, { passive: false });
    backdrop.addEventListener("gesturechange", preventGesture, { passive: false });
    backdrop.addEventListener("gestureend", preventGesture, { passive: false });
    return () => {
      stage.removeEventListener("wheel", onWheel);
      backdrop.removeEventListener("gesturestart", preventGesture);
      backdrop.removeEventListener("gesturechange", preventGesture);
      backdrop.removeEventListener("gestureend", preventGesture);
    };
  }, [open, zoomAtPoint]);

  const handleFit = useCallback(() => {
    triggerSmoothTransition();
    setFitMode(true);
    setPan({ x: 0, y: 0 });
  }, [triggerSmoothTransition]);

  const handleActualSize = useCallback(() => {
    triggerSmoothTransition();
    setFitMode(false);
    setZoom(1);
    setPan({ x: 0, y: 0 });
  }, [triggerSmoothTransition]);

  const stepZoom = useCallback(
    (delta: number) => {
      triggerSmoothTransition();
      const next = clampScale(effectiveScale + delta);
      setFitMode(false);
      setZoom(next);
      setPan((prev) => clampPan(prev.x, prev.y, next));
    },
    [clampPan, clampScale, effectiveScale, triggerSmoothTransition],
  );

  const handleDoubleClick = useCallback(
    (event: React.MouseEvent<HTMLDivElement>) => {
      event.stopPropagation();
      if (fitMode) {
        const target = Math.max(1, fitScale * 2.2);
        zoomAtPoint(target, event.clientX, event.clientY, true);
      } else {
        handleFit();
      }
    },
    [fitMode, fitScale, zoomAtPoint, handleFit],
  );

  /* 键盘导航与快捷键 */
  useEffect(() => {
    if (!open) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        closeLightbox();
      } else if (event.key === "ArrowLeft" && items.length > 1) {
        event.preventDefault();
        shiftLightbox(-1);
      } else if (event.key === "ArrowRight" && items.length > 1) {
        event.preventDefault();
        shiftLightbox(1);
      } else if (event.key === "+" || event.key === "=") {
        event.preventDefault();
        stepZoom(effectiveScale >= 2 ? 0.5 : 0.25);
      } else if (event.key === "-") {
        event.preventDefault();
        stepZoom(effectiveScale > 2 ? -0.5 : -0.25);
      } else if (event.key === "0") {
        event.preventDefault();
        handleFit();
      } else if (event.key === "1") {
        event.preventDefault();
        handleActualSize();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [open, items.length, closeLightbox, shiftLightbox, stepZoom, effectiveScale, handleFit, handleActualSize]);

  const handlePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0 && event.pointerType === "mouse") return;
      event.preventDefault();
      event.stopPropagation();
      event.currentTarget.setPointerCapture(event.pointerId);
      pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
      setAnimating(false);

      if (pointersRef.current.size === 2) {
        const pts = [...pointersRef.current.values()];
        const dx = pts[1]!.x - pts[0]!.x;
        const dy = pts[1]!.y - pts[0]!.y;
        pinchRef.current = {
          distance: Math.max(1, Math.hypot(dx, dy)),
          scale: stateRef.current.effectiveScale,
          panX: stateRef.current.pan.x,
          panY: stateRef.current.pan.y,
          midX: (pts[0]!.x + pts[1]!.x) / 2,
          midY: (pts[0]!.y + pts[1]!.y) / 2,
        };
        dragRef.current = null;
        setInteracting(true);
        return;
      }

      if (pointersRef.current.size === 1) {
        dragRef.current = {
          pointerId: event.pointerId,
          startX: event.clientX,
          startY: event.clientY,
          startPanX: stateRef.current.pan.x,
          startPanY: stateRef.current.pan.y,
        };
        didDragRef.current = false;
        setInteracting(true);
      }
    },
    [],
  );

  const handlePointerMove = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (!pointersRef.current.has(event.pointerId)) return;
    pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });

    if (pointersRef.current.size === 2 && pinchRef.current && stageRef.current) {
      const pts = [...pointersRef.current.values()];
      const dx = pts[1]!.x - pts[0]!.x;
      const dy = pts[1]!.y - pts[0]!.y;
      const dist = Math.max(1, Math.hypot(dx, dy));
      const midX = (pts[0]!.x + pts[1]!.x) / 2;
      const midY = (pts[0]!.y + pts[1]!.y) / 2;
      const p = pinchRef.current;
      const st = stateRef.current;
      const nextScale = st.clampScale(p.scale * (dist / p.distance));
      const rect = stageRef.current.getBoundingClientRect();
      const ox = p.midX - (rect.left + rect.width / 2);
      const oy = p.midY - (rect.top + rect.height / 2);
      const ratio = nextScale / p.scale;
      const nextPan = st.clampPan(
        ox - (ox - p.panX) * ratio + (midX - p.midX),
        oy - (oy - p.panY) * ratio + (midY - p.midY),
        nextScale,
      );
      setFitMode(false);
      setZoom(nextScale);
      setPan(nextPan);
      didDragRef.current = true;
      return;
    }

    const drag = dragRef.current;
    if (drag && drag.pointerId === event.pointerId) {
      const dx = event.clientX - drag.startX;
      const dy = event.clientY - drag.startY;
      if (Math.abs(dx) > 2 || Math.abs(dy) > 2) didDragRef.current = true;
      const st = stateRef.current;
      setPan(st.clampPan(drag.startPanX + dx, drag.startPanY + dy, st.effectiveScale));
    }
  }, []);

  const handlePointerUp = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    pointersRef.current.delete(event.pointerId);
    if (pointersRef.current.size < 2) pinchRef.current = null;
    if (dragRef.current?.pointerId === event.pointerId) dragRef.current = null;
    if (pointersRef.current.size === 0) setInteracting(false);
  }, []);

  const handleImageLoad = useCallback(
    (event: React.SyntheticEvent<HTMLImageElement>) => {
      const nextW = event.currentTarget.naturalWidth;
      const nextH = event.currentTarget.naturalHeight;
      if (nextW <= 0 || nextH <= 0) return;

      const srcKey = current?.src ?? "";
      const prev = prevNatWidthRef.current;
      if (prev && prev.src === srcKey && prev.width > 0 && prev.width !== nextW && !stateRef.current.fitMode) {
        // Preserve on-screen pixel size when upgrading 720px preview -> lossless original
        const ratio = prev.width / nextW;
        setZoom((z) => z * ratio);
      }
      prevNatWidthRef.current = { src: srcKey, width: nextW };
      setNatSize({ width: nextW, height: nextH });
    },
    [current?.src],
  );

  const handleCopyPath = useCallback(() => {
    if (!current) return;
    const value = current.path ?? current.title;
    void navigator.clipboard?.writeText(value);
    pushToast("已复制路径");
  }, [current, pushToast]);

  if (!portalTarget) return null;

  const downloadName = current ? (current.path ?? current.title).split("/").pop() || "image" : "image";
  const imgStyle =
    natSize.width > 0 && natSize.height > 0
      ? { width: `${natSize.width}px`, height: `${natSize.height}px` }
      : { maxWidth: "100%", maxHeight: "100%" };
  const frameTransform = `translate3d(${pan.x}px, ${pan.y}px, 0) scale(${effectiveScale})`;

  const content = (
    <div
      ref={backdropRef}
      className={`lightbox-backdrop${open ? " open" : ""}`}
      role="dialog"
      aria-modal="true"
      aria-hidden={!open}
      aria-label={current?.title ?? "图片灯箱预览"}
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) closeLightbox();
      }}
    >
      <header className="lb-head">
        <div className="lb-title-wrap">
          <span className="lb-title mono">{current?.title ?? ""}</span>
          {items.length > 1 && (
            <span className="lb-counter tnum">
              {index + 1} / {items.length}
            </span>
          )}
        </div>

        <div className="lb-actions">
          {current && (
            <>
              <button type="button" className="lb-btn" onClick={handleCopyPath}>
                <IconCopy />
                <span>复制路径</span>
              </button>
              <a className="lb-btn" href={current.src} download={downloadName}>
                <IconDownload />
                <span>下载原图</span>
              </a>
            </>
          )}
          <button type="button" className="lb-btn" aria-label="关闭预览" onClick={closeLightbox}>
            <IconCloseCircle />
            <span>关闭</span>
          </button>
        </div>
      </header>

      <div
        ref={stageRef}
        className="lb-stage"
        onMouseDown={(event) => {
          if (event.target === event.currentTarget && !didDragRef.current) closeLightbox();
          didDragRef.current = false;
        }}
      >
        {items.length > 1 && (
          <button
            type="button"
            className="lb-nav prev"
            aria-label="上一张"
            onClick={(event) => {
              event.stopPropagation();
              shiftLightbox(-1);
            }}
          >
            <IconChevronLeft />
          </button>
        )}

        {current && (
          <div
            className={`lb-img-frame pannable${interacting ? " panning" : ""}${animating ? " is-animating" : ""}`}
            style={{ transform: frameTransform }}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={handlePointerUp}
            onDoubleClick={handleDoubleClick}
          >
            <img
              src={main.displaySrc}
              alt={current.title}
              className="lb-img"
              style={imgStyle}
              draggable={false}
              onLoad={handleImageLoad}
            />
          </div>
        )}

        {items.length > 1 && (
          <button
            type="button"
            className="lb-nav next"
            aria-label="下一张"
            onClick={(event) => {
              event.stopPropagation();
              shiftLightbox(1);
            }}
          >
            <IconChevronRight />
          </button>
        )}
      </div>

      {items.length > 1 && (
        <div className="lb-filmstrip scroll-thin" role="list" aria-label="会话图片列表">
          {items.map((item, idx) => {
            const isActive = idx === index;
            return (
              <button
                key={`${item.src}:${idx}`}
                type="button"
                role="listitem"
                className={`lb-thumb${isActive ? " is-active" : ""}`}
                title={item.title}
                aria-label={item.title}
                onClick={() => setLightboxIndex(idx)}
              >
                <img
                  src={item.thumbSrc ?? withImagePreviewWidth(item.src, 160)}
                  decoding="async"
                  alt={item.title}
                  loading="lazy"
                />
              </button>
            );
          })}
        </div>
      )}

      <footer className="lb-foot">
        <div className="lb-meta-wrap">
          {main.upgrading && <small className="lb-upgrading">原图加载中…</small>}
          <span className="lb-meta mono tnum">
            {natSize.width > 0 ? `${natSize.width} × ${natSize.height}` : ""}
          </span>
        </div>

        <div className="lb-zoom">
          <button
            type="button"
            className="lb-btn"
            aria-label="缩小"
            onClick={() => stepZoom(effectiveScale > 2 ? -0.5 : -0.25)}
          >
            −
          </button>
          <span className="lb-zoom-pct tnum">{Math.round(effectiveScale * 100)}%</span>
          <button
            type="button"
            className="lb-btn"
            aria-label="放大"
            onClick={() => stepZoom(effectiveScale >= 2 ? 0.5 : 0.25)}
          >
            +
          </button>
          <button
            type="button"
            className="lb-btn"
            aria-pressed={fitMode}
            onClick={handleFit}
          >
            适应
          </button>
          <button
            type="button"
            className="lb-btn"
            aria-pressed={!fitMode && Math.abs(zoom - 1) < 0.01}
            onClick={handleActualSize}
          >
            1:1
          </button>
        </div>
      </footer>
    </div>
  );

  return createPortal(content, portalTarget);
}

export default Lightbox;
