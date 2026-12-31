import { COMPUTE_PROBE_PRESETS, isPureComputeProbePreset } from "./compute-probe-presets.js";
import { parseOrchestratorRuntimeState, type OrchestratorRuntimeState } from "../shared/orchestrator.js";
import { readOrchestratorConfigCached } from "./orchestrator-config.js";
import { deriveOrchestratorPhaseFromMessages, deriveOrchestratorPhaseFromBranch, injectOrchestratorContext, isOrchestratorModel, isOrchestratorPlanReadOnlyAllowed } from "./orchestrator-core.js";
import { evaluateToolCallPermission, readPermissionConfigCached } from "./permission-guard.js";
import { homedir } from "node:os";
import { join } from "node:path";
import type { SwarmRequest, SwarmService } from "./swarm-service.js";
import type { TaskPlanSnapshot } from "../shared/plan.js";
import {
  applyPlanUpdate, findMaxPlanRevisionFromBranch, formatPlanSummary, normalizePlanSetInput, PLAN_CUSTOM_ENTRY_TYPE, restoreLatestPlanFromBranch,
} from "./task-plan-core.js";
/**
 * pi-codex-webui 内置交互扩展：
 * - `ask_question`：结构化问答工具（WebUI 内联问答卡 / CLI 终端回退 select+input）
 * - `web_fetch`：防 SSRF 网页抓取与 HTML 转 Markdown 工具
 * - `web_search`：DuckDuckGo 免 Key + Tavily/Brave/SearXNG 联网搜索工具
 * - `/grill-me`：深度访谈斜杠命令
 */

import {
  encodeAskQuestionEnvelope,
  formatAskQuestionSummary,
  normalizeAskQuestionInput,
  parseAskQuestionResponse,
} from "./ask-question-core.js";
import { readWebSearchConfigCached } from "./web-search-config.js";
import { webFetch, webSearch } from "./web-tools-core.js";
import type { AskQuestionAnswer } from "../shared/index.js";

interface PiUiContext {
  setStatus?(key: string, text: string | undefined): void;
  confirm?: (title: string, message: string, opts?: { signal?: AbortSignal; timeout?: number }) => Promise<boolean>;
  input?: (title: string, placeholder?: string, opts?: { signal?: AbortSignal }) => Promise<string | undefined>;
  select?: (title: string, options: string[], opts?: { signal?: AbortSignal }) => Promise<string | undefined>;
  notify?: (message: string, type?: "info" | "warning" | "error") => void;
}

interface PiToolContext {
  cwd?: string;
  model?: { provider?: string; id: string };
  sessionManager?: { getSessionId?: () => string; getBranch?: () => readonly unknown[]; getLeafId?: () => string | null };
  ui?: PiUiContext;
  isIdle?: () => boolean;
}

interface PiToolResult {
  content: Array<{ type: "text"; text: string }>;
  details?: Record<string, unknown>;
  isError?: boolean;
}

type ContextHandler = (event: { messages: Array<{ role?: string; content?: unknown }> }, ctx?: PiToolContext) =>
  { messages: Array<{ role?: string; content?: unknown }> } | undefined;
type ToolCallHandler = (event: { toolName: string; input?: Record<string, unknown> }, ctx: PiToolContext) =>
  Promise<{ block: boolean; reason: string } | undefined>;

interface PiExtensionApi {
  on(name: "session_shutdown", handler: () => Promise<void>): void;
  on(name: "tool_call", handler: ToolCallHandler): void;
  on(name: "context", handler: ContextHandler): void;
  appendEntry?: (customType: string, data?: unknown) => void;
  registerTool(tool: {
    defaultActive?: boolean;
    name: string;
    label: string;
    description: string;
    promptSnippet?: string;
    promptGuidelines?: string[];
    parameters: Record<string, unknown>;
    execute(
      toolCallId: string,
      params: Record<string, unknown>,
      signal: AbortSignal | undefined,
      onUpdate: unknown,
      ctx: PiToolContext,
    ): Promise<PiToolResult>;
  }): void;
  registerCommand(
    name: string,
    options: {
      description: string;
      handler(args: string, ctx: PiToolContext): Promise<void>;
    },
  ): void;
  sendUserMessage(
    content: string,
    options?: { deliverAs?: "steer" | "followUp"; expandPromptTemplates?: boolean },
  ): void;
}

const CUSTOM_OPTION_LABEL = "其他（自定义输入）";

const GRILL_ME_PROMPT_TEMPLATE = (topic: string) =>
  [
    "请进入 /grill-me 深度访谈模式，逐分支与我对齐方案设计，不要直接修改代码或执行写操作。",
    topic ? `本次讨论主题：${topic}` : "本次讨论主题：请先结合当前上下文与仓库了解我的目标。",
    "",
    "执行原则：",
    "1. 如果问题可以通过只读查阅代码、配置或文档自行确定，先用 read/grep/find/ls 查清楚，不要拿已知事实来问我。",
    "2. 每次只沿一个核心设计分支调用 `ask_question` 工具提问（1 到 2 题为宜），为每题提供清晰选项，并把你最推荐的选项标为 `recommended: true`。",
    "3. 根据我的回答继续推进下一个存在依赖关系的决策分支，直到所有关键需求、架构边界与验收标准都达成共识。",
    "4. 全部对齐后，输出一份简洁清晰的设计方案汇总，并询问我是否开始实施。",
  ].join("\n");

export function expandGrillMeUserMessages<T extends { role?: string; content?: unknown }>(
  messages: T[],
): { changed: boolean; messages: T[] } {
  return expandCommand(messages, "/grill-me", "请进入 /grill-me 深度访谈模式", GRILL_ME_PROMPT_TEMPLATE);
}

