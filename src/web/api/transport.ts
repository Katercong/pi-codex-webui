/** 实时服务接口 */

import type {
  AgentPermissionMode,
  AgentPermissionStatus,
  ArtifactBatchSummary,
  ArtifactDetail,
  ArtifactDiscoverResponse,
  ArtifactImportDirRequest,
  ArtifactImportDirResponse,
  ArtifactListResponse,
  ArtifactRegisterRequest,
  ArtifactReviewRequest,
  ArtifactReworkDispatchRequest,
  ArtifactReworkDispatchResponse,
  AutoHandoffConfigResponse,
  AutoHandoffConfigUpdateRequest,
  BackgroundJobDetail,
  BackgroundJobListResponse,
  BackgroundJobLogsResponse,
  BackgroundJobNotifyResponse,
  BackgroundJobRetryRequest,
  BackgroundJobStartRequest,
  ClientWsMessage,
  CompactionConfigResponse,
  CompactionConfigUpdateRequest,
  ComputeProbeActionResponse,
  ComputeProbeConfigUpdateRequest,
  ComputeProbeDiscoverResponse,
  ComputeProbeSnapshot,
  CreateSessionRequest,
  CreateWorkspaceRequest,
  DiscoverModelsRequest,
  DiscoverModelsResponse,
  ExtensionAutoUpdateConfig,
  ExtensionUpdateApplyRequest,
  ExtensionUpdateApplyResponse,
  ExtensionUpdateCheckResponse,
  FeedbackCreateRequest,
  FeedbackEntry,
  FeedbackListResponse,
  ForkSessionRequest,
  FsFilePreviewResponse,
  FsExistsResponse,
  FsExistsUploadRef,
  FsSearchResponse,
  FsTreeNode,
  FsTreeResponse,
  GeminiPurgeActionRequest,
  GeminiPurgeActionResponse,
  GeminiPurgeStatus,
  GitDiffResponse,
  GitDiscardRequest,
  GitStatusResponse,
  HealthResponse,
  MaskedWebSearchConfig,
  MemoryPolicyUpdateRequest,
  MemoryTier,
  MkdirWorkspaceResponse,
  OrchestratorConfig,
  OrchestratorConfigUpdateRequest,
  PiRuntimeActionResponse,
  PiRuntimeStatus,
  ProbeProviderRequest,
  ProbeProviderResponse,
  ProviderUpsertRequest,
  ProvidersResponse,
  RenameSessionRequest,
  RewindMode,
  RewindPreviewResponse,
  RewindResponse,
  RewindUndoResponse,
  ServerWsMessage,
  SessionMutationResponse,
  SwarmAgentDetailResponse,
  SwarmDiscoveredExtension,
  SwarmGuardrailConfig,
  SwarmGuardrailUpdateRequest,
  SwarmSessionSnapshot,
  UploadedFileItem,
  WebSearchConfigUpdateRequest,
  WebSearchTestResponse,
  WebUiReleaseNote,
  WebUiUpdateApplyResponse,
  WebUiUpdateConfigUpdateRequest,
  WebUiUpdateStatus,
  WorkbenchAnalyticsResponse,
} from "@shared/index";
import type {
  ExtensionItem,
  ExtensionUiRequest,
  PanelDescriptor,
  PanelMcpResourceResponse,
  PanelMcpToolCallRequest,
  PanelMcpToolCallResponse,
  ProjectTrustStatus,
  ScheduledTask,
  SessionHistoryResponse,
  SessionSummary,
  WorkspaceSummary,
} from "@shared/index";
import type { ConnectionState, ImageBudgetConfig, ImageBudgetMb, SystemMetrics } from "@shared/index";

/** 带 HTTP 状态码与结构化详情的 API 请求错误。 */
export class ApiRequestError extends Error {
  readonly code?: string;
  readonly status?: number;
  readonly details?: Record<string, unknown>;

  constructor(message: string, options?: { code?: string; status?: number; details?: Record<string, unknown> }) {
    super(message);
    this.name = "ApiRequestError";
    this.code = options?.code;
    this.status = options?.status;
    this.details = options?.details;
  }
}

/* -------------------------------------------------------------------------- */
/* 传输接口                                                                    */
/* -------------------------------------------------------------------------- */

export interface CodexTransport {
  /* ------------------------------ 生命周期 ------------------------------ */

  /** 建立连接。 */
  connect(): void;
  /** 断开连接并清理定时器。 */
  disconnect(): void;
  /** 主动触发一次重连（用于 SSH 闪断恢复）。 */
  reconnect(): void;

  /* ------------------------------ 事件订阅 ------------------------------ */

