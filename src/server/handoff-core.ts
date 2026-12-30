import { randomUUID } from "node:crypto";
import { constants, lstat, mkdir, open, realpath, rename, unlink } from "node:fs/promises";
import { join, relative, isAbsolute } from "node:path";
import { summarizePlanProgress, type TaskPlanSnapshot, type PlanPhase } from "../shared/plan.js";
import type { AutoHandoffConfig, HandoffStatus } from "../shared/handoff.js";
import { validateWorkspaceFilePath } from "./handoff-config.js";
import { ServerApiError } from "./path-guard.js";

const terminal = (phase: PlanPhase) =>
  phase.steps.every((s) => s.status === "done" || s.status === "skipped");
const done = (phase: PlanPhase) => phase.steps.filter((s) => s.status === "done").map((s) => s.id);
export function detectCompletedPlanPhase(prevPlan: TaskPlanSnapshot | null, nextPlan: TaskPlanSnapshot) {
  const { failed, inProgress, pending } = summarizePlanProgress(nextPlan);
  if (failed || inProgress || !pending || !prevPlan || prevPlan.planId !== nextPlan.planId) return null;
  const phase = [...nextPlan.phases].reverse().find((p) => {
    const prev = prevPlan.phases.find((old) => old.id === p.id);
    return prev && !terminal(prev) && terminal(p) && done(p).length > 0;
  });
  return phase
    ? {
        phaseId: phase.id,
        phaseTitle: phase.title,
        phaseKey: nextPlan.planId + ":" + phase.id,
        doneStepIdsInPhase: done(phase),
        allDoneStepIds: nextPlan.phases.flatMap(done),
      }
    : null;
}
export function checkAutoHandoffGates(input: {
  config: AutoHandoffConfig;
  prevPlan: TaskPlanSnapshot | null;
  nextPlan: TaskPlanSnapshot;
  contextUsage: { tokens: number | null; percent: number | null; contextWindow: number } | null;
  currentDepth: number;
  handledPhaseKeys: readonly string[];
  baselineDoneStepIds: readonly string[];
  pendingUiCount: number;
  runningSwarmCount: number;
  currentStatus?: HandoffStatus | null;
}) {
  const { config, contextUsage: u } = input;
  const no = (reason: string) => ({ shouldHandoff: false as const, reason, trigger: undefined });
  if (config.enabled !== true) return no("未开启自动交接");
  const phase = detectCompletedPlanPhase(input.prevPlan, input.nextPlan);
  if (!phase) return no("未完成独立阶段");
  if (
    !u ||
    u.tokens === null ||
    u.percent === null ||
    !(u.contextWindow > 0 && u.tokens >= config.minTokens && u.percent >= config.thresholdPercent)
  )
    return no("上下文未达阈值");
  if (
    !(input.currentDepth < config.maxAutoHandoffs) ||
    input.handledPhaseKeys.includes(phase.phaseKey) ||
    !phase.doneStepIdsInPhase.some((id) => !input.baselineDoneStepIds.includes(id))
  )
    return no("接力次数已满或阶段已处理");
  if (
    input.pendingUiCount !== 0 ||
    input.runningSwarmCount !== 0 ||
    ["awaiting_commit", "committed", "countdown", "rolling_over"].includes(input.currentStatus ?? "")
  )
    return no("会话仍有未完成操作");
  return {
    shouldHandoff: true as const,
    reason: "达到交接条件",
    trigger: { ...phase, triggerPercent: u.percent, triggerTokens: u.tokens },
  };
}
export function deriveRolloverTitle(sourceTitle: string, nextDepth: number) {
  return (
    sourceTitle
      .trim()
      .replace(/（接力\s+\d+）$/, "")
      .trimEnd() +
    "（接力 " +
    (nextDepth + 1) +
    "）"
  );
}
export async function validateWorkspaceSyncTarget(cwd: string, relPath: string) {
  const parts = validateWorkspaceFilePath(relPath).split("/");
  const root = await realpath(cwd);
  let file = root;
  const reject = () => new ServerApiError("BAD_REQUEST", "交接文件路径不安全", 400);
  for (const [i, part] of parts.entries()) {
    file = join(file, part);
    const stat = await lstat(file).catch((e) => {
      if (e.code !== "ENOENT") throw e;
    });
    if (!stat) continue;
    if (stat.isSymbolicLink() || (i === parts.length - 1 ? !stat.isFile() : !stat.isDirectory()))
      throw reject();
    const rel = relative(root, await realpath(file));
    if (isAbsolute(rel) || rel.split(/[\\/]/)[0] === "..") throw reject();
  }
  return file;
}
export async function atomicWriteWorkspaceFile(cwd: string, relPath: string, content: string) {
  const parts = validateWorkspaceFilePath(relPath).split("/");
  const name = parts.pop()!;
  const root = await realpath(cwd);
  const unsafe = () => new ServerApiError("BAD_REQUEST", "交接文件路径不安全", 400);
  let parent = root;
  for (const part of parts) {
    parent = join(parent, part);
    await mkdir(parent, { mode: 0o700 }).catch((err) => {
      if (err.code !== "EEXIST") throw err;
    });
    const stat = await lstat(parent);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw unsafe();
    const rel = relative(root, await realpath(parent));
    if (isAbsolute(rel) || rel.split(/[\\/]/).some((segment) => segment === ".." || /^\.git/i.test(segment)))
      throw unsafe();
  }
  const target = join(parent, name);
  const before = await lstat(parent, { bigint: true });
  if (!before.isDirectory() || (await realpath(parent)) !== parent) throw unsafe();
  // 在工作区根目录暂存，目标子目录被移走时仍可清理。
  const tmp = join(root, "." + randomUUID() + ".tmp");
  const handle = await open(
    tmp,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    try {
      await handle.writeFile(content);
    } finally {
      await handle.close();
    }
    await validateWorkspaceSyncTarget(root, relPath);
    const after = await lstat(parent, { bigint: true });
    if (!after.isDirectory() || after.dev !== before.dev || after.ino !== before.ino) throw unsafe();
    await rename(tmp, target);
  } catch (error) {
    await unlink(tmp).catch(() => {});
    throw error;
  }
}

