/**
 * 系统契约：通用错误、内存档位、Worker 指标、健康检查与连接状态。
 * 字段统一 camelCase，与 SPEC.md §8.1 / §8.2 逐字对齐。
 */

/** 统一错误码（SPEC §8.1）。 */
export type ApiErrorCode =
  | "UNAUTHORIZED"
  | "BAD_REQUEST"
  | "NOT_FOUND"
  | "FORBIDDEN_PATH"
  | "WORKER_LIMIT_REACHED"
  | "PI_NOT_AVAILABLE"
  | "GIT_NOT_REPO"
  | "CONFLICT"
  | "INTERNAL_ERROR";

/** 统一错误返回体（SPEC §8.1）。 */
export interface ApiError {
  code: ApiErrorCode;
  message: string;
  details?: Record<string, unknown>;
}

/** 内存档位（SPEC §3.2 / §8.2）。 */
export type MemoryTier = "low" | "standard" | "high";

/** Worker 运行状态（SPEC §8.2）。 */
export type WorkerStatus = "starting" | "idle" | "running" | "compacting" | "waitingUi" | "error";

/** 宿主机与服务端内存指标、档位与活跃 Worker 列表（SPEC §3.3 / §8.2）。 */
export interface SystemMetrics {
  memoryTier: MemoryTier;
  hostTotalBytes: number;
  hostAvailableBytes: number;
  serverRssBytes: number;
  serverHeapUsedBytes: number;
  maxWorkers: number;
  idleTtlSec: number;
  activeWorkerCount: number;
  workers: WorkerSummary[];
  updatedAt: string;
}

/** 单个活跃 Worker 摘要（SPEC §8.2）。 */
export interface WorkerSummary {
  sessionId: string;
  cwd: string;
  title: string;
  status: WorkerStatus;
  lastActiveAt: string;
  idleSec: number;
  rssBytes: number | null;
  pendingUiCount: number;
}

/** 健康检查返回（SPEC §8.3 GET /api/health）。 */
export interface HealthResponse {
  version: string;
  piAvailable: boolean;
  piVersion: string | null;
  authRequired: boolean;
  hasConfiguredProvider: boolean;
}

/** 图片上下文预算档位（MB）。 */
export type ImageBudgetMb = 2 | 4 | 8;

/** 图片上下文预算配置。 */
export interface ImageBudgetConfig {
  budgetMb: ImageBudgetMb;
}

/** WebSocket / SSH 隧道连接状态。 */
export type ConnectionState = "connected" | "reconnecting" | "disconnected";

/** WebUI 本体更新状态。 */
export type WebUiUpdateState =
  | "idle"
  | "checking"
  | "upToDate"
  | "updateAvailable"
  | "updating"
  | "restartRequired"
  | "error";

/** WebUI 自动检查间隔（小时）。 */
export type WebUiUpdateIntervalHours = 6 | 12 | 24;

/** WebUI 本体更新配置。 */
export interface WebUiUpdateConfig {
  checkEnabled: boolean;
  autoApply: boolean;
  intervalHours: WebUiUpdateIntervalHours;
}

/** WebUI 本体更新状态（GET /api/system/webui-update）。 */
export interface WebUiUpdateStatus extends WebUiUpdateConfig {
  currentVersion: string;
  latestVersion: string | null;
  updateAvailable: boolean;
  releaseUrl: string | null;
  assetName: string | null;
  assetSha256: string | null;
  publishedAt: string | null;
  state: WebUiUpdateState;
  canSelfUpdate: boolean;
  selfUpdateMode: "systemd-release" | "manual";
  lastCheckedAt: string | null;
  lastUpdatedAt: string | null;
  lastError: string | null;
}

/** WebUI 本体应用更新结果（POST /api/system/webui-update/apply）。 */
export interface WebUiUpdateApplyResponse {
  ok: boolean;
  status: WebUiUpdateStatus;
  message: string;
}

/** 原生 pi settings.json 中的 compaction 配置。 */
export interface CompactionSettings {
  enabled: boolean;
  reserveTokens: number;
  keepRecentTokens: number;
}

/** GET /api/system/compaction 返回。 */
export interface CompactionConfigResponse extends CompactionSettings {
  defaults: CompactionSettings;
}

/** POST /api/system/compaction 请求。 */
export type CompactionConfigUpdateRequest = Partial<CompactionSettings>;

/** 全局分级权限模式。 */
export type AgentPermissionMode = "read_only" | "workspace_only" | "guardrail" | "unrestricted";

/** GET /api/system/permissions 返回。 */
export interface AgentPermissionStatus {
  mode: AgentPermissionMode;
  updatedAt: string | null;
}

/** POST /api/system/permissions 请求。 */
export interface AgentPermissionUpdateRequest {
  mode: AgentPermissionMode;
}
