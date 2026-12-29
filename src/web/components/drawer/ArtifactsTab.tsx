"use client";

import { useEffect, useMemo, useRef, useState } from "react";

import type { ArtifactItem, ArtifactVerdict } from "@shared/index";

import { useApp } from "../../state/AppProvider";
import { IconChevronDown, IconFolder, IconMaximize, IconPin, IconRefresh } from "../ui/Icons";

const VERDICT_LABEL: Record<ArtifactVerdict, string> = {
  pending: "待评",
  pass: "通过",
  revise: "返工",
  reject: "驳回",
};

function verdictTone(verdict: ArtifactVerdict): string {
  if (verdict === "pass") return "is-ok";
  if (verdict === "revise") return "is-warn";
  if (verdict === "reject") return "is-err";
  return "is-muted";
}

function groupLatestItems(items: ArtifactItem[]): ArtifactItem[] {
  const byGroup = new Map<string, ArtifactItem>();
  for (const item of items) {
    const existing = byGroup.get(item.groupKey);
    if (!existing || item.version > existing.version) {
      byGroup.set(item.groupKey, item);
    }
  }
  return Array.from(byGroup.values()).sort((a, b) => a.groupKey.localeCompare(b.groupKey));
}

/**
 * 右侧抽屉「产物」快速页签：批次切换、目录批量导入、状态汇总与 480px 缩略图速览。
 */