  /** 订阅会话实时事件流。 */
  subscribe(sessionId: string, lastSeq?: number): void;
  /** 取消订阅会话。 */
  unsubscribe(sessionId: string): void;
  /** 发送一条客户端 → 服务端 WS 消息。 */
  send(message: ClientWsMessage): void;
  /** 监听服务端 → 客户端 WS 消息。返回取消监听函数。 */
  onMessage(listener: (message: ServerWsMessage) => void): () => void;
  /** 监听连接状态变化。返回取消监听函数。 */
  onConnectionChange(listener: (state: ConnectionState) => void): () => void;

  /* ------------------------------ 系统 ------------------------------ */

  getHealth(): Promise<HealthResponse>;
  getSystemMetrics(): Promise<SystemMetrics>;

  /* ------------------------------ 工作区 ------------------------------ */

  listWorkspaces(q?: string): Promise<WorkspaceSummary[]>;
  createWorkspace(body: CreateWorkspaceRequest): Promise<WorkspaceSummary>;
  renameWorkspace(path: string, name: string): Promise<WorkspaceSummary>;
  mkdirWorkspace(parentPath: string, name: string): Promise<MkdirWorkspaceResponse>;

  /* ------------------------------ 会话 ------------------------------ */

  listSessions(params?: {
    id?: string;
    cwd?: string;
    q?: string;
    limit?: number;
    offset?: number;
  }): Promise<SessionSummary[]>;
  createSession(body: CreateSessionRequest): Promise<SessionSummary>;
  getSessionHistory(sessionId: string): Promise<SessionHistoryResponse>;
  forkSession(sessionId: string, body: ForkSessionRequest): Promise<SessionMutationResponse>;
  cloneSession(sessionId: string): Promise<SessionMutationResponse>;
  renameSession(sessionId: string, body: RenameSessionRequest): Promise<SessionMutationResponse>;
  deleteSession(sessionId: string): Promise<void>;
  previewRewind(sessionId: string, entryId: string): Promise<RewindPreviewResponse>;
  rewindSession(sessionId: string, entryId: string, mode: RewindMode): Promise<RewindResponse>;
  undoRewind(sessionId: string, undoToken: string): Promise<RewindUndoResponse>;

  /* ------------------------------ Worker ------------------------------ */

  listWorkers(): Promise<SystemMetrics["workers"]>;
  stopWorker(sessionId: string): Promise<{ stopped: boolean }>;

  /* ------------------------------ Git ------------------------------ */

  getGitStatus(cwd: string): Promise<GitStatusResponse>;
  getGitDiff(cwd: string, path: string): Promise<GitDiffResponse>;
  discardGitChange(body: GitDiscardRequest): Promise<{ backupId: string; expiresAt: string }>;
  undoDiscard(cwd: string, backupId: string): Promise<{ restored: boolean }>;

  /* ------------------------------ 文件系统 ------------------------------ */

  listFsTree(cwd: string, rel?: string, offset?: number): Promise<FsTreeResponse>;
  checkFsExists(cwd: string, paths: string[], uploads?: FsExistsUploadRef[]): Promise<FsExistsResponse>;
  searchFs(cwd: string, q: string): Promise<FsSearchResponse>;
  readFsFile(cwd: string, rel: string): Promise<FsFilePreviewResponse>;
  /** 构造可直接用于 <img src> 的原始文件地址。 */
  rawFileUrl(cwd: string, rel: string): string;
  /** 构造经 SHA256 校验的产物预览/原图地址。 */
  rawArtifactUrl(id: string, width?: number): string;
  /** 流式上传本地文件到当前会话的上传目录。 */
  uploadFile(
    sessionId: string,
    file: File,
    onProgress?: (percent: number) => void,
  ): Promise<UploadedFileItem>;
  /** 删除指定会话中的已上传文件。 */
  deleteUpload(sessionId: string, id: string): Promise<void>;
  /** 读取已上传文件的预览信息。 */
  readUploadFile(sessionId: string, id: string): Promise<FsFilePreviewResponse>;
  /** 构造可直接用于下载或预览已上传文件的原始地址。 */
  rawUploadUrl(sessionId: string, id: string): string;

  /* ------------------------------ 模型与 Provider ------------------------------ */

  listProviders(): Promise<ProvidersResponse>;
  upsertProvider(id: string, body: ProviderUpsertRequest): Promise<ProvidersResponse>;
  deleteProvider(id: string): Promise<ProvidersResponse>;
  probeProvider(body: ProbeProviderRequest): Promise<ProbeProviderResponse>;
  discoverModels(body: DiscoverModelsRequest): Promise<DiscoverModelsResponse>;

  /* ------------------------------ 扩展与任务 ------------------------------ */

