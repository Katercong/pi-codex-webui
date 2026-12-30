/**
 * `/plan` 阶段边界自动交接与同项目新会话接力共享契约。
 * 字段统一 camelCase，前后端共用常量与解析函数以防漂移。
 */

export const HANDOFF_CUSTOM_ENTRY_TYPE = "webui-handoff";

export interface AutoHandoffConfig {
  /** 是否开启阶段边界自动交接（默认关闭，需用户显式启用）。 */
  enabled: boolean;
  /** 触发当前上下文占用百分比阈值（30..95，默认 65）。 */
  thresholdPercent: number;
  /** 触发最低上下文 Token 数（0..500000，默认 30000）。 */
  minTokens: number;
  /** 单条任务链最大自动接力次数（1..10，默认 3）。 */
  maxAutoHandoffs: number;
  /** 交接提交后切换新会话前的可取消倒计时秒数（0..30，默认 5）。 */
  countdownSec: number;
  /** 是否在私有交接目录之外同步写入工作区指定交接文件（默认 false）。 */
  syncWorkspaceFile: boolean;
  /** 同步写入工作区的相对文件路径（默认 "HANDOFF.md"）。 */
  workspaceFilePath: string;
}

export const DEFAULT_AUTO_HANDOFF_CONFIG: AutoHandoffConfig = {
  enabled: false,
  thresholdPercent: 65,
  minTokens: 30000,
  maxAutoHandoffs: 3,
  countdownSec: 5,
  syncWorkspaceFile: false,
  workspaceFilePath: "HANDOFF.md",
};

export interface AutoHandoffConfigResponse extends AutoHandoffConfig {
  defaults: AutoHandoffConfig;
}

export type AutoHandoffConfigUpdateRequest = Partial<AutoHandoffConfig>;

export type HandoffStatus =
  | "idle"
  | "awaiting_commit"
  | "committed"
  | "countdown"
  | "rolling_over"
  | "completed"
  | "cancelled"
  | "failed";

export interface HandoffLinkInfo {
  direction: "incoming" | "outgoing";
  chainId: string;
  depth: number;
  sessionId: string;
  title: string;
  handoffFilePath: string;
  workspaceSyncPath?: string | null;
  completedPhaseTitle?: string | null;
  summary?: string | null;
  doneStepIds?: string[];
  handledPhaseKeys?: string[];
  createdAt: string;
}

export interface HandoffRuntimeState {
  status: HandoffStatus;
  mode: "auto" | "manual";
  chainId: string;
  depth: number;
  maxAutoHandoffs: number;
  sourceSessionId: string;
  targetSessionId?: string | null;
  targetTitle?: string | null;
  completedPhaseId?: string | null;
  completedPhaseTitle?: string | null;
  triggerPercent?: number | null;
  triggerTokens?: number | null;
  countdownSec?: number;
  executeAt?: string | null;
  handoffFilePath?: string | null;
  workspaceSyncPath?: string | null;
  summary?: string | null;
  errorMessage?: string | null;
  updatedAt: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function asNonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function asOptionalNullableString(value: unknown): string | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  return asNonEmptyString(value);
}

function asStringArray(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) return undefined;
  const items = value
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  return items.length > 0 ? [...new Set(items)] : [];
}

/**
 * 严格校验并规范化 JSONL 中的 `webui-handoff` 自定义条目数据。
 */
export function parseHandoffLinkInfo(raw: unknown): HandoffLinkInfo | null {
  if (!isRecord(raw)) return null;
  const direction = raw.direction;
  if (direction !== "incoming" && direction !== "outgoing") return null;
  const chainId = asNonEmptyString(raw.chainId);
  const sessionId = asNonEmptyString(raw.sessionId);
  const title = asNonEmptyString(raw.title);
  const handoffFilePath = asNonEmptyString(raw.handoffFilePath);
  const createdAt = asNonEmptyString(raw.createdAt);
  const depth = raw.depth;
  if (!chainId || !sessionId || !title || !handoffFilePath || !createdAt) return null;
  if (typeof depth !== "number" || !Number.isSafeInteger(depth) || depth < 0) return null;

  const workspaceSyncPath = asOptionalNullableString(raw.workspaceSyncPath);
  const completedPhaseTitle = asOptionalNullableString(raw.completedPhaseTitle);
  const summary = asOptionalNullableString(raw.summary);
  const doneStepIds = asStringArray(raw.doneStepIds);
  const handledPhaseKeys = asStringArray(raw.handledPhaseKeys);

  return {
    direction,
    chainId,
    depth,
    sessionId,
    title,
    handoffFilePath,
    ...(workspaceSyncPath !== undefined ? { workspaceSyncPath } : {}),
    ...(completedPhaseTitle !== undefined ? { completedPhaseTitle } : {}),
    ...(summary !== undefined ? { summary } : {}),
    ...(doneStepIds !== undefined ? { doneStepIds } : {}),
    ...(handledPhaseKeys !== undefined ? { handledPhaseKeys } : {}),
    createdAt,
  };
}
