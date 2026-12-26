"use client";

import { useCallback, useEffect, useState } from "react";
import type { FsFilePreviewResponse, FsTreeNode } from "@shared/index";

import { useApp, type LightboxImage } from "../../state/AppProvider";
import { IconFolder } from "../ui/Icons";
import { isImageFilePath } from "./DiffViewer";
import { FilePreviewPane } from "./FilePreviewPane";
import { FileTree } from "./FileTree";

/**
 * 文件与图片预览标签页：可收起目录树 + 文件预览区，支持收集已加载图片用于 Lightbox 翻页。
 */
export function FilesPreviewTab() {
  const { activeSession, filePreview, selectFile, transport, openLightbox } = useApp();
  const cwd = activeSession?.cwd ?? "";

  const [treeOpen, setTreeOpen] = useState(true);
  const [knownImages, setKnownImages] = useState<string[]>([]);

  useEffect(() => {
    setKnownImages([]);
  }, [cwd]);

  const handleNodesLoaded = useCallback((nodes: FsTreeNode[]) => {
    const imageRels = nodes.filter((n) => !n.isDirectory && isImageFilePath(n.rel)).map((n) => n.rel);
    if (imageRels.length === 0) return;
    setKnownImages((prev) => {
      const merged = new Set([...prev, ...imageRels]);
      return Array.from(merged);
    });
  }, []);

  const handleSelectFile = useCallback(
    (rel: string) => {
      void selectFile(rel);
    },
    [selectFile],
  );

  const handleOpenLightbox = useCallback(
    (preview: FsFilePreviewResponse) => {
      if (!cwd) return;
      const previewSrc =
        preview.content &&
        (preview.content.startsWith("data:") || preview.content.startsWith("/") || preview.content.startsWith("http"))
          ? preview.content
          : transport.rawFileUrl(cwd, preview.rel);

      const relList = knownImages.includes(preview.rel) ? knownImages : [preview.rel, ...knownImages];
      const items: LightboxImage[] = relList.map((rel) => ({
        src: rel === preview.rel ? previewSrc : transport.rawFileUrl(cwd, rel),
        title: rel,
        path: rel,
      }));
      const index = Math.max(
        0,
        items.findIndex((item) => item.path === preview.rel),
      );
      openLightbox(items, index);
    },
    [cwd, knownImages, transport, openLightbox],
  );

  if (!cwd) {
    return (
      <div className="drawer-empty-state">
        <p className="drawer-empty-title">暂未选择工作区会话</p>
        <p className="drawer-empty-desc">选择左侧会话后可浏览工作区文件与图片。</p>
      </div>
    );
  }

  return (
    <div className="files-tab">
      <div className="files-toolbar">
        <button
          type="button"
          className="text-btn bordered"
          aria-expanded={treeOpen}
          onClick={() => setTreeOpen((prev) => !prev)}
        >
          <IconFolder />
          <span>{treeOpen ? "收起目录树" : "展开目录树"}</span>
        </button>

        {filePreview && (
          <span className="files-current-path mono" title={filePreview.rel}>
            {filePreview.rel}
          </span>
        )}
      </div>

      <div className="files-tree-collapse" data-collapsed={String(!treeOpen)}>
        <div className="files-tree-inner">
          <FileTree
            cwd={cwd}
            selectedRel={filePreview?.rel ?? null}
            onSelectFile={handleSelectFile}
            onNodesLoaded={handleNodesLoaded}
          />
        </div>
      </div>

      <FilePreviewPane cwd={cwd} preview={filePreview} onOpenLightbox={handleOpenLightbox} />
    </div>
  );
}

export default FilesPreviewTab;
