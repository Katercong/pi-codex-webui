"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import type { EvaluatedVerdict, WorkbenchAnalyticsResponse } from "@shared/index";

import { useApp } from "../../state/AppProvider";
import { IconRefresh } from "../ui/Icons";
import { Modal } from "../ui/Modal";

type WindowOption = 7 | 30 | 90 | "all";
type ScopeOption = "current" | "all";

const WINDOW_OPTIONS: Array<{ value: WindowOption; label: string }> = [
  { value: 7, label: "7 天" },
  { value: 30, label: "30 天" },
  { value: 90, label: "90 天" },
  { value: "all", label: "全部" },
];

const EVAL_VERDICTS: Array<{ key: EvaluatedVerdict; label: string }> = [
  { key: "pass", label: "通过" },
  { key: "revise", label: "返工" },
  { key: "reject", label: "驳回" },
];

function formatDuration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) return "无数据";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const sec = ms / 1000;
  if (sec < 60) return `${sec.toFixed(1)}s`;
  const mins = Math.floor(sec / 60);
  const rem = Math.round(sec % 60);
  return `${mins}m ${rem}s`;
}

function formatPercent(rate: number | null | undefined): string {
  if (rate === null || rate === undefined || !Number.isFinite(rate)) return "无数据";
  return `${rate.toFixed(1)}%`;
}

function formatScore(score: number | null | undefined): string {
  if (score === null || score === undefined || !Number.isFinite(score)) return "无";
  return score.toFixed(1);
}

/**
 * 轻量可观测与评测看板弹窗：纯 SQLite 聚合任务耗时、重画率、失败分布与自动质检一致率。
 */
