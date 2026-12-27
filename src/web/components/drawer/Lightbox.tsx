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

import { withImagePreviewWidth } from "../chat/imagePaths";
import { useApp } from "../../state/AppProvider";
import {
  IconChevronLeft,
  IconChevronRight,
  IconCloseCircle,
  IconCopy,
  IconDownload,
} from "../ui/Icons";

type CompareMode = "single" | "split" | "curtain";

const MIN_ZOOM = 0.25;
const MAX_ZOOM = 8.0;
const STAGE_PADDING = 48;

function clampZoom(value: number): number {
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Number(value.toFixed(3))));
}

function pickInitialCompareIndex(currentIndex: number, total: number): number {
  if (total <= 1) return currentIndex;
  return currentIndex > 0 ? currentIndex - 1 : 1;
}

/**
 * 全屏图片灯箱：支持自适应舞台测量、最高 800% 缩放、双击放大、跨会话缩略图胶片条、
 * A/B 并排对比与拖拽卷帘对比（双图同步缩放和平移）、独立棋盘格与完整键盘快捷键。
 */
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

export function Lightbox() {
  const { lightbox, closeLightbox, shiftLightbox, setLightboxIndex, pushToast } = useApp();
  const { open, items, index } = lightbox;
  const current = items[index] ?? null;

  const stageRef = useRef<HTMLDivElement | null>(null);
  const curtainRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<{
    pointerId: number;
    startX: number;
    startY: number;
    startPanX: number;
    startPanY: number;
  } | null>(null);
  const sliderDragRef = useRef<number | null>(null);
  const didDragRef = useRef(false);

  const [stageSize, setStageSize] = useState({ width: 0, height: 0 });
  const [natSize, setNatSize] = useState({ width: 0, height: 0 });
  const [compareNatSize, setCompareNatSize] = useState({ width: 0, height: 0 });
  const [fitMode, setFitMode] = useState(true);
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });
  const [dragging, setDragging] = useState(false);
  const [checkerboard, setCheckerboard] = useState(false);
  const [compareMode, setCompareMode] = useState<CompareMode>("single");
  const [compareIndex, setCompareIndex] = useState<number>(0);
  const [pickingB, setPickingB] = useState(false);
  const [splitPct, setSplitPct] = useState(50);
  const [portalTarget, setPortalTarget] = useState<HTMLElement | null>(() =>
    typeof document !== "undefined" ? document.getElementById("app") ?? document.body : null,
  );

  const canCompare = items.length >= 2;
  const effectiveCompareMode: CompareMode = canCompare ? compareMode : "single";
  const safeCompareIndex = useMemo(() => {
    if (!canCompare) return index;
    if (compareIndex >= 0 && compareIndex < items.length && compareIndex !== index) {
      return compareIndex;
    }
    return pickInitialCompareIndex(index, items.length);
  }, [canCompare, compareIndex, index, items.length]);
  const compareItem = effectiveCompareMode !== "single" ? items[safeCompareIndex] ?? null : null;
  const main = useProgressiveImage(open ? current?.src : undefined, current?.previewSrc);
  const secondary = useProgressiveImage(open ? compareItem?.src : undefined, compareItem?.previewSrc);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const appRoot = document.getElementById("app");
    if (appRoot && appRoot !== portalTarget) {
      setPortalTarget(appRoot);
    }
  }, [open, portalTarget]);

  /* 重新打开时复位对比与选图状态 */
  useEffect(() => {
    if (!open) return;
    setCompareMode("single");
    setCompareIndex(pickInitialCompareIndex(index, items.length));
    setPickingB(false);
    setSplitPct(50);
  }, [open]);

  /* 切换主图 A 时重置缩放平移 */
  useEffect(() => {
    if (!open) return;
    setFitMode(true);
    setZoom(1);
    setPan({ x: 0, y: 0 });
    setNatSize({ width: 0, height: 0 });
  }, [open, index, current?.src]);

  useEffect(() => {
    if (!open || !compareItem) return;
    setCompareNatSize({ width: 0, height: 0 });
  }, [open, compareItem?.src]);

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
  }, [open, effectiveCompareMode]);

  const availSize = useMemo(() => {
    const baseW = effectiveCompareMode === "split" ? stageSize.width / 2 - 20 : stageSize.width;
    return {
      width: Math.max(120, baseW - STAGE_PADDING),
      height: Math.max(120, stageSize.height - STAGE_PADDING),
    };
  }, [effectiveCompareMode, stageSize]);

  const fitScale = useMemo(() => {
    if (natSize.width <= 0 || natSize.height <= 0) return 1;
    return Math.min(3, availSize.width / natSize.width, availSize.height / natSize.height);
  }, [natSize, availSize]);

  const effectiveZoom = fitMode ? fitScale : zoom;
  const scaledW = natSize.width > 0 ? natSize.width * effectiveZoom : undefined;
  const scaledH = natSize.height > 0 ? natSize.height * effectiveZoom : undefined;

  const compareScaledW = useMemo(() => {
    if (effectiveCompareMode === "curtain" && scaledW) return scaledW;
    if (compareNatSize.width > 0) return compareNatSize.width * effectiveZoom;
    return scaledW;
  }, [effectiveCompareMode, compareNatSize.width, effectiveZoom, scaledW]);

  const compareScaledH = useMemo(() => {
    if (effectiveCompareMode === "curtain" && scaledH) return scaledH;
    if (compareNatSize.height > 0) return compareNatSize.height * effectiveZoom;
    return scaledH;
  }, [effectiveCompareMode, compareNatSize.height, effectiveZoom, scaledH]);

  const canPan = useMemo(() => {
    if (!scaledW || !scaledH) return false;
    const paneW = effectiveCompareMode === "split" ? stageSize.width / 2 : stageSize.width;
    return scaledW > paneW || scaledH > stageSize.height || !fitMode;
  }, [scaledW, scaledH, effectiveCompareMode, stageSize, fitMode]);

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

  const handleDoubleClick = useCallback(() => {
    if (fitMode) {
      setFitMode(false);
      setZoom(clampZoom(Math.max(1, effectiveZoom * 2)));
    } else {
      handleFit();
    }
  }, [fitMode, effectiveZoom, handleFit]);

  const cycleMode = useCallback(() => {
    if (!canCompare) return;
    setCompareMode((prev) => (prev === "single" ? "split" : prev === "split" ? "curtain" : "single"));
  }, [canCompare]);

  const handleSwapAB = useCallback(() => {
    if (!canCompare) return;
    const prevA = index;
    const prevB = safeCompareIndex;
    setLightboxIndex(prevB);
    setCompareIndex(prevA);
  }, [canCompare, index, safeCompareIndex, setLightboxIndex]);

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
        stepZoom(effectiveZoom >= 2 ? 0.5 : 0.25);
      } else if (event.key === "-") {
        event.preventDefault();
        stepZoom(effectiveZoom > 2 ? -0.5 : -0.25);
      } else if (event.key === "0") {
        event.preventDefault();
        handleFit();
      } else if (event.key === "1") {
        event.preventDefault();
        handleActualSize();
      } else if (event.key.toLowerCase() === "c" && canCompare) {
        event.preventDefault();
        cycleMode();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [
    open,
    items.length,
    closeLightbox,
    shiftLightbox,
    stepZoom,
    effectiveZoom,
    handleFit,
    handleActualSize,
    canCompare,
    cycleMode,
  ]);

  const handleWheel = useCallback(
    (event: ReactWheelEvent<HTMLDivElement>) => {
      event.preventDefault();
      const factor = event.deltaY < 0 ? 1.15 : 0.87;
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

  const updateCurtainFromClientX = useCallback((clientX: number) => {
    const box = curtainRef.current?.getBoundingClientRect();
    if (!box || box.width <= 0) return;
    const pct = ((clientX - box.left) / box.width) * 100;
    setSplitPct(Math.max(0, Math.min(100, pct)));
  }, []);

  const handleSliderPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (event.button !== 0) return;
      event.preventDefault();
      event.stopPropagation();
      event.currentTarget.setPointerCapture(event.pointerId);
      sliderDragRef.current = event.pointerId;
      updateCurtainFromClientX(event.clientX);
    },
    [updateCurtainFromClientX],
  );

  const handleSliderPointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      if (sliderDragRef.current !== event.pointerId) return;
      event.preventDefault();
      updateCurtainFromClientX(event.clientX);
    },
    [updateCurtainFromClientX],
  );

  const handleSliderPointerUp = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (sliderDragRef.current !== event.pointerId) return;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    sliderDragRef.current = null;
  }, []);

  const handleCopyPath = useCallback(() => {
    if (!current) return;
    const value = current.path ?? current.title;
    void navigator.clipboard?.writeText(value);
    pushToast("已复制路径");
  }, [current, pushToast]);

  const handleFilmstripClick = useCallback(
    (itemIdx: number) => {
      if (effectiveCompareMode !== "single" && pickingB) {
        if (itemIdx !== index) setCompareIndex(itemIdx);
        setPickingB(false);
        return;
      }
      setLightboxIndex(itemIdx);
    },
    [effectiveCompareMode, pickingB, index, setLightboxIndex],
  );

  if (!portalTarget) return null;

  const downloadName = current ? (current.path ?? current.title).split("/").pop() || "image" : "image";
  const imgStyle =
    scaledW && scaledH
      ? { width: `${Math.round(scaledW)}px`, height: `${Math.round(scaledH)}px` }
      : { maxWidth: "100%", maxHeight: "100%" };
  const compareImgStyle =
    compareScaledW && compareScaledH
      ? { width: `${Math.round(compareScaledW)}px`, height: `${Math.round(compareScaledH)}px` }
      : { maxWidth: "100%", maxHeight: "100%" };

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
          {canCompare && (
            <div className="lb-mode-tabs" role="tablist" aria-label="对比模式">
              {(
                [
                  { id: "single", label: "单图" },
                  { id: "split", label: "并排对比" },
                  { id: "curtain", label: "卷帘对比" },
                ] as const
              ).map((tab) => (
                <button
                  key={tab.id}
                  type="button"
                  role="tab"
                  className="lb-btn"
                  aria-selected={effectiveCompareMode === tab.id}
                  onClick={() => {
                    setCompareMode(tab.id);
                    setPickingB(false);
                  }}
                >
                  {tab.label}
                </button>
              ))}
            </div>
          )}

          {effectiveCompareMode !== "single" && (
            <>
              <button
                type="button"
                className="lb-btn"
                aria-pressed={pickingB}
                onClick={() => setPickingB((prev) => !prev)}
              >
                {pickingB ? "点缩略图选 B" : "选择 B 图"}
              </button>
              <button type="button" className="lb-btn" onClick={handleSwapAB}>
                交换 A/B
              </button>
            </>
          )}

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
        className={`lb-stage${effectiveCompareMode === "split" ? " is-split" : ""}`}
        onWheel={handleWheel}
        onMouseDown={(event) => {
          if (event.target === event.currentTarget && !didDragRef.current) closeLightbox();
          didDragRef.current = false;
        }}
      >
        {effectiveCompareMode === "single" && items.length > 1 && (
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

        {current && effectiveCompareMode === "single" && (
          <div
            className={`lb-img-frame${checkerboard ? " checker" : ""}${canPan ? " pannable" : ""}${dragging ? " panning" : ""}`}
            style={{ transform: `translate3d(${pan.x}px, ${pan.y}px, 0)` }}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={handlePointerUp}
            onDoubleClick={handleDoubleClick}
          >
            <img
              src={main.displaySrc}
              alt={current.title}
              className={`lb-img${dragging ? " dragging" : ""}`}
              style={imgStyle}
              onLoad={(event) => {
                setNatSize({
                  width: event.currentTarget.naturalWidth,
                  height: event.currentTarget.naturalHeight,
                });
              }}
            />
          </div>
        )}

        {current && compareItem && effectiveCompareMode === "split" && (
          <div className="lb-split-grid">
            <div className="lb-split-pane">
              <span className="lb-pane-badge mono">A · {current.title}</span>
              <div
                className={`lb-img-frame${checkerboard ? " checker" : ""}${canPan ? " pannable" : ""}${dragging ? " panning" : ""}`}
                style={{ transform: `translate3d(${pan.x}px, ${pan.y}px, 0)` }}
                onPointerDown={handlePointerDown}
                onPointerMove={handlePointerMove}
                onPointerUp={handlePointerUp}
                onPointerCancel={handlePointerUp}
                onDoubleClick={handleDoubleClick}
              >
                <img
                  src={main.displaySrc}
                  alt={current.title}
                  className={`lb-img${dragging ? " dragging" : ""}`}
                  style={imgStyle}
                  onLoad={(event) => {
                    setNatSize({
                      width: event.currentTarget.naturalWidth,
                      height: event.currentTarget.naturalHeight,
                    });
                  }}
                />
              </div>
            </div>

            <div className="lb-split-pane">
              <span className="lb-pane-badge mono">B · {compareItem.title}</span>
              <div
                className={`lb-img-frame${checkerboard ? " checker" : ""}${canPan ? " pannable" : ""}${dragging ? " panning" : ""}`}
                style={{ transform: `translate3d(${pan.x}px, ${pan.y}px, 0)` }}
                onPointerDown={handlePointerDown}
                onPointerMove={handlePointerMove}
                onPointerUp={handlePointerUp}
                onPointerCancel={handlePointerUp}
                onDoubleClick={handleDoubleClick}
              >
                <img
                  src={secondary.displaySrc}
                  alt={compareItem.title}
                  className={`lb-img${dragging ? " dragging" : ""}`}
                  style={compareImgStyle}
                  onLoad={(event) => {
                    setCompareNatSize({
                      width: event.currentTarget.naturalWidth,
                      height: event.currentTarget.naturalHeight,
                    });
                  }}
                />
              </div>
            </div>
          </div>
        )}

        {current && compareItem && effectiveCompareMode === "curtain" && (
          <div
            ref={curtainRef}
            className={`lb-curtain-frame${checkerboard ? " checker" : ""}${canPan ? " pannable" : ""}${dragging ? " panning" : ""}`}
            style={{ transform: `translate3d(${pan.x}px, ${pan.y}px, 0)` }}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onPointerCancel={handlePointerUp}
            onDoubleClick={handleDoubleClick}
          >
            <img
              src={main.displaySrc}
              alt={current.title}
              className={`lb-img lb-curtain-base${dragging ? " dragging" : ""}`}
              style={imgStyle}
              onLoad={(event) => {
                setNatSize({
                  width: event.currentTarget.naturalWidth,
                  height: event.currentTarget.naturalHeight,
                });
              }}
            />
            <img
              src={secondary.displaySrc}
              alt={compareItem.title}
              className={`lb-img lb-curtain-overlay${dragging ? " dragging" : ""}`}
              style={{
                ...compareImgStyle,
                clipPath: `inset(0 ${Math.max(0, Math.min(100, 100 - splitPct))}% 0 0)`,
              }}
              onLoad={(event) => {
                setCompareNatSize({
                  width: event.currentTarget.naturalWidth,
                  height: event.currentTarget.naturalHeight,
                });
              }}
            />
            <span className="lb-pane-badge lb-curtain-tag-b mono">B · {compareItem.title}</span>
            <span className="lb-pane-badge lb-curtain-tag-a mono">A · {current.title}</span>
            <div
              className="lb-curtain-handle"
              style={{ left: `${splitPct}%` }}
              role="slider"
              tabIndex={0}
              aria-label="卷帘对比分割位置"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(splitPct)}
              onPointerDown={handleSliderPointerDown}
              onPointerMove={handleSliderPointerMove}
              onPointerUp={handleSliderPointerUp}
              onPointerCancel={handleSliderPointerUp}
              onKeyDown={(event) => {
                if (event.key === "ArrowLeft") {
                  event.preventDefault();
                  event.stopPropagation();
                  setSplitPct((v) => Math.max(0, v - 5));
                } else if (event.key === "ArrowRight") {
                  event.preventDefault();
                  event.stopPropagation();
                  setSplitPct((v) => Math.min(100, v + 5));
                }
              }}
            >
              <span className="lb-curtain-knob" aria-hidden="true" />
            </div>
          </div>
        )}

        {effectiveCompareMode === "single" && items.length > 1 && (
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
            const isA = idx === index;
            const isB = effectiveCompareMode !== "single" && idx === safeCompareIndex;
            return (
              <button
                key={`${item.src}:${idx}`}
                type="button"
                role="listitem"
                className={`lb-thumb${isA ? " is-a" : ""}${isB ? " is-b" : ""}`}
                title={item.title}
                aria-label={isA ? `A 图 ${item.title}` : isB ? `B 图 ${item.title}` : item.title}
                onClick={() => handleFilmstripClick(idx)}
              >
                <img src={item.thumbSrc ?? withImagePreviewWidth(item.src, 160)} decoding="async" alt={item.title} loading="lazy" />
                {(isA || isB) && (
                  <span className={`lb-thumb-tag${isB ? " is-b" : ""}`}>{isA ? "A" : "B"}</span>
                )}
              </button>
            );
          })}
        </div>
      )}

      <footer className="lb-foot">
        {(main.upgrading || secondary.upgrading) && <small>原图加载中…</small>}
        <span className="lb-meta mono tnum">
          {natSize.width > 0 ? `${natSize.width} × ${natSize.height}` : ""}
          {compareItem && compareNatSize.width > 0 ? `  |  B ${compareNatSize.width} × ${compareNatSize.height}` : ""}
        </span>

        <div className="lb-zoom">
          <button
            type="button"
            className="lb-btn"
            aria-label="缩小"
            onClick={() => stepZoom(effectiveZoom > 2 ? -0.5 : -0.25)}
          >
            −
          </button>
          <span className="lb-zoom-pct tnum">{Math.round(effectiveZoom * 100)}%</span>
          <button
            type="button"
            className="lb-btn"
            aria-label="放大"
            onClick={() => stepZoom(effectiveZoom >= 2 ? 0.5 : 0.25)}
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
