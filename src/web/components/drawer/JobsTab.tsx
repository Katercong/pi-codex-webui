"use client";

import { useEffect, useMemo, useRef, useState } from "react";

import type {
  BackgroundJobItemStatus,
  BackgroundJobStatus,
  BackgroundJobSummary,
  ComputeProbeCandidate,
  ComputeProbeStatus,
} from "@shared/index";

import { useApp } from "../../state/AppProvider";
import { IconRefresh, IconSettings, IconStop } from "../ui/Icons";

type JobFilter = "all" | "running" | "error";

const JOB_STATUS_LABEL: Record<BackgroundJobStatus, string> = {
  queued: "排队中",
  running: "运行中",
  succeeded: "已完成",
  partial: "部分完成",
  failed: "已失败",
  cancelled: "已取消",
};

const ITEM_STATUS_LABEL: Record<BackgroundJobItemStatus, string> = {
  pending: "待处理",
  running: "运行中",
  done: "已完成",
  failed: "失败",
  skipped: "已跳过",
};

const PROBE_STATUS_LABEL: Record<ComputeProbeStatus, string> = {
  unconfigured: "未配置",
  unknown: "待检测",
  idle: "空闲",
  active: "运行中",
  offline: "离线",
  error: "异常",
};

function candidateKindLabel(candidate: ComputeProbeCandidate): string {
  if (candidate.presetId) return "安全模板";
  if (candidate.kind === "ssh-host") return "SSH 主机";
  return "项目脚本";
}

function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return "";
  const totalSec = Math.floor(ms / 1000);
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  if (mins < 60) return `${mins}m ${secs}s`;
  const hrs = Math.floor(mins / 60);
  return `${hrs}h ${mins % 60}m`;
}

function formatProgressText(job: BackgroundJobSummary): string {
  if (job.totalItems <= 0) return "";
  return `${job.completedItems}/${job.totalItems}`;
}

function statusTone(status: BackgroundJobStatus | BackgroundJobItemStatus | ComputeProbeStatus): string {
  if (status === "running" || status === "active" || status === "queued") return "is-running";
  if (status === "succeeded" || status === "done" || status === "idle") return "is-ok";
  if (status === "partial" || status === "unknown" || status === "skipped") return "is-warn";
  if (status === "failed" || status === "error") return "is-err";
  return "is-muted";
}

function isTerminal(status: BackgroundJobStatus): boolean {
  return status === "succeeded" || status === "partial" || status === "failed" || status === "cancelled";
}

function canRetryFailedOnly(items: Array<{ status: BackgroundJobItemStatus }>): boolean {
  return items.some((item) => item.status === "failed" || item.status === "pending" || item.status === "running");
}

/**
 * 右侧抽屉「任务」页签：后台长任务列表、分项断点续跑、实时日志与一键自动发现算力探针。
 */
