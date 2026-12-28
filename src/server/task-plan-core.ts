import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import {
  extractPlanSnapshotFromToolResult, parseTaskPlanSnapshot, summarizePlanProgress,
  type PlanPhase, type PlanStep, type PlanStepStatus, type TaskPlanSnapshot,
} from "../shared/plan.js";

export const PLAN_CUSTOM_ENTRY_TYPE = "webui-plan";
export const MAX_PLAN_PHASES = 8;
export const MAX_STEPS_PER_PHASE = 12;
export const MAX_PLAN_STEPS = 40;
export const MAX_TITLE_LEN = 120;
export const MAX_SUMMARY_LEN = 400;
export const MAX_STEP_TITLE_LEN = 160;
export const MAX_NOTE_LEN = 240;

export function normalizePlanStatus(raw: unknown): PlanStepStatus | null {
  switch (typeof raw === "string" && raw.trim().toLowerCase()) {
    case "pending": case "todo": return "pending";
    case "in_progress": case "in-progress": case "running": case "active": return "in_progress";
    case "completed": case "done": return "done";
    case "skipped": return "skipped";
    case "failed": return "failed";
    default: return null;
  }
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("请提供有效的计划、阶段或步骤对象");
  return value as Record<string, unknown>;
}

function list(value: unknown, name: string, max: number, required = false): unknown[] {
  if (!required && value === undefined) return [];
  if (!Array.isArray(value) || (required && !value.length)) throw new Error(name + "必须是非空数组");
  if (value.length > max) throw new Error(name + "不能超过 " + max + " 项");
  return value;
}

function text(value: unknown, name: string, max = Infinity): string {
  if (typeof value !== "string" || !value.trim()) throw new Error(name + "不能为空");
  const trimmed = value.trim();
  if (trimmed.length > max) throw new Error(name + "不能超过 " + max + " 个字符");
  return trimmed;
}

function optional(target: { summary?: string; note?: string }, key: "summary" | "note", value: unknown) {
  if (value === undefined) return;
  if (value === null || (typeof value === "string" && !value.trim())) delete target[key];
  else target[key] = key === "note" ? text(value, "备注", MAX_NOTE_LEN) : text(value, "摘要", MAX_SUMMARY_LEN);
}

function unique(ids: Set<string>, raw: unknown, prefix: string) {
  let id = typeof raw === "string" ? raw.trim() : "";
  let n = ids.size + 1;
  while (!id || ids.has(id)) id = prefix + n++;
  ids.add(id);
  return id;
}

function editStep(step: PlanStep, input: Record<string, unknown>) {
  if (input.title !== undefined) step.title = text(input.title, "步骤标题", MAX_STEP_TITLE_LEN);
  if (input.status !== undefined) {
    const status = normalizePlanStatus(input.status);
    if (!status) throw new Error("无效的步骤状态");
    step.status = status;
  }
  optional(step, "note", input.note);
}

function builder(phases: PlanPhase[]) {
  const phaseIds = new Set(phases.map(p => p.id));
  const stepIds = new Set(phases.flatMap(p => p.steps.map(s => s.id)));

  function appendStep(value: unknown, phase?: PlanPhase) {
    const input = typeof value === "string" ? { title: value } : record(value);
    if (!phase) {
      const id = input.phaseId === undefined ? phases.at(-1)?.id : text(input.phaseId, "阶段 ID");
      phase = phases.find(p => p.id === id);
      if (!phase) throw new Error(`找不到阶段 ${id}，可用阶段 ID：${[...phaseIds].join("、")}`);
    }
    if (phase.steps.length >= MAX_STEPS_PER_PHASE) throw new Error(`每阶段步骤不能超过 ${MAX_STEPS_PER_PHASE} 项`);
    if (stepIds.size >= MAX_PLAN_STEPS) throw new Error(`计划总步骤不能超过 ${MAX_PLAN_STEPS} 项`);
    const step: PlanStep = {
      id: unique(stepIds, input.id, "s"),
      title: text(input.title, "步骤标题", MAX_STEP_TITLE_LEN),
      status: "pending",
    };
    editStep(step, input);
    phase.steps.push(step);
  }

  function appendPhase(value: unknown) {
    const input = record(value);
    const phase: PlanPhase = {
      id: unique(phaseIds, input.id, "phase-"),
      title: text(input.title, "阶段标题", MAX_TITLE_LEN),
      steps: [],
    };
    optional(phase, "summary", input.summary);
    for (const step of list(input.steps, "每阶段步骤", MAX_STEPS_PER_PHASE, true)) appendStep(step, phase);
    phases.push(phase);
  }
  return { appendPhase, appendStep };
}

export function normalizePlanSetInput(
  raw: unknown,
  existingPlan?: TaskPlanSnapshot | null,
  maxRevisionForId?: number,
): TaskPlanSnapshot {
  const input = record(raw);
  const planId = input.planId === undefined ? "plan-" + randomUUID().slice(0, 8) : text(input.planId, "计划 ID");
  const prevRevision =
    input.planId !== undefined
      ? Math.max(existingPlan?.planId === planId ? existingPlan.revision : 0, maxRevisionForId ?? 0)
      : 0;
  const plan: TaskPlanSnapshot = {
    version: 1, planId, title: text(input.title, "计划标题", MAX_TITLE_LEN), phases: [],
    revision: prevRevision > 0 ? prevRevision + 1 : 1,
    updatedAt: new Date().toISOString(),
  };
  optional(plan, "summary", input.summary);
  const phases = input.phases === undefined ? [{ title: "执行步骤", steps: input.steps }] : input.phases;
  const { appendPhase } = builder(plan.phases);
  list(phases, "计划阶段", MAX_PLAN_PHASES, true).forEach(appendPhase);
  return plan;
}

