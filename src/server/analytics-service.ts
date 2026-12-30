import { DatabaseSync } from "node:sqlite";
import fs from "node:fs";
import path from "node:path";
import type {
  AnalyticsArtifactStats,
  AnalyticsBatchRow,
  AnalyticsDailyTrendPoint,
  AnalyticsDurationStats,
  AnalyticsFailureReason,
  AnalyticsVlmAgreementStats,
  EvaluatedVerdict,
  VlmConfusionMatrix,
  WorkbenchAnalyticsResponse,
} from "../shared/analytics.js";
import type { PathGuard } from "./path-guard.js";
import { ServerApiError } from "./path-guard.js";

type Row = Record<string, unknown>;
type Verdict = "pass" | "revise" | "reject" | "pending";
type JobRow = Row & { id?: string; cwd?: string; status?: string; created_at?: string | null;
  updated_at?: string | null; duration_ms?: number | null; error?: string | null };
type ItemRow = Row & { job_id?: string; status?: string; duration_ms?: number | null; error?: string | null };
type ArtifactRow = Row & { cwd?: string; batch_id?: string; group_key?: string; version?: number;
  batch_title?: string | null; latest_verdict?: Verdict | null; latest_human_verdict?: Verdict | null;
  latest_vlm_verdict?: Verdict | null; latest_vlm_score?: number | null; pinned?: number;
  created_at?: string | null; updated_at?: string | null };
type ReviewRow = Row & { created_at?: string | null };

const ZERO_DURATION: AnalyticsDurationStats = { count: 0, avgMs: null, p50Ms: null, p95Ms: null, maxMs: null };
const VERDICTS: EvaluatedVerdict[] = ["pass", "revise", "reject"];
const terminalStatuses = new Set(["succeeded", "partial", "failed", "cancelled"]);

function emptyArtifacts(): AnalyticsArtifactStats {
  return { totalVersions: 0, groupCount: 0, reworkedGroupCount: 0, reworkRate: null,
    avgVersionsPerGroup: null, passedCount: 0, reviseCount: 0, rejectCount: 0, pendingCount: 0, pinnedCount: 0 };
}

function emptyAgreement(): AnalyticsVlmAgreementStats {
  const matrix = Object.fromEntries(VERDICTS.map(human => [human,
    Object.fromEntries(VERDICTS.map(vlm => [vlm, 0]))])) as VlmConfusionMatrix;
  return { pairedCount: 0, exactMatchCount: 0, exactAgreementRate: null, passMatchCount: 0,
    passAgreementRate: null, falsePositiveCount: 0, falseNegativeCount: 0,
    avgVlmScore: null, avgVlmScoreWhenHumanPass: null, avgVlmScoreWhenHumanRevise: null, matrix };
}

function isVerdict(value: unknown): value is Verdict {
  return value === "pass" || value === "revise" || value === "reject" || value === "pending";
}

function durationStats(values: number[]): AnalyticsDurationStats {
  if (!values.length) return { ...ZERO_DURATION };
  const sorted = [...values].sort((a, b) => a - b);
  const percentile = (fraction: number) => {
    const position = (sorted.length - 1) * fraction;
    const lower = Math.floor(position), upper = Math.ceil(position);
    return sorted[lower] + (sorted[upper] - sorted[lower]) * (position - lower);
  };
  return { count: sorted.length, avgMs: sorted.reduce((sum, value) => sum + value, 0) / sorted.length,
    p50Ms: percentile(0.5), p95Ms: percentile(0.95), maxMs: sorted[sorted.length - 1] };
}

function average(values: number[]): number | null {
  return values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : null;
}

function timestamp(row: { created_at?: string | null; updated_at?: string | null }) {
  return row.created_at ?? row.updated_at ?? null;
}

