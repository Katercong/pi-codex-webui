"use client";

import { memo, useEffect, useRef, useCallback, useMemo, useState } from "react";

import type { GeneratedImageAsset } from "@shared/index";

import { imageSources } from "./imagePaths";
import { useChatActions, type LightboxImage } from "../../state/AppProvider";
import { IconDownload, IconExternal, IconZoom } from "../ui/Icons";

export interface AgentImageCardProps {
  asset: GeneratedImageAsset;
  allAssets?: GeneratedImageAsset[];
  index?: number;
  /** 为 true 时若图片加载失败则静默隐藏（用于路径自动预览探测卡，杜绝破图）。 */
  optional?: boolean;
}

export function resolveImageSrc(data: string, mimeType: string): string {
  if (data.startsWith("data:") || data.startsWith("http://") || data.startsWith("https://") || data.startsWith("/")) {
    return data;
  }
  return `data:${mimeType};base64,${data}`;
}

function resolveDownloadName(asset: GeneratedImageAsset): string {
  if (asset.path) {
    const parts = asset.path.split("/");
    const tail = parts[parts.length - 1];
    if (tail) return tail;
  }
  const ext = asset.mimeType.includes("svg")
    ? "svg"
    : asset.mimeType.includes("jpeg")
      ? "jpg"
      : asset.mimeType.includes("webp")
        ? "webp"
        : "png";
  return `${asset.id}.${ext}`;
}

export const AgentImageCard = memo(function AgentImageCard({
  asset,
  allAssets,
  index = 0,
  optional = false,
}: AgentImageCardProps) {
  const { openSessionLightbox, markImageFailed, setDrawerTab, setDrawerOpen, selectFile } = useChatActions();
  const [failed, setFailed] = useState(false);
  const [loadedDims, setLoadedDims] = useState<{ w: number; h: number } | null>(null);

  const { src: originalSrc, previewSrc } = useMemo(() => imageSources(resolveImageSrc(asset.data, asset.mimeType)), [asset.data, asset.mimeType]);
  const downloadName = useMemo(() => resolveDownloadName(asset), [asset]);

  const lightboxItems = useMemo<LightboxImage[]>(() => {
    const list = allAssets && allAssets.length > 0 ? allAssets : [asset];
    return list.map((item) => ({
      ...imageSources(resolveImageSrc(item.data, item.mimeType)),
      title: item.alt ?? item.path ?? "生成图片",
      path: item.path,
    }));
  }, [allAssets, asset]);

  const handleZoom = useCallback(() => {
    openSessionLightbox(originalSrc, lightboxItems, index);
  }, [openSessionLightbox, originalSrc, lightboxItems, index]);

  const handleLocate = useCallback(() => {
    if (!asset.path) return;
    setDrawerTab("files");
    setDrawerOpen(true);
    void selectFile(asset.path);
  }, [asset.path, setDrawerTab, setDrawerOpen, selectFile]);

  const [loaded, setLoaded] = useState(!optional);
  const imgRef = useRef<HTMLImageElement>(null);
  useEffect(() => {
    const img = imgRef.current;
    setLoaded(!optional || Boolean(img?.complete && img.naturalWidth > 0));
    setFailed(false);
    setLoadedDims(null);
  }, [previewSrc, optional]);

  if (optional && !loaded && !failed) {
    return (
      <img
        ref={imgRef}
        className="agent-img-probe"
        src={previewSrc}
        decoding="async"
        alt=""
        aria-hidden="true"
        onLoad={() => setLoaded(true)}
        onError={() => {
          setFailed(true);
          markImageFailed(originalSrc);
        }}
      />
    );
  }

  if (failed && optional) {
    return null;
  }

  const width = asset.width ?? loadedDims?.w ?? null;
  const height = asset.height ?? loadedDims?.h ?? null;
  const dims = width !== null && height !== null ? `${width} × ${height}` : null;

  return (
    <figure className={`agent-img-card${failed ? " is-failed" : ""}`}>
      {failed ? (
        <div className="agent-img-fallback">图片无法加载</div>
      ) : (
        <button
          type="button"
          className="agent-img-stage"
          onClick={handleZoom}
          title="点击放大查看"
          aria-label={`放大查看 ${asset.alt ?? downloadName}`}
        >
          <img
            src={previewSrc}
            decoding="async"
            alt={asset.alt ?? downloadName}
            loading="lazy"
            onLoad={(event) => {
              const w = event.currentTarget.naturalWidth;
              const h = event.currentTarget.naturalHeight;
              if (previewSrc === originalSrc && w > 0 && h > 0) setLoadedDims({ w, h });
            }}
            onError={() => {
              setFailed(true);
              if (optional) markImageFailed(originalSrc);
            }}
          />
        </button>
      )}

      <figcaption className="agent-img-foot">
        <div className="agent-img-meta">
          <span className="agent-img-title">{asset.alt ?? downloadName}</span>
          <span className="agent-img-sub">
            {asset.path && <span className="mono">{asset.path}</span>}
            {asset.path && dims && <span aria-hidden="true">·</span>}
            {dims && <span className="tnum">{dims}</span>}
          </span>
        </div>

        <div className="agent-img-actions">
          {!failed && (
            <button type="button" className="text-btn" onClick={handleZoom}>
              <IconZoom />
              <span>放大查看</span>
            </button>
          )}
          {asset.path && !asset.path.includes("/uploads/") && (
            <button type="button" className="text-btn" onClick={handleLocate}>
              <IconExternal />
              <span>右侧定位</span>
            </button>
          )}
          <a className="text-btn" href={originalSrc} download={downloadName}>
            <IconDownload />
            <span>下载</span>
          </a>
        </div>
      </figcaption>
    </figure>
  );
});
