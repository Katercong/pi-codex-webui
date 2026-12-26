"use client";

import { memo, useCallback, useMemo } from "react";

import type { GeneratedImageAsset } from "@shared/index";

import { useApp, type LightboxImage } from "../../state/AppProvider";
import { IconDownload, IconExternal, IconZoom } from "../ui/Icons";

export interface AgentImageCardProps {
  asset: GeneratedImageAsset;
  allAssets?: GeneratedImageAsset[];
  index?: number;
}

function resolveImageSrc(data: string, mimeType: string): string {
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
}: AgentImageCardProps) {
  const { openLightbox, setDrawerTab, setDrawerOpen, selectFile } = useApp();

  const src = useMemo(() => resolveImageSrc(asset.data, asset.mimeType), [asset.data, asset.mimeType]);
  const downloadName = useMemo(() => resolveDownloadName(asset), [asset]);

  const lightboxItems = useMemo<LightboxImage[]>(() => {
    const list = allAssets && allAssets.length > 0 ? allAssets : [asset];
    return list.map((item) => ({
      src: resolveImageSrc(item.data, item.mimeType),
      title: item.alt ?? item.path ?? "生成图片",
      path: item.path,
    }));
  }, [allAssets, asset]);

  const handleZoom = useCallback(() => {
    openLightbox(lightboxItems, index);
  }, [openLightbox, lightboxItems, index]);

  const handleLocate = useCallback(() => {
    if (!asset.path) return;
    setDrawerTab("files");
    setDrawerOpen(true);
    void selectFile(asset.path);
  }, [asset.path, setDrawerTab, setDrawerOpen, selectFile]);

  const dims =
    asset.width !== null && asset.height !== null ? `${asset.width} × ${asset.height}` : null;

  return (
    <figure className="agent-img-card">
      <button
        type="button"
        className="agent-img-stage"
        onClick={handleZoom}
        title="点击放大查看"
        aria-label={`放大查看 ${asset.alt ?? downloadName}`}
      >
        <img src={src} alt={asset.alt ?? downloadName} loading="lazy" />
      </button>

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
          <button type="button" className="text-btn" onClick={handleZoom}>
            <IconZoom />
            <span>放大查看</span>
          </button>
          {asset.path && (
            <button type="button" className="text-btn" onClick={handleLocate}>
              <IconExternal />
              <span>右侧定位</span>
            </button>
          )}
          <a className="text-btn" href={src} download={downloadName}>
            <IconDownload />
            <span>下载</span>
          </a>
        </div>
      </figcaption>
    </figure>
  );
});
