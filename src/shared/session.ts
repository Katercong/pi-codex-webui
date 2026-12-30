import type { OrchestratorRuntimeState, OrchestratorRole } from "./orchestrator.js";
/**
 * 会话契约：Workspace / Session / 消息 / 工具执行 / 扩展 UI / 定时任务类型。
 * 字段统一 camelCase，与 SPEC.md §8.2 逐字对齐。
 */

import type { WorkerStatus } from "./system.js";
import type { ToolUiResourceRef } from "./panels.js";
import type { TaskPlanSnapshot } from "./plan.js";
import type { SwarmSessionSnapshot } from "./swarm.js";
import type { HandoffLinkInfo, HandoffRuntimeState } from "./handoff.js";

/** Workspace 摘要（SPEC §8.2）。 */
export interface WorkspaceSummary {
  path: string;
  name: string;
  sessionCount: number;
  lastUpdatedAt: string | null;
}

/** 会话摘要（SPEC §8.2）。 */
export interface SessionSummary {
  id: string;
  cwd: string;
  title: string;
  filePath: string;
  parentSession: string | null;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
  lastModel: string | null;
  lastThinkingLevel: string | null;
  workerStatus: WorkerStatus | null;
}

/** 图片附件（SPEC §8.2）。 */
export interface ImageAttachment {
  type: "image";
  data: string;
  mimeType: string;
}

/** 上下文用量（SPEC §8.2）。 */
export interface ContextUsage {
  tokens: number | null;
  contextWindow: number;
  percent: number | null;
  estimated?: boolean;
}

/** 思考强度档位。 */
export type ThinkingLevel = "off" | "low" | "medium" | "high";

/** `prompt` 响应中的投递结果（SPEC §4.2）。 */
export type PromptDisposition = "started" | "queued" | "handled";

/** 单次工具调用执行状态。 */
export type ToolExecutionStatus = "running" | "done" | "error" | "aborted";

/** 内联迷你 Diff 行。 */
export interface MiniDiffLine {
  kind: "add" | "del" | "ctx";
  text: string;
  oldLine?: number;
  newLine?: number;
}

/** 统一过程面板中的工具调用条目。 */
export interface ToolExecutionItem {
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
  status: ToolExecutionStatus;
  output: string | null;
  isError: boolean;
  durationMs: number | null;
  startedAt: string;
  finishedAt: string | null;
  miniDiff: MiniDiffLine[] | null;
  uiResource?: ToolUiResourceRef | null;
  planSnapshot?: TaskPlanSnapshot | null;
  swarmSnapshot?: SwarmSessionSnapshot | null;
}

/** Agent 内嵌图片输出资产。 */
export interface GeneratedImageAsset {
  id: string;
  mimeType: string;
  data: string;
  alt: string | null;
  path: string | null;
  width: number | null;
  height: number | null;
  sourceToolName?: string | null;
  toolCallId?: string | null;
}

/** 统一过程面板阶段。 */
export type ProcessPhase = "thinking" | "tools" | "answering" | "done" | "aborted";

/** 代码块（含高亮语言标识）。 */
export interface ChatCodeBlock {
  language: string;
  code: string;
}

/** 用户消息。 */
export interface UserMessage {
  delivery?: "pending" | "failed" | "unknown";
  id: string;
  role: "user";
  entryId: string | null;
  timestamp: string;
  text: string;
  images: ImageAttachment[];
}

/** Agent 消息：思考 + 工具过程 + 结论 + 代码块 + 生成图片。 */
export interface AssistantMessage {
  orchestratorRole?: OrchestratorRole | null;
  failed?: boolean;
  id: string;
  role: "assistant";
  entryId: string | null;
  timestamp: string;
  model: string | null;
  provider: string | null;
  thinking: string;
  thinkingDurationMs: number | null;
  tools: ToolExecutionItem[];
  phase: ProcessPhase;
  text: string;
  codeBlocks: ChatCodeBlock[];
  images: GeneratedImageAsset[];
  usageTokens: number | null;
  costUsd: number | null;
  durationMs: number | null;
  isStreaming: boolean;
}

/** 手动或自动压缩分隔卡。 */
export interface CompactMessage {
  id: string;
  role: "compact";
  timestamp: string;
  summary: string;
  tokensBefore: number | null;
  tokensAfter: number | null;
  auto: boolean;
}

