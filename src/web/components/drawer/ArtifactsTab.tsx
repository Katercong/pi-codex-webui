"use client";

import { useEffect, useMemo, useRef, useState } from "react";

import type { ArtifactItem, ArtifactVerdict } from "@shared/index";

import { useApp } from "../../state/AppProvider";
import { IconChevronDown, IconClose, IconFolder, IconMaximize, IconPin, IconRefresh } from "../ui/Icons";
import { ArtifactDirPicker } from "./ArtifactDirPicker";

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

function formatDirLabel(dir: string): string {
  return !dir || dir === "." ? "工作区根目录" : dir;
}

/**
 * 右侧抽屉「产物」快速页签：未登记产出自动发现提示条、图形化目录导入、批次切换与缩略图速览。
 */
export function ArtifactsTab() {
  const {
    activeSession,
    artifacts,
    artifactBatches,
    discoveredArtifactDirs,
    artifactDiscoverSummary,
    artifactDiscovering,
    artifactDiscoverDismissed,
    dismissArtifactDiscover,
    discoverArtifacts,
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
  const [brokenImages, setBrokenImages] = useState<Set<string>>(() => new Set());
  const switcherRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setImportOpen(false);
  }, [activeSession?.cwd]);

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

  const pendingDiscoverCount =
    artifactDiscoverSummary.totalUnregistered + artifactDiscoverSummary.totalUpdated;
  const showDiscoverBanner =
    Boolean(activeSession?.cwd) &&
    !artifactDiscoverDismissed &&
    discoveredArtifactDirs.length > 0 &&
    pendingDiscoverCount > 0 &&
    !importOpen;
  const topDiscovered = discoveredArtifactDirs[0] ?? null;

  const handleImport = async (dir: string, batchTitle?: string) => {
    const res = await importArtifactsDir(dir, {
      batchTitle: batchTitle?.trim() || undefined,
      expectedCwd: activeSession?.cwd,
    });
    return Boolean(res);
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
          onClick={() => {
            setImportOpen((v) => {
              const next = !v;
              if (next && activeSession?.cwd) {
                void discoverArtifacts(activeSession.cwd);
              }
              return next;
            });
          }}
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
          onClick={() => {
            void refreshArtifacts(selectedArtifactBatchId);
            if (activeSession?.cwd) void discoverArtifacts(activeSession.cwd);
          }}
        >
          <IconRefresh />
        </button>
      </div>

      {showDiscoverBanner && topDiscovered && (
        <div className="artifacts-discover-banner" role="region" aria-label="发现新产物">
          <div className="artifacts-discover-banner-text">
            <span className="artifacts-discover-banner-main">
              发现 <span className="mono">{formatDirLabel(topDiscovered.dir)}</span>
              {discoveredArtifactDirs.length > 1
                ? ` 等 ${discoveredArtifactDirs.length} 个目录`
                : ""}
              共 <strong className="tnum">{pendingDiscoverCount}</strong> 张待导入图片
            </span>
          </div>
          <div className="artifacts-discover-banner-actions">
            <button
              type="button"
              className="primary-btn artifacts-banner-btn"
              disabled={artifactsBusy}
              onClick={() => void handleImport(topDiscovered.dir)}
            >
              {discoveredArtifactDirs.length === 1 ? "一键导入" : "导入最新"}
            </button>
            {discoveredArtifactDirs.length > 1 && (
              <button
                type="button"
                className="text-btn bordered artifacts-banner-btn"
                onClick={() => setImportOpen(true)}
              >
                选目录
              </button>
            )}
            <button
              type="button"
              className="icon-btn artifacts-banner-close"
              aria-label="暂不提示"
              title="暂不提示"
              onClick={dismissArtifactDiscover}
            >
              <IconClose />
            </button>
          </div>
        </div>
      )}

      {importOpen && activeSession?.cwd && (
        <ArtifactDirPicker
          cwd={activeSession.cwd}
          discoveredDirs={discoveredArtifactDirs}
          discovering={artifactDiscovering}
          busy={artifactsBusy}
          onRefreshDiscover={() => void discoverArtifacts(activeSession.cwd)}
          onImport={handleImport}
          onClose={() => setImportOpen(false)}
        />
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
            <p className="artifacts-empty-sub">后台出图完成后会自动登记，也可点选上方目录一键导入。</p>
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
                        decoding="async"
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