function firstLine(value: unknown) {
  if (typeof value !== "string") return "";
  let result = value.split(/\r?\n/, 1)[0].trim();
  result = result.replace(/((?:api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|password|passwd|authorization)\s*[:=]\s*)(?:Bearer\s+)?[^\s,;'"&]+/gi, "$1[REDACTED]")
    .replace(/\bBearer\s+[^\s,;]+/gi, "Bearer [REDACTED]")
    .replace(/(?:ghp_|gho_|github_pat_|sk-|AIza|xox[baprs]-)[A-Za-z0-9_-]+/g, "[REDACTED]")
    .replace(/[A-Za-z]:\\[^\s'":,;]+/g, "<path>")
    .replace(/(^|[\s'":=(])\/(?:Users|home|srv|var|etc|opt|tmp|root|mnt|data|workspace|app|private|Volumes|workspaces)\/[^\s'":,;)]+/gi, "$1<path>");
  const characters = Array.from(result);
  if (characters.length > 120) result = characters.slice(0, 119).join("") + "…";
  return result;
}

function scopedPath(value: unknown) {
  return typeof value === "string" ? path.resolve(value) : "";
}

export interface AnalyticsServiceOptions {
  agentDir: string;
  pathGuard?: Pick<PathGuard, "assertAllowedWorkspace">;
  listAllowedWorkspaces?: () => string[];
}

export class AnalyticsService {
  private readonly file: string;
  private db?: DatabaseSync;
  private closed = false;

  constructor(private readonly options: AnalyticsServiceOptions) {
    this.file = path.join(options.agentDir, "webui-workbench.sqlite");
  }

  private open() {
    if (this.closed || this.db) return this.db;
    if (!fs.existsSync(this.file)) return undefined;
    try {
      this.db = new DatabaseSync(this.file, { readOnly: true });
      return this.db;
    } catch {
      return undefined;
    }
  }

  private readTable<T extends Row>(name: string, required: string[]): T[] {
    const db = this.open();
    if (!db) return [];
    try {
      const found = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?").get(name);
      if (!found) return [];
      const columns = db.prepare(`PRAGMA table_info(${name})`).all() as Row[];
      const names = new Set(columns.map(column => String(column.name)));
      if (required.some(column => !names.has(column))) return [];
      return db.prepare(`SELECT * FROM ${name}`).all() as T[];
    } catch {
      return [];
    }
  }

  private async resolveCwd(cwd?: string): Promise<{ cwd: string | null; allowed?: Set<string> }> {
    if (cwd != null && cwd !== "") {
      if (typeof cwd !== "string") throw new ServerApiError("FORBIDDEN_PATH", "工作区无效", 403);
      if (this.options.pathGuard) {
        try {
          const allowedCwd = await this.options.pathGuard.assertAllowedWorkspace(cwd);
          return { cwd: path.resolve(allowedCwd) };
        } catch (error) {
          if (error instanceof ServerApiError) throw error;
          throw new ServerApiError("FORBIDDEN_PATH", "工作区无效", 403);
        }
      }
      try {
        const real = fs.realpathSync(cwd);
        if (!fs.statSync(real).isDirectory()) throw new Error("not a directory");
        return { cwd: path.resolve(real) };
      } catch {
        throw new ServerApiError("FORBIDDEN_PATH", "工作区无效", 403);
      }
    }
    const workspaces = this.options.listAllowedWorkspaces?.();
    if (!workspaces) return { cwd: null };
    const allowed = new Set<string>();
    for (const workspace of workspaces) {
      try { allowed.add(path.resolve(fs.realpathSync(workspace))); } catch { /* deleted workspace */ }
    }
    return { cwd: null, allowed };
  }

  async getAnalytics(params: { cwd?: string; days?: string | number | null } = {}): Promise<WorkbenchAnalyticsResponse> {
    const rawDays = params.days;
    let days: 7 | 30 | 90 | null = 30;
    if (rawDays === null || rawDays === undefined || rawDays === "") days = 30;
    else if (rawDays === "all") days = null;
    else if (rawDays === 7 || rawDays === "7") days = 7;
    else if (rawDays === 30 || rawDays === "30") days = 30;
    else if (rawDays === 90 || rawDays === "90") days = 90;
    else throw new ServerApiError("BAD_REQUEST", "时间窗参数无效", 400);

    const scope = await this.resolveCwd(params.cwd);
    const now = new Date();
    const nowIso = now.toISOString();
    const sinceIso = days === null ? null : new Date(now.getTime() - days * 86_400_000).toISOString();
    const isInWindow = (ts: string | null | undefined) =>
      sinceIso === null || (ts != null && ts >= sinceIso && ts <= nowIso);
    const jobsRaw = this.readTable<JobRow>("job_runs", ["id", "cwd", "status", "created_at", "updated_at", "duration_ms", "error"]);
    const itemsRaw = this.readTable<ItemRow>("job_items", ["job_id", "status", "duration_ms", "error"]);
    const artifactsRaw = this.readTable<ArtifactRow>("artifacts", ["cwd", "batch_id", "group_key", "version", "latest_verdict",
      "latest_human_verdict", "latest_vlm_verdict", "latest_vlm_score", "pinned", "created_at", "updated_at"]);
    const reviewsRaw = this.readTable<ReviewRow>("artifact_reviews", ["artifact_id", "created_at"]);
    const inScope = (rowCwd: unknown) => {
      const resolved = scopedPath(rowCwd);
      if (scope.cwd !== null) return resolved === scope.cwd;
      return !scope.allowed || scope.allowed.has(resolved);
    };
    const jobs = jobsRaw.filter(row => inScope(row.cwd) && isInWindow(timestamp(row)));
    const jobIds = new Set(jobs.map(job => String(job.id)));
    const items = itemsRaw.filter(item => jobIds.has(String(item.job_id)));
    const scopedArtifacts = artifactsRaw.filter(row => inScope(row.cwd));
    const artifactIds = new Set(scopedArtifacts.map(row => String(row.id)));
    const reviews = reviewsRaw.filter(row => artifactIds.has(String(row.artifact_id)) && isInWindow(row.created_at));
    const latestReview = new Map<string, string>();
    for (const review of reviews) {
      const id = String(review.artifact_id);
      if (review.created_at && review.created_at > (latestReview.get(id) ?? "")) latestReview.set(id, review.created_at);
    }
    const artifacts = scopedArtifacts.filter(row =>
      isInWindow(row.updated_at ?? row.created_at) || latestReview.has(String(row.id)));

    const statusCounts = { total: jobs.length, queued: 0, running: 0, succeeded: 0, partial: 0, failed: 0, cancelled: 0 };
    for (const job of jobs) if (Object.hasOwn(statusCounts, String(job.status)))
      statusCounts[String(job.status) as keyof Omit<typeof statusCounts, "total">]++;
    const doneItems = items.filter(item => item.status === "done").length;
    const failedItems = items.filter(item => item.status === "failed").length;
    const successDenominator = statusCounts.succeeded + statusCounts.partial + statusCounts.failed;
    const jobsResponse = { ...statusCounts, successRate: successDenominator ? statusCounts.succeeded / successDenominator * 100 : null,
      totalItems: items.length, doneItems, failedItems };
    const jobDuration = durationStats(jobs.filter(job => terminalStatuses.has(String(job.status)) &&
      typeof job.duration_ms === "number" && Number.isFinite(job.duration_ms) && job.duration_ms >= 0)
      .map(job => Number(job.duration_ms)));
    const itemDuration = durationStats(items.filter(item => (item.status === "done" || item.status === "failed") &&
      typeof item.duration_ms === "number" && Number.isFinite(item.duration_ms) && item.duration_ms >= 0)
      .map(item => Number(item.duration_ms)));

    const failures = new Map<string, AnalyticsFailureReason>();
    const addFailure = (source: "job" | "item", raw: unknown) => {
      const reason = firstLine(raw);
      if (!reason) return;
      const key = source + "\0" + reason;
      const item = failures.get(key);
      if (item) item.count++;
      else failures.set(key, { source, reason, count: 1 });
    };
    for (const job of jobs) if (job.status === "failed" || job.status === "partial") addFailure("job", job.error);
    for (const item of items) if (item.status === "failed") addFailure("item", item.error);
    const topFailures = [...failures.values()].sort((a, b) => b.count - a.count || a.source.localeCompare(b.source) || a.reason.localeCompare(b.reason)).slice(0, 6);

    const groups = new Map<string, ArtifactRow[]>();
    for (const artifact of artifacts) {
      const key = [artifact.cwd, artifact.batch_id, artifact.group_key].join("\0");
      const group = groups.get(key) ?? [];
      group.push(artifact);
      groups.set(key, group);
    }
    const latestOf = (versions: ArtifactRow[]) => [...versions].sort((a, b) => Number(b.version ?? 0) - Number(a.version ?? 0))[0];
    const latestGroups = [...groups.values()].map(versions => ({ versions, latest: latestOf(versions) }));
    const summarizeGroups = (selected: typeof latestGroups): AnalyticsArtifactStats => {
      const groupCount = selected.length;
      const totalVersions = selected.reduce((sum, group) => sum + group.versions.length, 0);
      const reworkedGroupCount = selected.filter(group => Math.max(...group.versions.map(row => Number(row.version ?? 0))) > 1).length;
      const counts = { passedCount: 0, reviseCount: 0, rejectCount: 0, pendingCount: 0 };
      for (const { latest } of selected) {
        if (latest.latest_verdict === "pass") counts.passedCount++;
        else if (latest.latest_verdict === "revise") counts.reviseCount++;
        else if (latest.latest_verdict === "reject") counts.rejectCount++;
        else counts.pendingCount++;
      }
      return { totalVersions, groupCount, reworkedGroupCount, reworkRate: groupCount ? reworkedGroupCount / groupCount * 100 : null,
        avgVersionsPerGroup: groupCount ? totalVersions / groupCount : null, ...counts,
        pinnedCount: selected.filter(group => group.versions.some(row => Number(row.pinned) === 1)).length };
    };
    const artifactStats = summarizeGroups(latestGroups);

    const scores = artifacts.filter(row => typeof row.latest_vlm_score === "number" && Number.isFinite(row.latest_vlm_score))
      .map(row => Number(row.latest_vlm_score));
    const humanPassScores = artifacts.filter(row => row.latest_human_verdict === "pass" && typeof row.latest_vlm_score === "number" && Number.isFinite(row.latest_vlm_score))
      .map(row => Number(row.latest_vlm_score));
    const humanReviseScores = artifacts.filter(row => (row.latest_human_verdict === "revise" || row.latest_human_verdict === "reject") &&
      typeof row.latest_vlm_score === "number" && Number.isFinite(row.latest_vlm_score)).map(row => Number(row.latest_vlm_score));
    const agreement = emptyAgreement();
    agreement.avgVlmScore = average(scores);
    agreement.avgVlmScoreWhenHumanPass = average(humanPassScores);
    agreement.avgVlmScoreWhenHumanRevise = average(humanReviseScores);
    for (const row of artifacts) {
      const human = row.latest_human_verdict, vlm = row.latest_vlm_verdict;
      if (!VERDICTS.includes(human as EvaluatedVerdict) || !VERDICTS.includes(vlm as EvaluatedVerdict)) continue;
      const h = human as EvaluatedVerdict, v = vlm as EvaluatedVerdict;
      agreement.pairedCount++;
      agreement.matrix[h][v]++;
      if (h === v) agreement.exactMatchCount++;
      if ((h === "pass") === (v === "pass")) agreement.passMatchCount++;
      if (v === "pass" && h !== "pass") agreement.falsePositiveCount++;
      if (v !== "pass" && h === "pass") agreement.falseNegativeCount++;
    }
    agreement.exactAgreementRate = agreement.pairedCount ? agreement.exactMatchCount / agreement.pairedCount * 100 : null;
    agreement.passAgreementRate = agreement.pairedCount ? agreement.passMatchCount / agreement.pairedCount * 100 : null;

    const batchGroups = new Map<string, typeof latestGroups>();
    for (const entry of latestGroups) {
      const key = [entry.latest.cwd, entry.latest.batch_id].join("\0");
      const batch = batchGroups.get(key) ?? [];
      batch.push(entry);
      batchGroups.set(key, batch);
    }
    const batches: AnalyticsBatchRow[] = [...batchGroups.values()].map(selected => {
      const first = selected[0].latest;
      const stats = summarizeGroups(selected);
      const selectedArtifacts = selected.map(group => group.latest);
      const batchAgreement = emptyAgreement();
      for (const row of selectedArtifacts) {
        const human = row.latest_human_verdict, vlm = row.latest_vlm_verdict;
        if (VERDICTS.includes(human as EvaluatedVerdict) && VERDICTS.includes(vlm as EvaluatedVerdict)) {
          batchAgreement.pairedCount++;
          if (human === vlm) batchAgreement.exactMatchCount++;
        }
      }
      const updatedAt = selected.flatMap(group => group.versions.flatMap(row => [
        row.updated_at ?? row.created_at ?? "", latestReview.get(String(row.id)) ?? "",
      ])).filter(isInWindow).sort().at(-1) || "";
      return { batchId: String(first.batch_id ?? ""), cwd: String(first.cwd ?? ""), title: String(first.batch_title || first.batch_id || ""),
        ...stats, avgVlmScore: average(selectedArtifacts.filter(row => typeof row.latest_vlm_score === "number" && Number.isFinite(row.latest_vlm_score))
          .map(row => Number(row.latest_vlm_score))), pairedCount: batchAgreement.pairedCount,
        exactAgreementRate: batchAgreement.pairedCount ? batchAgreement.exactMatchCount / batchAgreement.pairedCount * 100 : null,
        updatedAt };
    }).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, 12);

    const trend = new Map<string, AnalyticsDailyTrendPoint>();
    const point = (date: string) => {
      let value = trend.get(date);
      if (!value) { value = { date, jobsTotal: 0, jobsFailed: 0, artifactVersions: 0, reviewsCount: 0 }; trend.set(date, value); }
      return value;
    };
    for (const job of jobs) {
      const date = timestamp(job)?.slice(0, 10);
      if (date) { const value = point(date); value.jobsTotal++; if (job.status === "failed") value.jobsFailed++; }
    }
    for (const artifact of scopedArtifacts) {
      if (!isInWindow(artifact.created_at)) continue;
      const date = artifact.created_at?.slice(0, 10);
      if (date) point(date).artifactVersions++;
    }
    for (const review of reviews) {
      const date = review.created_at?.slice(0, 10);
      if (date) point(date).reviewsCount++;
    }
    const dailyTrend = [...trend.values()].sort((a, b) => b.date.localeCompare(a.date)).slice(0, 30).sort((a, b) => a.date.localeCompare(b.date));
    return { cwd: scope.cwd, days, generatedAt: nowIso, jobs: jobsResponse,
      jobDuration, itemDuration, topFailures, artifacts: artifactStats, vlmAgreement: agreement, batches, dailyTrend };
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    try { this.db?.close(); } catch { /* idempotent */ }
    this.db = undefined;
  }
}
