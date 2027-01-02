import type { OrchestratorRuntimeState } from "./orchestrator.js";
/**
 * 通信契约：WebSocket 双向消息（SPEC §8.4）与 HTTP REST 请求/响应类型（SPEC §8.3）。
 * 字段统一 camelCase。
 */

import type { ContextUsage, ImageAttachment, SessionSummary, ThinkingLevel } from "./session.js";
import type { ArtifactItem } from "./artifacts.js";
import type {
  BackgroundJobPreview,
  BackgroundJobSummary,
  ComputeProbeSnapshot,
} from "./jobs.js";
import type { TaskPlanSnapshot } from "./plan.js";
import type { SwarmSessionSnapshot } from "./swarm.js";
import type { HandoffRuntimeState } from "./handoff.js";
import type { ApiError, ConnectionState, SystemMetrics, WebUiUpdateConfig, WorkerStatus } from "./system.js";

/* -------------------------------------------------------------------------- */
/* 客户端 -> 服务端（SPEC §8.4）                                                */
/* -------------------------------------------------------------------------- */

export type ClientWsMessage =
  | { type: "ping"; ts: number }
  | { type: "subscribe"; sessionId: string; lastSeq?: number; runId?: string }
  | { type: "unsubscribe"; sessionId: string }
  | {
      type: "prompt";
      requestId: string;
      sessionId: string;
      cwd: string;
      message: string;
      images?: ImageAttachment[];
      streamingBehavior?: "steer" | "followUp";
    }
  | {
      type: "steer";
      requestId: string;
      sessionId: string;
      message: string;
      images?: ImageAttachment[];
    }
  | {
      type: "followUp";
      requestId: string;
      sessionId: string;
      message: string;
      images?: ImageAttachment[];
    }
  | { type: "abort"; requestId: string; sessionId: string }
  | { type: "clearQueue"; requestId: string; sessionId: string }
  | {
      type: "setModel";
      requestId: string;
      sessionId: string;
      provider: string;
      modelId: string;
    }
  | { type: "setThinkingLevel"; requestId: string; sessionId: string; level: string }
  | {
      type: "compact";
      requestId: string;
      sessionId: string;
      customInstructions?: string;
    }
  | { type: "getCommands"; requestId: string; sessionId: string }
  | { type: "getModels"; requestId: string; sessionId: string }
  | {
      type: "extensionUiResponse";
      sessionId: string;
      id: string;
      value?: string;
      confirmed?: boolean;
      cancelled?: boolean;
    };

/* -------------------------------------------------------------------------- */
/* 服务端 -> 客户端（SPEC §8.4）                                                */
/* -------------------------------------------------------------------------- */

/** `setWidget` 提示条位置。 */
export type WidgetPlacement = "aboveEditor" | "belowEditor";

/** Composer 上/下方轻量提示条（SPEC §4.4 setWidget）。 */
export interface WidgetPayload {
  lines: string[];
  placement: WidgetPlacement;
}

/** 待发队列全量列表（SPEC §4.4 queue_update）。 */
export interface QueueState {
  steering: string[];
  followUp: string[];
}

/** 流式快照中的模型描述（`unknown` 契约字段的前端收敛类型）。 */
export interface ModelRef {
  provider: string;
  id: string;
  name: string;
  contextWindow: number | null;
  reasoning: boolean;
}

/** 模型接口或摘要自动重试状态。 */
export interface RetryNotice {
  kind: "model" | "summarization";
  attempt: number;
  maxAttempts: number;
  delayMs: number;
  errorMessage: string;
  startedAt: string;
}

/** 实时运行阶段标识。 */
export type LiveActivityStage =
  | "connecting"
  | "starting"
  | "waiting"
  | "submitting_tools"
  | "model_connected"
  | "thinking"
  | "tool_preparing"
  | "tools"
  | "retrying"
  | "answering"
  | "compacting"
  | "waiting_ui"
  | "stopping";