export function AnalyticsModal() {
  const {
    analyticsOpen,
    closeAnalyticsModal,
    activeSession,
    sessions,
    selectSession,
    transport,
    openArtifactStudio,
    pushToast,
  } = useApp();

  const [scope, setScope] = useState<ScopeOption>("all");
  const [days, setDays] = useState<WindowOption>(30);
  const [data, setData] = useState<WorkbenchAnalyticsResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const reqSeqRef = useRef(0);

  const cwdFilter = scope === "current" && activeSession?.cwd ? activeSession.cwd : undefined;

  const loadAnalytics = useCallback(async () => {
    if (!transport) return;
    const seq = ++reqSeqRef.current;
    setLoading(true);
    setErrorMsg(null);
    try {
      const res = await transport.getWorkbenchAnalytics({ cwd: cwdFilter, days });
      if (seq !== reqSeqRef.current) return;
      setData(res);
    } catch (err) {
      if (seq !== reqSeqRef.current) return;
      const msg = err instanceof Error ? err.message : "读取评测数据失败";
      setErrorMsg(msg);
      pushToast(msg, "warn");
    } finally {
      if (seq === reqSeqRef.current) setLoading(false);
    }
  }, [transport, cwdFilter, days, pushToast]);

  useEffect(() => {
    if (!analyticsOpen) return;
    void loadAnalytics();
  }, [analyticsOpen, loadAnalytics]);

  const maxTrendValue = data
    ? Math.max(
        1,
        ...data.dailyTrend.map((d) =>
          Math.max(d.jobsTotal, d.artifactVersions, d.reviewsCount),
        ),
      )
    : 1;

  const jobTotalForBar = data
    ? Math.max(1, data.jobs.succeeded + data.jobs.partial + data.jobs.failed + data.jobs.cancelled + data.jobs.running + data.jobs.queued)
    : 1;

  const handleOpenBatch = (batch: { batchId: string; cwd: string }) => {
    if (!activeSession?.cwd || batch.cwd !== activeSession.cwd) {
      const targetSession = sessions.find((s) => s.cwd === batch.cwd);
      if (!targetSession) {
        pushToast("请先切换到该工作区会话", "warn");
        return;
      }
      selectSession(targetSession.id, targetSession);
    }
    closeAnalyticsModal();
    openArtifactStudio(null, batch.batchId);
  };

  return (
    <Modal
      open={analyticsOpen}
      onClose={closeAnalyticsModal}
      title="评测看板"
      size="md"
      className="an-modal-wide"
      footer={
        <div className="ov-foot-bar">
          <button className="text-btn bordered" type="button" onClick={closeAnalyticsModal}>
            关闭
          </button>
        </div>
      }
    >
      <div className="an-shell">
        <div className="an-toolbar">
          <div className="segmented" role="tablist" aria-label="统计范围">
            <button
              type="button"
              role="tab"
              className="seg-tab"
              aria-selected={scope === "current"}
              disabled={!activeSession?.cwd}
              onClick={() => setScope("current")}
            >
              当前工作区
            </button>
            <button
              type="button"
              role="tab"
              className="seg-tab"
              aria-selected={scope === "all"}
              onClick={() => setScope("all")}
            >
              全部工作区
            </button>
          </div>

          <div className="segmented" role="tablist" aria-label="统计时间窗">
            {WINDOW_OPTIONS.map((opt) => (
              <button
                key={String(opt.value)}
                type="button"
                role="tab"
                className="seg-tab tnum"
                aria-selected={days === opt.value}
                onClick={() => setDays(opt.value)}
              >
                {opt.label}
              </button>
            ))}
          </div>

          <button
            type="button"
            className="text-btn bordered an-refresh-btn"
            disabled={loading}
            onClick={() => void loadAnalytics()}
          >
            <IconRefresh />
            <span>{loading ? "加载中…" : "刷新"}</span>
          </button>
        </div>

        {errorMsg && <p className="ov-error">{errorMsg}</p>}
        {loading && !data && <p className="ov-hint">正在汇总评测数据…</p>}

        {data && (
          <>
            {/* 核心指标卡 */}
            <div className="an-kpi-grid">
              <section className="an-kpi-card">
                <div className="an-kpi-label">单格平均耗时</div>
                <div className="an-kpi-value tnum">{formatDuration(data.itemDuration.avgMs)}</div>
                <div className="an-kpi-sub tnum">
                  中位 {formatDuration(data.itemDuration.p50Ms)} · P95 {formatDuration(data.itemDuration.p95Ms)} · 样本 {data.itemDuration.count}
                </div>
              </section>

              <section className="an-kpi-card">
                <div className="an-kpi-label">分镜重画率</div>
                <div className="an-kpi-value tnum">{formatPercent(data.artifacts.reworkRate)}</div>
                <div className="an-kpi-sub tnum">
                  {data.artifacts.reworkedGroupCount}/{data.artifacts.groupCount} 组 · 均版本 {data.artifacts.avgVersionsPerGroup !== null ? data.artifacts.avgVersionsPerGroup.toFixed(2) : "无"}
                </div>
              </section>

              <section className="an-kpi-card">
                <div className="an-kpi-label">任务成功率</div>
                <div className="an-kpi-value tnum">{formatPercent(data.jobs.successRate)}</div>
                <div className="an-kpi-sub tnum">
                  成功 {data.jobs.succeeded} · 部分 {data.jobs.partial} · 失败 {data.jobs.failed}
                </div>
              </section>

              <section className="an-kpi-card">
                <div className="an-kpi-label">质检一致率</div>
                <div className="an-kpi-value tnum">{formatPercent(data.vlmAgreement.exactAgreementRate)}</div>
                <div className="an-kpi-sub tnum">
                  通过一致 {formatPercent(data.vlmAgreement.passAgreementRate)} · 误放行 {data.vlmAgreement.falsePositiveCount} · 误拦截 {data.vlmAgreement.falseNegativeCount}
                </div>
              </section>
            </div>

            {/* 混淆矩阵 + 任务状态与失败原因 */}
            <div className="an-mid-grid">
              <section className="ov-card an-panel">
                <div className="an-panel-head">
                  <h3 className="ov-section-title">自动质检与人工复核矩阵</h3>
                  <span className="an-muted tnum">配对样本 {data.vlmAgreement.pairedCount}</span>
                </div>

                <div className="an-matrix" role="table" aria-label="自动质检与人工复核混淆矩阵">
                  <div className="an-matrix-row is-head" role="row">
                    <span role="columnheader">人工 \ 质检</span>
                    {EVAL_VERDICTS.map((col) => (
                      <span key={col.key} role="columnheader">
                        {col.label}
                      </span>
                    ))}
                  </div>
                  {EVAL_VERDICTS.map((row) => (
                    <div key={row.key} className="an-matrix-row" role="row">
                      <span className="an-matrix-row-label" role="rowheader">
                        {row.label}
                      </span>
                      {EVAL_VERDICTS.map((col) => {
                        const count = data.vlmAgreement.matrix[row.key][col.key];
                        const isDiag = row.key === col.key;
                        return (
                          <span
                            key={col.key}
                            role="cell"
                            className={`an-matrix-cell tnum${isDiag ? " is-match" : count > 0 ? " is-miss" : ""}`}
                          >
                            {count}
                          </span>
                        );
                      })}
                    </div>
                  ))}
                </div>

                <div className="an-score-strip tnum">
                  <span>均分 {formatScore(data.vlmAgreement.avgVlmScore)}</span>
                  <span>人工通过均分 {formatScore(data.vlmAgreement.avgVlmScoreWhenHumanPass)}</span>
                  <span>人工返工均分 {formatScore(data.vlmAgreement.avgVlmScoreWhenHumanRevise)}</span>
                </div>
              </section>

              <section className="ov-card an-panel">
                <div className="an-panel-head">
                  <h3 className="ov-section-title">任务状态与高频失败</h3>
                  <span className="an-muted tnum">
                    总耗时均 {formatDuration(data.jobDuration.avgMs)} · 共 {data.jobs.total} 次
                  </span>
                </div>

                <div className="an-status-bar" aria-label="任务状态占比">
                  {data.jobs.succeeded > 0 && (
                    <span
                      className="an-bar-seg is-ok"
                      style={{ width: `${(data.jobs.succeeded / jobTotalForBar) * 100}%` }}
                      title={`成功 ${data.jobs.succeeded}`}
                    />
                  )}
                  {data.jobs.partial > 0 && (
                    <span
                      className="an-bar-seg is-warn"
                      style={{ width: `${(data.jobs.partial / jobTotalForBar) * 100}%` }}
                      title={`部分完成 ${data.jobs.partial}`}
                    />
                  )}
                  {data.jobs.failed > 0 && (
                    <span
                      className="an-bar-seg is-err"
                      style={{ width: `${(data.jobs.failed / jobTotalForBar) * 100}%` }}
                      title={`失败 ${data.jobs.failed}`}
                    />
                  )}
                  {data.jobs.running + data.jobs.queued > 0 && (
                    <span
                      className="an-bar-seg is-run"
                      style={{ width: `${((data.jobs.running + data.jobs.queued) / jobTotalForBar) * 100}%` }}
                      title={`进行中 ${data.jobs.running + data.jobs.queued}`}
                    />
                  )}
                  {data.jobs.cancelled > 0 && (
                    <span
                      className="an-bar-seg is-muted"
                      style={{ width: `${(data.jobs.cancelled / jobTotalForBar) * 100}%` }}
                      title={`已取消 ${data.jobs.cancelled}`}
                    />
                  )}
                </div>

                {data.topFailures.length === 0 ? (
                  <p className="an-empty-inline">当前时间窗内无失败记录</p>
                ) : (
                  <ul className="an-failure-list">
                    {data.topFailures.map((item, idx) => (
                      <li key={`${item.source}-${idx}`} className="an-failure-row">
                        <span className={`an-source-tag${item.source === "job" ? " is-job" : ""}`}>
                          {item.source === "job" ? "任务" : "分项"}
                        </span>
                        <span className="an-failure-text" title={item.reason}>
                          {item.reason}
                        </span>
                        <strong className="an-failure-count tnum">{item.count}</strong>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            </div>

            {/* 每日趋势 */}
            {data.dailyTrend.length > 0 && (
              <section className="ov-card an-panel">
                <div className="an-panel-head">
                  <h3 className="ov-section-title">每日活动趋势</h3>
                  <div className="an-legend">
                    <span className="an-legend-dot is-run" />
                    <span>任务</span>
                    <span className="an-legend-dot is-ok" />
                    <span>产物版本</span>
                    <span className="an-legend-dot is-warn" />
                    <span>评审</span>
                  </div>
                </div>
                <div className="an-trend-strip">
                  {data.dailyTrend.map((point) => (
                    <div key={point.date} className="an-trend-col" title={`${point.date}：任务 ${point.jobsTotal} / 产物 ${point.artifactVersions} / 评审 ${point.reviewsCount}`}>
                      <div className="an-trend-bars">
                        <span
                          className="an-trend-bar is-run"
                          style={{ height: `${Math.max(point.jobsTotal > 0 ? 8 : 0, (point.jobsTotal / maxTrendValue) * 100)}%` }}
                        />
                        <span
                          className="an-trend-bar is-ok"
                          style={{ height: `${Math.max(point.artifactVersions > 0 ? 8 : 0, (point.artifactVersions / maxTrendValue) * 100)}%` }}
                        />
                        <span
                          className="an-trend-bar is-warn"
                          style={{ height: `${Math.max(point.reviewsCount > 0 ? 8 : 0, (point.reviewsCount / maxTrendValue) * 100)}%` }}
                        />
                      </div>
                      <span className="an-trend-date tnum">{point.date.slice(5)}</span>
                    </div>
                  ))}
                </div>
              </section>
            )}

            {/* 最近批次评测表 */}
            <section className="ov-card an-panel">
              <div className="an-panel-head">
                <h3 className="ov-section-title">最近批次评测</h3>
                <span className="an-muted tnum">共 {data.batches.length} 批</span>
              </div>
              {data.batches.length === 0 ? (
                <p className="an-empty-inline">暂无已登记批次</p>
              ) : (
                <div className="an-batch-table">
                  <div className="an-batch-row is-head">
                    <span>批次</span>
                    <span>分组 / 版本</span>
                    <span>重画率</span>
                    <span>通过 / 返工 / 驳回</span>
                    <span>质检均分</span>
                    <span>一致率</span>
                  </div>
                  {data.batches.map((batch) => (
                    <button
                      key={`${batch.cwd}:${batch.batchId}`}
                      type="button"
                      className="an-batch-row is-btn"
                      onClick={() => handleOpenBatch(batch)}
                    >
                      <span className="an-batch-title" title={batch.title}>
                        {batch.title}
                      </span>
                      <span className="tnum">
                        {batch.groupCount} / {batch.totalVersions}
                      </span>
                      <span className="tnum">{formatPercent(batch.reworkRate)}</span>
                      <span className="tnum">
                        <span className="an-c-ok">{batch.passedCount}</span> /{" "}
                        <span className="an-c-warn">{batch.reviseCount}</span> /{" "}
                        <span className="an-c-err">{batch.rejectCount}</span>
                      </span>
                      <span className="tnum">{formatScore(batch.avgVlmScore)}</span>
                      <span className="tnum">{formatPercent(batch.exactAgreementRate)}</span>
                    </button>
                  ))}
                </div>
              )}
            </section>
          </>
        )}
      </div>
    </Modal>
  );
}

export default AnalyticsModal;
