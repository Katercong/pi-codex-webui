/**
 * 多模型子代理协同（Swarm）共享契约。
 * 字段统一 camelCase，前后端共用解析与进度统计逻辑以防漂移。
 */

import type { ChatMessage } from "./session.js";

export type SwarmAgentStatus = "starting" | "running" | "idle" | "done" | "error" | "aborted";
export type SwarmAgentPermission = "read_only" | "workspace_write";
export type SwarmWorkspaceMode = "shared" | "worktree";
export type SwarmBoardTaskStatus = "pending" | "in_progress" | "done" | "failed";

export interface SwarmBoardTask {
  id: string;
  title: string;
  status: SwarmBoardTaskStatus;
  ownerAgentId?: string | null;
  note?: string;
  updatedAt: string;
}

export interface SwarmAgentExtensionSkip {
  entry: string;
  reason: string;
}

export interface SwarmAgentSummary {
  id: string;
  name: string;
  role: string;
  model: string;
  provider: string | null;
  modelId: string;
  thinkingLevel: string | null;
  permission: SwarmAgentPermission;
  workspaceMode: SwarmWorkspaceMode;
  worktreePath?: string | null;
  loadedExtensions?: string[];
  skippedExtensions?: SwarmAgentExtensionSkip[];
  status: SwarmAgentStatus;
  prompt: string;
  currentActivity: string | null;
  toolCount: number;
  errorMessage: string | null;
  summary: string | null;
  processAlive: boolean;
  startedAt: string;
  updatedAt: string;
  finishedAt: string | null;
  durationMs: number | null;
}

export interface SwarmSessionSnapshot {
  version: 1;
  sessionId: string;
  agents: SwarmAgentSummary[];
  board: SwarmBoardTask[];
  activeCount: number;
  maxConcurrency: number;
  updatedAt: string;
  revision: number;
}

export interface SwarmAgentDetailResponse {
  sessionId: string;
  agent: SwarmAgentSummary;
  messages: ChatMessage[];
  worktreeChangedFiles?: string[];
  worktreeDiff?: string | null;
}

export interface SwarmGuardrailConfig {
  blockedModels: string[];
  allowedExtensions: string[];
  roleModelPreferences: Record<string, string>;
  maxConcurrencyByTier: {
    low: number;
    standard: number;
    high: number;
  };
  idleReapSec: number;
  allowWorktree: boolean;
}

export interface SwarmDiscoveredExtension {
  id: string;
  name: string;
  matchKey: string;
  packageName?: string;
  source?: string;
  entryPath: string;
  scope: "global" | "project";
  enabled: boolean;
  trusted: boolean;
}

export type SwarmGuardrailUpdateRequest = Partial<SwarmGuardrailConfig>;

export interface SwarmAvailableModel {
  ref: string;
  provider: string;
  id: string;
  name: string;
  reasoning: boolean;
  contextWindow: number | null;
  input: ("text" | "image")[];
}

export interface SwarmProgressSummary {
  total: number;
  running: number;
  done: number;
  failed: number;
  aborted: number;
  state: "running" | "done" | "failed" | "aborted" | "idle";
}

const VALID_AGENT_STATUSES = new Set<SwarmAgentStatus>([
  "starting",
  "running",
  "idle",
  "done",
  "error",
  "aborted",
]);

