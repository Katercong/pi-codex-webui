/**
 * 后台长任务与可选算力探针契约（SPEC.md §后台长任务与算力控制面）。
 * 字段统一 camelCase，与后端 SQLite / REST / WS / 内置工具严格对齐。
 */

/** 后台任务整体状态。 */
export type BackgroundJobStatus =
  | "queued"
  | "running"
  | "succeeded"
  | "partial"
  | "failed"
  | "cancelled";

/** 后台任务单个分项状态。 */
export type BackgroundJobItemStatus = "pending" | "running" | "done" | "failed" | "skipped";

/** 单个分项明细（例如单格分镜、单个批次或单个文件）。 */
export interface BackgroundJobItem {
  itemId: string;
  ord: number;
  label: string;
  status: BackgroundJobItemStatus;
  stage: string | null;
  progress: number | null;
  artifactPath: string | null;
  error: string | null;
  attempts: number;
  durationMs: number | null;
  startedAt: string | null;
  finishedAt: string | null;
  meta: Record<string, unknown> | null;
}

/** 后台任务列表摘要（WS `jobUpdated` 与列表接口共用）。 */
export interface BackgroundJobSummary {
  id: string;
  sessionId: string | null;
  cwd: string;
  title: string;
  command: string;
  outputDir: string | null;
  status: BackgroundJobStatus;
  stage: string | null;
  totalItems: number;
  completedItems: number;
  failedItems: number;
  runningItems: number;
  retryOf: string | null;
  rootJobId: string;
  attemptNumber: number;
  notifyOnComplete: boolean;
  maxAutoRetries: number;
  autoRetryCount: number;
  exitCode: number | null;
  signal: string | null;
  error: string | null;
  logTotalLines: number;
  notifiedAt: string | null;
  createdAt: string;
  startedAt: string | null;
  finishedAt: string | null;
  updatedAt: string;
  durationMs: number | null;
  revision: number;
}

/** 后台任务运行态轻量内存预览帧（不写入 SQLite，终态自动释放）。 */
export interface BackgroundJobPreview {
  dataUrl: string;
  itemId: string | null;
  stage: string | null;
  step: number | null;
  totalSteps: number | null;
  updatedAt: string;
}

/** 后台任务详情（含分项列表与日志尾部）。 */
export interface BackgroundJobDetail extends BackgroundJobSummary {
  selectedItemIds: string[] | null;
  items: BackgroundJobItem[];
  logTail: string[];
  preview?: BackgroundJobPreview | null;
}

/** 启动后台任务请求（POST /api/jobs 与工具 job_start）。 */
export interface BackgroundJobStartRequest {
  cwd: string;
  sessionId?: string | null;
  title?: string;
  command: string;
  outputDir?: string | null;
  items?: Array<{ id?: string; itemId?: string; label?: string; meta?: Record<string, unknown> }>;
  notifyOnComplete?: boolean;
  maxAutoRetries?: number;
  timeoutSec?: number;
  retryOf?: string | null;
  failedOnly?: boolean;
}

/** 重试后台任务请求（POST /api/jobs/:id/retry 与工具 job_retry）。 */
export interface BackgroundJobRetryRequest {
  failedOnly?: boolean;
  itemIds?: string[];
  command?: string;
  outputDir?: string | null;
  notifyOnComplete?: boolean;
  timeoutSec?: number;
}

/** GET /api/jobs 响应。 */
export interface BackgroundJobListResponse {
  jobs: BackgroundJobSummary[];
  runningCount: number;
  maxConcurrent: number;
}

/** GET /api/jobs/:id/logs 响应。 */
export interface BackgroundJobLogsResponse {
  jobId: string;
  lines: string[];
  offset: number;
  totalLines: number;
  truncated: boolean;
}

/** POST /api/jobs/:id/notify 响应。 */
export interface BackgroundJobNotifyResponse {
  ok: boolean;
  jobId: string;
  sessionId: string;
  delivery: "prompt" | "follow_up";
  notifiedAt: string;
}

/** 算力探针健康状态。 */
export type ComputeProbeStatus = "unconfigured" | "unknown" | "idle" | "active" | "offline" | "error";

/** 内置安全算力探针模板 ID（允许 Agent 无感直接接入，无需二次确认）。 */
export type ComputeProbePresetId = "local-gpu" | "colabctl" | "local-comfyui";

/** 算力候选探测来源类型。 */
export type ComputeProbeCandidateKind = ComputeProbePresetId | "ssh-host" | "workspace-script";

/** 单个自动发现的算力候选条目。 */
export interface ComputeProbeCandidate {
  id: string;
  kind: ComputeProbeCandidateKind;
  label: string;
  summary: string;
  available: boolean;
  requiresConfirmation: boolean;
  presetId: ComputeProbePresetId | null;
  statusCommand: string;
  stopCommand: string;
  timeoutSec: number;
}

/** GET /api/compute-probe/discover 响应。 */
export interface ComputeProbeDiscoverResponse {
  cwd: string;
  candidates: ComputeProbeCandidate[];
  discoveredAt: string;
}

/** 工作区算力探针配置（webui-compute-probes.json）。 */
export interface ComputeProbeConfig {
  enabled: boolean;
  label: string;
  statusCommand: string;
  stopCommand: string;
  timeoutSec: number;
  updatedAt: string | null;
}

/** 算力探针快照（GET /api/compute-probe）。 */
export interface ComputeProbeSnapshot {
  cwd: string;
  config: ComputeProbeConfig;
  status: ComputeProbeStatus;
  summary: string | null;
  outputTail: string | null;
  exitCode: number | null;
  durationMs: number | null;
  lastCheckedAt: string | null;
  lastError: string | null;
  hint?: string | null;
  activeCount: number | null;
}

/** POST /api/compute-probe/config 请求体。 */
export interface ComputeProbeConfigUpdateRequest {
  cwd: string;
  presetId?: ComputeProbePresetId | null;
  enabled?: boolean;
  label?: string;
  statusCommand?: string;
  stopCommand?: string;
  timeoutSec?: number;
}

/** POST /api/compute-probe/check 与 /stop 响应体。 */
export interface ComputeProbeActionResponse {
  ok: boolean;
  snapshot: ComputeProbeSnapshot;
  message: string;
}
