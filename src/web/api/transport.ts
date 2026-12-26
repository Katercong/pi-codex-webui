/**
 * 可切换契约层（Mock / Live）统一传输接口。
 * 所有方法签名同时覆盖 SPEC §8.3 REST 端点与 §8.4 WebSocket 双向消息，
 * 并补充前端演示所需的辅助接口（定时任务、插件开关）。
 */

import type {
  ClientWsMessage,
  CreateSessionRequest,
  CreateWorkspaceRequest,
  DiscoverModelsRequest,
  DiscoverModelsResponse,
  ForkSessionRequest,
  FsFilePreviewResponse,
  FsSearchResponse,
  FsTreeNode,
  FsTreeResponse,
  GitDiffResponse,
  GitDiscardRequest,
  GitStatusResponse,
  HealthResponse,
  ProbeProviderRequest,
  ProbeProviderResponse,
  ProviderUpsertRequest,
  ProvidersResponse,
  RenameSessionRequest,
  ServerWsMessage,
  SessionMutationResponse,
} from "@shared/index";
import type {
  ExtensionItem,
  ExtensionUiRequest,
  ScheduledTask,
  SessionHistoryResponse,
  SessionSummary,
  WorkspaceSummary,
} from "@shared/index";
import type { ConnectionState, DataMode, SystemMetrics } from "@shared/index";

/* -------------------------------------------------------------------------- */
/* 传输接口                                                                    */
/* -------------------------------------------------------------------------- */

export interface CodexTransport {
  /** 当前传输模式。 */
  getMode(): DataMode;

  /* ------------------------------ 生命周期 ------------------------------ */

  /** 建立连接（Mock 立即就绪，Live 建立 WebSocket）。 */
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

  /* ------------------------------ 会话 ------------------------------ */

  listSessions(params?: { cwd?: string; q?: string; limit?: number; offset?: number }): Promise<SessionSummary[]>;
  createSession(body: CreateSessionRequest): Promise<SessionSummary>;
  getSessionHistory(sessionId: string): Promise<SessionHistoryResponse>;
  forkSession(sessionId: string, body: ForkSessionRequest): Promise<SessionMutationResponse>;
  cloneSession(sessionId: string): Promise<SessionMutationResponse>;
  renameSession(sessionId: string, body: RenameSessionRequest): Promise<SessionMutationResponse>;
  deleteSession(sessionId: string): Promise<void>;

  /* ------------------------------ Worker ------------------------------ */

  listWorkers(): Promise<SystemMetrics["workers"]>;
  stopWorker(sessionId: string): Promise<{ stopped: boolean }>;

  /* ------------------------------ Git ------------------------------ */

  getGitStatus(cwd: string): Promise<GitStatusResponse>;
  getGitDiff(cwd: string, path: string): Promise<GitDiffResponse>;
  discardGitChange(body: GitDiscardRequest): Promise<{ backupId: string; expiresAt: string }>;
  undoDiscard(cwd: string, backupId: string): Promise<{ restored: boolean }>;

  /* ------------------------------ 文件系统 ------------------------------ */

  listFsTree(cwd: string, rel?: string, offset?:number): Promise<FsTreeResponse>;
  searchFs(cwd: string, q: string): Promise<FsSearchResponse>;
  readFsFile(cwd: string, rel: string): Promise<FsFilePreviewResponse>;
  /** 构造可直接用于 <img src> 的原始文件地址。 */
  rawFileUrl(cwd: string, rel: string): string;

  /* ------------------------------ 模型与 Provider ------------------------------ */

  listProviders(): Promise<ProvidersResponse>;
  upsertProvider(id: string, body: ProviderUpsertRequest): Promise<ProvidersResponse>;
  deleteProvider(id: string): Promise<ProvidersResponse>;
  probeProvider(body: ProbeProviderRequest): Promise<ProbeProviderResponse>;
  discoverModels(body: DiscoverModelsRequest): Promise<DiscoverModelsResponse>;

  /* ------------------------------ Mock 辅助接口 ------------------------------ */

  /** 读取会话待处理的扩展 UI 请求。 */
  getPendingUiRequests(sessionId: string): Promise<ExtensionUiRequest[]>;
  /** 回执一次扩展 UI 阻塞弹窗。 */
  respondExtensionUi(
    sessionId: string,
    id: string,
    response: { value?: string; confirmed?: boolean; cancelled?: boolean },
  ): Promise<{ handled: boolean }>;

  /** 扩展 / MCP / 技能 条目列表。 */
  listExtensions(cwd?:string): Promise<ExtensionItem[]>;
  manage?<T>(path:string,data:unknown):Promise<T>;
  /** 切换条目启用状态。 */
  setExtensionEnabled(id: string, enabled: boolean): Promise<ExtensionItem[]>;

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

