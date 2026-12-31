import {
  parseOrchestratorRuntimeState,
  type OrchestratorPhase,
  type OrchestratorConfig,
} from "../shared/orchestrator.js";
import { evaluateToolCallPermission } from "./permission-guard.js";
function record(x: unknown): Record<string, unknown> {
  return x && typeof x === "object" ? (x as Record<string, unknown>) : {};
}
export function isOrchestratorModel(model: unknown) {
  const m = record(model);
  return (
    m.provider === "orchestrator" && (m.modelId ?? m.id) === "orchestrator"
  );
}
export function orchestratorEntryState(raw: unknown) {
  const e = record(raw),
    data = record(e.data);
  return e.type === "custom" &&
    e.customType === "pi.virtual-model-state" &&
    isOrchestratorModel(data)
    ? parseOrchestratorRuntimeState(data.state)
    : undefined;
}
export function phaseBoundary(raw: unknown): OrchestratorPhase | null {
  const m = record(raw);
  if (m.role === "user") return "plan";
  if (m.role !== "toolResult" || m.isError === true) return null;
  return m.toolName === "exit_plan_mode"
    ? "execute"
    : m.toolName === "hand_back_to_planner"
      ? "review"
      : null;
}
export function deriveOrchestratorPhaseFromMessages(
  messages: readonly unknown[],
): OrchestratorPhase {
  for (let i = messages.length - 1; i >= 0; i--) {
    const entry = record(messages[i]);
    const phase = phaseBoundary(
      entry.type === "message" ? entry.message : entry,
    );
    if (phase) return phase;
  }
  return "plan";
}
export const deriveOrchestratorPhaseFromBranch =
  deriveOrchestratorPhaseFromMessages;
const marker = "【Orchestrator 协议】";
export function buildOrchestratorProtocolPrompt(
  phase: OrchestratorPhase,
  _config: OrchestratorConfig,
) {
  const task = {
    plan: "主模只读调研并制定方案，默认调用 exit_plan_mode 自动移交底模执行。",
    execute:
      "底模按方案执行并验证，完成或遇到决策阻碍时调用 hand_back_to_planner 回交主模，概述结果与风险。",
    review:
      "主模只读复核执行结果，通过后答复用户，需修正时调用 exit_plan_mode 自动交回底模。",
  };
  return (
    marker +
    task[phase] +
    "仅在关键歧义或用户明确要求先审时暂停并调用 ask_question。"
  );
}
export function injectOrchestratorContext<
  T extends { role?: string; content?: unknown },
>(
  messages: readonly T[],
  phase: OrchestratorPhase,
  config: OrchestratorConfig,
): T[] {
  const copy = messages.slice(),
    text = buildOrchestratorProtocolPrompt(phase, config);
  for (let i = copy.length - 1; i >= 0; i--) {
    const m = copy[i]!;
    if (m.role !== "user") continue;
    const blocks = Array.isArray(m.content)
      ? m.content.slice()
      : [{ type: "text", text: m.content ?? "" }];
    if (String(record(blocks.at(-1)).text).startsWith(marker)) blocks.pop();
    copy[i] = { ...m, content: [...blocks, { type: "text", text }] };
    return copy;
  }
  copy.unshift({ role: "user", content: [{ type: "text", text }] } as T);
  return copy;
}
export function isOrchestratorPlanReadOnlyAllowed(
  toolName: string,
  args: Record<string, unknown>,
  cwd = process.cwd(),
  agentDir?: string,
) {
  if (["artifact_list", "job_status", "job_logs"].includes(toolName)) return true;
  if (["artifact_import_dir", "artifact_register", "artifact_review", "job_start", "job_retry", "job_cancel"].includes(toolName)) return false;
  if (["compute_probe", "write", "edit", "bash", "powershell"].includes(toolName))
    return (
      evaluateToolCallPermission({
        mode: "read_only",
        cwd,
        agentDir,
        toolName,
        args,
        interactive: false,
      }).decision === "allow"
    );
  if (toolName === "swarm") {
    if (["models", "status", "board"].includes(String(args.action)))
      return true;
    // send 复用既有代理权限，调用参数无法保证目标只读。
    if (args.action === "send" || (args.action === "worktree" && args.op !== "diff")) return false;
    if (args.permission !== undefined && args.permission !== "read_only")
      return false;
    const agents = args.agents ?? args.specs;
    return agents !== undefined
      ? Array.isArray(agents) && agents.length > 0 &&
          agents.every((a) => record(a).permission === "read_only")
      : args.permission === "read_only";
  }
  return [
    "read",
    "ls",
    "grep",
    "find",
    "exit_plan_mode",
    "ask_question",
    "plan_set",
    "plan_update",
    "handoff_commit",
    "web_search",
    "web_fetch",
  ].includes(toolName);
}