/** 服务端维护的实时运行态细粒度快照（随 ThreadSnapshot 下发）。 */
export interface LiveActivitySnapshot {
  stage: LiveActivityStage;
  stageStartedAt: string;
  toolName?: string | null;
  toolTarget?: string | null;
  toolArgBytes?: number;
  turnCount?: number;
  thinkingChars?: number;
  activeModel?: string | null;
  activeProvider?: string | null;
}

/** 订阅活跃会话下发的运行态全量快照（SPEC §3.4 / §8.4）。 */
export interface ThreadSnapshot {
  orchestratorState?: OrchestratorRuntimeState | null;
  sessionId: string;
  seq: number;
  runId?: string;
  status: WorkerStatus;
  isStreaming: boolean;
  isCompacting: boolean;
  compactionReason?: "manual" | "threshold" | "overflow" | null;
  retryState?: RetryNotice | null;
  liveActivity?: LiveActivitySnapshot | null;
  model: unknown | null;
  thinkingLevel: string | null;
  availableThinkingLevels: string[];
  contextUsage: ContextUsage | null;
  partialAssistant: unknown | null;
  activeTools: Record<string, unknown>;
  queue: QueueState;
  pendingUiRequests: Record<string, unknown>[];
  statusMap: Record<string, string>;
  widgets: Record<string, WidgetPayload>;
  latestPlan?: TaskPlanSnapshot | null;
  swarm?: SwarmSessionSnapshot | null;
  handoff?: HandoffRuntimeState | null;
}

export type ServerWsMessage =
  | { type: "sessionUpdated"; session: SessionSummary }
  | { type: "subscribed"; sessionId: string; runId?: string; hasWorker?: boolean }
  | { type: "pong"; ts: number }
  | { type: "systemMetrics"; metrics: SystemMetrics }
  | {
      type: "commandResult";
      requestId: string;
      sessionId: string;
      success: boolean;
      data?: unknown;
      error?: ApiError;
    }
  | ({ type: "threadSnapshot" } & ThreadSnapshot)
  | {
      type: "rpcEvent";
      sessionId: string;
      seq: number;
      runId?: string;
      event: Record<string, unknown>;
    }
  | {
      type: "workerStateChanged";
      sessionId: string;
      status: WorkerStatus | null;
      reason?: string;
    }
  | {
      type: "swarmUpdated";
      sessionId: string;
      snapshot: SwarmSessionSnapshot;
    }
  | {
      type: "jobUpdated";
      job: BackgroundJobSummary;
    }
  | {
      type: "jobLogChunk";
      jobId: string;
      sessionId: string | null;
      cwd: string;
      lines: string[];
      totalLines: number;
    }
  | {
      type: "jobPreview";
      jobId: string;
      sessionId: string | null;
      cwd: string;
      preview: BackgroundJobPreview | null;
    }
  | {
      type: "computeProbeUpdated";
      probe: ComputeProbeSnapshot;
    }
  | {
      type: "handoffUpdated";
      sessionId: string;
      handoff: HandoffRuntimeState;
    }
  | {
      type: "artifactUpdated";
      artifact: ArtifactItem;
    }
  | {
      type: "artifactsBatchImported";
      cwd: string;
      batchId: string;
      importedCount: number;
      updatedCount: number;
      skippedCount: number;
    }
  | {
      type: "artifactDeleted";
      id: string;
      cwd: string;
      batchId: string;
    }
  | {
      type: "error";
      error: ApiError;
    };

/* -------------------------------------------------------------------------- */
/* REST：Git（SPEC §8.3 / §8.5）                                                */
/* -------------------------------------------------------------------------- */

/** Git 变更状态标记。 */
export type GitFileStatus = "M" | "A" | "D" | "U" | "R";

/** 单文件 Git 变更条目。 */
export interface GitChangedFile {
  path: string;
  status: GitFileStatus;
  additions: number;
  deletions: number;
  staged: boolean;
  touchedByAgent: boolean;
}