  /** 读取会话待处理的扩展 UI 请求。 */
  getPendingUiRequests(sessionId: string): Promise<ExtensionUiRequest[]>;
  /** 回执一次扩展 UI 阻塞弹窗。 */
  respondExtensionUi(
    sessionId: string,
    id: string,
    response: { value?: string; confirmed?: boolean; cancelled?: boolean },
  ): Promise<{ handled: boolean }>;

  /** 扩展 / MCP / 技能 条目列表。 */
  listExtensions(cwd?: string): Promise<ExtensionItem[]>;
  /** 查询项目信任状态。 */
  getProjectTrust(cwd: string): Promise<ProjectTrustStatus>;
  /** 更新项目信任状态（true 信任，false 不信任，null 清除）。 */
  setProjectTrust(cwd: string, trusted: boolean | null): Promise<ProjectTrustStatus>;
  manage<T>(path: string, data: unknown): Promise<T>;

  /** 插件更新检查、批量更新与自动更新设置。 */
  getExtensionAutoUpdate(): Promise<ExtensionAutoUpdateConfig>;
  setExtensionAutoUpdate(
    patch: Partial<Pick<ExtensionAutoUpdateConfig, "checkEnabled" | "autoApply" | "intervalHours">>,
  ): Promise<ExtensionAutoUpdateConfig>;
  checkExtensionUpdates(cwd?: string): Promise<ExtensionUpdateCheckResponse>;
  applyExtensionUpdates(body: ExtensionUpdateApplyRequest): Promise<ExtensionUpdateApplyResponse>;

  /** 用户反馈列表、提交与删除。 */
  listFeedback(limit?: number, offset?: number): Promise<FeedbackListResponse>;
  createFeedback(body: FeedbackCreateRequest): Promise<FeedbackEntry>;
  deleteFeedback(id: string): Promise<{ deleted: boolean; id: string }>;

  /** 定时任务列表。 */
  listSchedules(): Promise<ScheduledTask[]>;
  /** 新建定时任务。 */
  createSchedule(task: Omit<ScheduledTask, "id" | "nextRunAt" | "lastRunAt">): Promise<ScheduledTask[]>;
  /** 切换定时任务启用状态。 */
  setScheduleEnabled(id: string, enabled: boolean): Promise<ScheduledTask[]>;
  /** 删除定时任务。 */
  deleteSchedule(id: string): Promise<ScheduledTask[]>;
  /** 立即试跑一次定时任务。 */
  runScheduleNow(id: string): Promise<{ triggered: boolean }>;

  /** 切换宿主机内存档位（预设或自定义）。 */
  setMemoryTier(input: MemoryTier | MemoryPolicyUpdateRequest): Promise<SystemMetrics>;

  /** 图片上下文预算上限（2 / 4 / 8 MB 预设、>= 0.5 自定义或 null 不限制）。 */
  getImageBudget(): Promise<ImageBudgetConfig>;
  setImageBudget(budgetMb: ImageBudgetMb): Promise<ImageBudgetConfig>;

  /** WebUI 本体检查更新与自动更新。 */
  getWebUiUpdateStatus(): Promise<WebUiUpdateStatus>;
  setWebUiUpdateConfig(body: WebUiUpdateConfigUpdateRequest): Promise<WebUiUpdateStatus>;
  checkWebUiUpdate(): Promise<WebUiUpdateStatus>;
  applyWebUiUpdate(expectedVersion?: string): Promise<WebUiUpdateApplyResponse>;
  getCurrentReleaseNote(): Promise<WebUiReleaseNote>;
  getWorkbenchAnalytics(params?: {
    cwd?: string;
    days?: 7 | 30 | 90 | "all";
  }): Promise<WorkbenchAnalyticsResponse>;

  /** pi 内核检测、检查更新与安装升级。 */
  getPiRuntimeStatus(): Promise<PiRuntimeStatus>;
  checkPiRuntime(): Promise<PiRuntimeStatus>;
  installPiRuntime(version?: string): Promise<PiRuntimeActionResponse>;

  /** pi-gemini-purge 个人全局一键挂载与启停。 */
  getGeminiPurgeStatus(): Promise<GeminiPurgeStatus>;
  applyGeminiPurgeAction(action: GeminiPurgeActionRequest["action"]): Promise<GeminiPurgeActionResponse>;

  /** 联网搜索配置与连通测试。 */
  getWebSearchConfig(): Promise<MaskedWebSearchConfig>;
  setWebSearchConfig(body: WebSearchConfigUpdateRequest): Promise<MaskedWebSearchConfig>;
  testWebSearchConfig(body?: WebSearchConfigUpdateRequest & { query?: string }): Promise<WebSearchTestResponse>;

  /** 上下文压缩配置（原生 settings.json compaction）。 */
  getCompactionConfig(): Promise<CompactionConfigResponse>;
  setCompactionConfig(body: CompactionConfigUpdateRequest): Promise<CompactionConfigResponse>;

