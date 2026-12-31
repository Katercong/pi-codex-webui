"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { ArtifactDiscoveredDir, FsTreeNode } from "@shared/index";

import { useApp } from "../../state/AppProvider";
import { IconChevronRight, IconFolder, IconRefresh } from "../ui/Icons";
import { isImageFilePath } from "./DiffViewer";

export interface ArtifactDirPickerProps {
  cwd: string;
  discoveredDirs: ArtifactDiscoveredDir[];
  discovering: boolean;
  busy: boolean;
  compact?: boolean;
  onRefreshDiscover: () => void;
  onImport: (dir: string, batchTitle?: string) => Promise<boolean>;
  onClose: () => void;
}

function formatDirLabel(dir: string): string {
  return !dir || dir === "." ? "工作区根目录" : dir;
}

function defaultBatchTitle(dir: string): string {
  if (!dir || dir === ".") return "";
  const parts = dir.split("/").filter(Boolean);
  return parts[parts.length - 1] ?? "";
}

/**
 * 图形化工作区图片目录浏览器：推荐未登记产出目录一键导入 + 面包屑与子目录点选浏览。
 */
export function ArtifactDirPicker({
  cwd,
  discoveredDirs,
  discovering,
  busy,
  compact = false,
  onRefreshDiscover,
  onImport,
  onClose,
}: ArtifactDirPickerProps) {
  const { transport } = useApp();
  const [browseRel, setBrowseRel] = useState("");
  const [dirInput, setDirInput] = useState(() => discoveredDirs[0]?.dir ?? ".");
  const [titleInput, setTitleInput] = useState("");
  const [entries, setEntries] = useState<FsTreeNode[]>([]);
  const [treeLoading, setTreeLoading] = useState(false);
  const [treeError, setTreeError] = useState<string | null>(null);
  const reqSeqRef = useRef(0);

  const loadFolder = useCallback(
    async (rel: string) => {
      if (!transport || !cwd) return;
      const seq = ++reqSeqRef.current;
      setTreeLoading(true);
      setTreeError(null);
      try {
        const res = await transport.listFsTree(cwd, rel, 0);
        if (seq !== reqSeqRef.current) return;
        setEntries(res.entries);
      } catch {
        if (seq !== reqSeqRef.current) return;
        setEntries([]);
        setTreeError("无法读取当前目录");
      } finally {
        if (seq === reqSeqRef.current) {
          setTreeLoading(false);
        }
      }
    },
    [transport, cwd],
  );

  useEffect(() => {
    setBrowseRel("");
    setDirInput(discoveredDirs[0]?.dir ?? ".");
    setTitleInput("");
    void loadFolder("");
    // 仅在切换工作区时重置目录树
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cwd]);

  const discoveredByDir = useMemo(() => {
    const map = new Map<string, ArtifactDiscoveredDir>();
    for (const item of discoveredDirs) {
      map.set(item.dir, item);
    }
    return map;
  }, [discoveredDirs]);

  const subDirs = useMemo(() => entries.filter((e) => e.isDirectory), [entries]);
  const directImageCount = useMemo(
    () => entries.filter((e) => !e.isDirectory && isImageFilePath(e.rel)).length,
    [entries],
  );

  const breadcrumbs = useMemo(() => {
    const segments = browseRel ? browseRel.split("/").filter(Boolean) : [];
    const items: Array<{ label: string; rel: string }> = [{ label: "工作区", rel: "" }];
    segments.forEach((seg, idx) => {
      items.push({ label: seg, rel: segments.slice(0, idx + 1).join("/") });
    });
    return items;
  }, [browseRel]);

  const countSubtreePending = useCallback(
    (rel: string) => {
      let pending = 0;
      const prefix = rel ? `${rel}/` : "";
      for (const item of discoveredDirs) {
        if (item.dir === rel || (prefix && item.dir.startsWith(prefix))) {
          pending += item.unregisteredCount + item.updatedCount;
        }
      }
      return pending;
    },
    [discoveredDirs],
  );

  const enterDir = (rel: string) => {
    setBrowseRel(rel);
    setDirInput(rel || ".");
    void loadFolder(rel);
  };

  const handleQuickImport = async (dir: string) => {
    const ok = await onImport(dir, titleInput.trim() || defaultBatchTitle(dir) || undefined);
    if (ok) onClose();
  };

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    const target = dirInput.trim() || browseRel || ".";
    const ok = await onImport(target, titleInput.trim() || undefined);
    if (ok) onClose();
  };

  const currentRelKey = browseRel || ".";
  const currentDiscovered = discoveredByDir.get(currentRelKey);

  return (
    <form
      className={`artifacts-import-form artifacts-dir-picker${compact ? " is-compact" : ""}`}
      onSubmit={(e) => void handleSubmit(e)}
    >
      {/* 推荐发现目录 */}
      <div className="artifacts-picker-section">
        <div className="artifacts-picker-head">
          <span className="artifacts-picker-title">待导入图片目录</span>
          <button
            type="button"
            className="icon-btn artifacts-picker-refresh"
            title="重新扫描工作区图片"
            aria-label="重新扫描工作区图片"
            disabled={discovering || busy}
            onClick={onRefreshDiscover}
          >
            <IconRefresh />
          </button>
        </div>
        {discovering && discoveredDirs.length === 0 ? (
          <div className="artifacts-picker-hint">正在扫描工作区图片目录…</div>
        ) : discoveredDirs.length === 0 ? (
          <div className="artifacts-picker-hint">当前工作区暂无未登记图片，可在下方浏览目录。</div>
        ) : (
          <div className="artifacts-discover-list">
            {discoveredDirs.slice(0, compact ? 4 : 6).map((item) => {
              const pending = item.unregisteredCount + item.updatedCount;
              const isSelected = dirInput.trim() === item.dir;
              return (
                <div
                  key={item.dir}
                  className={`artifacts-discover-row${isSelected ? " is-selected" : ""}`}
                >
                  <button
                    type="button"
                    className="artifacts-discover-pick"
                    title={formatDirLabel(item.dir)}
                    onClick={() => {
                      const nextRel = item.dir === "." ? "" : item.dir;
                      setBrowseRel(nextRel);
                      setDirInput(item.dir);
                      void loadFolder(nextRel);
                    }}
                  >
                    <IconFolder />
                    <span className="artifacts-discover-path mono">{formatDirLabel(item.dir)}</span>
                    <span className="artifacts-discover-badge tnum">+{pending}</span>
                  </button>
                  <button
                    type="button"
                    className="artifacts-discover-go"
                    disabled={busy}
                    onClick={() => void handleQuickImport(item.dir)}
                  >
                    导入
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* 图形化目录浏览器 */}
      <div className="artifacts-picker-section">
        <div className="artifacts-picker-crumbs" role="navigation" aria-label="目录位置">
          {breadcrumbs.map((crumb, idx) => (
            <span key={crumb.rel || "root"} className="artifacts-crumb-item">
              {idx > 0 && <IconChevronRight className="artifacts-crumb-sep" />}
              <button
                type="button"
                className={`artifacts-crumb-btn${idx === breadcrumbs.length - 1 ? " is-current" : ""}`}
                onClick={() => enterDir(crumb.rel)}
              >
                {crumb.label}
              </button>
            </span>
          ))}
          <span className="artifacts-crumb-stat tnum">
            {currentDiscovered
              ? `${currentDiscovered.totalImages} 图 · 待导入 ${currentDiscovered.unregisteredCount + currentDiscovered.updatedCount}`
              : directImageCount > 0
                ? `${directImageCount} 张图片`
                : "无直接图片"}
          </span>
        </div>

        <div className="artifacts-folder-list scroll-thin" role="list" aria-label="子目录列表">
          {treeLoading ? (
            <div className="artifacts-picker-hint">正在读取目录…</div>
          ) : treeError ? (
            <div className="artifacts-picker-hint">{treeError}</div>
          ) : subDirs.length === 0 ? (
            <div className="artifacts-picker-hint">当前目录无子文件夹，可直接导入当前目录。</div>
          ) : (
            subDirs.map((node) => {
              const pending = countSubtreePending(node.rel);
              return (
                <button
                  key={node.rel}
                  type="button"
                  role="listitem"
                  className="artifacts-folder-row"
                  onClick={() => enterDir(node.rel)}
                >
                  <IconFolder />
                  <span className="artifacts-folder-name">{node.name}</span>
                  {pending > 0 && <span className="artifacts-discover-badge tnum">+{pending}</span>}
                  <IconChevronRight className="artifacts-folder-arrow" />
                </button>
              );
            })
          )}
        </div>
      </div>

      {/* 目标目录与批次名称 */}
      <input
        type="text"
        className="artifacts-input mono"
        placeholder="工作区内图片目录（如 out/ch01）"
        value={dirInput}
        onChange={(e) => setDirInput(e.target.value)}
      />
      <input
        type="text"
        className="artifacts-input"
        placeholder="批次名称（可选）"
        value={titleInput}
        onChange={(e) => setTitleInput(e.target.value)}
      />
      <div className="artifacts-import-actions">
        <button type="button" className="text-btn bordered" onClick={onClose}>
          取消
        </button>
        <button type="submit" className="primary-btn" disabled={busy || !dirInput.trim()}>
          {busy ? "导入中…" : "扫描导入"}
        </button>
      </div>
    </form>
  );
}

export default ArtifactDirPicker;