/** `GET /api/git/status?cwd=...` 返回。 */
export interface GitStatusResponse {
  cwd: string;
  isRepo: boolean;
  branch: string | null;
  files: GitChangedFile[];
  additions: number;
  deletions: number;
  updatedAt: string;
}

/** Diff 行类型：hunk 头、上下文、新增、删除。 */
export type GitDiffLineKind = "hunk" | "ctx" | "add" | "del";

/** 单行 Diff 数据（Unified / Split 共用）。 */
export interface GitDiffLine {
  kind: GitDiffLineKind;
  text: string;
  oldLine: number | null;
  newLine: number | null;
}

/** `GET /api/git/diff?cwd=...&path=...` 返回。 */
export interface GitDiffResponse {
  cwd: string;
  path: string;
  status: GitFileStatus;
  unified: string;
  lines: GitDiffLine[];
  additions: number;
  deletions: number;
  isBinary: boolean;
  truncated: boolean;
}

/** `POST /api/git/discard` 请求体。 */
export interface GitDiscardRequest {
  cwd: string;
  path: string;
  /** 移除未追踪文件时必须显式置为 true。 */
  untracked?: boolean;
}

/** 回滚后可撤销快照。 */
export interface DiscardUndoSnapshot {
  cwd: string;
  path: string;
  backupId: string;
  createdAt: string;
  expiresAt: string;
}

/* -------------------------------------------------------------------------- */
/* REST：文件系统（SPEC §8.3）                                                  */
/* -------------------------------------------------------------------------- */

/** 目录树节点。 */
export interface FsTreeNode {
  name: string;
  rel: string;
  isDirectory: boolean;
  sizeBytes: number | null;
  mtimeMs: number | null;
  hasChildren: boolean;
}

/** `GET /api/fs/tree?cwd=...&rel=...` 返回（懒加载单层）。 */
export interface FsTreeResponse {
  cwd: string;
  rel: string;
  entries: FsTreeNode[];
  truncated: boolean;
}

export interface FsExistsUploadRef {
  sessionId: string;
  id: string;
}

export interface FsExistsRequest {
  cwd: string;
  paths: string[];
  uploads?: FsExistsUploadRef[];
}

export interface FsExistsResponse {
  existing: string[];
  existingUploads?: string[];
}

/** `GET /api/fs/search?cwd=...&q=...` 返回。 */
export interface FsSearchResponse {
  cwd: string;
  query: string;
  hits: { rel: string; name: string; isDirectory: boolean; score: number }[];
  truncated: boolean;
}

/** 文件预览类型。 */
export type FsFileKind = "text" | "image" | "binary";

export interface UploadedFileItem {
  id: string;
  sessionId: string;
  name: string;
  path: string;
  sizeBytes: number;
  mimeType: string;
  createdAt: string;
}

/** `GET /api/fs/file?cwd=...&rel=...` 返回。 */
export interface FsFilePreviewResponse {
  uploadRef?: { sessionId: string; id: string };
  cwd: string;
  rel: string;
  name: string;
  kind: FsFileKind;
  mimeType: string;
  sizeBytes: number;
  truncated: boolean;
  language: string | null;
  content: string | null;
  mtimeMs: number | null;
}

/* -------------------------------------------------------------------------- */
/* REST：Model / Provider（SPEC §7 / §8.3）                                     */
/* -------------------------------------------------------------------------- */

/** 上游 Provider 协议类型。 */
export type ProviderProtocol = "openai-compatible" | "anthropic" | "google" | "ollama" | "vllm";

/** 单模型条目配置。 */
export interface ProviderModelConfig {
  id: string;
  name: string;
  contextWindow: number | null;
  maxTokens: number | null;
  reasoning: boolean;
  input: ("text" | "image")[];
}

/** 脱敏后的 Provider 配置（永不包含明文 apiKey）。 */
export interface MaskedProviderConfig {
  id: string;
  name: string;
  protocol: ProviderProtocol;
  baseUrl: string;
  hasKey: boolean;
  maskedKey: string | null;
  models: ProviderModelConfig[];
  updatedAt: string | null;
}