  /** 阶段边界自动交接配置与会话操作。 */
  getHandoffConfig(): Promise<AutoHandoffConfigResponse>;
  setHandoffConfig(body: AutoHandoffConfigUpdateRequest): Promise<AutoHandoffConfigResponse>;
  cancelHandoff(sessionId: string): Promise<{ ok: boolean }>;
  proceedHandoff(sessionId: string): Promise<{ ok: boolean }>;

  /** 全局 Agent 分级权限模式。 */
  getPermissionConfig(): Promise<AgentPermissionStatus>;
  setPermissionConfig(mode: AgentPermissionMode): Promise<AgentPermissionStatus>;

  /** Orchestrator 编排模式配置（主模/底模与思考档位）。 */
  getOrchestratorConfig(): Promise<OrchestratorConfig>;
  setOrchestratorConfig(body: OrchestratorConfigUpdateRequest): Promise<OrchestratorConfig>;

  /* ------------------------------ Swarm 多代理协同 ------------------------------ */

  getSwarmConfig(): Promise<SwarmGuardrailConfig>;
  setSwarmConfig(body: SwarmGuardrailUpdateRequest): Promise<SwarmGuardrailConfig>;
  listSwarmExtensions?(cwd?: string): Promise<SwarmDiscoveredExtension[]>;
  getSessionSwarm(sessionId: string): Promise<SwarmSessionSnapshot | null>;
  getSwarmAgentDetail(sessionId: string, agentId: string): Promise<SwarmAgentDetailResponse>;
  abortSwarmAgent(sessionId: string, agentId: string): Promise<SwarmSessionSnapshot>;

  /* ------------------------------ 插件侧栏面板与 MCP App ------------------------------ */

  listPanels(cwd?: string): Promise<PanelDescriptor[]>;
  readPanelMcpResource(panelId: string, cwd?: string): Promise<PanelMcpResourceResponse>;
  callPanelMcpTool(panelId: string, body: PanelMcpToolCallRequest): Promise<PanelMcpToolCallResponse>;
  readAdHocMcpResource(server: string, uri: string, cwd?: string): Promise<PanelMcpResourceResponse>;
  callAdHocMcpTool(server: string, body: PanelMcpToolCallRequest): Promise<PanelMcpToolCallResponse>;

  /* ------------------------------ 后台长任务与算力探针 ------------------------------ */

  listJobs(params?: {
    cwd?: string;
    sessionId?: string;
    status?: string;
    limit?: number;
  }): Promise<BackgroundJobListResponse>;
  startJob(body: BackgroundJobStartRequest): Promise<BackgroundJobDetail>;
  getJob(id: string): Promise<BackgroundJobDetail>;
  getJobLogs(id: string, offset?: number, limit?: number): Promise<BackgroundJobLogsResponse>;
  cancelJob(id: string): Promise<BackgroundJobDetail>;
  retryJob(id: string, body?: BackgroundJobRetryRequest): Promise<BackgroundJobDetail>;
  notifyJobToSession(id: string): Promise<BackgroundJobNotifyResponse>;
  getComputeProbe(cwd: string): Promise<ComputeProbeSnapshot>;
  discoverComputeProbes(cwd: string): Promise<ComputeProbeDiscoverResponse>;
  saveComputeProbeConfig(body: ComputeProbeConfigUpdateRequest): Promise<ComputeProbeSnapshot>;
  checkComputeProbe(cwd: string): Promise<ComputeProbeActionResponse>;
  stopComputeProbe(cwd: string): Promise<ComputeProbeActionResponse>;

  /* ------------------------------ 多模态产物评审台 ------------------------------ */

  listArtifacts(params?: {
    cwd?: string;
    batchId?: string;
    groupKey?: string;
    verdict?: string;
    pinned?: boolean;
    q?: string;
    limit?: number;
  }): Promise<ArtifactListResponse>;
  discoverArtifacts(cwd: string): Promise<ArtifactDiscoverResponse>;
  registerArtifact(body: ArtifactRegisterRequest): Promise<ArtifactDetail>;
  getArtifact(id: string): Promise<ArtifactDetail>;
  reviewArtifact(id: string, body: ArtifactReviewRequest): Promise<ArtifactDetail>;
  pinArtifact(id: string, pinned: boolean): Promise<ArtifactDetail>;
  deleteArtifact(id: string): Promise<{ deleted: boolean; id: string }>;
  importArtifactsDir(body: ArtifactImportDirRequest): Promise<ArtifactImportDirResponse>;
  dispatchArtifactRework(body: ArtifactReworkDispatchRequest): Promise<ArtifactReworkDispatchResponse>;
}

export type { ArtifactBatchSummary };