export function ArtifactsTab() {
  const {
    activeSession,
    artifacts,
    artifactBatches,
    selectedArtifactBatchId,
    artifactsLoading,
    artifactsBusy,
    transport,
    refreshArtifacts,
    selectArtifactBatch,
    importArtifactsDir,
    openArtifactStudio,
  } = useApp();

  const [switcherOpen, setSwitcherOpen] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [importDir, setImportDir] = useState("");
  const [importTitle, setImportTitle] = useState("");
  const [brokenImages, setBrokenImages] = useState<Set<string>>(() => new Set());
  const switcherRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!switcherOpen) return;
    const onDown = (event: MouseEvent) => {
      if (switcherRef.current && !switcherRef.current.contains(event.target as Node)) {
        setSwitcherOpen(false);
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        setSwitcherOpen(false);
      }
    };
    window.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [switcherOpen]);

  const activeBatch = useMemo(
    () => artifactBatches.find((b) => b.batchId === selectedArtifactBatchId) ?? artifactBatches[0] ?? null,
    [artifactBatches, selectedArtifactBatchId],
  );

  const visibleItems = useMemo(() => {
    const scoped = activeBatch
      ? artifacts.filter((a) => a.batchId === activeBatch.batchId)
      : artifacts;
    return groupLatestItems(scoped);
  }, [artifacts, activeBatch]);

  const stats = useMemo(() => {
    let pass = 0;
    let revise = 0;
    let reject = 0;
    let pending = 0;
    let pinned = 0;
    for (const item of visibleItems) {
      if (item.pinned) pinned += 1;
      if (item.latestVerdict === "pass") pass += 1;
      else if (item.latestVerdict === "revise") revise += 1;
      else if (item.latestVerdict === "reject") reject += 1;
      else pending += 1;
    }
    return { total: visibleItems.length, pass, revise, reject, pending, pinned };
  }, [visibleItems]);

  const handleImportSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    const res = await importArtifactsDir(importDir, {
      batchTitle: importTitle.trim() || undefined,
      expectedCwd: activeSession?.cwd,
    });
    if (res) {
      setImportDir("");
      setImportTitle("");
      setImportOpen(false);
    }
  };

  return (
    <div className="artifacts-tab">
      <div className="artifacts-tab-toolbar">
        <button
          type="button"
          className="primary-btn artifacts-studio-btn"
          onClick={() => openArtifactStudio(visibleItems[0]?.id ?? null, activeBatch?.batchId ?? null)}
        >
          <IconMaximize />
          <span>宽屏评审</span>
        </button>

        <button
          type="button"
          className={`text-btn bordered artifacts-tool-btn${importOpen ? " is-active" : ""}`}
          onClick={() => setImportOpen((v) => !v)}
          disabled={!activeSession?.cwd}
        >
          <IconFolder />
          <span>导入目录</span>
        </button>

        <button
          type="button"
          className="icon-btn"
          aria-label="刷新产物"
          title="刷新产物"
          disabled={artifactsLoading}
          onClick={() => void refreshArtifacts(selectedArtifactBatchId)}
        >
          <IconRefresh />
        </button>
      </div>

      {importOpen && (
        <form className="artifacts-import-form" onSubmit={handleImportSubmit}>
          <input
            type="text"
            className="artifacts-input"
            placeholder="工作区内图片目录（如 out/ch01）"
            value={importDir}
            onChange={(e) => setImportDir(e.target.value)}
            autoFocus
          />
          <input
            type="text"
            className="artifacts-input"
            placeholder="批次名称（可选）"
            value={importTitle}
            onChange={(e) => setImportTitle(e.target.value)}
          />
          <div className="artifacts-import-actions">
            <button
              type="button"
              className="text-btn bordered"
              onClick={() => setImportOpen(false)}
            >
              取消
            </button>
            <button
              type="submit"
              className="primary-btn"
              disabled={artifactsBusy || !importDir.trim()}
            >
              {artifactsBusy ? "导入中…" : "扫描导入"}
            </button>
          </div>
        </form>
      )}

      {artifactBatches.length > 0 && (
        <div className="artifacts-batch-bar">
          <div className="panel-switcher" ref={switcherRef}>
            <button
              type="button"
              className="panel-switcher-btn artifacts-batch-btn"
              aria-expanded={switcherOpen}
              onClick={() => setSwitcherOpen((v) => !v)}
            >
              <span className="panel-switcher-title">
                {activeBatch ? activeBatch.title : "全部批次"}
              </span>
              <span className="tnum artifacts-batch-count">{stats.total}</span>
              <IconChevronDown />
            </button>
            {switcherOpen && (
              <div className="panel-switcher-menu" role="menu">
                {artifactBatches.map((batch) => (
                  <button
                    key={batch.batchId}
                    type="button"
                    role="menuitem"
                    className={`panel-switcher-opt${batch.batchId === activeBatch?.batchId ? " is-active" : ""}`}
                    onClick={() => {
                      void selectArtifactBatch(batch.batchId);
                      setSwitcherOpen(false);
                    }}
                  >
                    <span className="panel-switcher-title">{batch.title}</span>
                    <span className="tnum artifacts-batch-meta">{batch.groupCount}</span>
                  </button>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {visibleItems.length > 0 && (
        <div className="artifacts-stats-bar tnum" aria-label="评审统计">
          <span className="artifacts-stat is-ok">通过 {stats.pass}</span>
          <span className="artifacts-stat is-warn">返工 {stats.revise}</span>
          <span className="artifacts-stat is-err">驳回 {stats.reject}</span>
          <span className="artifacts-stat is-muted">待评 {stats.pending}</span>
          {stats.pinned > 0 && <span className="artifacts-stat is-pin">定稿 {stats.pinned}</span>}
        </div>
      )}

      <div className="artifacts-tab-scroll">
        {visibleItems.length === 0 ? (
          <div className="artifacts-empty">
            <p className="artifacts-empty-title">暂无待评审产物</p>
            <p className="artifacts-empty-sub">后台出图完成后会自动登记，也可点击上方「导入目录」。</p>
          </div>
        ) : (
          <div className="artifacts-thumb-grid">
            {visibleItems.map((item) => {
              const thumbUrl = transport.rawArtifactUrl(item.id, 480);
              const isBroken = brokenImages.has(`${item.id}:${item.sha256}`);
              return (
                <button
                  key={item.id}
                  type="button"
                  className={`artifacts-thumb-card ${verdictTone(item.latestVerdict)}`}
                  onClick={() => openArtifactStudio(item.id, item.batchId)}
                >
                  <div className="artifacts-thumb-media">
                    {isBroken ? (
                      <div className="artifact-broken-media">原图已变更</div>
                    ) : (
                      <img
                        src={thumbUrl}
                        alt={item.title}
                        loading="lazy"
                        onError={() =>
                          setBrokenImages((prev) => new Set(prev).add(`${item.id}:${item.sha256}`))
                        }
                      />
                    )}
                    {item.pinned && (
                      <span className="artifacts-pin-dot" title="已定稿">
                        <IconPin />
                      </span>
                    )}
                    <span className={`artifacts-verdict-chip ${verdictTone(item.latestVerdict)}`}>
                      {VERDICT_LABEL[item.latestVerdict]}
                    </span>
                  </div>
                  <div className="artifacts-thumb-foot">
                    <span className="artifacts-thumb-title" title={item.title}>
                      {item.title}
                    </span>
                    <span className="artifacts-thumb-ver tnum">
                      v{item.version}
                      {item.latestVlmScore !== null ? ` · ${Math.round(item.latestVlmScore)}` : ""}
                    </span>
                  </div>
                </button>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}

export default ArtifactsTab;