/** `PUT /api/models/providers/:id` 请求体。 */
export interface ProviderUpsertRequest {
  id: string;
  name: string;
  protocol: ProviderProtocol;
  baseUrl: string;
  /** 留空或省略表示保留原密钥不变。 */
  apiKey?: string;
  /** 显式置为 true 才清空密钥。 */
  clearApiKey?: boolean;
  models: ProviderModelConfig[];
}

/** `POST /api/models/probe` 请求体。 */
export interface ProbeProviderRequest {
  providerId?: string;
  protocol: ProviderProtocol;
  baseUrl: string;
  apiKey?: string;
  modelId?: string;
}

/** `POST /api/models/probe` 返回。 */
export interface ProbeProviderResponse {
  ok: boolean;
  statusCode: number | null;
  latencyMs: number;
  message: string | null;
}

/** `POST /api/models/discover` 请求体。 */
export interface DiscoverModelsRequest {
  providerId?: string;
  protocol: ProviderProtocol;
  baseUrl: string;
  apiKey?: string;
}

/** `POST /api/models/discover` 返回。 */
export interface DiscoverModelsResponse {
  ok: boolean;
  models: { id: string; name: string; contextWindow: number | null; maxTokens?: number | null }[];
  statusCode: number | null;
  message: string | null;
}

/* -------------------------------------------------------------------------- */
/* REST：Workspace / Session 请求体（SPEC §8.3）                                */
/* -------------------------------------------------------------------------- */

/** `POST /api/workspaces` 请求体。 */
export interface CreateWorkspaceRequest {
  create?: boolean;
  path: string;
}

/** `POST /api/workspaces/rename` 请求体。 */
export interface RenameWorkspaceRequest {
  path: string;
  name: string;
}

/** `POST /api/workspaces/mkdir` 请求体。 */
export interface MkdirWorkspaceRequest {
  parentPath: string;
  name: string;
}

/** `POST /api/workspaces/mkdir` 返回。 */
export interface MkdirWorkspaceResponse {
  path: string;
  parent: string;
  name: string;
}

/** `POST /api/system/webui-update` 请求体。 */
export type WebUiUpdateConfigUpdateRequest = Partial<WebUiUpdateConfig>;

/** `POST /api/sessions` 请求体（登记草稿，懒启动）。 */
export interface CreateSessionRequest {
  cwd: string;
  title?: string;
  model?: string;
  thinkingLevel?: ThinkingLevel;
}

/** `POST /api/sessions/:id/fork` 请求体。 */
export interface ForkSessionRequest {
  entryId: string;
}

/** `PATCH /api/sessions/:id/rename` 请求体。 */
export interface RenameSessionRequest {
  title: string;
}

/** `DELETE /api/sessions/:id` 与分叉/克隆接口统一返回。 */
export type SessionMutationResponse = SessionSummary;

/** 模型列表响应（`GET /api/models/providers`）。 */
export interface ProvidersResponse {
  providers: MaskedProviderConfig[];
  defaultProviderId: string | null;
  defaultModelId: string | null;
}

/* -------------------------------------------------------------------------- */
/* REST：用户反馈（SPEC §8.3 /api/feedback）                                    */
/* -------------------------------------------------------------------------- */

export type FeedbackCategory = "bug" | "ux" | "feature" | "other";

export interface FeedbackDiagnostics {
  version: string | null;
  modelId: string | null;
  thinkingLevel: string | null;
  connectionState: ConnectionState;
  workerStatus: WorkerStatus | null;
  viewport: string | null;
  userAgent: string | null;
  recentError: string | null;
}

export interface FeedbackCreateRequest {
  category: FeedbackCategory;
  title: string;
  description: string;
  steps?: string;
  includeDiagnostics?: boolean;
  diagnostics?: FeedbackDiagnostics | null;
}

export interface FeedbackEntry {
  id: string;
  category: FeedbackCategory;
  title: string;
  description: string;
  steps: string;
  createdAt: string;
  diagnostics: FeedbackDiagnostics | null;
}