  /** 切换宿主机内存档位（低配 / 标准 / 高配）。 */
  setMemoryTier(tier: SystemMetrics["memoryTier"]): Promise<SystemMetrics>;
}

/* -------------------------------------------------------------------------- */
/* 模式解析                                                                    */
/* -------------------------------------------------------------------------- */

export const TRANSPORT_MODE_STORAGE_KEY = "pi-codex-transport-mode";

/** `localStorage` / `import.meta.env` 可能不可用（SSR 或沙箱），统一容错。 */
function safeReadStorage(key: string): string | null {
  try {
    if (typeof window === "undefined" || !window.localStorage) return null;
    return window.localStorage.getItem(key);
  } catch {
    return null;
  }
}

function safeWriteStorage(key: string, value: string): void {
  try {
    if (typeof window === "undefined" || !window.localStorage) return;
    window.localStorage.setItem(key, value);
  } catch {
    /* 忽略隐私模式或配额异常 */
  }
}

function readEnvMode(): string | null {
  try {
    const env = import.meta.env as Record<string, string | undefined> | undefined;
    return env?.VITE_API_MODE ?? null;
  } catch {
    return null;
  }
}

function normalizeMode(value: string | null | undefined): DataMode | null {
  if (!value) return null;
  const lowered = value.trim().toLowerCase();
  if (lowered === "live") return "live";
  if (lowered === "mock") return "mock";
  return null;
}

/**
 * 解析当前传输模式，优先级：
 * URL `?mode=mock|live` → `localStorage` → 构建环境变量 → 默认 `"mock"`。
 */
export function resolveTransportMode(): DataMode {
  try {
    if (typeof window !== "undefined" && window.location) {
      const params = new URLSearchParams(window.location.search);
      const fromUrl = normalizeMode(params.get("mode"));
      if (fromUrl) return fromUrl;
    }
  } catch {
    /* 忽略 */
  }

  const fromStorage = normalizeMode(safeReadStorage(TRANSPORT_MODE_STORAGE_KEY));
  if (fromStorage) return fromStorage;

  const fromEnv = normalizeMode(readEnvMode());
  if (fromEnv) return fromEnv;

  try {
    const env = import.meta.env as { PROD?: boolean } | undefined;
    if (env?.PROD) return "live";
  } catch {
    /* 忽略 */
  }

  return "mock";
}

/** 写入模式偏好（同时同步 URL 查询参数，便于分享与刷新保持）。 */
export function setTransportMode(mode: DataMode): void {
  safeWriteStorage(TRANSPORT_MODE_STORAGE_KEY, mode);
  try {
    if (typeof window === "undefined" || !window.history?.replaceState) return;
    const url = new URL(window.location.href);
    url.searchParams.set("mode", mode);
    window.history.replaceState(null, "", url.toString());
  } catch {
    /* 忽略 */
  }
}

/* -------------------------------------------------------------------------- */
/* 工厂                                                                        */
/* -------------------------------------------------------------------------- */

/** 由 main/state 在运行时注入具体实现，避免本文件静态依赖两种传输层造成循环引用。 */
export type TransportFactory = (mode: DataMode) => CodexTransport;

const registry: Partial<Record<DataMode, TransportFactory>> = {};

export function registerTransportFactory(mode: DataMode, factory: TransportFactory): void {
  registry[mode] = factory;
}

/** 创建指定模式的传输实例。 */
export function createTransport(mode: DataMode = resolveTransportMode()): CodexTransport {
  const factory = registry[mode];
  if (!factory) {
    throw new Error(`未注册的传输模式：${mode}`);
  }
  return factory(mode);
}

/* -------------------------------------------------------------------------- */
/* 通用事件发射器（供 Mock / Live 复用）                                        */
/* -------------------------------------------------------------------------- */

export class TransportEmitter {
  private messageListeners = new Set<(message: ServerWsMessage) => void>();
  private connectionListeners = new Set<(state: ConnectionState) => void>();

  onMessage(listener: (message: ServerWsMessage) => void): () => void {
    this.messageListeners.add(listener);
    return () => this.messageListeners.delete(listener);
  }

  onConnectionChange(listener: (state: ConnectionState) => void): () => void {
    this.connectionListeners.add(listener);
    return () => this.connectionListeners.delete(listener);
  }

  protected emitMessage(message: ServerWsMessage): void {
    for (const listener of [...this.messageListeners]) listener(message);
  }

  protected emitConnection(state: ConnectionState): void {
    for (const listener of [...this.connectionListeners]) listener(state);
  }
}
