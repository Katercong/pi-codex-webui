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

/** 预设内存档位（SPEC §3.2 / §8.2）。 */
export type PresetMemoryTier = "low" | "standard" | "high";

/** 内存档位（SPEC §3.2 / §8.2）。 */
export type MemoryTier = PresetMemoryTier | "custom";

/** 更新内存策略请求（POST /api/system/tier）。 */
export interface MemoryPolicyUpdateRequest {
  memoryTier: MemoryTier;
  maxWorkers?: number;
  idleTtlSec?: number;
}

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

/** 官方 pi 运行时包名与兼容下限。 */
export const PI_PACKAGE_NAME = "@earendil-works/pi-coding-agent";
export const PI_MIN_VERSION = "1.12.0";

/** 官方 pi-gemini-purge 生态常量。 */
export const PI_GEMINI_PURGE_REPO = "Katercong/pi-gemini-purge";
export const PI_GEMINI_PURGE_SOURCE = "git:github.com/Katercong/pi-gemini-purge";
export const PI_GEMINI_PURGE_ALLOW_KEY = "pi-gemini-purge";

/** pi 内核可用性状态原因。 */
export type PiAvailabilityReason = "ok" | "missing" | "outdated" | "error";

/** pi 内核运行时操作状态。 */
export type PiRuntimeOperation = "idle" | "checking" | "installing" | "upgrading";

/** 健康检查返回（SPEC §8.3 GET /api/health）。 */
export interface HealthResponse {
  version: string;
  piAvailable: boolean;
  piVersion: string | null;
  authRequired: boolean;
  hasConfiguredProvider: boolean;
  piMinVersion?: string;
  piCompatible?: boolean;
  piReason?: PiAvailabilityReason;
}

/** pi 内核运行时状态（GET /api/system/pi-runtime）。 */
export interface PiRuntimeStatus {
  packageName: string;
  minVersion: string;
  piAvailable: boolean;
  piCompatible: boolean;
  piVersion: string | null;
  latestVersion: string | null;
  updateAvailable: boolean;
  reason: PiAvailabilityReason;
  launchLabel: string | null;
  operation: PiRuntimeOperation;
  lastCheckedAt: string | null;
  lastUpdatedAt: string | null;
  lastError: string | null;
  hint: string | null;
  recommendedCommand: string;
}

/** pi 内核安装或升级请求（POST /api/system/pi-runtime/install）。 */
export interface PiRuntimeInstallRequest {
  /** 仅允许 "latest" 或严格 semver 版本号，省略时默认 "latest"。 */
  version?: string;
}

/** pi 内核安装或升级返回（POST /api/system/pi-runtime/install）。 */
export interface PiRuntimeActionResponse {
  ok: boolean;
  status: PiRuntimeStatus;
  message: string;
  rolledBack?: boolean;
  previousVersion?: string | null;
}

/** pi-gemini-purge 全局挂载状态（GET /api/extensions/gemini-purge）。 */
export interface GeminiPurgeStatus {
  repo: string;
  installed: boolean;
  enabled: boolean;
  inSwarmAllowlist: boolean;
  itemId: string | null;
  source: string | null;
  description: string | null;
}

/** pi-gemini-purge 一键操作请求（POST /api/extensions/gemini-purge）。 */
export interface GeminiPurgeActionRequest {
  action: "mount" | "enable" | "disable" | "uninstall";
}

/** pi-gemini-purge 一键操作返回。 */
export interface GeminiPurgeActionResponse {
  ok: boolean;
  status: GeminiPurgeStatus;
  message: string;
}

/** 图片上下文预算上限（MB）；2/4/8 为预设，>=0.5 任意有限数为自定义（不设张数硬顶），null 为不限制。 */
export type ImageBudgetMb = number | null;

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

/** WebUI 版本更新说明快照（用于升级/热更新后弹窗展示与回退复看）。 */
export interface WebUiReleaseNote {
  version: string;
  previousVersion: string | null;
  title: string;
  notes: string;
  releaseUrl: string | null;
  publishedAt: string | null;
  source: "github" | "local" | "fallback";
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
  latestReleaseTitle?: string | null;
  latestReleaseNotes?: string | null;
  installedRelease?: WebUiReleaseNote | null;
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
