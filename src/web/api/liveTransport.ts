/**
 * 真实传输层：基于 fetch REST 与 WebSocket /ws。
 * 支持 Bearer Token、
 * 指数退避重连、lastSeq 断线续接与 (sessionId, seq) 去重。
 */

import type {
  AgentPermissionMode,
  AgentPermissionStatus,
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
  ExtensionItem,
  ExtensionUiRequest,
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
  FsTreeResponse,
  GeminiPurgeActionRequest,
  GeminiPurgeActionResponse,
  GeminiPurgeStatus,
  GitDiffResponse,
  GitDiscardRequest,
  GitStatusResponse,
  HealthResponse,
  ImageBudgetConfig,
  ImageBudgetMb,
  MemoryPolicyUpdateRequest,
  MemoryTier,
  MaskedWebSearchConfig,
  MkdirWorkspaceResponse,
  OrchestratorConfig,
  OrchestratorConfigUpdateRequest,
  PiRuntimeActionResponse,
  PiRuntimeStatus,
  WebSearchConfigUpdateRequest,
  WebSearchTestResponse,
  WebUiReleaseNote,
  WebUiUpdateApplyResponse,
  WebUiUpdateConfigUpdateRequest,
  WebUiUpdateStatus,
  WorkbenchAnalyticsResponse,
  PanelDescriptor,
  PanelMcpResourceResponse,
  PanelMcpToolCallRequest,
  PanelMcpToolCallResponse,
  ProbeProviderRequest,
  ProbeProviderResponse,
  ProjectTrustStatus,
  ProviderUpsertRequest,
  ProvidersResponse,
  RenameSessionRequest,
  RewindMode,
  RewindPreviewResponse,
  RewindResponse,
  RewindUndoResponse,
  ScheduledTask,
  ServerWsMessage,
  SessionHistoryResponse,
  SessionMutationResponse,
  SessionSummary,
  SwarmAgentDetailResponse,
  SwarmDiscoveredExtension,
  SwarmGuardrailConfig,
  SwarmGuardrailUpdateRequest,
  SwarmSessionSnapshot,
  SystemMetrics,
  UploadedFileItem,
  WorkspaceSummary,
} from "@shared/index";
import { ApiRequestError, type CodexTransport } from "./transport";

const RECONNECT_BASE_MS = 500;
const RECONNECT_MAX_MS = 15_000;

export interface LiveTransportOptions {
  baseUrl?: string;
  token?: string | null;
  WebSocketImpl?: typeof WebSocket;
  fetchImpl?: typeof fetch;
}

export class LiveTransport implements CodexTransport {
  private baseUrl: string;
  private token: string | null;
  private ws: WebSocket | null = null;
  private socketImpl: typeof WebSocket;
  private fetchImpl: typeof fetch;

  private messageListeners = new Set<(message: ServerWsMessage) => void>();
  private connectionListeners = new Set<(state: "connected" | "reconnecting" | "disconnected") => void>();

  private subscribed = new Map<string, number | undefined>();
  /** 每个会话已处理过的最大 seq，用于重连补发去重。 */
  private runs = new Map<string, string>();
  private seenSeq = new Map<string, number>();
  private attempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private manualClose = false;
  private state: "connected" | "reconnecting" | "disconnected" = "disconnected";

  constructor(options: LiveTransportOptions = {}) {
    this.baseUrl = (options.baseUrl ?? "").replace(/\/$/, "");
    this.token = options.token ?? readTokenFromLocation();
    this.socketImpl = options.WebSocketImpl ?? WebSocket;
    this.fetchImpl = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  }

  /* ------------------------------ 连接管理 ------------------------------ */

  connect(): void {
    this.manualClose = false;
    this.openSocket();
  }

  disconnect(): void {
    this.manualClose = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.ws?.close(1000, "client disconnect");
    this.ws = null;
    this.setState("disconnected");
  }

  reconnect(): void {
    this.manualClose = false;
    this.attempt = 0;
    this.ws?.close(4000, "manual reconnect");
    this.ws = null;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.setState("reconnecting");
    this.openSocket();
  }

  private wsUrl(): string {
    const base =
      this.baseUrl || (typeof window !== "undefined" ? window.location.origin : "http://127.0.0.1:5174");
    const url = new URL(`${base}/ws`, base);
    if (this.token) url.searchParams.set("token", this.token);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    return url.toString();
  }