/** 分支摘要分隔卡。 */
export interface BranchSummaryMessage {
  id: string;
  role: "branchSummary";
  timestamp: string;
  summary: string;
  fromEntryId: string | null;
}

/** 对话流消息联合类型。 */
export type ChatMessage = UserMessage | AssistantMessage | CompactMessage | BranchSummaryMessage;

/** 待发队列条目（Steer / Follow-up）。 */
export interface QueuedPromptItem {
  id: string;
  kind: "steer" | "followUp";
  text: string;
  images: ImageAttachment[];
  createdAt: string;
}

/** `GET /api/sessions/:id/history` 返回（SPEC §8.3）。 */
export interface SessionHistoryResponse {
  orchestratorState?: OrchestratorRuntimeState | null;
  sessionId: string;
  cwd: string;
  title: string;
  messages: ChatMessage[];
  model: string | null;
  provider: string | null;
  thinkingLevel: string | null;
  contextUsage: ContextUsage | null;
  totalTokens: number;
  totalCostUsd: number;
  leafEntryId: string | null;
  updatedAt: string;
  latestPlan?: TaskPlanSnapshot | null;
  swarm?: SwarmSessionSnapshot | null;
  checkpointEntryIds?: string[];
  handoffIncoming?: HandoffLinkInfo | null;
  handoffOutgoing?: HandoffLinkInfo | null;
  handoffState?: HandoffRuntimeState | null;
}

/** Extension UI 阻塞弹窗方法（SPEC §4.4）。 */
export type ExtensionUiMethod = "select" | "confirm" | "input" | "editor";

/** 结构化问答选项。 */
export interface AskQuestionOption {
  label: string;
  description?: string;
  recommended?: boolean;
}

/** 结构化问答单题定义。 */
export interface AskQuestionItem {
  id: string;
  question: string;
  description?: string;
  options: AskQuestionOption[];
  multiSelect: boolean;
  allowCustom: boolean;
}

/** 结构化问答载荷。 */
export interface AskQuestionPayload {
  version: 1;
  title: string;
  mode?: "ask" | "grill";
  questions: AskQuestionItem[];
}

/** 结构化问答单题答案。 */
export interface AskQuestionAnswer {
  id: string;
  question: string;
  selected: string[];
  customText?: string;
}

/** 等待前端回执的 Extension UI 请求。 */
export interface ExtensionUiRequest {
  id: string;
  method: ExtensionUiMethod;
  title: string;
  message: string | null;
  options: string[] | null;
  placeholder: string | null;
  prefill: string | null;
  timeoutMs: number | null;
  receivedAt: string;
  kind?: "standard" | "askQuestion";
  askQuestion?: AskQuestionPayload | null;
}

/** 插件与扩展分组。 */
export type ExtensionItemGroup = "ext" | "mcp" | "skill";

/** 插件与扩展条目。 */
export interface ExtensionItem {
  id: string;
  group: ExtensionItemGroup;
  name: string;
  source?: string;
  description: string;
  enabled: boolean;
}

/** 项目信任状态。 */
export interface ProjectTrustStatus {
  cwd: string;
  trusted: boolean;
  decision: boolean | null;
  inherited: boolean;
}

/** 定时任务调度频率（零 Cron 术语）。 */
export type ScheduleFrequency = "daily" | "weekly" | "interval" | "once";

/** 白话调度定时任务。 */
export interface ScheduledTask {
  writable?: boolean;
  runs?: { started: string; status: string; sessionId: string | null }[];
  id: string;
  name: string;
  prompt: string;
  workspacePath: string;
  frequency: ScheduleFrequency;
  timeOfDay: string | null;
  weekday: number | null;
  intervalMinutes: number | null;
  runAt: string | null;
  enabled: boolean;
  nextRunAt: string | null;
  lastRunAt: string | null;
}

/** 斜杠命令面板条目（扩展命令 / Prompt 模板 / Skills / 内建命令）。 */
export interface SlashCommandItem {
  name: string;
  source: "extension" | "prompt" | "skill" | "builtin";
  description: string;
  argumentHint: string | null;
}

/** `@` 文件引用候选（模糊搜索命中）。 */
export interface WorkspaceFileHint {
  rel: string;
  name: string;
  isDirectory: boolean;
  score: number;
}

export interface ResourceChange {
  cwd?: string;
  group: ExtensionItemGroup;
  action: "install" | "rename" | "remove" | "enable" | "disable" | "check";
  name: string;
  id?: string;
  source: string;
  tokenEnv?: string;
}