export function JobsTab() {
  const {
    activeSession,
    jobs,
    activeJobDetail,
    selectedJobId,
    computeProbe,
    computeProbeCandidates,
    computeProbeDiscovering,
    jobsLoading,
    computeProbeBusy,
    refreshJobs,
    selectJob,
    cancelJob,
    retryJob,
    notifyJobToSession,
    discoverComputeProbes,
    connectComputeCandidate,
    saveComputeProbeConfig,
    checkComputeProbe,
    stopComputeProbe,
  } = useApp();

  const [filter, setFilter] = useState<JobFilter>("all");
  const [confirmCancelId, setConfirmCancelId] = useState<string | null>(null);
  const [confirmStopProbeCwd, setConfirmStopProbeCwd] = useState<string | null>(null);
  const [probeEditorCwd, setProbeEditorCwd] = useState<string | null>(null);
  const [showAllCandidates, setShowAllCandidates] = useState(false);
  const [probeLabel, setProbeLabel] = useState("远端算力");
  const [probeEnabled, setProbeEnabled] = useState(true);
  const [probeStatusCmd, setProbeStatusCmd] = useState("");
  const [probeStopCmd, setProbeStopCmd] = useState("");
  const [probeTimeoutSec, setProbeTimeoutSec] = useState("30");

  const currentCwd = activeSession?.cwd ?? null;
  const confirmStopProbe = currentCwd !== null && confirmStopProbeCwd === currentCwd;
  const probeEditorOpen = currentCwd !== null && probeEditorCwd === currentCwd;

  const logRef = useRef<HTMLDivElement | null>(null);
  const stickBottomRef = useRef(true);
  const editorDiscoveredCwdRef = useRef<string | null>(null);

  useEffect(() => {
    setConfirmStopProbeCwd(null);
    setProbeEditorCwd(null);
    setShowAllCandidates(false);
    editorDiscoveredCwdRef.current = null;
  }, [currentCwd]);

  useEffect(() => {
    if (!probeEditorOpen) return;
    const cfg = computeProbe?.cwd === currentCwd ? computeProbe.config : null;
    setProbeLabel(cfg?.label || "远端算力");
    setProbeEnabled(cfg?.updatedAt ? cfg.enabled : true);
    setProbeStatusCmd(cfg?.statusCommand ?? "");
    setProbeStopCmd(cfg?.stopCommand ?? "");
    setProbeTimeoutSec(String(cfg?.timeoutSec ?? 30));
    if (
      currentCwd &&
      computeProbeCandidates.length === 0 &&
      editorDiscoveredCwdRef.current !== currentCwd
    ) {
      editorDiscoveredCwdRef.current = currentCwd;
      void discoverComputeProbes(currentCwd);
    }
  }, [probeEditorOpen, currentCwd, computeProbe, computeProbeCandidates.length, discoverComputeProbes]);

  useEffect(() => {
    setConfirmCancelId(null);
  }, [selectedJobId]);

  useEffect(() => {
    const el = logRef.current;
    if (!el || !stickBottomRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [activeJobDetail?.id, activeJobDetail?.logTail.length]);

  const filteredJobs = useMemo(() => {
    if (filter === "running") {
      return jobs.filter((j) => j.status === "running" || j.status === "queued");
    }
    if (filter === "error") {
      return jobs.filter((j) => j.status === "failed" || j.status === "partial");
    }
    return jobs;
  }, [jobs, filter]);

  const handleLogScroll = () => {
    const el = logRef.current;
    if (!el) return;
    const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 28;
    stickBottomRef.current = nearBottom;
  };

  const handleSaveProbe = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!probeEditorCwd || probeEditorCwd !== currentCwd) return;
    const targetCwd = probeEditorCwd;
    const parsedTimeout = Number.parseInt(probeTimeoutSec, 10);
    const timeoutSec = Number.isFinite(parsedTimeout) ? Math.max(5, Math.min(300, parsedTimeout)) : 30;
    const ok = await saveComputeProbeConfig(
      {
        label: probeLabel.trim() || "远端算力",
        enabled: probeEnabled,
        statusCommand: probeStatusCmd.trim(),
        stopCommand: probeStopCmd.trim(),
        timeoutSec,
      },
      targetCwd,
    );
    if (ok) {
      setProbeEditorCwd(null);
    }
  };

  const handleConnectCandidate = async (candidate: ComputeProbeCandidate) => {
    if (!currentCwd) return;
    const ok = await connectComputeCandidate(candidate, currentCwd);
    if (ok) {
      setProbeEditorCwd(null);
    }
  };

  const detail = activeJobDetail && activeJobDetail.id === selectedJobId ? activeJobDetail : null;
  const scopedProbe = computeProbe && computeProbe.cwd === currentCwd ? computeProbe : null;
  const probeStatus: ComputeProbeStatus = scopedProbe?.status ?? "unconfigured";
  const hasStopCommand = Boolean(scopedProbe?.config.stopCommand?.trim());
  const hasStatusCommand = Boolean(scopedProbe?.config.statusCommand?.trim());
  const visibleCandidates = showAllCandidates
    ? computeProbeCandidates
    : computeProbeCandidates.slice(0, 3);

  return (
    <div className="jobs-tab">
      {/* 可选算力探针 */}
      <section className="jobs-probe-card" aria-label="算力状态">
        <div className="jobs-probe-head">
          <div className="jobs-probe-title-wrap">
            <span className={`jobs-dot ${statusTone(probeStatus)}`} aria-hidden="true" />
            <span className="jobs-probe-title">{scopedProbe?.config.label || "算力监控"}</span>
            <span className="jobs-probe-badge">{PROBE_STATUS_LABEL[probeStatus]}</span>
            {scopedProbe?.activeCount !== null && scopedProbe?.activeCount !== undefined && (
              <span className="jobs-probe-meta tnum">{scopedProbe.activeCount} 个实例</span>
            )}
          </div>
          <div className="jobs-probe-actions">
            {currentCwd && hasStatusCommand && scopedProbe?.config.enabled && (
              <button
                type="button"
                className="icon-btn"
                title="检测算力状态"
                aria-label="检测算力状态"
                disabled={computeProbeBusy}
                onClick={() => void checkComputeProbe()}
              >
                <IconRefresh />
              </button>
            )}
            {currentCwd && hasStopCommand && !confirmStopProbe && (
              <button
                type="button"
                className="jobs-btn is-danger-ghost"
                disabled={computeProbeBusy}
                onClick={() => setConfirmStopProbeCwd(currentCwd)}
              >
                <IconStop />
                <span>停机</span>
              </button>
            )}
            {currentCwd && (
              <button
                type="button"
                className="icon-btn"
                title="配置算力探针"
                aria-label="配置算力探针"
                onClick={() => {
                  setConfirmStopProbeCwd(null);
                  setProbeEditorCwd((prev) => (prev === currentCwd ? null : currentCwd));
                }}
              >
                <IconSettings />
              </button>
            )}
          </div>
        </div>

        {confirmStopProbe && (
          <div className="jobs-inline-confirm">
            <span>确认执行停机命令？</span>
            <div className="jobs-inline-confirm-btns">
              <button
                type="button"
                className="jobs-btn"
                onClick={() => setConfirmStopProbeCwd(null)}
              >
                取消
              </button>
              <button
                type="button"
                className="jobs-btn is-danger"
                disabled={computeProbeBusy}
                onClick={() => {
                  const targetCwd = confirmStopProbeCwd;
                  setConfirmStopProbeCwd(null);
                  if (!targetCwd || targetCwd !== currentCwd) return;
                  void stopComputeProbe(targetCwd);
                }}
              >
                确认停机
              </button>
            </div>
          </div>
        )}

        {(scopedProbe?.summary || scopedProbe?.lastError) && !probeEditorOpen && (
          <p className="jobs-probe-summary">
            {scopedProbe.lastError || scopedProbe.summary}
            {scopedProbe.durationMs !== null && (
              <span className="jobs-probe-meta tnum"> · {formatDuration(scopedProbe.durationMs)}</span>
            )}
          </p>
        )}

        {scopedProbe?.hint && !probeEditorOpen && (
          <p className="jobs-probe-hint" role="status">
            {scopedProbe.hint}
          </p>
        )}

        {/* 未配置时自动展示一键发现与接入列表 */}
        {currentCwd && probeStatus === "unconfigured" && !probeEditorOpen && (
          <div className="jobs-probe-discover">
            <div className="jobs-probe-discover-head">
              <span className="jobs-probe-discover-title">
                {computeProbeDiscovering
                  ? "正在探测可用算力…"
                  : computeProbeCandidates.length > 0
                    ? `发现 ${computeProbeCandidates.length} 个可用算力`
                    : "未自动发现本机或远端算力"}
              </span>
              <button
                type="button"
                className="jobs-link-btn"
                disabled={computeProbeDiscovering || computeProbeBusy}
                onClick={() => void discoverComputeProbes(currentCwd)}
              >
                重新探测
              </button>
            </div>

            {visibleCandidates.length > 0 ? (
              <div className="jobs-probe-candidates" role="list" aria-label="可用算力候选">
                {visibleCandidates.map((candidate) => (
                  <div key={candidate.id} role="listitem" className="jobs-probe-candidate">
                    <div className="jobs-probe-candidate-info">
                      <div className="jobs-probe-candidate-top">
                        <span className="jobs-probe-candidate-name">{candidate.label}</span>
                        <span className={`jobs-probe-kind${candidate.presetId ? " is-safe" : ""}`}>
                          {candidateKindLabel(candidate)}
                        </span>
                      </div>
                      <span className="jobs-probe-candidate-sub" title={candidate.summary}>
                        {candidate.summary}
                      </span>
                    </div>
                    <button
                      type="button"
                      className="jobs-btn is-primary"
                      disabled={computeProbeBusy}
                      onClick={() => void handleConnectCandidate(candidate)}
                    >
                      一键接入
                    </button>
                  </div>
                ))}
                {computeProbeCandidates.length > 3 && (
                  <button
                    type="button"
                    className="jobs-link-btn jobs-probe-more"
                    onClick={() => setShowAllCandidates((v) => !v)}
                  >
                    {showAllCandidates
                      ? "收起多余候选项"
                      : `展开全部 ${computeProbeCandidates.length} 项`}
                  </button>
                )}
              </div>
            ) : (
              !computeProbeDiscovering && (
                <div className="jobs-probe-discover-empty">
                  <span>可点击右上角齿轮手动填入检测命令</span>
                  <button
                    type="button"
                    className="jobs-btn"
                    onClick={() => setProbeEditorCwd(currentCwd)}
                  >
                    自定义命令
                  </button>
                </div>
              )
            )}
          </div>
        )}

        {probeEditorOpen && (
          <div className="jobs-probe-editor-wrap">
            {computeProbeCandidates.length > 0 && (
              <div className="jobs-probe-quick-strip">
                <div className="jobs-probe-discover-head">
                  <span className="jobs-probe-discover-title">一键切换已发现算力</span>
                  <button
                    type="button"
                    className="jobs-link-btn"
                    disabled={computeProbeDiscovering || computeProbeBusy}
                    onClick={() => currentCwd && void discoverComputeProbes(currentCwd)}
                  >
                    重新探测
                  </button>
                </div>
                <div className="jobs-probe-quick-chips">
                  {computeProbeCandidates.slice(0, 6).map((candidate) => (
                    <button
                      key={candidate.id}
                      type="button"
                      className="jobs-quick-chip"
                      disabled={computeProbeBusy}
                      title={candidate.summary}
                      onClick={() => void handleConnectCandidate(candidate)}
                    >
                      <span>{candidate.label}</span>
                    </button>
                  ))}
                </div>
              </div>
            )}

            <form className="jobs-probe-form" onSubmit={(e) => void handleSaveProbe(e)}>
              <div className="jobs-form-row">
                <label className="jobs-field">
                  <span>名称</span>
                  <input
                    type="text"
                    value={probeLabel}
                    onChange={(e) => setProbeLabel(e.target.value)}
                    placeholder="例如：Colab GPU"
                  />
                </label>
                <label className="jobs-field jobs-field-sm">
                  <span>超时（秒）</span>
                  <input
                    type="number"
                    min={5}
                    max={300}
                    className="tnum"
                    value={probeTimeoutSec}
                    onChange={(e) => setProbeTimeoutSec(e.target.value)}
                  />
                </label>
              </div>
              <label className="jobs-field">
                <span>状态检测命令</span>
                <input
                  type="text"
                  className="mono"
                  value={probeStatusCmd}
                  onChange={(e) => setProbeStatusCmd(e.target.value)}
                  placeholder="colabctl sessions"
                />
              </label>
              <label className="jobs-field">
                <span>安全停机命令</span>
                <input
                  type="text"
                  className="mono"
                  value={probeStopCmd}
                  onChange={(e) => setProbeStopCmd(e.target.value)}
                  placeholder="可选，点击停机前需二次确认"
                />
              </label>
              <div className="jobs-form-foot">
                <label className="jobs-check">
                  <input
                    type="checkbox"
                    checked={probeEnabled}
                    onChange={(e) => setProbeEnabled(e.target.checked)}
                  />
                  <span>启用探针</span>
                </label>
                <div className="jobs-inline-confirm-btns">
                  <button type="button" className="jobs-btn" onClick={() => setProbeEditorCwd(null)}>
                    取消
                  </button>
                  <button type="submit" className="jobs-btn is-primary" disabled={computeProbeBusy}>
                    保存
                  </button>
                </div>
              </div>
            </form>
          </div>
        )}
      </section>

      {/* 筛选与刷新 */}
      <div className="jobs-toolbar">
        <div className="jobs-filters" role="group" aria-label="任务筛选">
          <button
            type="button"
            className={`jobs-filter-btn${filter === "all" ? " is-active" : ""}`}
            onClick={() => setFilter("all")}
          >
            <span>全部</span>
            <span className="tnum">{jobs.length}</span>
          </button>
          <button
            type="button"
            className={`jobs-filter-btn${filter === "running" ? " is-active" : ""}`}
            onClick={() => setFilter("running")}
          >
            <span>运行中</span>
            <span className="tnum">{jobs.filter((j) => j.status === "running" || j.status === "queued").length}</span>
          </button>
          <button
            type="button"
            className={`jobs-filter-btn${filter === "error" ? " is-active" : ""}`}
            onClick={() => setFilter("error")}
          >
            <span>异常</span>
            <span className="tnum">{jobs.filter((j) => j.status === "failed" || j.status === "partial").length}</span>
          </button>
        </div>
        <button
          type="button"
          className="icon-btn"
          title="刷新任务列表"
          aria-label="刷新任务列表"
          disabled={jobsLoading}
          onClick={() => void refreshJobs()}
        >
          <IconRefresh />
        </button>
      </div>

      {/* 任务列表 */}
      {filteredJobs.length === 0 ? (
        <div className="drawer-empty-state">
          <p className="drawer-empty-title">暂无后台任务</p>
          <p className="drawer-empty-desc">耗时渲染或批处理启动后，可在此追踪进度、日志并续跑失败分项。</p>
        </div>
      ) : (
        <div className="jobs-split">
          <div className="jobs-list scroll-thin" role="list">
            {filteredJobs.map((job) => {
              const selected = job.id === selectedJobId;
              const pct =
                job.totalItems > 0
                  ? Math.max(0, Math.min(100, Math.round((job.completedItems / job.totalItems) * 100)))
                  : job.status === "succeeded"
                    ? 100
                    : 0;
              return (
                <button
                  key={job.id}
                  type="button"
                  role="listitem"
                  className={`jobs-row${selected ? " is-selected" : ""}`}
                  onClick={() => {
                    stickBottomRef.current = true;
                    void selectJob(job.id);
                  }}
                >
                  <div className="jobs-row-top">
                    <span className={`jobs-dot ${statusTone(job.status)}`} aria-hidden="true" />
                    <span className="jobs-row-title">{job.title}</span>
                    {job.attemptNumber > 1 && (
                      <span className="jobs-attempt tnum">第 {job.attemptNumber} 次</span>
                    )}
                    <span className={`jobs-status-text ${statusTone(job.status)}`}>
                      {JOB_STATUS_LABEL[job.status]}
                    </span>
                  </div>
                  {(job.totalItems > 0 || job.stage || job.durationMs !== null) && (
                    <div className="jobs-row-meta">
                      <span className="jobs-row-stage">
                        {job.stage || (job.failedItems > 0 ? `失败 ${job.failedItems}` : "")}
                      </span>
                      <span className="jobs-row-nums tnum">
                        {formatProgressText(job)}
                        {job.totalItems > 0 && job.durationMs !== null ? " · " : ""}
                        {formatDuration(job.durationMs)}
                      </span>
                    </div>
                  )}
                  {job.totalItems > 0 && (
                    <div className="jobs-progress-track" aria-hidden="true">
                      <div
                        className={`jobs-progress-bar ${statusTone(job.status)}`}
                        style={{ width: `${pct}%` }}
                      />
                    </div>
                  )}
                </button>
              );
            })}
          </div>

          {/* 选中任务详情 */}
          {detail && (
            <section className="jobs-detail scroll-thin" aria-label="任务详情">
              <div className="jobs-detail-head">
                <div className="jobs-detail-title-wrap">
                  <h3 className="jobs-detail-title">{detail.title}</h3>
                  <div className="jobs-detail-sub tnum">
                    <span className={`jobs-status-text ${statusTone(detail.status)}`}>
                      {JOB_STATUS_LABEL[detail.status]}
                    </span>
                    {detail.totalItems > 0 && (
                      <span>
                        完成 {detail.completedItems}/{detail.totalItems}
                        {detail.failedItems > 0 ? ` · 失败 ${detail.failedItems}` : ""}
                      </span>
                    )}
                    {detail.durationMs !== null && <span>{formatDuration(detail.durationMs)}</span>}
                    {detail.exitCode !== null && <span>退出码 {detail.exitCode}</span>}
                  </div>
                </div>
                <div className="jobs-detail-actions">
                  {(detail.status === "running" || detail.status === "queued") &&
                    (confirmCancelId === detail.id ? (
                      <div className="jobs-inline-confirm-btns">
                        <button type="button" className="jobs-btn" onClick={() => setConfirmCancelId(null)}>
                          保留
                        </button>
                        <button
                          type="button"
                          className="jobs-btn is-danger"
                          onClick={() => {
                            setConfirmCancelId(null);
                            void cancelJob(detail.id);
                          }}
                        >
                          确认中止
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        className="jobs-btn is-danger-ghost"
                        onClick={() => setConfirmCancelId(detail.id)}
                      >
                        <IconStop />
                        <span>中止</span>
                      </button>
                    ))}
                  {isTerminal(detail.status) &&
                    detail.status !== "succeeded" &&
                    detail.items.length > 0 &&
                    canRetryFailedOnly(detail.items) && (
                      <button
                        type="button"
                        className="jobs-btn is-primary"
                        onClick={() => void retryJob(detail.id, true)}
                      >
                        仅重跑失败项
                      </button>
                    )}
                  {isTerminal(detail.status) && detail.status !== "succeeded" && (
                    <button
                      type="button"
                      className="jobs-btn"
                      onClick={() => void retryJob(detail.id, false)}
                    >
                      全部重跑
                    </button>
                  )}
                  {isTerminal(detail.status) && detail.sessionId && (
                    <button
                      type="button"
                      className="jobs-btn"
                      onClick={() => void notifyJobToSession(detail.id)}
                    >
                      发给 Agent 继续
                    </button>
                  )}
                </div>
              </div>

              {detail.error && <div className="jobs-error-box">{detail.error}</div>}

              {detail.status === "running" && detail.preview?.dataUrl && (
                <div className="jobs-preview-section" aria-label="实时采样预览">
                  <div className="jobs-section-label">
                    <span>
                      实时预览
                      {detail.preview.stage ? ` · ${detail.preview.stage}` : ""}
                      {detail.preview.itemId ? ` (${detail.preview.itemId})` : ""}
                    </span>
                    {detail.preview.step !== null && (
                      <span className="tnum">
                        步数 {detail.preview.step}
                        {detail.preview.totalSteps !== null ? `/${detail.preview.totalSteps}` : ""}
                      </span>
                    )}
                  </div>
                  <div className="jobs-preview-frame">
                    <img
                      src={detail.preview.dataUrl}
                      alt={detail.preview.stage || "任务实时预览"}
                      className="jobs-preview-img"
                      decoding="async"
                    />
                  </div>
                </div>
              )}

              {detail.items.length > 0 && (
                <div className="jobs-items-section">
                  <div className="jobs-section-label">
                    <span>分项进度</span>
                    <span className="tnum">
                      {detail.completedItems}/{detail.totalItems}
                    </span>
                  </div>
                  <div className="jobs-items-grid">
                    {detail.items.map((item) => (
                      <div key={item.itemId} className={`jobs-item-card ${statusTone(item.status)}`}>
                        <div className="jobs-item-top">
                          <span className={`jobs-dot ${statusTone(item.status)}`} aria-hidden="true" />
                          <span className="jobs-item-label" title={item.label}>
                            {item.label}
                          </span>
                          <span className="jobs-item-meta tnum">
                            {item.progress !== null && item.status === "running"
                              ? `${Math.round(item.progress)}%`
                              : item.durationMs !== null
                                ? formatDuration(item.durationMs)
                                : ITEM_STATUS_LABEL[item.status]}
                          </span>
                        </div>
                        {(item.stage || item.error) && (
                          <div className="jobs-item-sub" title={item.error || item.stage || undefined}>
                            {item.error || item.stage}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}

              <div className="jobs-logs-section">
                <div className="jobs-section-label">
                  <span>执行日志</span>
                  <span className="tnum">共 {detail.logTotalLines} 行</span>
                </div>
                <div ref={logRef} className="jobs-log-box scroll-thin" onScroll={handleLogScroll}>
                  {detail.logTail.length === 0 ? (
                    <div className="jobs-log-empty">暂无日志输出</div>
                  ) : (
                    detail.logTail.map((line, index) => {
                      const lineNo = Math.max(1, detail.logTotalLines - detail.logTail.length + index + 1);
                      return (
                        <div key={`${detail.id}-${lineNo}`} className="jobs-log-line">
                          <span className="jobs-log-num tnum">{lineNo}</span>
                          <span className="jobs-log-text">{line}</span>
                        </div>
                      );
                    })
                  )}
                </div>
              </div>
            </section>
          )}
        </div>
      )}
    </div>
  );
}

export default JobsTab;
