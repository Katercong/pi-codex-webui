/**
 * 轻量可观测与评测看板契约（SPEC.md §轻量可观测与评测看板）。
 * 只读聚合 webui-workbench.sqlite 中的 job_runs / job_items / artifacts / artifact_reviews。
 */

import type { ArtifactVerdict } from "./artifacts.js";

/** 查询时间窗（null 代表全部历史）。 */
export type AnalyticsWindowDays = 7 | 30 | 90 | null;

/** 耗时分布统计（毫秒）。 */
export interface AnalyticsDurationStats {
  count: number;
  avgMs: number | null;
  p50Ms: number | null;
  p95Ms: number | null;
  maxMs: number | null;
}

/** 后台任务状态聚合。 */
export interface AnalyticsJobStatusCounts {
  total: number;
  queued: number;
  running: number;
  succeeded: number;
  partial: number;
  failed: number;
  cancelled: number;
  /** (succeeded / (succeeded + partial + failed)) * 100，无终态样本时为 null。 */
  successRate: number | null;
  /** 分项总数与成功/失败计数。 */
  totalItems: number;
  doneItems: number;
  failedItems: number;
}

/** 高频失败原因（已脱敏）。 */
export interface AnalyticsFailureReason {
  reason: string;
  count: number;
  source: "job" | "item";
}

/** 产物与重画率统计（按组最新版本口径）。 */
export interface AnalyticsArtifactStats {
  totalVersions: number;
  groupCount: number;
  /** 拥有超过 1 个版本的分组数。 */
  reworkedGroupCount: number;
  /** (reworkedGroupCount / groupCount) * 100。 */
  reworkRate: number | null;
  avgVersionsPerGroup: number | null;
  passedCount: number;
  reviseCount: number;
  rejectCount: number;
  pendingCount: number;
  pinnedCount: number;
}

/** VLM 与人工裁决混淆矩阵中的非待评裁决枚举。 */
export type EvaluatedVerdict = Exclude<ArtifactVerdict, "pending">;

/** 3x3 混淆矩阵：matrix[humanVerdict][vlmVerdict] = count。 */
export type VlmConfusionMatrix = Record<EvaluatedVerdict, Record<EvaluatedVerdict, number>>;

/** VLM 自动质检与人工复核一致率统计。 */
export interface AnalyticsVlmAgreementStats {
  /** 同时具备有效人工裁决与有效 VLM 裁决（均非 pending）的产物数。 */
  pairedCount: number;
  exactMatchCount: number;
  exactAgreementRate: number | null;
  /** 二分类（pass vs revise/reject）一致数。 */
  passMatchCount: number;
  passAgreementRate: number | null;
  /** VLM 判 pass 但人工判 revise/reject（误放行）。 */
  falsePositiveCount: number;
  /** VLM 判 revise/reject 但人工判 pass（误拦截）。 */
  falseNegativeCount: number;
  avgVlmScore: number | null;
  avgVlmScoreWhenHumanPass: number | null;
  avgVlmScoreWhenHumanRevise: number | null;
  matrix: VlmConfusionMatrix;
}

/** 最近批次评测摘要行。 */
export interface AnalyticsBatchRow {
  batchId: string;
  cwd: string;
  title: string;
  groupCount: number;
  totalVersions: number;
  reworkedGroupCount: number;
  reworkRate: number | null;
  passedCount: number;
  reviseCount: number;
  rejectCount: number;
  pendingCount: number;
  pinnedCount: number;
  avgVlmScore: number | null;
  pairedCount: number;
  exactAgreementRate: number | null;
  updatedAt: string;
}

/** 每日趋势点。 */
export interface AnalyticsDailyTrendPoint {
  date: string;
  jobsTotal: number;
  jobsFailed: number;
  artifactVersions: number;
  reviewsCount: number;
}

/** GET /api/analytics 响应体。 */
export interface WorkbenchAnalyticsResponse {
  cwd: string | null;
  days: AnalyticsWindowDays;
  generatedAt: string;
  jobs: AnalyticsJobStatusCounts;
  jobDuration: AnalyticsDurationStats;
  itemDuration: AnalyticsDurationStats;
  topFailures: AnalyticsFailureReason[];
  artifacts: AnalyticsArtifactStats;
  vlmAgreement: AnalyticsVlmAgreementStats;
  batches: AnalyticsBatchRow[];
  dailyTrend: AnalyticsDailyTrendPoint[];
}
