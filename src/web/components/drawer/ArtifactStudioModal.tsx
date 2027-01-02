"use client";

import { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";

import {
  formatArtifactReusePrompt,
  formatArtifactReworkPrompt,
  type ArtifactItem,
  type ArtifactVerdict,
} from "@shared/index";

import { useApp } from "../../state/AppProvider";
import {
  IconBarChart,
  IconCheck,
  IconClose,
  IconColumns,
  IconCopy,
  IconFolder,
  IconGrid,
  IconMaximize,
  IconPin,
  IconRefresh,
  IconTrash,
} from "../ui/Icons";
import { ArtifactDirPicker } from "./ArtifactDirPicker";

type VerdictFilter = "all" | ArtifactVerdict | "pinned";
type ViewMode = "grid" | "compare";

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

function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatDim(item: ArtifactItem): string {
  if (item.width && item.height) return `${item.width} × ${item.height}`;
  return "未知尺寸";
}

function formatTime(iso: string): string {
  try {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    return `${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ${String(
      d.getHours(),
    ).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  } catch {
    return iso;
  }
}

function formatDirLabel(dir: string): string {
  return !dir || dir === "." ? "工作区根目录" : dir;
}

/**
 * 宽屏多模态产物评审台：左批次筛选 / 中分镜网格与并排对比 / 右谱系质检与返工底栏。
 */
export function ArtifactStudioModal() {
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
    activeArtifactId,
    activeArtifactDetail,
    artifactStudioOpen,
    artifactsLoading,
    artifactsBusy,
    lightbox,
    transport,
    refreshArtifacts,
    selectArtifactBatch,
    selectArtifact,
    reviewArtifact,
    pinArtifact,
    deleteArtifact,
    importArtifactsDir,
    dispatchArtifactRework,
    closeArtifactStudio,
    openAnalyticsModal,
    openLightbox,
    prefillComposer,
    pushToast,
  } = useApp();

  const [portalTarget, setPortalTarget] = useState<HTMLElement | null>(() =>
    typeof document !== "undefined" ? document.getElementById("app") ?? document.body : null,
  );
  const [viewMode, setViewMode] = useState<ViewMode>("grid");
  const [filter, setFilter] = useState<VerdictFilter>("all");
  const [query, setQuery] = useState("");
  const [importOpen, setImportOpen] = useState(false);

  const [compareIds, setCompareIds] = useState<[string | null, string | null]>([null, null]);
  const [selectedReworkIds, setSelectedReworkIds] = useState<Set<string>>(new Set());
  const [confirmReworkSnapshot, setConfirmReworkSnapshot] = useState<{
    cwd: string;
    sessionId: string;
    batchId?: string;
    batchTitle?: string;
    artifactIds: string[];
  } | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);
  const [brokenImages, setBrokenImages] = useState<Set<string>>(() => new Set());
  const [noteDraft, setNoteDraft] = useState("");
  const [verdictDraft, setVerdictDraft] = useState<ArtifactVerdict>("revise");

  useEffect(() => {
    if (typeof document === "undefined") return;
    const appRoot = document.getElementById("app");
    if (appRoot && appRoot !== portalTarget) setPortalTarget(appRoot);
  }, [artifactStudioOpen, portalTarget]);

  const activeBatch = useMemo(
    () => artifactBatches.find((b) => b.batchId === selectedArtifactBatchId) ?? artifactBatches[0] ?? null,
    [artifactBatches, selectedArtifactBatchId],
  );

  const batchItems = useMemo(
    () =>
      activeBatch
        ? artifacts.filter((a) => a.batchId === activeBatch.batchId)
        : artifacts,
    [artifacts, activeBatch],
  );

  const groupedLatest = useMemo(() => {
    const groups = new Map<string, ArtifactItem[]>();
    for (const item of batchItems) {
      const list = groups.get(item.groupKey) ?? [];
      list.push(item);
      groups.set(item.groupKey, list);
    }
    const q = query.trim().toLowerCase();
    const out: Array<{ groupKey: string; versions: ArtifactItem[]; latest: ArtifactItem }> = [];
    for (const [groupKey, list] of groups.entries()) {
      list.sort((a, b) => b.version - a.version);
      const latest = list[0]!;
      if (filter === "pinned" && !list.some((x) => x.pinned)) continue;
      if (filter !== "all" && filter !== "pinned" && latest.latestVerdict !== filter) continue;
      if (
        q &&
        !latest.title.toLowerCase().includes(q) &&
        !groupKey.toLowerCase().includes(q) &&
        !(latest.params?.prompt ?? "").toLowerCase().includes(q)
      ) {
        continue;
      }
      out.push({ groupKey, versions: list, latest });
    }
    out.sort((a, b) => a.groupKey.localeCompare(b.groupKey));
    return out;
  }, [batchItems, filter, query]);

  // 初次打开或切换批次时，仅在无显式选中/请求中目标时自动选中第一张产物
  useEffect(() => {
    if (!artifactStudioOpen) return;
    if (activeArtifactId && batchItems.some((a) => a.id === activeArtifactId)) return;
    if (activeArtifactDetail && batchItems.some((a) => a.id === activeArtifactDetail.id)) return;
    const first = groupedLatest[0]?.latest ?? batchItems[0] ?? null;
    if (first && !activeArtifactId) {
      void selectArtifact(first.id);
    }
  }, [artifactStudioOpen, activeArtifactId, activeArtifactDetail, batchItems, groupedLatest, selectArtifact]);

  // 关闭评审台或切换批次/会话/勾选时清理临时确认状态
  useEffect(() => {
    if (!artifactStudioOpen) {
      setConfirmReworkSnapshot(null);
      setConfirmDeleteId(null);
    }
  }, [artifactStudioOpen]);

  useEffect(() => {
    setConfirmReworkSnapshot(null);
  }, [activeBatch?.batchId, activeSession?.id, activeSession?.cwd, selectedReworkIds]);

  // 评审台内部 Escape 分层关闭（确认态优先于关闭评审台）
  useEffect(() => {
    if (!artifactStudioOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || lightbox.open) return;
      if (document.querySelector(".modal-backdrop.open")) return;
      if (confirmDeleteId) {
        event.preventDefault();
        event.stopPropagation();
        setConfirmDeleteId(null);
        return;
      }
      if (confirmReworkSnapshot) {
        event.preventDefault();
        event.stopPropagation();
        setConfirmReworkSnapshot(null);
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [artifactStudioOpen, lightbox.open, confirmDeleteId, confirmReworkSnapshot]);

  // 同步当前选中项的评审草稿
  useEffect(() => {
    if (!activeArtifactDetail) {
      setNoteDraft("");
      setVerdictDraft("pending");
      return;
    }
    setNoteDraft(activeArtifactDetail.latestNote ?? "");
    setVerdictDraft(activeArtifactDetail.latestHumanVerdict ?? activeArtifactDetail.latestVerdict);
    setConfirmDeleteId(null);
  }, [activeArtifactDetail?.id, activeArtifactDetail?.revision]);

  // 默认勾选所有待返工项
  const reworkCandidates = useMemo(() => {
    const manual = batchItems.filter((a) => selectedReworkIds.has(a.id));
    if (manual.length > 0) return manual;
    return groupedLatest
      .map((g) => g.latest)
      .filter((a) => a.latestVerdict === "revise" || a.latestVerdict === "reject");
  }, [batchItems, groupedLatest, selectedReworkIds]);

  const comparePair = useMemo(() => {
    const byId = new Map(artifacts.map((a) => [a.id, a]));
    const left = (compareIds[0] ? byId.get(compareIds[0]) : null) ?? activeArtifactDetail ?? null;
    let right = compareIds[1] ? byId.get(compareIds[1]) ?? null : null;
    if (!right && left) {
      const sameGroup = batchItems
        .filter((a) => a.groupKey === left.groupKey && a.id !== left.id)
        .sort((a, b) => b.version - a.version);
      right = sameGroup[0] ?? batchItems.find((a) => a.id !== left.id) ?? null;
    }
    return { left, right };
  }, [artifacts, batchItems, compareIds, activeArtifactDetail]);

  if (!artifactStudioOpen || !portalTarget) return null;

  const toggleReworkId = (id: string) => {
    setSelectedReworkIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const assignCompare = (item: ArtifactItem) => {
    setCompareIds((prev) => {
      if (!prev[0] || prev[0] === item.id) return [item.id, prev[1] === item.id ? null : prev[1]];
      if (prev[1] === item.id) return [prev[0], null];
      return [prev[0], item.id];
    });
    setViewMode("compare");
  };

  const handleOpenLightbox = (item: ArtifactItem, pool?: ArtifactItem[]) => {
    const sourcePool = pool && pool.length > 0 ? pool : groupedLatest.map((g) => g.latest);
    const list = sourcePool.map((a) => ({
      src: transport.rawArtifactUrl(a.id),
      previewSrc: transport.rawArtifactUrl(a.id, 720),
      title: `${a.title} v${a.version}`,
      path: a.path,
    }));
    const idx = Math.max(0, sourcePool.findIndex((a) => a.id === item.id));
    openLightbox(list, idx);
  };

  const handleQuickVerdict = async (item: ArtifactItem, verdict: ArtifactVerdict) => {
    await reviewArtifact(
      item.id,
      {
        reviewerKind: "human",
        reviewerName: "人工评审",
        verdict,
        note: item.id === activeArtifactDetail?.id ? noteDraft.trim() : "",
      },
      activeSession?.cwd,
    );
  };

  const handleSaveReview = async () => {
    if (!activeArtifactDetail) return;
    const saved = await reviewArtifact(
      activeArtifactDetail.id,
      {
        reviewerKind: "human",
        reviewerName: "人工评审",
        verdict: verdictDraft,
        note: noteDraft.trim(),
      },
      activeSession?.cwd,
    );
    if (saved) pushToast("评审已保存", "ok");
  };

  const handleCopyPrompt = async (text: string | undefined) => {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
      pushToast("已复制提示词", "ok");
    } catch {
      pushToast("复制失败", "warn");
    }
  };

  const handleCopyParamsJson = async (params: ArtifactItem["params"]) => {
    if (!params) return;
    try {
      await navigator.clipboard.writeText(JSON.stringify(params, null, 2));
      pushToast("已复制生成参数", "ok");
    } catch {
      pushToast("复制失败", "warn");
    }
  };

  const handleReuseParams = (item: ArtifactItem) => {
    prefillComposer(formatArtifactReusePrompt(item));
    closeArtifactStudio();
    pushToast("已将生成参数回填到输入框", "ok");
  };

  const handleImport = async (dir: string, batchTitle?: string) => {
    const res = await importArtifactsDir(dir, {
      batchTitle: batchTitle?.trim() || undefined,
      expectedCwd: activeSession?.cwd,
    });
    return Boolean(res);
  };

  const pendingDiscoverCount =
    artifactDiscoverSummary.totalUnregistered + artifactDiscoverSummary.totalUpdated;
  const showDiscoverBanner =
    Boolean(activeSession?.cwd) &&
    !artifactDiscoverDismissed &&
    discoveredArtifactDirs.length > 0 &&
    pendingDiscoverCount > 0 &&
    !importOpen;
  const topDiscovered = discoveredArtifactDirs[0] ?? null;

  const buildReworkPrompt = () =>
    formatArtifactReworkPrompt(
      activeBatch?.title,
      reworkCandidates.map((item) => ({
        id: item.id,
        groupKey: item.groupKey,
        version: item.version,
        title: item.title,
        path: item.path,
        verdict: item.latestVerdict,
        score: item.latestVlmScore,
        note: item.latestNote ?? item.latestVlmNote,
        params: item.params,
      })),
      null,
      activeBatch?.batchId,
    );

  const handlePrefillRework = () => {
    if (reworkCandidates.length === 0) return;
    prefillComposer(buildReworkPrompt());
    closeArtifactStudio();
    pushToast("已将返工指令回填到输入框", "ok");
  };

  const handleOpenReworkConfirm = () => {
    if (reworkCandidates.length === 0 || !activeSession?.cwd || !activeSession?.id) return;
    setConfirmReworkSnapshot({
      cwd: activeSession.cwd,
      sessionId: activeSession.id,
      batchId: activeBatch?.batchId,
      batchTitle: activeBatch?.title,
      artifactIds: reworkCandidates.map((a) => a.id),
    });
  };

  const handleDispatchRework = async () => {
    if (!confirmReworkSnapshot) return;
    const snap = confirmReworkSnapshot;
    const res = await dispatchArtifactRework(
      {
        cwd: snap.cwd,
        sessionId: snap.sessionId,
        batchId: snap.batchId,
        batchTitle: snap.batchTitle,
        artifactIds: snap.artifactIds,
      },
      snap.cwd,
    );
    if (res) {
      setConfirmReworkSnapshot(null);
      setSelectedReworkIds(new Set());
      closeArtifactStudio();
    }
  };

  const handleConfirmDelete = async (id: string) => {
    const ok = await deleteArtifact(id, activeSession?.cwd);
    if (ok) setConfirmDeleteId(null);
  };

  const compareRows: Array<{ label: string; a: string; b: string; mono?: boolean }> =
    comparePair.left && comparePair.right
      ? [
          {
            label: "裁决",
            a: VERDICT_LABEL[comparePair.left.latestVerdict],
            b: VERDICT_LABEL[comparePair.right.latestVerdict],
          },
          {
            label: "质检评分",
            a: comparePair.left.latestVlmScore !== null ? String(Math.round(comparePair.left.latestVlmScore)) : "无",
            b: comparePair.right.latestVlmScore !== null ? String(Math.round(comparePair.right.latestVlmScore)) : "无",
            mono: true,
          },
          {
            label: "尺寸",
            a: formatDim(comparePair.left),
            b: formatDim(comparePair.right),
            mono: true,
          },
          {
            label: "模型",
            a: comparePair.left.params?.model || "未记录",
            b: comparePair.right.params?.model || "未记录",
            mono: true,
          },
          {
            label: "种子",
            a:
              comparePair.left.params?.seed !== undefined && comparePair.left.params?.seed !== null
                ? String(comparePair.left.params.seed)
                : "未记录",
            b:
              comparePair.right.params?.seed !== undefined && comparePair.right.params?.seed !== null
                ? String(comparePair.right.params.seed)
                : "未记录",
            mono: true,
          },
          {
            label: "LoRA",
            a: comparePair.left.params?.lora?.join(", ") || "无",
            b: comparePair.right.params?.lora?.join(", ") || "无",
            mono: true,
          },
          {
            label: "提示词",
            a: comparePair.left.params?.prompt || "未记录",
            b: comparePair.right.params?.prompt || "未记录",
          },
        ]
      : [];

  return createPortal(
    <div className="artifact-studio-backdrop" role="dialog" aria-modal="true" aria-label="产物评审台">
      <div className="artifact-studio-shell">
        <header className="artifact-studio-head">
          <div className="artifact-studio-head-left">
            <h2 className="artifact-studio-title">产物评审台</h2>
            {activeBatch && (
              <span className="artifact-studio-batch-pill">
                {activeBatch.title}
                <span className="tnum"> · {activeBatch.groupCount} 组 / {activeBatch.totalCount} 张</span>
              </span>
            )}
          </div>

          <div className="artifact-studio-head-right">
            <div className="artifact-mode-switch" role="tablist" aria-label="评审视图模式">
              <button
                type="button"
                role="tab"
                aria-selected={viewMode === "grid"}
                className={`artifact-mode-btn${viewMode === "grid" ? " is-active" : ""}`}
                onClick={() => setViewMode("grid")}
              >
                <IconGrid />
                <span>网格</span>
              </button>
              <button
                type="button"
                role="tab"
                aria-selected={viewMode === "compare"}
                className={`artifact-mode-btn${viewMode === "compare" ? " is-active" : ""}`}
                onClick={() => setViewMode("compare")}
              >
                <IconColumns />
                <span>并排对比</span>
              </button>
            </div>

            <button
              type="button"
              className="text-btn bordered artifact-mode-btn"
              title="打开评测看板"
              onClick={openAnalyticsModal}
            >
              <IconBarChart />
              <span>评测看板</span>
            </button>

            <button
              type="button"
              className="icon-btn"
              title="刷新"
              aria-label="刷新产物"
              disabled={artifactsLoading}
              onClick={() => {
                void refreshArtifacts(selectedArtifactBatchId);
                if (activeSession?.cwd) void discoverArtifacts(activeSession.cwd);
              }}
            >
              <IconRefresh />
            </button>

            <button
              type="button"
              className="icon-btn"
              title="关闭评审台"
              aria-label="关闭评审台"
              onClick={closeArtifactStudio}
            >
              <IconClose />
            </button>
          </div>
        </header>

        <div className="artifact-studio-body">
          {/* 左栏：批次、导入与筛选 */}
          <aside className="artifact-studio-left">
            <div className="artifact-side-actions">
              <button
                type="button"
                className={`text-btn bordered artifact-full-btn${importOpen ? " is-active" : ""}`}
                disabled={!activeSession?.cwd}
                onClick={() =>
                  setImportOpen((v) => {
                    const next = !v;
                    if (next && activeSession?.cwd) {
                      void discoverArtifacts(activeSession.cwd);
                    }
                    return next;
                  })
                }
              >
                <IconFolder />
                <span>导入目录</span>
              </button>
            </div>

            {showDiscoverBanner && topDiscovered && (
              <div className="artifacts-discover-banner is-compact" role="region" aria-label="发现新产物">
                <div className="artifacts-discover-banner-text">
                  <span className="artifacts-discover-banner-main">
                    发现 <span className="mono">{formatDirLabel(topDiscovered.dir)}</span>
                    {discoveredArtifactDirs.length > 1
                      ? ` 等 ${discoveredArtifactDirs.length} 个目录`
                      : ""}
                    共 <strong className="tnum">{pendingDiscoverCount}</strong> 张待导入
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
                compact
                onRefreshDiscover={() => void discoverArtifacts(activeSession.cwd)}
                onImport={handleImport}
                onClose={() => setImportOpen(false)}
              />
            )}

            <input
              type="search"
              className="artifacts-input artifact-search"
              placeholder="搜索标题、分组或提示词"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />

            <div className="artifact-filter-pills" role="group" aria-label="状态筛选">
              {(
                [
                  ["all", "全部"],
                  ["pending", "待评"],
                  ["pass", "通过"],
                  ["revise", "返工"],
                  ["reject", "驳回"],
                  ["pinned", "定稿"],
                ] as Array<[VerdictFilter, string]>
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  className={`artifact-filter-pill${filter === key ? " is-active" : ""}`}
                  onClick={() => setFilter(key)}
                >
                  {label}
                </button>
              ))}
            </div>

            <div className="artifact-batch-list">
              <div className="artifact-section-label">批次</div>
              {artifactBatches.length === 0 ? (
                <div className="artifact-muted-note">暂无批次</div>
              ) : (
                artifactBatches.map((batch) => (
                  <button
                    key={batch.batchId}
                    type="button"
                    className={`artifact-batch-item${batch.batchId === activeBatch?.batchId ? " is-active" : ""}`}
                    onClick={() => {
                      void selectArtifactBatch(batch.batchId);
                      setSelectedReworkIds(new Set());
                    }}
                  >
                    <div className="artifact-batch-item-title">{batch.title}</div>
                    <div className="artifact-batch-item-stats tnum">
                      <span>{batch.groupCount} 组</span>
                      {batch.passedCount > 0 && <span className="is-ok">过 {batch.passedCount}</span>}
                      {batch.reviseCount > 0 && <span className="is-warn">返 {batch.reviseCount}</span>}
                      {batch.pinnedCount > 0 && <span className="is-pin">定 {batch.pinnedCount}</span>}
                    </div>
                  </button>
                ))
              )}
            </div>
          </aside>

          {/* 中栏：分镜网格 / 并排对比 */}
          <main className="artifact-studio-center">
            {viewMode === "compare" ? (
              <div className="artifact-compare-view">
                {comparePair.left && comparePair.right ? (
                  <>
                    <div className="artifact-compare-images">
                      {[comparePair.left, comparePair.right].map((item, idx) => (
                        <div key={item.id} className="artifact-compare-card">
                          <div className="artifact-compare-head">
                            <span className="artifact-compare-tag">{idx === 0 ? "基准 A" : "对比 B"}</span>
                            <span className="artifact-compare-title">{item.title}</span>
                            <span className="tnum artifact-muted-note">v{item.version}</span>
                            <button
                              type="button"
                              className="icon-btn"
                              title="全屏放大"
                              aria-label="全屏放大"
                              onClick={() => handleOpenLightbox(item, [comparePair.left!, comparePair.right!])}
                            >
                              <IconMaximize />
                            </button>
                          </div>
                          <div className="artifact-compare-media">
                            {brokenImages.has(`${item.id}:${item.sha256}`) ? (
                              <div className="artifact-broken-media">原图已变更或不可用</div>
                            ) : (
                              <img
                                src={transport.rawArtifactUrl(item.id, 720)}
                                alt={`${item.title} v${item.version}`}
                                decoding="async"
                                onClick={() => handleOpenLightbox(item, [comparePair.left!, comparePair.right!])}
                                onError={() =>
                                  setBrokenImages((prev) => new Set(prev).add(`${item.id}:${item.sha256}`))
                                }
                              />
                            )}
                          </div>
                        </div>
                      ))}
                    </div>

                    <div className="artifact-compare-table">
                      <div className="artifact-compare-row is-head">
                        <span>参数项</span>
                        <span>基准 A</span>
                        <span>对比 B</span>
                      </div>
                      {compareRows.map((row) => {
                        const diff = row.a !== row.b;
                        return (
                          <div key={row.label} className={`artifact-compare-row${diff ? " is-diff" : ""}`}>
                            <span className="artifact-compare-label">{row.label}</span>
                            <span className={row.mono ? "mono tnum" : ""}>{row.a}</span>
                            <span className={row.mono ? "mono tnum" : ""}>{row.b}</span>
                          </div>
                        );
                      })}
                    </div>
                  </>
                ) : (
                  <div className="artifacts-empty">
                    <p className="artifacts-empty-title">请先选择两张产物进行并排对比</p>
                    <p className="artifacts-empty-sub">在网格卡片点击「对比」即可快速加入 A/B 对比槽。</p>
                  </div>
                )}
              </div>
            ) : groupedLatest.length === 0 ? (
              <div className="artifacts-empty">
                <p className="artifacts-empty-title">没有匹配的产物</p>
                <p className="artifacts-empty-sub">可调整左侧筛选条件，或导入工作区内的图片目录。</p>
              </div>
            ) : (
              <div className="artifact-studio-grid">
                {groupedLatest.map(({ groupKey, versions, latest }) => {
                  const isActive = activeArtifactDetail?.groupKey === groupKey;
                  const displayItem = isActive && activeArtifactDetail ? activeArtifactDetail : latest;
                  const previewUrl = transport.rawArtifactUrl(displayItem.id, 720);
                  const isBroken = brokenImages.has(`${displayItem.id}:${displayItem.sha256}`);
                  const checked = selectedReworkIds.has(displayItem.id);
                  return (
                    <article
                      key={groupKey}
                      className={`artifact-card${isActive ? " is-selected" : ""} ${verdictTone(displayItem.latestVerdict)}`}
                    >
                      <div
                        className="artifact-card-media"
                        onClick={() => void selectArtifact(displayItem.id)}
                      >
                        {isBroken ? (
                          <div className="artifact-broken-media">原图已变更或不可用</div>
                        ) : (
                          <img
                            src={previewUrl}
                            alt={displayItem.title}
                            loading="lazy"
                            decoding="async"
                            onError={() =>
                              setBrokenImages((prev) => new Set(prev).add(`${displayItem.id}:${displayItem.sha256}`))
                            }
                          />
                        )}
                        <div className="artifact-card-badges">
                          <span className={`artifacts-verdict-chip ${verdictTone(displayItem.latestVerdict)}`}>
                            {VERDICT_LABEL[displayItem.latestVerdict]}
                          </span>
                          {displayItem.latestVlmScore !== null && (
                            <span className="artifact-score-chip tnum">
                              质检 {Math.round(displayItem.latestVlmScore)}
                            </span>
                          )}
                          {displayItem.pinned && (
                            <span className="artifacts-pin-dot" title="已定稿">
                              <IconPin />
                            </span>
                          )}
                        </div>
                        <button
                          type="button"
                          className="artifact-zoom-btn"
                          title="全屏放大"
                          aria-label="全屏放大"
                          onClick={(e) => {
                            e.stopPropagation();
                            handleOpenLightbox(displayItem, versions);
                          }}
                        >
                          <IconMaximize />
                        </button>
                      </div>

                      <div className="artifact-card-meta">
                        <div className="artifact-card-title-row">
                          <button
                            type="button"
                            className="artifact-card-title"
                            onClick={() => void selectArtifact(displayItem.id)}
                          >
                            {displayItem.title}
                          </button>
                          <label className="artifact-check-label" title="加入返工清单">
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => toggleReworkId(displayItem.id)}
                            />
                            <span>返工</span>
                          </label>
                        </div>

                        {versions.length > 1 && (
                          <div className="artifact-ver-pills">
                            {versions.slice(0, 6).map((ver) => (
                              <button
                                key={ver.id}
                                type="button"
                                className={`artifact-ver-pill tnum${ver.id === displayItem.id ? " is-active" : ""}`}
                                onClick={() => void selectArtifact(ver.id)}
                              >
                                v{ver.version}
                              </button>
                            ))}
                          </div>
                        )}

                        <div className="artifact-card-actions">
                          <button
                            type="button"
                            className={`artifact-mini-btn${displayItem.latestHumanVerdict === "pass" ? " is-ok" : ""}`}
                            disabled={artifactsBusy}
                            onClick={() => void handleQuickVerdict(displayItem, "pass")}
                          >
                            <IconCheck />
                            <span>通过</span>
                          </button>
                          <button
                            type="button"
                            className={`artifact-mini-btn${displayItem.latestHumanVerdict === "revise" ? " is-warn" : ""}`}
                            disabled={artifactsBusy}
                            onClick={() => void handleQuickVerdict(displayItem, "revise")}
                          >
                            <span>返工</span>
                          </button>
                          <button
                            type="button"
                            className={`artifact-mini-btn${displayItem.pinned ? " is-pin" : ""}`}
                            disabled={artifactsBusy}
                            onClick={() =>
                              void pinArtifact(displayItem.id, !displayItem.pinned, activeSession?.cwd)
                            }
                          >
                            <IconPin />
                            <span>{displayItem.pinned ? "已定稿" : "定稿"}</span>
                          </button>
                          <button
                            type="button"
                            className="artifact-mini-btn"
                            onClick={() => assignCompare(displayItem)}
                          >
                            <IconColumns />
                            <span>对比</span>
                          </button>
                        </div>
                      </div>
                    </article>
                  );
                })}
              </div>
            )}
          </main>

          {/* 右栏：详情、版本谱系、质检卡、评审表单与返工底栏 */}
          <aside className="artifact-studio-right">
            <div className="artifact-detail-scroll">
              {!activeArtifactDetail ? (
                <div className="artifacts-empty is-tight">
                  <p className="artifacts-empty-sub">选择任意产物查看谱系、参数与质检记录。</p>
                </div>
              ) : (
                <>
                  <section className="artifact-detail-card">
                    <div className="artifact-detail-title-row">
                      <h3 className="artifact-detail-title">{activeArtifactDetail.title}</h3>
                      <button
                        type="button"
                        className={`artifact-mini-btn${activeArtifactDetail.pinned ? " is-pin" : ""}`}
                        onClick={() =>
                          void pinArtifact(
                            activeArtifactDetail.id,
                            !activeArtifactDetail.pinned,
                            activeSession?.cwd,
                          )
                        }
                      >
                        <IconPin />
                        <span>{activeArtifactDetail.pinned ? "已定稿" : "定稿"}</span>
                      </button>
                    </div>
                    <div className="artifact-detail-meta tnum mono">
                      <span>v{activeArtifactDetail.version}</span>
                      <span>{formatDim(activeArtifactDetail)}</span>
                      <span>{formatSize(activeArtifactDetail.sizeBytes)}</span>
                    </div>
                    <div className="artifact-detail-path mono" title={activeArtifactDetail.path}>
                      {activeArtifactDetail.path}
                    </div>
                    <div className="artifact-detail-ops">
                      <button
                        type="button"
                        className="text-btn bordered"
                        onClick={() =>
                          handleOpenLightbox(activeArtifactDetail, activeArtifactDetail.versions)
                        }
                      >
                        <IconMaximize />
                        <span>全屏原图</span>
                      </button>
                      {confirmDeleteId === activeArtifactDetail.id ? (
                        <>
                          <button
                            type="button"
                            className="text-btn bordered is-danger"
                            disabled={artifactsBusy}
                            onClick={() => void handleConfirmDelete(activeArtifactDetail.id)}
                          >
                            确认移除
                          </button>
                          <button
                            type="button"
                            className="text-btn bordered"
                            onClick={() => setConfirmDeleteId(null)}
                          >
                            取消
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          className="text-btn bordered"
                          onClick={() => setConfirmDeleteId(activeArtifactDetail.id)}
                        >
                          <IconTrash />
                          <span>移出台账</span>
                        </button>
                      )}
                    </div>
                  </section>

                  <section className="artifact-detail-card">
                    <div className="artifact-section-label">版本谱系</div>
                    <div className="artifact-lineage-list">
                      {activeArtifactDetail.versions.map((ver) => (
                        <button
                          key={ver.id}
                          type="button"
                          className={`artifact-lineage-item${ver.id === activeArtifactDetail.id ? " is-active" : ""}`}
                          onClick={() => void selectArtifact(ver.id)}
                        >
                          <span className="tnum mono">v{ver.version}</span>
                          <span className={`artifacts-verdict-dot ${verdictTone(ver.latestVerdict)}`} />
                          <span className="artifact-lineage-label">{VERDICT_LABEL[ver.latestVerdict]}</span>
                          {ver.latestVlmScore !== null && (
                            <span className="tnum artifact-muted-note">{Math.round(ver.latestVlmScore)}</span>
                          )}
                          <span className="tnum artifact-lineage-time">{formatTime(ver.createdAt)}</span>
                        </button>
                      ))}
                    </div>
                  </section>

                  {(activeArtifactDetail.latestVlmVerdict !== null ||
                    activeArtifactDetail.latestVlmScore !== null ||
                    activeArtifactDetail.latestVlmNote) && (
                    <section className="artifact-detail-card">
                      <div className="artifact-section-label">自动质检结果</div>
                      <div className="artifact-vlm-row">
                        <span
                          className={`artifacts-verdict-chip ${verdictTone(activeArtifactDetail.latestVlmVerdict ?? "pending")}`}
                        >
                          {VERDICT_LABEL[activeArtifactDetail.latestVlmVerdict ?? "pending"]}
                        </span>
                        {activeArtifactDetail.latestVlmScore !== null && (
                          <span className="artifact-score-big tnum">
                            {Math.round(activeArtifactDetail.latestVlmScore)}
                          </span>
                        )}
                      </div>
                      {activeArtifactDetail.latestVlmNote && (
                        <p className="artifact-vlm-note">{activeArtifactDetail.latestVlmNote}</p>
                      )}
                    </section>
                  )}

                  {activeArtifactDetail.params && (
                    <section className="artifact-detail-card">
                      <div className="artifact-section-head">
                        <span className="artifact-section-label">生成参数</span>
                        <div className="artifact-param-actions">
                          <button
                            type="button"
                            className="artifact-mini-btn"
                            onClick={() => handleReuseParams(activeArtifactDetail)}
                          >
                            <span>复用参数</span>
                          </button>
                          <button
                            type="button"
                            className="artifact-mini-btn"
                            onClick={() => void handleCopyParamsJson(activeArtifactDetail.params)}
                          >
                            <IconCopy />
                            <span>复制参数</span>
                          </button>
                          {activeArtifactDetail.params.prompt && (
                            <button
                              type="button"
                              className="artifact-mini-btn"
                              onClick={() => void handleCopyPrompt(activeArtifactDetail.params?.prompt)}
                            >
                              <IconCopy />
                              <span>复制提示词</span>
                            </button>
                          )}
                        </div>
                      </div>
                      <dl className="artifact-param-list">
                        {activeArtifactDetail.params.model && (
                          <>
                            <dt>模型</dt>
                            <dd className="mono">{activeArtifactDetail.params.model}</dd>
                          </>
                        )}
                        {activeArtifactDetail.params.seed !== undefined &&
                          activeArtifactDetail.params.seed !== null && (
                            <>
                              <dt>种子</dt>
                              <dd className="mono tnum">{String(activeArtifactDetail.params.seed)}</dd>
                            </>
                          )}
                        {activeArtifactDetail.params.steps !== undefined && (
                          <>
                            <dt>步数</dt>
                            <dd className="mono tnum">{activeArtifactDetail.params.steps}</dd>
                          </>
                        )}
                        {activeArtifactDetail.params.cfg !== undefined && (
                          <>
                            <dt>CFG</dt>
                            <dd className="mono tnum">{activeArtifactDetail.params.cfg}</dd>
                          </>
                        )}
                        {activeArtifactDetail.params.sampler && (
                          <>
                            <dt>采样器</dt>
                            <dd className="mono">{activeArtifactDetail.params.sampler}</dd>
                          </>
                        )}
                        {activeArtifactDetail.params.lora &&
                          activeArtifactDetail.params.lora.length > 0 && (
                            <>
                              <dt>LoRA</dt>
                              <dd className="mono">{activeArtifactDetail.params.lora.join(", ")}</dd>
                            </>
                          )}
                      </dl>
                      {activeArtifactDetail.params.prompt && (
                        <p className="artifact-prompt-box">{activeArtifactDetail.params.prompt}</p>
                      )}
                    </section>
                  )}

                  <section className="artifact-detail-card">
                    <div className="artifact-section-label">人工评审</div>
                    <div className="artifact-verdict-seg" role="group" aria-label="评审裁决">
                      {(["pass", "revise", "reject", "pending"] as ArtifactVerdict[]).map((v) => (
                        <button
                          key={v}
                          type="button"
                          className={`artifact-seg-btn ${verdictTone(v)}${verdictDraft === v ? " is-active" : ""}`}
                          onClick={() => setVerdictDraft(v)}
                        >
                          {VERDICT_LABEL[v]}
                        </button>
                      ))}
                    </div>
                    <textarea
                      className="artifact-note-input"
                      rows={3}
                      placeholder="填写修改意见（返工时将自动附带给 Agent）"
                      value={noteDraft}
                      onChange={(e) => setNoteDraft(e.target.value)}
                    />
                    <button
                      type="button"
                      className="primary-btn artifact-full-btn"
                      disabled={artifactsBusy}
                      onClick={() => void handleSaveReview()}
                    >
                      保存评审
                    </button>
                  </section>

                  {activeArtifactDetail.reviews.length > 0 && (
                    <section className="artifact-detail-card">
                      <div className="artifact-section-label tnum">
                        历史记录 ({activeArtifactDetail.reviews.length})
                      </div>
                      <div className="artifact-review-log">
                        {activeArtifactDetail.reviews.map((rec) => (
                          <div key={rec.id} className="artifact-review-item">
                            <div className="artifact-review-item-head">
                              <span className="artifact-review-author">{rec.reviewerName}</span>
                              <span className={`artifacts-verdict-chip ${verdictTone(rec.verdict)}`}>
                                {VERDICT_LABEL[rec.verdict]}
                                {rec.score !== null ? ` ${Math.round(rec.score)}` : ""}
                              </span>
                              <span className="tnum artifact-lineage-time">{formatTime(rec.createdAt)}</span>
                            </div>
                            {rec.note && <p className="artifact-review-note">{rec.note}</p>}
                          </div>
                        ))}
                      </div>
                    </section>
                  )}
                </>
              )}
            </div>

            <footer className="artifact-rework-bar">
              <div className="artifact-rework-summary tnum">
                待返工项：<strong>{confirmReworkSnapshot ? confirmReworkSnapshot.artifactIds.length : reworkCandidates.length}</strong>
              </div>
              {confirmReworkSnapshot ? (
                <div className="artifact-rework-confirm">
                  <button
                    type="button"
                    className="primary-btn"
                    disabled={artifactsBusy || !activeSession?.id}
                    onClick={() => void handleDispatchRework()}
                  >
                    确认派发
                  </button>
                  <button
                    type="button"
                    className="text-btn bordered"
                    onClick={() => setConfirmReworkSnapshot(null)}
                  >
                    取消
                  </button>
                </div>
              ) : (
                <div className="artifact-rework-actions">
                  <button
                    type="button"
                    className="text-btn bordered"
                    disabled={reworkCandidates.length === 0}
                    onClick={handlePrefillRework}
                  >
                    回填输入框
                  </button>
                  <button
                    type="button"
                    className="primary-btn"
                    disabled={reworkCandidates.length === 0 || !activeSession?.id || artifactsBusy}
                    onClick={handleOpenReworkConfirm}
                  >
                    发给 Agent 返工
                  </button>
                </div>
              )}
            </footer>
          </aside>
        </div>
      </div>
    </div>,
    portalTarget,
  );
}

export default ArtifactStudioModal;