const VALID_PERMISSIONS = new Set<SwarmAgentPermission>(["read_only", "workspace_write"]);
const VALID_WORKSPACE_MODES = new Set<SwarmWorkspaceMode>(["shared", "worktree"]);
const VALID_BOARD_STATUSES = new Set<SwarmBoardTaskStatus>(["pending", "in_progress", "done", "failed"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function asTrimmedString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function asOptionalNullableString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function parseAgentSummary(raw: unknown): SwarmAgentSummary | null {
  if (!isRecord(raw)) return null;
  const id = asTrimmedString(raw.id);
  const name = asTrimmedString(raw.name);
  const role = asTrimmedString(raw.role);
  const model = asTrimmedString(raw.model);
  const modelId = asTrimmedString(raw.modelId);
  const prompt = typeof raw.prompt === "string" ? raw.prompt : "";
  const startedAt = asTrimmedString(raw.startedAt);
  const updatedAt = asTrimmedString(raw.updatedAt);
  if (!id || !name || !role || !model || !modelId || !startedAt || !updatedAt) return null;
  if (typeof raw.status !== "string" || !VALID_AGENT_STATUSES.has(raw.status as SwarmAgentStatus)) {
    return null;
  }
  const permission: SwarmAgentPermission =
    typeof raw.permission === "string" && VALID_PERMISSIONS.has(raw.permission as SwarmAgentPermission)
      ? (raw.permission as SwarmAgentPermission)
      : "read_only";
  const workspaceMode: SwarmWorkspaceMode =
    typeof raw.workspaceMode === "string" && VALID_WORKSPACE_MODES.has(raw.workspaceMode as SwarmWorkspaceMode)
      ? (raw.workspaceMode as SwarmWorkspaceMode)
      : "shared";
  const toolCount =
    typeof raw.toolCount === "number" && Number.isFinite(raw.toolCount) && raw.toolCount >= 0
      ? Math.floor(raw.toolCount)
      : 0;
  const durationMs =
    typeof raw.durationMs === "number" && Number.isFinite(raw.durationMs) && raw.durationMs >= 0
      ? Math.floor(raw.durationMs)
      : null;

  const loadedExtensions = Array.isArray(raw.loadedExtensions)
    ? raw.loadedExtensions
        .filter((v): v is string => typeof v === "string" && v.trim().length > 0)
        .map((v) => v.trim())
    : undefined;
  const skippedExtensions = Array.isArray(raw.skippedExtensions)
    ? raw.skippedExtensions
        .map((item) => {
          if (!isRecord(item)) return null;
          const entry = asTrimmedString(item.entry);
          const reason = asTrimmedString(item.reason);
          return entry && reason ? { entry, reason } : null;
        })
        .filter((item): item is SwarmAgentExtensionSkip => item !== null)
    : undefined;

  return {
    id,
    name,
    role,
    model,
    provider: asOptionalNullableString(raw.provider),
    modelId,
    thinkingLevel: asOptionalNullableString(raw.thinkingLevel),
    permission,
    workspaceMode,
    worktreePath: asOptionalNullableString(raw.worktreePath),
    ...(loadedExtensions && loadedExtensions.length > 0 ? { loadedExtensions } : {}),
    ...(skippedExtensions && skippedExtensions.length > 0 ? { skippedExtensions } : {}),
    status: raw.status as SwarmAgentStatus,
    prompt,
    currentActivity: asOptionalNullableString(raw.currentActivity),
    toolCount,
    errorMessage: asOptionalNullableString(raw.errorMessage),
    summary: typeof raw.summary === "string" && raw.summary.trim().length > 0 ? raw.summary : null,
    processAlive: Boolean(raw.processAlive),
    startedAt,
    updatedAt,
    finishedAt: asOptionalNullableString(raw.finishedAt),
    durationMs,
  };
}

function parseBoardTask(raw: unknown): SwarmBoardTask | null {
  if (!isRecord(raw)) return null;
  const id = asTrimmedString(raw.id);
  const title = asTrimmedString(raw.title);
  const updatedAt = asTrimmedString(raw.updatedAt);
  if (!id || !title || !updatedAt) return null;
  if (typeof raw.status !== "string" || !VALID_BOARD_STATUSES.has(raw.status as SwarmBoardTaskStatus)) {
    return null;
  }
  const note = asTrimmedString(raw.note) ?? undefined;
  return {
    id,
    title,
    status: raw.status as SwarmBoardTaskStatus,
    ownerAgentId: asOptionalNullableString(raw.ownerAgentId),
    ...(note ? { note } : {}),
    updatedAt,
  };
}

/**
 * 严格校验并规范化 `SwarmSessionSnapshot`，返回深拷贝；不合法输入返回 `null`。
 */
export function parseSwarmSessionSnapshot(raw: unknown): SwarmSessionSnapshot | null {
  if (!isRecord(raw)) return null;
  if (raw.version !== 1) return null;
  const sessionId = asTrimmedString(raw.sessionId);
  const updatedAt = asTrimmedString(raw.updatedAt);
  const revision = raw.revision;
  if (!sessionId || !updatedAt) return null;
  if (typeof revision !== "number" || !Number.isInteger(revision) || revision < 1) return null;
  if (!Array.isArray(raw.agents) || !Array.isArray(raw.board)) return null;

  const seenAgentIds = new Set<string>();
  const agents: SwarmAgentSummary[] = [];
  for (const item of raw.agents) {
    const parsed = parseAgentSummary(item);
    if (!parsed || seenAgentIds.has(parsed.id)) return null;
    seenAgentIds.add(parsed.id);
    agents.push(parsed);
  }

  const seenTaskIds = new Set<string>();
  const board: SwarmBoardTask[] = [];
  for (const item of raw.board) {
    const parsed = parseBoardTask(item);
    if (!parsed || seenTaskIds.has(parsed.id)) return null;
    seenTaskIds.add(parsed.id);
    board.push(parsed);
  }

  const activeCount =
    typeof raw.activeCount === "number" && Number.isFinite(raw.activeCount) && raw.activeCount >= 0
      ? Math.floor(raw.activeCount)
      : agents.filter((a) => a.processAlive).length;
  const maxConcurrency =
    typeof raw.maxConcurrency === "number" && Number.isFinite(raw.maxConcurrency) && raw.maxConcurrency >= 1
      ? Math.floor(raw.maxConcurrency)
      : 3;

  return {
    version: 1,
    sessionId,
    agents,
    board,
    activeCount,
    maxConcurrency,
    updatedAt,
    revision,
  };
}

/**
 * 从 `tool_execution_end` 的 `result` 对象或 JSONL `toolResult` 消息中提取协同快照。
 */
export function extractSwarmSnapshotFromToolResult(result: unknown): SwarmSessionSnapshot | null {
  if (!isRecord(result)) return null;
  const details = isRecord(result.details) ? result.details : null;
  if (!details || details.kind !== "swarm") return null;
  return parseSwarmSessionSnapshot(details.snapshot);
}

/**
 * 统计 Swarm 协同进度与整体状态。
 */
export function summarizeSwarmProgress(snapshot: SwarmSessionSnapshot): SwarmProgressSummary {
  let running = 0;
  let done = 0;
  let failed = 0;
  let aborted = 0;

  for (const agent of snapshot.agents) {
    switch (agent.status) {
      case "starting":
      case "running":
        running += 1;
        break;
      case "done":
        done += 1;
        break;
      case "error":
        failed += 1;
        break;
      case "aborted":
        aborted += 1;
        break;
      default:
        break;
    }
  }

  const total = snapshot.agents.length;
  let state: SwarmProgressSummary["state"];
  if (running > 0) {
    state = "running";
  } else if (failed > 0) {
    state = "failed";
  } else if (aborted > 0 && done < total) {
    state = "aborted";
  } else if (total > 0 && done === total) {
    state = "done";
  } else {
    state = "idle";
  }

  return { total, running, done, failed, aborted, state };
}