export function applyPlanUpdate(current: TaskPlanSnapshot, raw: unknown): { plan: TaskPlanSnapshot; changedStepIds: string[] } {
  const input = record(raw);
  if (typeof input.planId === "string" && input.planId.trim() && input.planId.trim() !== current.planId)
    throw new Error("计划 ID 不匹配，当前计划为 " + current.planId);
  const plan = structuredClone(current);
  const single = input.updates === undefined && input.stepId !== undefined;
  if (!single && input.title !== undefined) plan.title = text(input.title, "计划标题", MAX_TITLE_LEN);
  optional(plan, "summary", input.summary);
  const steps = new Map(plan.phases.flatMap(p => p.steps.map(s => [s.id, s] as const)));
  for (const value of single ? [input] : list(input.updates, "步骤更新", Infinity)) {
    const update = record(value);
    const id = text(update.stepId, "步骤 ID");
    const step = steps.get(id);
    if (!step) throw new Error(`找不到步骤 ${id}，可用步骤 ID：${[...steps.keys()].join("、")}`);
    editStep(step, update);
  }
  const { appendPhase, appendStep } = builder(plan.phases);
  const additions = list(input.addPhases, "新增阶段", MAX_PLAN_PHASES);
  if (plan.phases.length + additions.length > MAX_PLAN_PHASES) throw new Error(`计划阶段不能超过 ${MAX_PLAN_PHASES} 项`);
  additions.forEach(appendPhase);
  for (const item of list(input.addSteps, "每次新增步骤", 10)) appendStep(item);
  if (isDeepStrictEqual(plan, current)) return { plan: current, changedStepIds: [] };
  const changedStepIds = plan.phases.flatMap((phase, i) =>
    phase.steps.filter((step, j) => !isDeepStrictEqual(step, current.phases[i]?.steps[j])).map(step => step.id));
  plan.revision++;
  plan.updatedAt = new Date().toISOString();
  return { plan, changedStepIds };
}

export function latestSnapshot(current: TaskPlanSnapshot | null, next: TaskPlanSnapshot | null) {
  return !next || (current?.planId === next.planId && current.revision > next.revision) ? current : next;
}

export function findMaxPlanRevisionFromBranch(entries: readonly unknown[], planId: string): number {
  let maxRevision = 0;
  for (const value of entries) {
    const entry = value as { type?: unknown; customType?: unknown; data?: unknown; message?: { role?: unknown } };
    let candidate: TaskPlanSnapshot | null = null;
    if (entry?.type === "custom" && entry.customType === PLAN_CUSTOM_ENTRY_TYPE)
      candidate = parseTaskPlanSnapshot(entry.data);
    else if (entry?.type === "message" && entry.message?.role === "toolResult")
      candidate = extractPlanSnapshotFromToolResult(entry.message);
    if (candidate && candidate.planId === planId && candidate.revision > maxRevision) {
      maxRevision = candidate.revision;
    }
  }
  return maxRevision;
}

export function restoreLatestPlanFromBranch(entries: readonly unknown[]): TaskPlanSnapshot | null {
  let latest: TaskPlanSnapshot | null = null;
  for (const value of entries) {
    const entry = value as { type?: unknown; customType?: unknown; data?: unknown; message?: { role?: unknown } };
    if (entry?.type === "custom" && entry.customType === PLAN_CUSTOM_ENTRY_TYPE)
      latest = latestSnapshot(latest, parseTaskPlanSnapshot(entry.data));
    if (entry?.type === "message" && entry.message?.role === "toolResult")
      latest = latestSnapshot(latest, extractPlanSnapshotFromToolResult(entry.message));
  }
  return latest;
}

export function formatPlanSummary(plan: TaskPlanSnapshot, action: "set" | "update", changedStepIds?: string[]): string {
  const p = summarizePlanProgress(plan);
  const labels = { pending: "待执行", in_progress: "进行中", done: "已完成", skipped: "已跳过", failed: "失败" };
  const lines = [`${action === "set" ? "制定计划" : "更新计划"}：${plan.title}（${plan.planId}）`,
    `已完成 ${p.done + p.skipped}/${p.total}，跳过 ${p.skipped}，失败 ${p.failed}`];
  if (plan.summary) lines.push(plan.summary);
  if (changedStepIds?.length) lines.push("变更步骤：" + changedStepIds.join("、"));
  for (const phase of plan.phases) {
    lines.push(`[${phase.id}] ${phase.title}${phase.summary ? "：" + phase.summary : ""}`);
    for (const s of phase.steps) lines.push(`[${s.id}] ${labels[s.status]} ${s.title}${s.note ? "（" + s.note + "）" : ""}`);
  }
  return lines.join("\n");
}