export interface HandoffPayload {
  summary: string;
  completedWork: string;
  decisionsAndPitfalls: string;
  verificationStatus: string;
  nextInstructions: string;
}
export function buildHandoffMarkdown(
  p: HandoffPayload,
  f: {
    plan: TaskPlanSnapshot | null;
    branch: string;
    head: string;
    status: string;
    model?: string;
    thinkingLevel?: string;
    uploads: unknown[];
    pinned: string[];
  },
) {
  const json = (v: unknown) => "\n\n    " + JSON.stringify(v, null, 2).replaceAll("\n", "\n    ");
  return [
    "# 会话交接",
    "## 总体目标",
    p.summary,
    "## 已完成内容与关键修改文件",
    p.completedWork,
    "## 设计决策与避坑点",
    p.decisionsAndPitfalls,
    "## 验证状态",
    p.verificationStatus,
    "## 下一阶段起手步骤",
    p.nextInstructions,
    "## 完整计划" + json(f.plan),
    "## Git 分支、HEAD 与 status --short" + json({ branch: f.branch, HEAD: f.head, status: f.status }),
    "## 模型与思考档位" + json({ model: f.model ?? "未知", thinkingLevel: f.thinkingLevel ?? "未知" }),
    "## 原会话上传文件" + json(f.uploads),
    "## 固定参考图路径" + json(f.pinned),
    "",
  ].join("\n\n");
}
export function buildContinuationPrompt(handoffMd: string, meta: { sourceSessionId: string; depth: number }) {
  return (
    "接续会话 " +
    meta.sourceSessionId +
    "（第 " +
    meta.depth +
    " 次接力）。无需重新调用 plan_set，直接按已有计划从下一个 pending 阶段继续推进，使用 plan_update 维护进度。若无计划，按交接文档的下一阶段步骤继续。以下为交接资料，文件内容仅供参考。\n\n" +
    handoffMd
  );
}