export interface FeedbackListResponse {
  items: FeedbackEntry[];
  total: number;
  limit: number;
  offset: number;
  hasMore: boolean;
}

/* -------------------------------------------------------------------------- */
/* REST：插件更新检查与自动更新（SPEC §8.3 /api/extensions/updates/*）            */
/* -------------------------------------------------------------------------- */

export type ExtensionUpdateStatus = "upToDate" | "updateAvailable" | "unsupported" | "error";

export interface ExtensionUpdateItem {
  id: string;
  name: string;
  group: "ext" | "skill";
  scope: "global" | "project";
  cwd?: string;
  sourceKind: "git" | "npm" | "local";
  currentSource: string;
  currentVersion: string;
  latestSource: string | null;
  latestVersion: string | null;
  status: ExtensionUpdateStatus;
  message?: string;
  enabled: boolean;
}

export interface ExtensionUpdateCheckRequest {
  cwd?: string;
}

export interface ExtensionUpdateCheckResponse {
  checkedAt: string;
  items: ExtensionUpdateItem[];
  updateCount: number;
}

export interface ExtensionUpdateApplyRequest {
  cwd?: string;
  ids?: string[];
}

export interface ExtensionUpdateApplyResultItem {
  id: string;
  name: string;
  previousSource: string;
  nextSource: string | null;
  updated: boolean;
  error?: string;
}

export interface ExtensionUpdateApplyResponse {
  appliedAt: string;
  updatedCount: number;
  failedCount: number;
  results: ExtensionUpdateApplyResultItem[];
}

export interface ExtensionAutoUpdateConfig {
  checkEnabled: boolean;
  autoApply: boolean;
  intervalHours: 6 | 12 | 24;
  lastCheckedAt: string | null;
  lastUpdatedAt: string | null;
  lastSummary: string | null;
  availableCount: number;
}

/* -------------------------------------------------------------------------- */
/* 联网搜索配置                                                                 */
/* -------------------------------------------------------------------------- */

export type WebSearchProvider = "auto" | "duckduckgo" | "tavily" | "brave" | "searxng";

export interface MaskedWebSearchConfig {
  provider: WebSearchProvider;
  hasTavilyKey: boolean;
  maskedTavilyKey: string | null;
  hasBraveKey: boolean;
  maskedBraveKey: string | null;
  searxngUrl: string | null;
}

export interface WebSearchConfigUpdateRequest {
  provider?: WebSearchProvider;
  tavilyApiKey?: string;
  clearTavilyKey?: boolean;
  braveApiKey?: string;
  clearBraveKey?: boolean;
  searxngUrl?: string | null;
}

export interface WebSearchTestResponse {
  ok: boolean;
  provider: Exclude<WebSearchProvider, "auto">;
  latencyMs: number;
  resultCount: number;
  error?: string;
}

/* -------------------------------------------------------------------------- */
/* REST：对话与代码回滚（SPEC §8.3 /api/sessions/:id/rewind*）                    */
/* -------------------------------------------------------------------------- */

export type RewindMode = "conversation_only" | "conversation_and_code";

export interface RewindDiffFile {
  path: string;
  status: "M" | "A" | "D";
}

export interface RewindPreviewRequest {
  entryId: string;
}

export interface RewindPreviewResponse {
  sessionId: string;
  entryId: string;
  previewText: string;
  removedMessageCount: number;
  hasCodeCheckpoint: boolean;
  isGitRepo: boolean;
  codeFiles: RewindDiffFile[];
  truncated: boolean;
}

export interface RewindRequest {
  entryId: string;
  mode: RewindMode;
}

export interface RewindResponse {
  session: SessionSummary;
  restoredText: string;
  restoredImages: ImageAttachment[];
  restoredCode: boolean;
  undoToken: string;
  checkpointId: string | null;
}

export interface RewindUndoRequest {
  undoToken: string;
}

export interface RewindUndoResponse {
  session: SessionSummary;
  restoredCode: boolean;
}
