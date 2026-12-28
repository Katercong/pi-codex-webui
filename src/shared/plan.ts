/**
 * 多阶段自主规划共享契约：PlanStep / PlanPhase / TaskPlanSnapshot / PlanProgressSummary。
 * 字段统一 camelCase，前后端共用解析与进度统计逻辑以防漂移。
 */

export type PlanStepStatus = "pending" | "in_progress" | "done" | "skipped" | "failed";

export interface PlanStep {
  id: string;
  title: string;
  status: PlanStepStatus;
  note?: string;
}

export interface PlanPhase {
  id: string;
  title: string;
  summary?: string;
  steps: PlanStep[];
}

export interface TaskPlanSnapshot {
  version: 1;
  planId: string;
  title: string;
  summary?: string;
  phases: PlanPhase[];
  updatedAt: string;
  revision: number;
}

export interface PlanProgressSummary {
  total: number;
  done: number;
  inProgress: number;
  pending: number;
  skipped: number;
  failed: number;
  percent: number;
  state: "pending" | "in_progress" | "done" | "failed";
}

const VALID_PLAN_STEP_STATUSES = new Set<PlanStepStatus>([
  "pending",
  "in_progress",
  "done",
  "skipped",
  "failed",
]);

const MAX_PLAN_PHASES = 8;
const MAX_PLAN_STEPS = 40;

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function asTrimmedString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function isPlanStepStatus(value: unknown): value is PlanStepStatus {
  return typeof value === "string" && VALID_PLAN_STEP_STATUSES.has(value as PlanStepStatus);
}

/**
 * 严格校验并规范化 `TaskPlanSnapshot`，返回深拷贝；不合法输入返回 `null`。
 * 使用 `Set` 检查 ID 唯一性以规避 `Object.prototype` 原型键冲突。
 */
export function parseTaskPlanSnapshot(raw: unknown): TaskPlanSnapshot | null {
  if (!isRecord(raw)) return null;
  if (raw.version !== 1) return null;

  const planId = asTrimmedString(raw.planId);
  const title = asTrimmedString(raw.title);
  const updatedAt = asTrimmedString(raw.updatedAt);
  const revision = raw.revision;

  if (!planId || !title || !updatedAt) return null;
  if (typeof revision !== "number" || !Number.isInteger(revision) || revision < 1) return null;
  if (!Array.isArray(raw.phases) || raw.phases.length < 1 || raw.phases.length > MAX_PLAN_PHASES) {
    return null;
  }

  const summary = asTrimmedString(raw.summary) ?? undefined;
  const seenPhaseIds = new Set<string>();
  const seenStepIds = new Set<string>();
  const phases: PlanPhase[] = [];
  let totalSteps = 0;

  for (const rawPhase of raw.phases) {
    if (!isRecord(rawPhase)) return null;
    const phaseId = asTrimmedString(rawPhase.id);
    const phaseTitle = asTrimmedString(rawPhase.title);
    if (!phaseId || !phaseTitle || seenPhaseIds.has(phaseId)) return null;
    if (!Array.isArray(rawPhase.steps) || rawPhase.steps.length < 1) return null;
    seenPhaseIds.add(phaseId);

    const phaseSummary = asTrimmedString(rawPhase.summary) ?? undefined;
    const steps: PlanStep[] = [];
    for (const rawStep of rawPhase.steps) {
      if (!isRecord(rawStep)) return null;
      const stepId = asTrimmedString(rawStep.id);
      const stepTitle = asTrimmedString(rawStep.title);
      if (!stepId || !stepTitle || seenStepIds.has(stepId)) return null;
      if (!isPlanStepStatus(rawStep.status)) return null;
      seenStepIds.add(stepId);

      const note = asTrimmedString(rawStep.note) ?? undefined;
      steps.push({
        id: stepId,
        title: stepTitle,
        status: rawStep.status,
        ...(note ? { note } : {}),
      });
      totalSteps += 1;
      if (totalSteps > MAX_PLAN_STEPS) return null;
    }

    phases.push({
      id: phaseId,
      title: phaseTitle,
      ...(phaseSummary ? { summary: phaseSummary } : {}),
      steps,
    });
  }

  if (totalSteps < 1) return null;

  return {
    version: 1,
    planId,
    title,
    ...(summary ? { summary } : {}),
    phases,
    updatedAt,
    revision,
  };
}

/**
 * 从 `tool_execution_end` 的 `result` 对象或 JSONL `toolResult` 消息中提取计划快照。
 */
export function extractPlanSnapshotFromToolResult(result: unknown): TaskPlanSnapshot | null {
  if (!isRecord(result)) return null;
  const details = isRecord(result.details) ? result.details : null;
  if (!details || details.kind !== "taskPlan") return null;
  return parseTaskPlanSnapshot(details.plan);
}

/**
 * 统计计划各状态步骤数、整体百分比与汇总状态。
 * `done` 与 `skipped` 均视为终态计入已完成百分比。
 */
export function summarizePlanProgress(plan: TaskPlanSnapshot): PlanProgressSummary {
  let total = 0;
  let done = 0;
  let inProgress = 0;
  let pending = 0;
  let skipped = 0;
  let failed = 0;

  for (const phase of plan.phases) {
    for (const step of phase.steps) {
      total += 1;
      switch (step.status) {
        case "done":
          done += 1;
          break;
        case "in_progress":
          inProgress += 1;
          break;
        case "skipped":
          skipped += 1;
          break;
        case "failed":
          failed += 1;
          break;
        default:
          pending += 1;
          break;
      }
    }
  }

  const finishedCount = done + skipped;
  const percent = total > 0 ? Math.round((finishedCount / total) * 100) : 0;

  let state: PlanProgressSummary["state"];
  if (inProgress > 0) {
    state = "in_progress";
  } else if (failed > 0) {
    state = "failed";
  } else if (total > 0 && finishedCount === total) {
    state = "done";
  } else if (finishedCount > 0 && pending > 0) {
    state = "in_progress";
  } else {
    state = "pending";
  }

  return { total, done, inProgress, pending, skipped, failed, percent, state };
}