const planning = "复杂多阶段任务（至少三步）先调用 plan_set，再直接执行，无需等待批准。简单问答或一两步修改无需制定计划。只有只读查阅无法确定关键需求时才调用 ask_question。";
const tracking = "开始步骤时调用 plan_update 标记 in_progress，完成、跳过或失败时标记 done、skipped 或 failed 并简记结果，切换步骤时批量更新。";

export function expandHandoffUserMessages<T extends { role?: string; content?: unknown }>(messages: T[]) {
  const marker = "请汇总当前任务并调用 handoff_commit";
  return expandCommand(messages, "/handoff", marker, topic =>
    [marker, "使用 manual 模式提交交接，暂停后续操作，简短汇报后等待自动切换新会话。", topic].join("\n"));
}

function userTurn(ctx: PiToolContext) {
  const branch = ctx.sessionManager?.getBranch?.() ?? [];
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i] as { id?: string; message?: { role?: string } };
    if (entry?.message?.role === "user") return entry.id ?? entry.message;
  }
  return null;
}

async function handoffRequest(action: "evaluate" | "commit", ctx: PiToolContext, data: object, signal?: AbortSignal) {
  const { PI_WEBUI_INTERNAL_URL: url, PI_WEBUI_INTERNAL_TOKEN: token, PI_WEBUI_SUBAGENT, PI_WEBUI_SESSION_ID } = process.env;
  if (!url || !token || PI_WEBUI_SUBAGENT === "1") return null;
  const sessionId = PI_WEBUI_SESSION_ID || ctx.sessionManager?.getSessionId?.();
  const response = await fetch(new URL("/api/internal/handoff/" + action, url), {
    method: "POST", headers: { "content-type": "application/json", "x-webui-internal-token": token },
    body: JSON.stringify({ ...data, sessionId }), signal,
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.message || "交接请求失败");
  return result;
}

export function expandPlanUserMessages<T extends { role?: string; content?: unknown }>(messages: T[]) {
  const marker = "请进入 /plan 自主执行模式";
  return expandCommand(messages, "/plan", marker, topic =>
    [marker, topic || "请结合当前上下文确定任务。", planning, tracking].join("\n"));
}

export function expandSwarmUserMessages<T extends { role?: string; content?: unknown }>(messages: T[]) {
  const marker = "请进入 /swarm 多代理协同模式";
  return expandCommand(messages, "/swarm", marker, topic =>
    [marker, topic || "请结合当前上下文确定任务。", "用 swarm 查询可用模型，按专长分配独立任务，等待并核验结果后汇总。"].join("\n"));
}

function expandCommand<T extends { role?: string; content?: unknown }>(
  messages: T[], command: string, marker: string, template: (topic: string) => string,
): { changed: boolean; messages: T[] } {
  let changed = false;
  const expanded = messages.map((message) => {
    if (message.role !== "user") return message;
    const { content } = message;
    const blocks = Array.isArray(content) ? content : undefined;
    const index = blocks?.findIndex((block) => block?.type === "text") ?? -1;
    const text = blocks ? blocks[index]?.text : content;
    if (
      typeof text !== "string" ||
      !(text === command || text.startsWith(command + " ") || text.startsWith(command + "\n")) ||
      text.includes(marker)
    ) return message;

    const prompt = template(text.slice(command.length).trim());
    changed = true;
    if (!blocks) return { ...message, content: prompt };
    const copy = blocks.slice();
    copy[index] = { ...blocks[index], text: prompt };
    return { ...message, content: copy };
  });
  return { changed, messages: changed ? expanded : messages };
}

async function runAskQuestionCliFallback(
  payload: ReturnType<typeof normalizeAskQuestionInput>,
  ctx: PiToolContext,
  signal: AbortSignal | undefined,
): Promise<{ cancelled: boolean; answers: AskQuestionAnswer[] }> {
  const ui = ctx.ui;
  if (!ui?.select && !ui?.input) {
    throw new Error("当前运行环境不支持交互式提问");
  }

  const answers: AskQuestionAnswer[] = [];
  for (const question of payload.questions) {
    if (signal?.aborted) return { cancelled: true, answers: [] };
    if (ui.select) {
      const choices = question.options.map((opt) => (opt.recommended ? `（推荐）${opt.label}` : opt.label));
      if (question.multiSelect) {
        const selected = new Set<number>();
        let customText = "";
        while (true) {
          if (signal?.aborted) return { cancelled: true, answers: [] };
          const menu = choices.map((label, index) => `[${selected.has(index) ? "x" : " "}] ${label}`);
          if (question.allowCustom && ui.input) menu.push(CUSTOM_OPTION_LABEL);
          menu.push("完成本题");
          const picked = await ui.select(question.question, menu, { signal });
          if (picked === undefined || signal?.aborted) return { cancelled: true, answers: [] };
          if (picked === "完成本题") {
            if (!selected.size && !customText) continue;
            answers.push({
              id: question.id,
              question: question.question,
              selected: question.options.filter((_, index) => selected.has(index)).map((opt) => opt.label),
              ...(customText ? { customText } : {}),
            });
            break;
          }
          if (picked === CUSTOM_OPTION_LABEL && ui.input) {
            const custom = await ui.input(question.question, "请输入自定义回答", { signal });
            if (custom !== undefined) customText = custom.trim();
            continue;
          }
          const index = menu.indexOf(picked);
          if (index < 0) return { cancelled: true, answers: [] };
          if (selected.has(index)) selected.delete(index);
          else selected.add(index);
        }
        continue;
      }
      if (question.allowCustom) choices.push(CUSTOM_OPTION_LABEL);
      const picked = await ui.select(question.question, choices, { signal });
      if (picked === undefined) {
        return { cancelled: true, answers: [] };
      }
      if (picked === CUSTOM_OPTION_LABEL && ui.input) {
        const custom = await ui.input(question.question, "请输入自定义回答", { signal });
        if (custom === undefined || !custom.trim()) {
          return { cancelled: true, answers: [] };
        }
        answers.push({
          id: question.id,
          question: question.question,
          selected: [],
          customText: custom.trim(),
        });
      } else {
        const matchedIdx = choices.indexOf(picked);
        const label = matchedIdx >= 0 && matchedIdx < question.options.length ? question.options[matchedIdx]!.label : picked;
        answers.push({
          id: question.id,
          question: question.question,
          selected: [label],
        });
      }
    } else if (ui.input) {
      const typed = await ui.input(question.question, question.options.map((o) => o.label).join(" / "), { signal });
      if (typed === undefined || !typed.trim()) {
        return { cancelled: true, answers: [] };
      }
      answers.push({
        id: question.id,
        question: question.question,
        selected: [],
        customText: typed.trim(),
      });
    }
  }
  return { cancelled: false, answers };
}

const agentDirectory = () =>
  process.env.PI_WEBUI_AGENT_DIR || join(homedir(), ".pi", "agent");
interface RouterApi {
  registerVirtualModel?: (definition: {
    provider: string;
    id: string;
    name: string;
    thinkingLevels: string[];
    contextWindow: number;
    maxTokens: number;
    input: string[];
    route: (
      request: {
        reason: string;
        messages: readonly unknown[];
        state?: OrchestratorRuntimeState;
        thinkingLevel: string;
        failed?: { model: unknown; thinkingLevel?: string };
      },
      ctx: PiToolContext & {
        modelRegistry: { find(provider: string, id: string): unknown };
      },
    ) => unknown;
  }) => void;
  getActiveTools?(): string[];
  setActiveTools?(tools: string[]): void;
  on(
    event: string,
    handler: (event: unknown, ctx: PiToolContext) => void,
  ): void;
}
function registerOrchestration(api: PiExtensionApi | ContextApi) {
  const pi = api as unknown as RouterApi;
  pi.registerVirtualModel?.({
    provider: "orchestrator",
    id: "orchestrator",
    name: "Orchestrator 编排",
    thinkingLevels: ["off", "low", "medium", "high"],
    contextWindow: 262144,
    maxTokens: 65536,
    input: ["text", "image"],
    route(request, ctx) {
      const { planner, executor } =
        readOrchestratorConfigCached(agentDirectory());
      if (!planner || !executor)
        throw new Error("请先在模型选择器中配置 Orchestrator 的主模与底模");
      const primary = ctx.modelRegistry.find(planner.provider, planner.modelId),
        secondary = ctx.modelRegistry.find(executor.provider, executor.modelId);
      if (!primary || !secondary)
        throw new Error(
          "Orchestrator 的" +
            (!primary ? "主模" : "底模") +
            "不可用，请重新配置",
        );
      if (request.reason === "direct")
        return { model: secondary, thinkingLevel: executor.thinkingLevel };
      if (request.reason === "retry" && request.failed?.model)
        return {
          model: request.failed.model,
          thinkingLevel: request.failed.thinkingLevel ?? request.thinkingLevel,
        };
      const phase = deriveOrchestratorPhaseFromMessages(request.messages);
      const executing = phase === "execute",
        role = executing ? executor : planner;
      const old = parseOrchestratorRuntimeState(request.state);
      const state: OrchestratorRuntimeState = {
        phase,
        activeRole: executing ? "executor" : "planner",
        activeProvider: role.provider,
        activeModelId: role.modelId,
        handoffCount:
          (old?.handoffCount ?? 0) + (old && old.phase !== phase ? 1 : 0),
      };
      ctx.ui?.setStatus?.(
        "orchestrator",
        { plan: "主模规划", execute: "底模执行", review: "主模复核" }[phase] +
          " · " +
          role.modelId,
      );
      return {
        model: executing ? secondary : primary,
        thinkingLevel: role.thinkingLevel,
        state:
          old &&
          Object.entries(state).every(
            ([k, v]) => old[k as keyof OrchestratorRuntimeState] === v,
          )
            ? request.state
            : state,
      };
    },
  });
  const names = ["exit_plan_mode", "hand_back_to_planner"];
  for (const name of names) {
    const forward = name === "exit_plan_mode",
      label = forward ? "移交底模执行" : "回交主模复核",
      str = { type: "string", minLength: 1 };
    api.registerTool({
      name,
      label,
      defaultActive: false,
      description: forward
        ? "提交完整方案并移交底模执行"
        : "提交执行结果或待决事项并回交主模复核",
      parameters: {
        type: "object",
        required: forward ? ["plan"] : ["reason", "summary"],
        properties: forward
          ? { plan: str, summary: str }
          : { reason: str, summary: str, needsDecision: { type: "boolean" } },
      },
      async execute(_id, { plan, reason, summary, needsDecision }) {
        const details = forward
          ? { kind: "orchestratorHandoff", to: "executor", plan, summary }
          : {
              kind: "orchestratorHandoff",
              to: "planner",
              reason,
              summary,
              needsDecision,
            };
        return {
          content: [
            {
              type: "text",
              text:
                label +
                "。" +
                (forward ? plan : reason) +
                "\n" +
                (summary ?? "") +
                (needsDecision ? "\n需要主模决策。" : ""),
            },
          ],
          details,
        };
      },
    });
  }
  if (pi.registerVirtualModel || pi.getActiveTools)
    for (const event of [
      "session_start",
      "model_select",
      "before_agent_start",
    ]) {
      pi.on(event, (_, ctx) => {
        const active = isOrchestratorModel(ctx.model);
        if (!active) ctx.ui?.setStatus?.("orchestrator", undefined);
        const current = pi.getActiveTools?.();
        if (current && names.some((n) => current.includes(n) !== active))
          pi.setActiveTools?.(
            active
              ? [...new Set([...current, ...names])]
              : current.filter((n) => !names.includes(n)),
          );
      });
    }
}

type ContextApi = Omit<PiExtensionApi, "on"> & { on(name: "context", handler: ContextHandler): void };

export default function registerWebUiTools(pi: ContextApi): void;
export default function registerWebUiTools(pi: PiExtensionApi): void;
export default function registerWebUiTools(pi: PiExtensionApi | ContextApi): void {
  registerOrchestration(pi);
  let committedTurn: ReturnType<typeof userTurn> | undefined;
  (pi as PiExtensionApi).on("tool_call", async (event, ctx) => {
    if (committedTurn !== undefined) {
      if (userTurn(ctx) !== committedTurn) committedTurn = undefined;
      else if (["write", "edit", "bash", "powershell", "plan_update", "plan_set", "handoff_commit"].includes(event.toolName) ||
        (event.toolName === "swarm" && !["models", "status", "board"].includes(String(event.input?.action))))
        return { block: true, reason: "本轮已提交交接，请简短汇报并等待自动切换新会话" };
    }
    const agentDir = process.env.PI_WEBUI_AGENT_DIR || join(homedir(), ".pi", "agent");
    const mode = readPermissionConfigCached(agentDir).mode;
    const res = evaluateToolCallPermission({
      mode, cwd: ctx.cwd || process.cwd(), toolName: event.toolName,
      args: event.input ?? {}, agentDir, interactive: Boolean(ctx.ui?.confirm),
    });
    if (res.decision === "block") return { block: true, reason: res.reason || "当前权限模式禁止此操作" };
    if (res.decision === "confirm") {
      const ok = await ctx.ui!.confirm!(res.title || "需要确认高风险操作", res.detail || res.reason || "是否继续？");
      if (!ok) return { block: true, reason: "用户已拒绝执行该操作" };
    }
    if (!isOrchestratorModel(ctx.model)) return;
    const phase = deriveOrchestratorPhaseFromBranch(ctx.sessionManager?.getBranch?.() ?? []);
    if (phase === "execute") {
      if (event.toolName === "exit_plan_mode") return { block: true, reason: "当前已在底模执行阶段" };
      return;
    }
    if (event.toolName === "hand_back_to_planner") return { block: true, reason: "当前已在主模阶段" };
    if (!isOrchestratorPlanReadOnlyAllowed(event.toolName, event.input ?? {}, ctx.cwd, agentDir))
      return { block: true, reason: "主模阶段只读，请完成方案后调用 exit_plan_mode 移交底模" };
  });
  pi.on("context", (event, ctx) => {
    const res = expandGrillMeUserMessages(event.messages);
    const expanded = expandPlanUserMessages(res.messages);
    const handoff = expandHandoffUserMessages(expanded.messages);
    const swarm = expandSwarmUserMessages(handoff.messages);
    if (isOrchestratorModel(ctx?.model)) return { messages: injectOrchestratorContext(
      swarm.messages, deriveOrchestratorPhaseFromMessages(event.messages), readOrchestratorConfigCached(agentDirectory())) };
    return res.changed || expanded.changed || handoff.changed || swarm.changed ? { messages: swarm.messages } : undefined;
  });

  let activePlan: TaskPlanSnapshot | null = null;
  let lastBranchLeafId: string | null | undefined;

  function resolveCurrentPlan(ctx: PiToolContext) {
    const manager = ctx.sessionManager;
    const leaf = manager?.getLeafId?.();
    if (!activePlan || (leaf !== undefined && leaf !== lastBranchLeafId)) {
      activePlan = restoreLatestPlanFromBranch(manager?.getBranch?.() ?? []);
      lastBranchLeafId = leaf;
    }
    return activePlan;
  }

  const string = { type: "string" };
  const nullable = { type: ["string", "null"] };
  const fields = { title: string, note: nullable, status: { type: "string", description: "pending、in_progress、done、skipped、failed" } };
  const step = { type: "object", required: ["title"], properties: { id: string, ...fields } };
  const steps = { type: "array", items: { anyOf: [string, step] } };
  const phases = { type: "array", items: {
    type: "object", required: ["title", "steps"], properties: { id: string, title: string, summary: nullable, steps },
  } };
  const common = { planId: string, title: string, summary: nullable };
  const updates = { type: "array", items: {
    type: "object", required: ["stepId"], properties: { stepId: string, ...fields },
  } };
  const addSteps = { type: "array", maxItems: 10, items: { anyOf: [
    string, { ...step, properties: { ...step.properties, phaseId: string } },
  ] } };

  for (const action of ["set", "update"] as const) {
    const set = action === "set";
    pi.registerTool({
      name: "plan_" + action,
      label: set ? "制定执行计划" : "更新计划进度",
      description: set ? "提供计划标题和 phases，各阶段包含标题与步骤，也可直接提供 steps。" : "按 stepId 更新步骤或通过 updates 批量更新，可追加阶段与步骤。",
      promptSnippet: set ? "制定多阶段执行计划" : "更新执行计划与步骤进度",
      promptGuidelines: [set ? planning : tracking],
      parameters: set
        ? { type: "object", required: ["title"], properties: { ...common, phases, steps } }
        : { type: "object", properties: { ...common, ...fields, stepId: string, updates, addSteps, addPhases: phases } },
      async execute(_id, params, _signal, _onUpdate, ctx) {
        try {
          const current = resolveCurrentPlan(ctx);
          if (!set && !current) throw new Error("当前会话尚未制定执行计划，请先调用 plan_set");
          const requestedPlanId = set && typeof params.planId === "string" && params.planId.trim() ? params.planId.trim() : null;
          const historicalMaxRev =
            requestedPlanId && ctx.sessionManager?.getBranch
              ? findMaxPlanRevisionFromBranch(ctx.sessionManager.getBranch(), requestedPlanId)
              : 0;
          const { plan, changedStepIds } = set
            ? { plan: normalizePlanSetInput(params, current, historicalMaxRev), changedStepIds: undefined }
            : applyPlanUpdate(current!, params);
          let text = formatPlanSummary(plan, action, changedStepIds);
          if (plan !== current) {
            pi.appendEntry?.(PLAN_CUSTOM_ENTRY_TYPE, plan);
            activePlan = plan;
            lastBranchLeafId = ctx.sessionManager?.getLeafId?.();
            if (!set && pi.appendEntry) {
              const result = await handoffRequest("evaluate", ctx, { prevPlan: current, nextPlan: plan }, _signal).catch(() => null);
              if (result?.shouldHandoff && result.instruction) text += "\n\n" + result.instruction;
            }
          }
          return {
            content: [{ type: "text", text }],
            details: { kind: "taskPlan", action, plan },
          };
        } catch (error) {
          return { isError: true, content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }] };
        }
      },
    });
  }

  pi.registerTool({
    name: "ask_question",
    label: "结构化提问",
    description:
      "向用户发起结构化选择题提问（支持单选、多选、推荐项徽标与自定义输入）。适用于澄清关键需求歧义或执行 /grill-me 深度访谈。",
    promptSnippet: "Ask the user structured single/multi-choice clarifying questions with recommended options",
    promptGuidelines: [
      "Use ask_question only when key requirements or design trade-offs are ambiguous, or during /grill-me interviews.",
      "Inspect existing files and code first instead of asking questions you can answer by reading the repo.",
      "Keep each call focused (1-2 tightly related questions) and mark your recommended option with recommended: true.",
    ],
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["questions"],
      properties: {
        title: {
          type: "string",
          description: "简短的提问标题（例如「确认架构方案」）",
        },
        mode: {
          type: "string",
          enum: ["ask", "grill"],
          description: "常规澄清用 ask，/grill-me 访谈用 grill",
        },
        questions: {
          type: "array",
          minItems: 1,
          maxItems: 5,
          description: "问题列表（建议每次 1-2 题）",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["question", "options"],
            properties: {
              id: { type: "string", description: "可选题目 ID" },
              question: { type: "string", description: "清晰简洁的问题内容" },
              description: { type: "string", description: "可选补充说明" },
              multiSelect: { type: "boolean", description: "是否允许多选，默认 false" },
              allowCustom: { type: "boolean", description: "是否允许用户填写其他自定义答案，默认 true" },
              recommendedIndex: { type: "integer", description: "可选推荐选项下标（从 0 开始）" },
              options: {
                type: "array",
                minItems: 2,
                maxItems: 8,
                description: "候选选项列表",
                items: {
                  anyOf: [
                    { type: "string" },
                    {
                      type: "object",
                      additionalProperties: false,
                      required: ["label"],
                      properties: {
                        label: { type: "string", description: "选项文案" },
                        description: { type: "string", description: "可选简短说明" },
                        recommended: { type: "boolean", description: "是否为推荐选项" },
                      },
                    },
                  ],
                },
              },
            },
          },
        },
      },
    },
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      let payload;
      try {
        payload = normalizeAskQuestionInput(params);
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: err instanceof Error ? err.message : "提问参数无效" }],
        };
      }

      const isWebUi = Boolean(process.env.PI_WEBUI_SESSION_ID);
      let outcome: { cancelled: boolean; answers: AskQuestionAnswer[] };

      if (isWebUi && typeof ctx.ui?.input === "function") {
        const envelope = encodeAskQuestionEnvelope(payload);
        const rawValue = await ctx.ui.input(payload.title, envelope, { signal });
        outcome = parseAskQuestionResponse(rawValue, payload);
      } else {
        try {
          outcome = await runAskQuestionCliFallback(payload, ctx, signal);
        } catch (err) {
          return {
            isError: true,
            content: [{ type: "text", text: err instanceof Error ? err.message : "无法向用户发起提问" }],
          };
        }
      }

      const summary = formatAskQuestionSummary(payload, outcome.answers, outcome.cancelled);
      return {
        content: [{ type: "text", text: summary }],
        details: {
          kind: "askQuestion",
          title: payload.title,
          mode: payload.mode ?? "ask",
          questions: payload.questions,
          answers: outcome.answers,
          cancelled: outcome.cancelled,
        },
      };
    },
  });

  pi.registerTool({
    name: "web_fetch",
    label: "读取网页",
    description: "安全抓取单个公网 HTTP/HTTPS 网页并转换为干净的 Markdown 正文（内置 SSRF 防护与体积/长度限制）。",
    promptSnippet: "Fetch a public HTTP/HTTPS webpage and convert HTML to clean truncated Markdown",
    promptGuidelines: [
      "Use web_fetch to read a specific public documentation page or article URL.",
      "Do not pass localhost, loopback, or private network URLs to web_fetch.",
    ],
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["url"],
      properties: {
        url: { type: "string", description: "要抓取的公网 http:// 或 https:// 网页 URL" },
        maxChars: {
          type: "integer",
          minimum: 1000,
          maximum: 40000,
          description: "返回正文的最大字符数（默认 16000）",
        },
      },
    },
    async execute(_toolCallId, params, signal) {
      const url = typeof params.url === "string" ? params.url : "";
      const maxChars = typeof params.maxChars === "number" ? params.maxChars : undefined;
      try {
        const result = await webFetch({ url, maxChars }, { signal });
        const headerLines = [
          `来源：${result.finalUrl}`,
          result.title ? `标题：${result.title}` : null,
          `状态：HTTP ${result.status}（${result.contentType}）`,
        ].filter(Boolean);
        return {
          content: [{ type: "text", text: `${headerLines.join("\n")}\n\n${result.text}` }],
          details: {
            url: result.url,
            finalUrl: result.finalUrl,
            status: result.status,
            contentType: result.contentType,
            title: result.title,
            truncated: result.truncated,
            totalChars: result.totalChars,
          },
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: `抓取网页失败：${err instanceof Error ? err.message : String(err)}` }],
        };
      }
    },
  });

  pi.registerTool({
    name: "web_search",
    label: "联网搜索",
    description: "通过关键词进行联网搜索，返回标题、链接与摘要（默认免 Key DuckDuckGo，若已配置 Tavily/Brave/SearXNG 自动优先使用）。",
    promptSnippet: "Search the web and return concise titles, URLs, and snippets",
    promptGuidelines: [
      "Use web_search for up-to-date docs, versions, or external facts not present in the local workspace.",
      "Follow up with web_fetch when you need full content from a specific result URL.",
    ],
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["query"],
      properties: {
        query: { type: "string", description: "搜索关键词" },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 10,
          description: "返回结果条数（默认 5，最多 10）",
        },
      },
    },
    async execute(_toolCallId, params, signal) {
      const query = typeof params.query === "string" ? params.query : "";
      const limit = typeof params.limit === "number" ? params.limit : undefined;
      const agentDir = process.env.PI_WEBUI_AGENT_DIR;
      const config = agentDir ? readWebSearchConfigCached(agentDir) : { provider: "auto" as const };
      try {
        const result = await webSearch({ query, limit }, config, { signal });
        return {
          content: [{ type: "text", text: result.markdown }],
          details: {
            provider: result.provider,
            query: result.query,
            count: result.results.length,
            results: result.results,
          },
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: `联网搜索失败：${err instanceof Error ? err.message : String(err)}` }],
        };
      }
    },
  });

  pi.registerCommand("swarm", {
    description: "启动多代理协同",
    async handler(args, ctx) {
      const topic = args.trim();
      const displayText = topic ? `/swarm ${topic}` : "/swarm";
      const idle = ctx.isIdle?.() ?? true;
      pi.sendUserMessage(
        displayText,
        idle ? { expandPromptTemplates: false } : { deliverAs: "followUp", expandPromptTemplates: false },
      );
    },
  });
  let localJobs: import("./jobs-service.js").JobsService | undefined;
  (pi as PiExtensionApi).on("session_shutdown", async () => {
    const jobs = localJobs;
    localJobs = undefined;
    await jobs?.close();
  });
  const flag = { type: "boolean" },
    integer = { type: "integer" };
  const retryFields = { command: string, outputDir: string, failedOnly: flag, timeoutSec: integer, notifyOnComplete: flag };
  const jobTools = {
    start: {
      label: "启动后台任务", required: ["command"],
      guideline: "耗时生图、渲染或批处理优先用 job_start，传工作区内的 outputDir 以自动登记图片，保留默认完成通知。",
      properties: {
        ...retryFields,
        title: string,
        retryOf: string,
        maxAutoRetries: integer,
        items: {
          type: "array",
          items: {
            type: "object",
            properties: { id: string, itemId: string, label: string, meta: { type: "object" } },
          },
        },
      },
    },
    status: {
      label: "查询后台任务", required: [],
      guideline: "用 job_status 核对任务进度和失败项，等待完成通知，避免频繁轮询或重复启动。",
      properties: { jobId: string, status: string, limit: integer },
    },
    logs: {
      label: "读取后台任务日志", required: ["jobId"],
      guideline: "任务停滞或失败时用 job_logs 按 offset 和 limit 分段定位原因，避免回显敏感内容。",
      properties: { jobId: string, offset: integer, limit: integer },
    },
    cancel: {
      label: "取消后台任务", required: ["jobId"],
      guideline: "用户要求停止后台任务时先核对 jobId，再调用 job_cancel，随后确认终态。",
      properties: { jobId: string },
    },
    retry: {
      label: "重试后台任务", required: ["jobId"],
      guideline: "定位并修复失败原因后用 job_retry 指定 failedOnly 或 itemIds，默认沿用父任务的 outputDir。",
      properties: { ...retryFields, jobId: string, itemIds: { type: "array", items: string } },
    },
  };
  const verdict = { enum: ["pending", "pass", "revise", "reject"] };
  const artifactTools = {
    importDir: {
      label: "按目录导入图片产物", required: ["dir"],
      guideline: "批量出图后用 artifact_import_dir 导入工作区内的输出目录，传入 batchId 和 batchTitle 便于集中评审。",
      properties: { dir: string, batchId: string, batchTitle: string },
    },
    register: {
      label: "登记图片产物", required: ["path"],
      guideline: "产出单张可评审图片后主动用 artifact_register 登记，返工沿用 batchId、groupKey，并传 parentArtifactId 关联原图。",
      properties: {
        path: string, title: string, batchId: string, batchTitle: string, groupKey: string,
        parentArtifactId: string, jobId: string, jobItemId: string, params: { type: "object" },
      },
    },
    review: {
      label: "追加产物评审", required: ["artifactId", "verdict"],
      guideline: "实际查看图片完成视觉质检后用 artifact_review 回写评分、裁决和具体返工建议。",
      properties: {
        artifactId: string, reviewerKind: { enum: ["vlm"], default: "vlm" },
        reviewerName: string, verdict, note: string, score: { type: "number", minimum: 0, maximum: 100 },
        tags: { type: "array", items: string },
      },
    },
    list: {
      label: "查询产物", required: [],
      guideline: "用 artifact_list 按批次、分组或裁决查找待评审图片和返工原图，核对 artifactId。",
      properties: { batchId: string, groupKey: string, verdict, pinned: flag, q: string, limit: integer },
    },
  };
  const computeTools = {
    probe: {
      label: "发现、接入与检查算力探针", required: ["action"],
      guideline: "涉及 GPU、SSH、Colab 或 ComfyUI 时主动用 compute_probe 的 discover 发现算力，优先用 configure 传纯 presetId 自动接入并首检。自定义或 SSH 命令须经用户弹窗确认。用 status 查看快照，需要刷新时用 check，禁止停机。",
      properties: {
        action: { enum: ["discover", "status", "check", "configure"] },
        presetId: { enum: Object.keys(COMPUTE_PROBE_PRESETS) },
        label: string, statusCommand: string, stopCommand: string,
        timeoutSec: integer, enabled: flag, autoCheck: flag,
      },
    },
  };
  for (const [kind, tools] of [["job", jobTools], ["artifact", artifactTools], ["compute", computeTools]] as const)
  for (const [operation, { label, properties, guideline, required }] of Object.entries(tools))
    pi.registerTool({
      name: kind + "_" + (operation === "importDir" ? "import_dir" : operation),
      promptSnippet: label,
      promptGuidelines: [guideline],
      label,
      description: label,
      parameters: {
        type: "object",
        properties,
        additionalProperties: false,
        required,
      },
      async execute(_id, params, signal, _update, ctx) {
        signal?.throwIfAborted();
        const env = process.env;
        const sessionId = env.PI_WEBUI_SESSION_ID || ctx.sessionManager?.getSessionId?.() || "cli";
        const action = kind === "compute" ? String(params.action) : operation;
        const payload = { ...params };
        if (action === "review") payload.reviewerKind = "vlm";
        if (kind === "compute") {
          delete payload.action;
          delete payload.userConfirmed;
          if (action === "configure" && !isPureComputeProbePreset(payload)) {
            if (payload.presetId != null && payload.presetId !== "" && !(String(payload.presetId) in COMPUTE_PROBE_PRESETS)) {
              return { isError: true, content: [{ type: "text", text: "未知的算力探针模板" }] };
            }
            if (typeof payload.statusCommand !== "string" || !payload.statusCommand.trim()) {
              return { isError: true, content: [{ type: "text", text: "自定义算力探针需要提供状态检测命令" }] };
            }
            const message = [
              "名称：" + (payload.label || "自定义算力"),
              "状态检测命令：" + payload.statusCommand.trim(),
              "停机命令：" + (typeof payload.stopCommand === "string" && payload.stopCommand.trim() ? payload.stopCommand.trim() : "未设置"),
            ].join("\n");
            const confirmed = await ctx.ui?.confirm?.("确认接入自定义算力探针", message, { signal });
            if (confirmed !== true) return {
              isError: true,
              content: [{ type: "text", text: ctx.ui?.confirm ? "已取消接入算力探针" : "自定义算力探针需要图形化确认" }],
            };
            signal?.throwIfAborted();
            payload.userConfirmed = true;
          }
        }
        const body = { action, params: payload, cwd: ctx.cwd || process.cwd(), sessionId };
        let result;
        if (env.PI_WEBUI_INTERNAL_URL && env.PI_WEBUI_INTERNAL_TOKEN) {
          const response = await fetch(new URL(kind === "compute" ? "/api/internal/compute-probe" : "/api/internal/" + kind + "s", env.PI_WEBUI_INTERNAL_URL), {
            method: "POST",
            headers: {
              "content-type": "application/json",
              "x-webui-internal-token": env.PI_WEBUI_INTERNAL_TOKEN,
            },
            body: JSON.stringify(body),
            signal,
          });
          result = await response.json();
          if (!response.ok) throw new Error(result.message || "工具请求失败");
        } else {
          if (kind !== "job") throw new Error(kind === "artifact" ? "产物工具需要连接 WebUI" : "算力工具需要连接 WebUI");
          const { JobsService, dispatchInternalJob } = await import("./jobs-service.js");
          if (!localJobs) {
            // Isolate CLI recovery from a concurrently running WebUI.
            localJobs = new JobsService({
              permissionDir: agentDirectory(),
              agentDir: join(agentDirectory(), "cache", "cli-jobs", String(process.pid)),
              getMemoryTier: () => "standard",
            });
          }
          result = await dispatchInternalJob(localJobs, body);
        }
        return {
          content: [{ type: "text", text: JSON.stringify(result) }],
          details: { kind, action, result },
        };
      },
    });
  let local: SwarmService | undefined;
  const agentFields = {
    name: string, role: string, prompt: string, model: string, thinkingLevel: string,
    permission: { enum: ["read_only", "workspace_write"] }, workspaceMode: { enum: ["shared", "worktree"] },
  };
  pi.registerTool({
    name: "swarm", label: "多代理协同",
    description: "查询模型，分派任务并汇总结果。spawn 使用 agents，send 使用 agentId 和 prompt。默认等待完成。board 使用 op 和 task，worktree 使用 op 和 agentId。",
    promptGuidelines: [
      "先查询 models，按任务难度和专长选择不同模型交叉验证。审查和调研使用 read_only。Git 仓库并行写入使用 workspace_write 和 worktree，检查差异后再合并。",
    ],
    parameters: { type: "object", required: ["action"], properties: {
      action: { enum: ["models", "spawn", "send", "status", "wait", "abort", "board", "worktree"] },
      ...agentFields, agents: { type: "array", items: { type: "object", required: ["prompt"], properties: agentFields } },
      agentId: string, agentIds: { type: "array", items: string }, wait: { type: "boolean" }, timeoutSec: { type: "number" },
      op: { enum: ["add", "update", "remove", "diff", "merge", "cleanup"] },
      task: { type: "object", properties: { id: string, title: string, ownerAgentId: string, note: string,
        status: { enum: ["pending", "in_progress", "done", "failed"] } } },
    } },
    async execute(_id, params, signal, _update, ctx) {
      signal?.throwIfAborted();
      const env = process.env;
      const sessionId = (env.PI_WEBUI_SESSION_ID || ctx.sessionManager?.getSessionId?.() || "cli").split(":")[0]!;
      const executor = isOrchestratorModel(ctx.model) ? readOrchestratorConfigCached(agentDirectory()).executor : null;
      const parentModel = isOrchestratorModel(ctx.model)
        ? executor ? executor.provider + "/" + executor.modelId : undefined
        : ctx.model?.provider ? ctx.model.provider + "/" + ctx.model.id : ctx.model?.id;
      const action = String(params.action);
      const body: SwarmRequest = { sessionId, cwd: ctx.cwd || process.cwd(), parentModel, action, params };
      let result;
      if (env.PI_WEBUI_INTERNAL_URL && env.PI_WEBUI_INTERNAL_TOKEN) {
        const response = await fetch(new URL("/api/internal/swarm", env.PI_WEBUI_INTERNAL_URL), {
          method: "POST", headers: { "content-type": "application/json", "x-webui-internal-token": env.PI_WEBUI_INTERNAL_TOKEN },
          body: JSON.stringify(body), signal,
        });
        result = await response.json();
        if (!response.ok) throw new Error(result.message || "协同请求失败");
      } else {
        const { SwarmService, dispatchSwarm } = await import("./swarm-service.js");
        local ??= new SwarmService({ agentDir: env.PI_WEBUI_AGENT_DIR || join(homedir(), ".pi", "agent"), getMemoryTier: () => "standard" });
        result = await dispatchSwarm(local, body);
      }
      return { content: [{ type: "text", text: result.text }], details: { kind: "swarm", action, snapshot: result.snapshot } };
    },
  });

  const required = ["summary", "completedWork", "decisionsAndPitfalls", "verificationStatus", "nextInstructions"];
  pi.registerTool({
    name: "handoff_commit", label: "提交交接", description: "汇总总体目标、已完成内容与关键文件、决策与避坑、验证状态、下一阶段步骤，提交后停止操作。",
    parameters: { type: "object", required, properties: {
      ...Object.fromEntries(required.map(k => [k, string])), mode: { type: "string", enum: ["auto", "manual"] },
    } },
    async execute(_id, params, signal, _update, ctx) {
      const turn = userTurn(ctx);
      const result = await handoffRequest("commit", ctx, params, signal);
      if (!result) throw new Error("当前会话不支持交接");
      committedTurn = turn;
      return { content: [{ type: "text", text: "交接已提交，请简短汇报并等待自动切换新会话。" + (result.workspaceSyncSkippedReason ?? "") }], details: result };
    },
  });
  pi.registerCommand("handoff", {
    description: "汇总任务并交接到新会话",
    async handler(args, ctx) {
      const topic = args.trim();
      const displayText = topic ? `/handoff ${topic}` : "/handoff";
      const idle = ctx.isIdle?.() ?? true;
      pi.sendUserMessage(
        displayText,
        idle ? { expandPromptTemplates: false } : { deliverAs: "followUp", expandPromptTemplates: false },
      );
    },
  });
  pi.registerCommand("plan", {
    description: "制定执行计划并跟踪进度",
    async handler(args, ctx) {
      const topic = args.trim();
      const displayText = topic ? `/plan ${topic}` : "/plan";
      const idle = ctx.isIdle?.() ?? true;
      pi.sendUserMessage(
        displayText,
        idle ? { expandPromptTemplates: false } : { deliverAs: "followUp", expandPromptTemplates: false },
      );
    },
  });
  pi.registerCommand("grill-me", {
    description: "深度访谈对齐方案：先查代码再逐分支用问答卡提问并给出推荐项",
    async handler(args, ctx) {
      const topic = args.trim();
      const displayText = topic ? `/grill-me ${topic}` : "/grill-me";
      const idle = ctx.isIdle?.() ?? true;
      pi.sendUserMessage(
        displayText,
        idle ? { expandPromptTemplates: false } : { deliverAs: "followUp", expandPromptTemplates: false },
      );
    },
  });
}