  private openSocket(): void {
    if (typeof this.socketImpl !== "function") return;
    let socket: WebSocket;
    try {
      socket = new this.socketImpl(this.wsUrl());
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.ws = socket;

    socket.onopen = () => {
      if (socket !== this.ws) return;
      this.attempt = 0;
      this.setState("connected");
      for (const [sessionId, lastSeq] of this.subscribed) {
        this.sendRaw({
          type: "subscribe",
          sessionId,
          runId: this.runs.get(sessionId),
          ...(lastSeq !== undefined ? { lastSeq } : {}),
        });
      }
    };

    socket.onmessage = (event: MessageEvent) => {
      const payload = parseWsMessage(event.data);
      if (!payload) return;
      if (socket !== this.ws) return;
      if (payload.type === "subscribed" || payload.type === "rpcEvent" || payload.type === "threadSnapshot") {
        if (!this.subscribed.has(payload.sessionId)) return;
        if (payload.runId !== this.runs.get(payload.sessionId)) {
          this.seenSeq.delete(payload.sessionId);
          this.subscribed.set(payload.sessionId, undefined);
          if (payload.runId) this.runs.set(payload.sessionId, payload.runId);
          else this.runs.delete(payload.sessionId);
        }
      }
      if (payload.type === "rpcEvent") {
        const seen = this.seenSeq.get(payload.sessionId) ?? 0;
        if (payload.seq <= seen) return; // (sessionId, seq) 去重
        this.seenSeq.set(payload.sessionId, payload.seq);
        const sub = this.subscribed.get(payload.sessionId);
        if (sub === undefined || payload.seq > sub) this.subscribed.set(payload.sessionId, payload.seq);
      }
      if (payload.type === "threadSnapshot") {
        this.seenSeq.set(payload.sessionId, payload.seq);
        this.subscribed.set(payload.sessionId, payload.seq);
      }
      this.emitMessage(payload);
    };

    socket.onclose = () => {
      if (this.manualClose || socket !== this.ws) return;
      this.scheduleReconnect();
    };

    socket.onerror = () => {
      /* onclose 会接管重连 */
    };
  }

  private scheduleReconnect(): void {
    if (this.manualClose || this.reconnectTimer) return;
    this.setState("reconnecting");
    const delayMs = Math.min(RECONNECT_MAX_MS, RECONNECT_BASE_MS * 2 ** this.attempt);
    this.attempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.openSocket();
    }, delayMs);
  }

  private setState(next: "connected" | "reconnecting" | "disconnected"): void {
    if (this.state === next) return;
    this.state = next;
    for (const listener of [...this.connectionListeners]) listener(next);
  }

  /* ------------------------------ 事件流 ------------------------------ */

  subscribe(sessionId: string, lastSeq?: number): void {
    const cursor = lastSeq ?? this.seenSeq.get(sessionId);
    this.subscribed.set(sessionId, cursor);
    this.sendRaw({
      type: "subscribe",
      sessionId,
      runId: this.runs.get(sessionId),
      ...(cursor !== undefined ? { lastSeq: cursor } : {}),
    });
  }

  unsubscribe(sessionId: string): void {
    this.subscribed.delete(sessionId);
    this.seenSeq.delete(sessionId);
    this.runs.delete(sessionId);
    this.sendRaw({ type: "unsubscribe", sessionId });
  }

  send(message: ClientWsMessage): void {
    if (this.ws?.readyState !== 1) {
      if ("requestId" in message)
        this.emitMessage({
          type: "commandResult",
          requestId: message.requestId,
          sessionId: message.sessionId,
          success: false,
          error: { code: "BAD_REQUEST", message: "连接中断，未发送" },
        });
      return;
    }
    try {
      this.sendRaw(message);
    } catch {
      this.reconnect();
    }
  }

  private sendRaw(message: ClientWsMessage): void {
    if (this.ws && this.ws.readyState === 1) {
      this.ws.send(JSON.stringify(message));
    }
  }

  onMessage(listener: (message: ServerWsMessage) => void): () => void {
    this.messageListeners.add(listener);
    return () => this.messageListeners.delete(listener);
  }

  onConnectionChange(listener: (state: "connected" | "reconnecting" | "disconnected") => void): () => void {
    this.connectionListeners.add(listener);
    return () => this.connectionListeners.delete(listener);
  }

  private emitMessage(message: ServerWsMessage): void {
    for (const listener of [...this.messageListeners]) listener(message);
  }

  /* ------------------------------ REST 基础 ------------------------------ */

  private headers(extra?: Record<string, string>): Record<string, string> {
    const headers: Record<string, string> = { Accept: "application/json", ...extra };
    if (this.token) headers.Authorization = `Bearer ${this.token}`;
    return headers;
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      ...init,
      headers: this.headers({
        ...(init.body ? { "Content-Type": "application/json" } : {}),
        ...(init.headers as Record<string, string> | undefined),
      }),
    });
    if (!response.ok) {
      let message = `请求失败 (${response.status})`;
      let code: string | undefined;
      let details: Record<string, unknown> | undefined;
      try {
        const body = (await response.json()) as {
          message?: string;
          code?: string;
          details?: Record<string, unknown>;
        };
        if (body?.message) message = body.message;
        if (typeof body?.code === "string") code = body.code;
        if (body?.details && typeof body.details === "object" && !Array.isArray(body.details)) {
          details = body.details;
        }
      } catch {
        /* 忽略解析错误 */
      }
      throw new ApiRequestError(message, { code, status: response.status, details });
    }
    if (response.status === 204) return undefined as T;
    return (await response.json()) as T;
  }

  private qs(params: Record<string, string | number | undefined>): string {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined) search.set(key, String(value));
    }
    const text = search.toString();
    return text ? `?${text}` : "";
  }

  /* ------------------------------ 系统 ------------------------------ */

  getHealth(): Promise<HealthResponse> {
    return this.request<HealthResponse>("/api/health");
  }

  getSystemMetrics(): Promise<SystemMetrics> {
    return this.request<SystemMetrics>("/api/system/metrics");
  }

  /* ------------------------------ 工作区 ------------------------------ */

  listWorkspaces(q?: string): Promise<WorkspaceSummary[]> {
    return this.request<WorkspaceSummary[]>(`/api/workspaces${this.qs({ q })}`);
  }

  createWorkspace(body: CreateWorkspaceRequest): Promise<WorkspaceSummary> {
    return this.request<WorkspaceSummary>("/api/workspaces", {
      method: "POST",
      body: JSON.stringify(body),
    });
  }

  renameWorkspace(path: string, name: string): Promise<WorkspaceSummary> {
    return this.request<WorkspaceSummary>("/api/workspaces/rename", {
      method: "POST",
      body: JSON.stringify({ path, name }),
    });
  }

  mkdirWorkspace(parentPath: string, name: string): Promise<MkdirWorkspaceResponse> {
    return this.request<MkdirWorkspaceResponse>("/api/workspaces/mkdir", {
      method: "POST",
      body: JSON.stringify({ parentPath, name }),
    });
  }

  /* ------------------------------ 会话 ------------------------------ */

  listSessions(params?: {
    id?: string;
    cwd?: string;
    q?: string;
    limit?: number;
    offset?: number;
  }): Promise<SessionSummary[]> {
    return this.request<SessionSummary[]>(
      `/api/sessions${this.qs({ id: params?.id, cwd: params?.cwd, q: params?.q, limit: params?.limit, offset: params?.offset })}`,
    );
  }

  createSession(body: CreateSessionRequest): Promise<SessionSummary> {
    return this.request<SessionSummary>("/api/sessions", { method: "POST", body: JSON.stringify(body) });
  }

  getSessionHistory(sessionId: string): Promise<SessionHistoryResponse> {
    return this.request<SessionHistoryResponse>(`/api/sessions/${encodeURIComponent(sessionId)}/history`);
  }

  forkSession(sessionId: string, body: ForkSessionRequest): Promise<SessionMutationResponse> {
    return this.request<SessionMutationResponse>(`/api/sessions/${encodeURIComponent(sessionId)}/fork`, {
      method: "POST",
      body: JSON.stringify(body),
    });
  }

  cloneSession(sessionId: string): Promise<SessionMutationResponse> {
    return this.request<SessionMutationResponse>(`/api/sessions/${encodeURIComponent(sessionId)}/clone`, {
      method: "POST",
    });
  }

  renameSession(sessionId: string, body: RenameSessionRequest): Promise<SessionMutationResponse> {
    return this.request<SessionMutationResponse>(`/api/sessions/${encodeURIComponent(sessionId)}/rename`, {
      method: "PATCH",
      body: JSON.stringify(body),
    });
  }

  async deleteSession(sessionId: string): Promise<void> {
    await this.request<void>(`/api/sessions/${encodeURIComponent(sessionId)}`, { method: "DELETE" });
  }

  /* ------------------------------ Worker ------------------------------ */

  listWorkers(): Promise<SystemMetrics["workers"]> {
    return this.request<SystemMetrics["workers"]>("/api/workers");
  }

  stopWorker(sessionId: string): Promise<{ stopped: boolean }> {
    return this.request<{ stopped: boolean }>(`/api/workers/${encodeURIComponent(sessionId)}/stop`, {
      method: "POST",
    });
  }

  /* ------------------------------ Git ------------------------------ */

  getGitStatus(cwd: string): Promise<GitStatusResponse> {
    return this.request<GitStatusResponse>(`/api/git/status${this.qs({ cwd })}`);
  }

  getGitDiff(cwd: string, path: string): Promise<GitDiffResponse> {
    return this.request<GitDiffResponse>(`/api/git/diff${this.qs({ cwd, path })}`);
  }

  discardGitChange(body: GitDiscardRequest): Promise<{ backupId: string; expiresAt: string }> {
    return this.request<{ backupId: string; expiresAt: string }>("/api/git/discard", {
      method: "POST",
      body: JSON.stringify(body),
    });
  }

  undoDiscard(cwd: string, backupId: string): Promise<{ restored: boolean }> {
    return this.request<{ restored: boolean }>("/api/git/undiscard", {
      method: "POST",
      body: JSON.stringify({ cwd, backupId }),
    });
  }

  /* ------------------------------ 文件系统 ------------------------------ */

  listFsTree(cwd: string, rel = "", offset = 0): Promise<FsTreeResponse> {
    return this.request<FsTreeResponse>(`/api/fs/tree${this.qs({ cwd, rel, offset })}`);
  }

  checkFsExists(cwd: string, paths: string[], uploads?: FsExistsUploadRef[]): Promise<FsExistsResponse> {
    return this.request<FsExistsResponse>("/api/fs/exists", {
      method: "POST",
      body: JSON.stringify({ cwd, paths, uploads }),
    });
  }

  searchFs(cwd: string, q: string): Promise<FsSearchResponse> {
    return this.request<FsSearchResponse>(`/api/fs/search${this.qs({ cwd, q })}`);
  }

  readFsFile(cwd: string, rel: string): Promise<FsFilePreviewResponse> {
    return this.request<FsFilePreviewResponse>(`/api/fs/file${this.qs({ cwd, rel })}`);
  }

  rawFileUrl(cwd: string, rel: string): string {
    return `${this.baseUrl}/api/fs/raw${this.qs({ cwd, rel })}${this.token ? `&token=${encodeURIComponent(this.token)}` : ""}`;
  }

  rawArtifactUrl(id: string, width?: number): string {
    return `${this.baseUrl}/api/artifacts/${encodeURIComponent(id)}/raw${this.qs({
      ...(width ? { w: width } : {}),
      ...(this.token ? { token: this.token } : {}),
    })}`;
  }

  uploadFile(
    sessionId: string,
    file: File,
    onProgress?: (percent: number) => void,
  ): Promise<UploadedFileItem> {
    return new Promise<UploadedFileItem>((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      const url = `${this.baseUrl}/api/uploads${this.qs({ sessionId, name: file.name || "file" })}`;
      xhr.open("POST", url, true);
      xhr.setRequestHeader("Accept", "application/json");
      xhr.setRequestHeader("Content-Type", "application/octet-stream");
      if (file.type) xhr.setRequestHeader("X-Upload-Mime", file.type);
      if (this.token) xhr.setRequestHeader("Authorization", `Bearer ${this.token}`);

      xhr.upload.onprogress = (event) => {
        if (!onProgress) return;
        if (event.lengthComputable && event.total > 0) {
          onProgress(Math.min(100, Math.round((event.loaded / event.total) * 100)));
        }
      };

      xhr.onload = () => {
        const text = xhr.responseText || "";
        if (xhr.status >= 200 && xhr.status < 300) {
          try {
            const parsed = JSON.parse(text) as UploadedFileItem;
            onProgress?.(100);
            resolve(parsed);
          } catch {
            reject(new ApiRequestError("上传响应解析失败", { status: xhr.status }));
          }
          return;
        }
        let message = `上传失败 (${xhr.status})`;
        let code: string | undefined;
        let details: Record<string, unknown> | undefined;
        try {
          const body = JSON.parse(text) as {
            message?: string;
            code?: string;
            details?: Record<string, unknown>;
          };
          if (body?.message) message = body.message;
          if (typeof body?.code === "string") code = body.code;
          if (body?.details && typeof body.details === "object" && !Array.isArray(body.details)) {
            details = body.details;
          }
        } catch {
          /* 忽略解析错误 */
        }
        reject(new ApiRequestError(message, { code, status: xhr.status, details }));
      };

      xhr.onerror = () => reject(new ApiRequestError("网络错误，上传失败"));
      xhr.onabort = () => reject(new ApiRequestError("上传已取消"));
      xhr.send(file);
    });
  }

  async deleteUpload(sessionId: string, id: string): Promise<void> {
    await this.request<void>(
      `/api/uploads/${encodeURIComponent(sessionId)}/${encodeURIComponent(id)}`,
      { method: "DELETE" },
    );
  }

  readUploadFile(sessionId: string, id: string): Promise<FsFilePreviewResponse> {
    return this.request<FsFilePreviewResponse>(
      `/api/uploads/${encodeURIComponent(sessionId)}/${encodeURIComponent(id)}/preview`,
    );
  }

  rawUploadUrl(sessionId: string, id: string): string {
    return `${this.baseUrl}/api/uploads/${encodeURIComponent(sessionId)}/${encodeURIComponent(id)}/raw${this.token ? `?token=${encodeURIComponent(this.token)}` : ""}`;
  }

  /* ------------------------------ 模型与 Provider ------------------------------ */

  listProviders(): Promise<ProvidersResponse> {
    return this.request<ProvidersResponse>("/api/models/providers");
  }

  upsertProvider(id: string, body: ProviderUpsertRequest): Promise<ProvidersResponse> {
    return this.request<ProvidersResponse>(`/api/models/providers/${encodeURIComponent(id)}`, {
      method: "PUT",
      body: JSON.stringify(body),
    });
  }

  deleteProvider(id: string): Promise<ProvidersResponse> {
    return this.request<ProvidersResponse>(`/api/models/providers/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
  }

  probeProvider(body: ProbeProviderRequest): Promise<ProbeProviderResponse> {
    return this.request<ProbeProviderResponse>("/api/models/probe", {
      method: "POST",
      body: JSON.stringify(body),
    });
  }

  discoverModels(body: DiscoverModelsRequest): Promise<DiscoverModelsResponse> {
    return this.request<DiscoverModelsResponse>("/api/models/discover", {
      method: "POST",
      body: JSON.stringify(body),
    });
  }

  /* ------------------------------ 扩展 UI ------------------------------ */

  async getPendingUiRequests(sessionId: string): Promise<ExtensionUiRequest[]> {
    const snapshot = await this.request<{ pendingUiRequests?: ExtensionUiRequest[] }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/history`,
    ).catch(() => null);
    return snapshot?.pendingUiRequests ?? [];
  }

  async respondExtensionUi(
    sessionId: string,
    id: string,
    response: { value?: string; confirmed?: boolean; cancelled?: boolean },
  ): Promise<{ handled: boolean }> {
    if (!this.ws || this.ws.readyState !== 1) {
      throw new Error("连接尚未就绪，请等待重连后再提交");
    }
    this.sendRaw({
      type: "extensionUiResponse",
      sessionId,
      id,
      ...(response.value !== undefined ? { value: response.value } : {}),
      ...(response.confirmed !== undefined ? { confirmed: response.confirmed } : {}),
      ...(response.cancelled !== undefined ? { cancelled: response.cancelled } : {}),
    });
    return { handled: true };
  }

  /* ------------------------------ 插件与定时任务 ------------------------------ */

  manage<T>(path: string, data: unknown): Promise<T> {
    return this.request<T>("/api/" + path, {
      method: "POST",
      headers: { "X-Webui-Action": "confirm" },
      body: JSON.stringify(data),
    });
  }
  listExtensions(cwd?: string): Promise<ExtensionItem[]> {
    return this.request<ExtensionItem[]>("/api/extensions" + this.qs({ cwd }));
  }

  getProjectTrust(cwd: string): Promise<ProjectTrustStatus> {
    return this.request<ProjectTrustStatus>("/api/trust" + this.qs({ cwd }));
  }

  setProjectTrust(cwd: string, trusted: boolean | null): Promise<ProjectTrustStatus> {
    return this.request<ProjectTrustStatus>("/api/trust", {
      method: "POST",
      headers: { "X-Webui-Action": "confirm" },
      body: JSON.stringify({ cwd, trusted }),
    });
  }

  getExtensionAutoUpdate(): Promise<ExtensionAutoUpdateConfig> {
    return this.request<ExtensionAutoUpdateConfig>("/api/extensions/auto-update");
  }

  setExtensionAutoUpdate(
    patch: Partial<Pick<ExtensionAutoUpdateConfig, "checkEnabled" | "autoApply" | "intervalHours">>,
  ): Promise<ExtensionAutoUpdateConfig> {
    return this.request<ExtensionAutoUpdateConfig>("/api/extensions/auto-update", {
      method: "POST",
      headers: patch.autoApply === true ? { "X-Webui-Action": "confirm" } : undefined,
      body: JSON.stringify(patch),
    });
  }

  checkExtensionUpdates(cwd?: string): Promise<ExtensionUpdateCheckResponse> {
    return this.request<ExtensionUpdateCheckResponse>("/api/extensions/updates/check", {
      method: "POST",
      body: JSON.stringify({ cwd }),
    });
  }

  applyExtensionUpdates(body: ExtensionUpdateApplyRequest): Promise<ExtensionUpdateApplyResponse> {
    return this.request<ExtensionUpdateApplyResponse>("/api/extensions/updates/apply", {
      method: "POST",
      headers: { "X-Webui-Action": "confirm" },
      body: JSON.stringify(body),
    });
  }

  listFeedback(limit = 50, offset = 0): Promise<FeedbackListResponse> {
    return this.request<FeedbackListResponse>(
      "/api/feedback" + this.qs({ limit, offset: offset > 0 ? offset : undefined }),
    );
  }

  createFeedback(body: FeedbackCreateRequest): Promise<FeedbackEntry> {
    return this.request<FeedbackEntry>("/api/feedback", {
      method: "POST",
      body: JSON.stringify(body),
    });
  }

  deleteFeedback(id: string): Promise<{ deleted: boolean; id: string }> {
    return this.request<{ deleted: boolean; id: string }>(`/api/feedback/${encodeURIComponent(id)}`, {
      method: "DELETE",
    });
  }

  listSchedules(): Promise<ScheduledTask[]> {
    return this.request<ScheduledTask[]>("/api/schedules");
  }

  createSchedule(task: Omit<ScheduledTask, "id" | "nextRunAt" | "lastRunAt">): Promise<ScheduledTask[]> {
    return this.request<ScheduledTask[]>("/api/schedules", { method: "POST", body: JSON.stringify(task) });
  }

  setScheduleEnabled(id: string, enabled: boolean): Promise<ScheduledTask[]> {
    return this.request<ScheduledTask[]>(`/api/schedules/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify({ enabled }),
    });
  }

  deleteSchedule(id: string): Promise<ScheduledTask[]> {
    return this.request<ScheduledTask[]>(`/api/schedules/${encodeURIComponent(id)}`, { method: "DELETE" });
  }

  runScheduleNow(id: string): Promise<{ triggered: boolean }> {
    return this.request<{ triggered: boolean }>(`/api/schedules/${encodeURIComponent(id)}/run`, {
      method: "POST",
    });
  }

  setMemoryTier(input: MemoryTier | MemoryPolicyUpdateRequest): Promise<SystemMetrics> {
    const payload = typeof input === "string" ? { memoryTier: input } : input;
    return this.request<SystemMetrics>("/api/system/tier", {
      method: "POST",
      body: JSON.stringify(payload),
    });
  }

  getImageBudget(): Promise<ImageBudgetConfig> {
    return this.request<ImageBudgetConfig>("/api/system/image-budget");
  }

  setImageBudget(budgetMb: ImageBudgetMb): Promise<ImageBudgetConfig> {
    return this.request<ImageBudgetConfig>("/api/system/image-budget", {
      method: "POST",
      body: JSON.stringify({ budgetMb }),
    });
  }

  getWebSearchConfig(): Promise<MaskedWebSearchConfig> {
    return this.request<MaskedWebSearchConfig>("/api/system/web-search");
  }

  setWebSearchConfig(body: WebSearchConfigUpdateRequest): Promise<MaskedWebSearchConfig> {
    return this.request<MaskedWebSearchConfig>("/api/system/web-search", {
      method: "POST",
      body: JSON.stringify(body),
    });
  }

  testWebSearchConfig(
    body: WebSearchConfigUpdateRequest & { query?: string } = {},
  ): Promise<WebSearchTestResponse> {
    return this.request<WebSearchTestResponse>("/api/system/web-search/test", {
      method: "POST",
      body: JSON.stringify(body),
    });
  }

  /* ------------------------------ 插件侧栏面板与 MCP App ------------------------------ */

  listPanels(cwd?: string): Promise<PanelDescriptor[]> {
    return this.request<PanelDescriptor[]>("/api/panels" + this.qs({ cwd }));
  }

  readPanelMcpResource(panelId: string, cwd?: string): Promise<PanelMcpResourceResponse> {
    return this.request<PanelMcpResourceResponse>(
      `/api/panels/${encodeURIComponent(panelId)}/mcp-resource` + this.qs({ cwd }),
    );
  }

  callPanelMcpTool(panelId: string, body: PanelMcpToolCallRequest): Promise<PanelMcpToolCallResponse> {
    return this.request<PanelMcpToolCallResponse>(`/api/panels/${encodeURIComponent(panelId)}/mcp-call`, {
      method: "POST",
      body: JSON.stringify(body),
    });
  }

  readAdHocMcpResource(server: string, uri: string, cwd?: string): Promise<PanelMcpResourceResponse> {
    return this.request<PanelMcpResourceResponse>(
      "/api/panels/mcp/resource" + this.qs({ server, uri, cwd }),
    );
  }

  callAdHocMcpTool(server: string, body: PanelMcpToolCallRequest): Promise<PanelMcpToolCallResponse> {
    return this.request<PanelMcpToolCallResponse>("/api/panels/mcp/call", {
      method: "POST",
      body: JSON.stringify({ server, ...body }),
    });
  }

  /* ------------------------------ Swarm 多代理协同 ------------------------------ */

  getSwarmConfig(): Promise<SwarmGuardrailConfig> {
    return this.request<SwarmGuardrailConfig>("/api/system/swarm");
  }

  setSwarmConfig(body: SwarmGuardrailUpdateRequest): Promise<SwarmGuardrailConfig> {
    return this.request<SwarmGuardrailConfig>("/api/system/swarm", {
      method: "POST",
      body: JSON.stringify(body),
    });
  }

  listSwarmExtensions(cwd?: string): Promise<SwarmDiscoveredExtension[]> {
    return this.request<SwarmDiscoveredExtension[]>("/api/system/swarm/extensions" + this.qs({ cwd }));
  }

  getSessionSwarm(sessionId: string): Promise<SwarmSessionSnapshot | null> {
    return this.request<SwarmSessionSnapshot | null>(
      `/api/sessions/${encodeURIComponent(sessionId)}/swarm`,
    );
  }

  getSwarmAgentDetail(sessionId: string, agentId: string): Promise<SwarmAgentDetailResponse> {
    return this.request<SwarmAgentDetailResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/swarm/agents/${encodeURIComponent(agentId)}`,
    );
  }

  abortSwarmAgent(sessionId: string, agentId: string): Promise<SwarmSessionSnapshot> {
    return this.request<SwarmSessionSnapshot>(
      `/api/sessions/${encodeURIComponent(sessionId)}/swarm/agents/${encodeURIComponent(agentId)}/abort`,
      { method: "POST" },
    );
  }

  /* ------------------------------ WebUI 本体更新 ------------------------------ */

  getWebUiUpdateStatus(): Promise<WebUiUpdateStatus> {
    return this.request<WebUiUpdateStatus>("/api/system/webui-update");
  }

  setWebUiUpdateConfig(body: WebUiUpdateConfigUpdateRequest): Promise<WebUiUpdateStatus> {
    return this.request<WebUiUpdateStatus>("/api/system/webui-update", {
      method: "POST",
      headers: body.autoApply === true ? { "X-Webui-Action": "confirm" } : undefined,
      body: JSON.stringify(body),
    });
  }

  checkWebUiUpdate(): Promise<WebUiUpdateStatus> {
    return this.request<WebUiUpdateStatus>("/api/system/webui-update/check", {
      method: "POST",
    });
  }

  applyWebUiUpdate(expectedVersion?: string): Promise<WebUiUpdateApplyResponse> {
    return this.request<WebUiUpdateApplyResponse>("/api/system/webui-update/apply", {
      method: "POST",
      headers: { "X-Webui-Action": "confirm" },
      body: JSON.stringify(expectedVersion ? { expectedVersion } : {}),
    });
  }

  getCurrentReleaseNote(): Promise<WebUiReleaseNote> {
    return this.request<WebUiReleaseNote>("/api/system/release-notes");
  }

  getWorkbenchAnalytics(params?: {
    cwd?: string;
    days?: 7 | 30 | 90 | "all";
  }): Promise<WorkbenchAnalyticsResponse> {
    return this.request<WorkbenchAnalyticsResponse>(
      `/api/analytics${this.qs({ cwd: params?.cwd, days: params?.days })}`,
    );
  }

  /* ------------------------------ pi 内核管理 ------------------------------ */

  getPiRuntimeStatus(): Promise<PiRuntimeStatus> {
    return this.request<PiRuntimeStatus>("/api/system/pi-runtime");
  }

  checkPiRuntime(): Promise<PiRuntimeStatus> {
    return this.request<PiRuntimeStatus>("/api/system/pi-runtime/check", {
      method: "POST",
    });
  }

  installPiRuntime(version?: string): Promise<PiRuntimeActionResponse> {
    return this.request<PiRuntimeActionResponse>("/api/system/pi-runtime/install", {
      method: "POST",
      headers: { "X-Webui-Action": "confirm" },
      body: JSON.stringify(version ? { version } : {}),
    });
  }

  /* ------------------------------ pi-gemini-purge 一键挂载 ------------------------------ */

  getGeminiPurgeStatus(): Promise<GeminiPurgeStatus> {
    return this.request<GeminiPurgeStatus>("/api/extensions/gemini-purge");
  }

  applyGeminiPurgeAction(action: GeminiPurgeActionRequest["action"]): Promise<GeminiPurgeActionResponse> {
    return this.request<GeminiPurgeActionResponse>("/api/extensions/gemini-purge", {
      method: "POST",
      headers: { "X-Webui-Action": "confirm" },
      body: JSON.stringify({ action }),
    });
  }

  /* ------------------------------ 上下文压缩与分级权限 ------------------------------ */

  getCompactionConfig(): Promise<CompactionConfigResponse> {
    return this.request<CompactionConfigResponse>("/api/system/compaction");
  }

  setCompactionConfig(body: CompactionConfigUpdateRequest): Promise<CompactionConfigResponse> {
    return this.request<CompactionConfigResponse>("/api/system/compaction", {
      method: "POST",
      body: JSON.stringify(body),
    });
  }

  getHandoffConfig(): Promise<AutoHandoffConfigResponse> {
    return this.request<AutoHandoffConfigResponse>("/api/system/handoff");
  }

  setHandoffConfig(body: AutoHandoffConfigUpdateRequest): Promise<AutoHandoffConfigResponse> {
    return this.request<AutoHandoffConfigResponse>("/api/system/handoff", {
      method: "POST",
      body: JSON.stringify(body),
    });
  }

  cancelHandoff(sessionId: string): Promise<{ ok: boolean }> {
    return this.request<{ ok: boolean }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/handoff/cancel`,
      { method: "POST" },
    );
  }

  proceedHandoff(sessionId: string): Promise<{ ok: boolean }> {
    return this.request<{ ok: boolean }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/handoff/proceed`,
      { method: "POST" },
    );
  }

  getPermissionConfig(): Promise<AgentPermissionStatus> {
    return this.request<AgentPermissionStatus>("/api/system/permissions");
  }

  setPermissionConfig(mode: AgentPermissionMode): Promise<AgentPermissionStatus> {
    return this.request<AgentPermissionStatus>("/api/system/permissions", {
      method: "POST",
      headers: { "X-Webui-Action": "confirm" },
      body: JSON.stringify({ mode }),
    });
  }

  /* ------------------------------ Orchestrator 编排配置 ------------------------------ */

  getOrchestratorConfig(): Promise<OrchestratorConfig> {
    return this.request<OrchestratorConfig>("/api/system/orchestrator");
  }

  setOrchestratorConfig(body: OrchestratorConfigUpdateRequest): Promise<OrchestratorConfig> {
    return this.request<OrchestratorConfig>("/api/system/orchestrator", {
      method: "POST",
      body: JSON.stringify(body),
    });
  }

  /* ------------------------------ 对话与代码回滚 ------------------------------ */

  previewRewind(sessionId: string, entryId: string): Promise<RewindPreviewResponse> {
    return this.request<RewindPreviewResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/rewind/preview`,
      {
        method: "POST",
        body: JSON.stringify({ entryId }),
      },
    );
  }

  rewindSession(sessionId: string, entryId: string, mode: RewindMode): Promise<RewindResponse> {
    return this.request<RewindResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/rewind`,
      {
        method: "POST",
        headers: mode === "conversation_and_code" ? { "X-Webui-Action": "confirm" } : undefined,
        body: JSON.stringify({ entryId, mode }),
      },
    );
  }

  undoRewind(sessionId: string, undoToken: string): Promise<RewindUndoResponse> {
    return this.request<RewindUndoResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/rewind/undo`,
      {
        method: "POST",
        headers: { "X-Webui-Action": "confirm" },
        body: JSON.stringify({ undoToken }),
      },
    );
  }

  /* ------------------------------ 后台长任务与算力探针 ------------------------------ */

  listJobs(params?: {
    cwd?: string;
    sessionId?: string;
    status?: string;
    limit?: number;
  }): Promise<BackgroundJobListResponse> {
    const query = new URLSearchParams();
    if (params?.cwd) query.set("cwd", params.cwd);
    if (params?.sessionId) query.set("sessionId", params.sessionId);
    if (params?.status) query.set("status", params.status);
    if (params?.limit !== undefined) query.set("limit", String(params.limit));
    const qs = query.toString();
    return this.request<BackgroundJobListResponse>(`/api/jobs${qs ? `?${qs}` : ""}`);
  }

  startJob(body: BackgroundJobStartRequest): Promise<BackgroundJobDetail> {
    return this.request<BackgroundJobDetail>("/api/jobs", {
      method: "POST",
      headers: { "X-Webui-Action": "confirm" },
      body: JSON.stringify(body),
    });
  }

  getJob(id: string): Promise<BackgroundJobDetail> {
    return this.request<BackgroundJobDetail>(`/api/jobs/${encodeURIComponent(id)}`);
  }

  getJobLogs(id: string, offset = 0, limit = 200): Promise<BackgroundJobLogsResponse> {
    const query = new URLSearchParams({ offset: String(offset), limit: String(limit) });
    return this.request<BackgroundJobLogsResponse>(`/api/jobs/${encodeURIComponent(id)}/logs?${query}`);
  }

  cancelJob(id: string): Promise<BackgroundJobDetail> {
    return this.request<BackgroundJobDetail>(`/api/jobs/${encodeURIComponent(id)}/cancel`, {
      method: "POST",
      headers: { "X-Webui-Action": "confirm" },
    });
  }

  retryJob(id: string, body?: BackgroundJobRetryRequest): Promise<BackgroundJobDetail> {
    return this.request<BackgroundJobDetail>(`/api/jobs/${encodeURIComponent(id)}/retry`, {
      method: "POST",
      headers: { "X-Webui-Action": "confirm" },
      body: JSON.stringify(body ?? {}),
    });
  }

  notifyJobToSession(id: string): Promise<BackgroundJobNotifyResponse> {
    return this.request<BackgroundJobNotifyResponse>(`/api/jobs/${encodeURIComponent(id)}/notify`, {
      method: "POST",
      headers: { "X-Webui-Action": "confirm" },
    });
  }

  getComputeProbe(cwd: string): Promise<ComputeProbeSnapshot> {
    return this.request<ComputeProbeSnapshot>(`/api/compute-probe?cwd=${encodeURIComponent(cwd)}`);
  }

  discoverComputeProbes(cwd: string): Promise<ComputeProbeDiscoverResponse> {
    return this.request<ComputeProbeDiscoverResponse>(`/api/compute-probe/discover?cwd=${encodeURIComponent(cwd)}`);
  }

  saveComputeProbeConfig(body: ComputeProbeConfigUpdateRequest): Promise<ComputeProbeSnapshot> {
    return this.request<ComputeProbeSnapshot>("/api/compute-probe/config", {
      method: "POST",
      headers: { "X-Webui-Action": "confirm" },
      body: JSON.stringify(body),
    });
  }

  checkComputeProbe(cwd: string): Promise<ComputeProbeActionResponse> {
    return this.request<ComputeProbeActionResponse>("/api/compute-probe/check", {
      method: "POST",
      body: JSON.stringify({ cwd }),
    });
  }

  stopComputeProbe(cwd: string): Promise<ComputeProbeActionResponse> {
    return this.request<ComputeProbeActionResponse>("/api/compute-probe/stop", {
      method: "POST",
      headers: { "X-Webui-Action": "confirm" },
      body: JSON.stringify({ cwd }),
    });
  }

  /* ------------------------------ 多模态产物评审台 ------------------------------ */

  listArtifacts(params?: {
    cwd?: string;
    batchId?: string;
    groupKey?: string;
    verdict?: string;
    pinned?: boolean;
    q?: string;
    limit?: number;
  }): Promise<ArtifactListResponse> {
    const query = new URLSearchParams();
    if (params?.cwd) query.set("cwd", params.cwd);
    if (params?.batchId) query.set("batchId", params.batchId);
    if (params?.groupKey) query.set("groupKey", params.groupKey);
    if (params?.verdict) query.set("verdict", params.verdict);
    if (params?.pinned !== undefined) query.set("pinned", params.pinned ? "true" : "false");
    if (params?.q) query.set("q", params.q);
    if (params?.limit !== undefined) query.set("limit", String(params.limit));
    const qs = query.toString();
    return this.request<ArtifactListResponse>(`/api/artifacts${qs ? `?${qs}` : ""}`);
  }

  discoverArtifacts(cwd: string): Promise<ArtifactDiscoverResponse> {
    return this.request<ArtifactDiscoverResponse>(`/api/artifacts/discover?cwd=${encodeURIComponent(cwd)}`);
  }

  registerArtifact(body: ArtifactRegisterRequest): Promise<ArtifactDetail> {
    return this.request<ArtifactDetail>("/api/artifacts", {
      method: "POST",
      headers: { "X-Webui-Action": "confirm" },
      body: JSON.stringify(body),
    });
  }

  getArtifact(id: string): Promise<ArtifactDetail> {
    return this.request<ArtifactDetail>(`/api/artifacts/${encodeURIComponent(id)}`);
  }

  reviewArtifact(id: string, body: ArtifactReviewRequest): Promise<ArtifactDetail> {
    return this.request<ArtifactDetail>(`/api/artifacts/${encodeURIComponent(id)}/reviews`, {
      method: "POST",
      headers: { "X-Webui-Action": "confirm" },
      body: JSON.stringify(body),
    });
  }

  pinArtifact(id: string, pinned: boolean): Promise<ArtifactDetail> {
    return this.request<ArtifactDetail>(`/api/artifacts/${encodeURIComponent(id)}/pin`, {
      method: "PATCH",
      headers: { "X-Webui-Action": "confirm" },
      body: JSON.stringify({ pinned }),
    });
  }

  deleteArtifact(id: string): Promise<{ deleted: boolean; id: string }> {
    return this.request<{ deleted: boolean; id: string }>(`/api/artifacts/${encodeURIComponent(id)}`, {
      method: "DELETE",
      headers: { "X-Webui-Action": "confirm" },
    });
  }

  importArtifactsDir(body: ArtifactImportDirRequest): Promise<ArtifactImportDirResponse> {
    return this.request<ArtifactImportDirResponse>("/api/artifacts/import-dir", {
      method: "POST",
      headers: { "X-Webui-Action": "confirm" },
      body: JSON.stringify(body),
    });
  }

  dispatchArtifactRework(body: ArtifactReworkDispatchRequest): Promise<ArtifactReworkDispatchResponse> {
    return this.request<ArtifactReworkDispatchResponse>("/api/artifacts/rework", {
      method: "POST",
      headers: { "X-Webui-Action": "confirm" },
      body: JSON.stringify(body),
    });
  }
}

/* -------------------------------------------------------------------------- */
/* 辅助函数                                                                    */
/* -------------------------------------------------------------------------- */

function readTokenFromLocation(): string | null {
  try {
    if (typeof window === "undefined") return null;
    const params = new URLSearchParams(window.location.search);
    return params.get("token");
  } catch {
    return null;
  }
}

function parseWsMessage(raw: unknown): ServerWsMessage | null {
  try {
    const text = typeof raw === "string" ? raw : String(raw);
    const parsed = JSON.parse(text) as { type?: string };
    if (!parsed || typeof parsed.type !== "string") return null;
    return parsed as ServerWsMessage;
  } catch {
    return null;
  }
}

/** 创建 Live 传输实例。 */
export function createLiveTransport(options?: LiveTransportOptions): CodexTransport {
  return new LiveTransport(options);
}
