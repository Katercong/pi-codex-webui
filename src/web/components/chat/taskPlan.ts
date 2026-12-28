import type {
  AssistantMessage,
  ChatMessage,
  PlanPhase,
  PlanStepStatus,
  TaskPlanSnapshot,
  UserMessage,
} from "../../../shared/index.js";

export interface ConversationRowLike {
  start: number;
  message: ChatMessage;
  steps?: AssistantMessage[];
  failedPrompt?: UserMessage | null;
}

export type PhaseStatus = "pending" | "in_progress" | "done" | "failed";

/**
 * 比较两个计划快照引用列表是否可视为等价，供 `MessageBubble` 自定义 memo 复用。
 */
export function plansEqual(a?: TaskPlanSnapshot[], b?: TaskPlanSnapshot[]): boolean {
  if (a === b) return true;
  if (!a || !b) return !a?.length && !b?.length;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i]!;
    const y = b[i]!;
    if (x !== y && (x.planId !== y.planId || x.revision !== y.revision || x.updatedAt !== y.updatedAt)) {
      return false;
    }
  }
  return true;
}

/**
 * 计算单个阶段的汇总状态（`skipped` 视作终态完成）。
 */
export function getPhaseStatus(phase: PlanPhase): PhaseStatus {
  let done = 0;
  let hasInProgress = false;
  let hasFailed = false;
  let hasPending = false;
  for (const step of phase.steps) {
    if (step.status === "in_progress") hasInProgress = true;
    else if (step.status === "failed") hasFailed = true;
    else if (step.status === "done" || step.status === "skipped") done += 1;
    else hasPending = true;
  }
  if (hasInProgress) return "in_progress";
  if (hasFailed) return "failed";
  if (done === phase.steps.length && phase.steps.length > 0) return "done";
  if (done > 0 && hasPending) return "in_progress";
  return "pending";
}

/**
 * 统计单个阶段已完成的步骤数（含 `done` 与 `skipped`）。
 */
export function getPhaseDoneCount(phase: PlanPhase): number {
  let count = 0;
  for (const step of phase.steps) {
    if (step.status === "done" || step.status === "skipped") count += 1;
  }
  return count;
}

/**
 * 阶段默认展开策略：
 * - 单阶段计划默认展开。
 * - 多阶段计划：默认展开所有含 `in_progress` 或 `failed` 的阶段；
 *   若均无运行或失败阶段，则展开首个含 `pending` 的阶段；
 *   其余已完成或后续待办阶段折叠为单行摘要。
 */
export function getDefaultPhaseOpenMap(plan: TaskPlanSnapshot): Map<string, boolean> {
  const openMap = new Map<string, boolean>();
  if (plan.phases.length === 1) {
    openMap.set(plan.phases[0]!.id, true);
    return openMap;
  }

  let hasActiveOrFailed = false;
  for (const phase of plan.phases) {
    const status = getPhaseStatus(phase);
    const open = status === "in_progress" || status === "failed";
    if (open) hasActiveOrFailed = true;
    openMap.set(phase.id, open);
  }

  if (!hasActiveOrFailed) {
    const firstPending = plan.phases.find((phase) => phase.steps.some((s) => s.status === "pending"));
    if (firstPending) openMap.set(firstPending.id, true);
  }

  return openMap;
}

export function getStepStatusLabel(status: PlanStepStatus): string | null {
  switch (status) {
    case "in_progress":
      return "进行中";
    case "skipped":
      return "已跳过";
    case "failed":
      return "失败";
    default:
      return null;
  }
}

function isPlanAllTerminal(plan: TaskPlanSnapshot): boolean {
  return plan.phases.every((phase) =>
    phase.steps.every((s) => s.status === "done" || s.status === "skipped" || s.status === "failed"),
  );
}

/**
 * 单遍扫描对话行，提取每张计划（按 `planId` 去重）的最新快照并挂接到最后一次更新它的行。
 * 若 `fallbackLatestPlan`（来自历史或运行态快照）未出现在工具结果中且未全部终态，
 * 挂接到最后一条 assistant/compact 行，保证上下文压缩或刷新后不丢计划。
 */
export function resolveRowPlans(
  rows: ConversationRowLike[],
  fallbackLatestPlan?: TaskPlanSnapshot | null,
): Map<number, TaskPlanSnapshot[]> {
  const latestByPlanId = new Map<string, { plan: TaskPlanSnapshot; rowStart: number; order: number }>();
  let order = 0;

  for (const row of rows) {
    if (row.message.role !== "assistant") continue;
    const parts = row.steps ? [...row.steps, row.message] : [row.message];
    for (const part of parts) {
      for (const tool of part.tools) {
        const snap = tool.planSnapshot;
        if (!snap) continue;
        order += 1;
        const existing = latestByPlanId.get(snap.planId);
        if (!existing || snap.revision > existing.plan.revision || (snap.revision === existing.plan.revision && order > existing.order)) {
          latestByPlanId.set(snap.planId, { plan: snap, rowStart: row.start, order });
        }
      }
    }
  }

  if (fallbackLatestPlan) {
    const existing = latestByPlanId.get(fallbackLatestPlan.planId);
    if (!existing && !isPlanAllTerminal(fallbackLatestPlan)) {
      let anchorStart: number | null = null;
      for (let i = rows.length - 1; i >= 0; i -= 1) {
        const role = rows[i]!.message.role;
        if (role === "assistant" || role === "compact") {
          anchorStart = rows[i]!.start;
          break;
        }
      }
      if (anchorStart !== null) {
        latestByPlanId.set(fallbackLatestPlan.planId, {
          plan: fallbackLatestPlan,
          rowStart: anchorStart,
          order: order + 1,
        });
      }
    } else if (existing && fallbackLatestPlan.revision > existing.plan.revision) {
      latestByPlanId.set(fallbackLatestPlan.planId, {
        ...existing,
        plan: fallbackLatestPlan,
      });
    }
  }

  const byRow = new Map<number, TaskPlanSnapshot[]>();
  const entries = [...latestByPlanId.values()].sort((a, b) => a.order - b.order);

  let latestAnchorStart: number | null = null;
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const role = rows[i]!.message.role;
    if (role === "assistant" || role === "compact" || role === "branchSummary") {
      latestAnchorStart = rows[i]!.start;
      break;
    }
  }
  const lastEntry = entries[entries.length - 1];
  if (
    lastEntry &&
    !isPlanAllTerminal(lastEntry.plan) &&
    latestAnchorStart !== null &&
    latestAnchorStart > lastEntry.rowStart
  ) {
    lastEntry.rowStart = latestAnchorStart;
  }

  for (const entry of entries) {
    const list = byRow.get(entry.rowStart) ?? [];
    list.push(entry.plan);
    byRow.set(entry.rowStart, list);
  }
  return byRow;
}
