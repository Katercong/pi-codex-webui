"use client";

import "../../styles/drawer.css";

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type WheelEvent as ReactWheelEvent,
} from "react";
import { createPortal } from "react-dom";

import { useApp } from "../../state/AppProvider";
import {
  IconChevronLeft,
  IconChevronRight,
  IconCloseCircle,
  IconCopy,
  IconDownload,
} from "../ui/Icons";

const MIN_ZOOM = 0.3;
const MAX_ZOOM = 3.5;
const STAGE_PADDING = 48;

function clampZoom(value: number): number {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Number(value.toFixed(3))));
}

/**
 * 全屏图片灯箱：支持自适应舞台测量、1:1、滚轮缩放、超界拖拽平移、独立棋盘格与多图键盘翻页。
 */
export function Lightbox() {
  const { lightbox, closeLightbox, shiftLightbox, pushToast } = useApp();
  const { open, items, index } = lightbox;
  const current = items[index] ?? null;

  const stageRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    startPanX: number;
    startPanY: number;
  } | null>(null);
  const didDragRef = useRef(false);

  const [stageSize, setStageSize] = useState({ width: 0, height: 0 });
  const [natSize, setNatSize] = useState({ width: 0, height: 0 });
  const [fitMode, setFitMode] = useState(true);
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const [checkerboard, setCheckerboard] = useState(false);
  const [portalTarget, setPortalTarget] = useState<HTMLElement | null>(() =>
    typeof document !== "undefined" ? document.getElementById("app") ?? document.body : null,
  );

  useEffect(() => {
    if (typeof document === "undefined") return;
    const appRoot = document.getElementById("app");
    if (appRoot && appRoot !== portalTarget) {
      setPortalTarget(appRoot);
    }
  }, [open, portalTarget]);

  /* 切换图片或重新打开时重置视图状态 */
  useEffect(() => {
    if (!open) return;
    setFitMode(true);
    setZoom(1);
    setPan({ x: 0, y: 0 });
    setNatSize({ width: 0, height: 0 });
  }, [open, index, current?.src]);

  /* 实时测量舞台可用尺寸 */
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;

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
    if (natSize.width <= 0 || natSize.height <= 0) return 1;
    const availW = Math.max(120, stageSize.width - STAGE_PADDING);
    const availH = Math.max(120, stageSize.height - STAGE_PADDING);
    return Math.min(3, availW / natSize.width, availH / natSize.height);
  }, [natSize, stageSize]);

  const effectiveZoom = fitMode ? fitScale : zoom;
  const scaledW = natSize.width > 0 ? natSize.width * effectiveZoom : undefined;
  const scaledH = natSize.height > 0 ? natSize.height * effectiveZoom : undefined;

  const canPan = useMemo(() => {
    if (!scaledW || !scaledH) return false;
    return scaledW > stageSize.width || scaledH > stageSize.height;
  }, [scaledW, scaledH, stageSize]);

  /* 键盘导航与 Escape 关闭 */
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
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [open, items.length, closeLightbox, shiftLightbox]);

  const stepZoom = useCallback(
    (delta: number) => {
      const next = clampZoom(effectiveZoom + delta);
      setFitMode(false);
      setZoom(next);
    },
    [effectiveZoom],
  );

  const handleFit = useCallback(() => {
    setFitMode(true);
    setPan({ x: 0, y: 0 });
  }, []);

  const handleActualSize = useCallback(() => {
    setFitMode(false);
    setZoom(1);
    setPan({ x: 0, y: 0 });
  }, []);

  const handleWheel = useCallback(
    (event: ReactWheelEvent<HTMLDivElement>) => {
      event.preventDefault();
      const factor = event.deltaY < 0 ? 1.12 : 0.89;
      const next = clampZoom(effectiveZoom * factor);
      setFitMode(false);
      setZoom(next);
    },
    [effectiveZoom],
  );

  const handlePointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0 || !canPan) return;
      event.preventDefault();
      event.stopPropagation();
      event.currentTarget.setPointerCapture(event.pointerId);
      dragRef.current = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        startPanX: pan.x,
        startPanY: pan.y,
      };
      didDragRef.current = false;
      setDragging(true);
    },
    [canPan, pan],
  );

  const handlePointerMove = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const state = dragRef.current;
    if (!state || state.pointerId !== event.pointerId) return;
    const dx = event.clientX - state.startX;
    const dy = event.clientY - state.startY;
    if (Math.abs(dx) > 2 || Math.abs(dy) > 2) didDragRef.current = true;
    setPan({ x: state.startPanX + dx, y: state.startPanY + dy });
  }, []);

  const handlePointerUp = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    const state = dragRef.current;
    if (!state || state.pointerId !== event.pointerId) return;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    dragRef.current = null;
    setDragging(false);
  }, []);

  const handleCopyPath = useCallback(() => {
    if (!current) return;
    const value = current.path ?? current.title;
    void navigator.clipboard?.writeText(value);
    pushToast("已复制路径");
  }, [current, pushToast]);

  if (!portalTarget) return null;

  const downloadName = current ? (current.path ?? current.title).split("/").pop() || "image" : "image";

  const content = (
    <div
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
          <button
            type="button"
            className="lb-btn"
            aria-pressed={checkerboard}
            onClick={() => setCheckerboard((prev) => !prev)}
          >
            棋盘格
          </button>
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
        onWheel={handleWheel}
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
            className={`lb-img-frame${checkerboard ? " checker" : ""}${canPan ? " pannable" : ""}${dragging ? " panning" : ""}`}
            style={{ transform: `translate3d(${pan.x}px, ${pan.y}px, 0)` }}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={handlePointerUp}
          >
            <img
              src={current.src}
              alt={current.title}
              className={`lb-img${dragging ? " dragging" : ""}`}
              style={
                scaledW && scaledH
                  ? { width: `${Math.round(scaledW)}px`, height: `${Math.round(scaledH)}px` }
                  : { maxWidth: "100%", maxHeight: "100%" }
              }
              onLoad={(event) => {
                setNatSize({
                  width: event.currentTarget.naturalWidth,
                  height: event.currentTarget.naturalHeight,
                });
              }}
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

      <footer className="lb-foot">
        <span className="lb-meta mono tnum">
          {natSize.width > 0 ? `${natSize.width} × ${natSize.height}` : ""}
        </span>

        <div className="lb-zoom">
          <button type="button" className="lb-btn" aria-label="缩小" onClick={() => stepZoom(-0.2)}>
            −
          </button>
          <span className="lb-zoom-pct tnum">{Math.round(effectiveZoom * 100)}%</span>
          <button type="button" className="lb-btn" aria-label="放大" onClick={() => stepZoom(0.2)}>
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
