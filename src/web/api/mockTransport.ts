/**
 * Mock 传输引擎。
 * 维护完整的内存会话状态、单调递增 seq 事件环形缓冲与运行态快照，
 * 用于在没有后端的情况下完整驱动前端交互与流式过程面板。
 */

import type {
  ClientWsMessage,
  DiscoverModelsRequest,
  DiscoverModelsResponse,
  ExtensionItem,
  ExtensionUiRequest,
  FsFilePreviewResponse,
  FsSearchResponse,
  FsTreeNode,
  FsTreeResponse,
  GitChangedFile,
  GitDiffLine,
  GitDiffResponse,
  GitStatusResponse,
  HealthResponse,
  MaskedProviderConfig,
  ProbeProviderRequest,
  ProbeProviderResponse,
  ProviderUpsertRequest,
  ProvidersResponse,
  QueueState,
  ScheduledTask,
  ServerWsMessage,
  SessionHistoryResponse,
  SessionSummary,
  SlashCommandItem,
  ThreadSnapshot,
  WorkspaceSummary,
} from "@shared/index";
import type {
  AssistantMessage,
  ChatMessage,
  ContextUsage,
  ImageAttachment,
  MemoryTier,
  MiniDiffLine,
  SystemMetrics,
  ToolExecutionItem,
  WorkerStatus,
} from "@shared/index";
import {
  cloneData,
  getImageAsset,
  INITIAL_CHANGES,
  INITIAL_DIFF_LINES,
  INITIAL_FILE_CHILDREN,
  INITIAL_FILE_CONTENTS,
  INITIAL_FILE_TREE,
  INITIAL_HISTORIES,
  INITIAL_PENDING_UI,
  INITIAL_PLUGINS,
  INITIAL_PROVIDERS,
  INITIAL_SCHEDULES,
  INITIAL_SESSIONS,
  INITIAL_WORKSPACES,
  SLASH_COMMANDS,
  TIER_CONFIG,
  WORKSPACE_FILES,
} from "./mockData";
import type { CodexTransport } from "./transport";

/* -------------------------------------------------------------------------- */
/* 内部数据结构                                                                */
/* -------------------------------------------------------------------------- */

interface SessionRecord {
  summary: SessionSummary;
  messages: ChatMessage[];
  model: string | null;
  provider: string | null;
  thinkingLevel: string | null;
  contextUsage: ContextUsage | null;
  totalTokens: number;
  totalCostUsd: number;
  leafEntryId: string | null;
  workerRssMb: number;
  queue: { id: string; kind: "steer" | "followUp"; text: string; images: ImageAttachment[]; createdAt: string }[];
  pendingUi: ExtensionUiRequest[];
  widgets: Record<string, { lines: string[]; placement: "aboveEditor" | "belowEditor" }>;
  statusMap: Record<string, string>;
}

interface ActiveRun {
  sessionId: string;
  assistantId: string;
  timers: Set<ReturnType<typeof setTimeout>>;
  intervals: Set<ReturnType<typeof setInterval>>;
  cancelled: boolean;
  startedAt: number;
}

const RING_CAPACITY = 512;
const MOCK_DELAY_MS = 90;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function uid(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

function nowIso(): string {
  return new Date().toISOString();
}

function slug(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 24);
}

type ExtensionUiPreset = Pick<
  ExtensionUiRequest,
  "title" | "message" | "options" | "placeholder" | "prefill"
>;

/** 四种阻塞弹窗的默认演示文案（全简体中文）。 */
const EXTENSION_UI_DEFAULTS: Record<ExtensionUiRequest["method"], ExtensionUiPreset> = {
  select: {
    title: "扩展请求选择执行策略",
    message: "当前会话可用的内存偏紧，请选择本次任务的执行方式。",
    options: ["保持并发上限 2（推荐）", "临时允许第 3 个 Worker", "仅执行只读分析"],
    placeholder: null,
    prefill: null,
  },
  confirm: {
    title: "扩展请求确认操作",
    message: "即将覆盖工作区中已有文件，是否继续？",
    options: null,
    placeholder: null,
    prefill: null,
  },
  input: {
    title: "扩展请求输入内容",
    message: "请输入本次任务的输出目录名称。",
    options: null,
    placeholder: "例如 reports",
    prefill: null,
  },
  editor: {
    title: "扩展请求编辑文本",
    message: "请补充或修改提示词后再继续。",
    options: null,
    placeholder: null,
    prefill: "请按项目约定整理最近一次变更摘要。",
  },
};

/* -------------------------------------------------------------------------- */
/* Mock 传输实现                                                               */
/* -------------------------------------------------------------------------- */

export class MockTransport implements CodexTransport {
  private connected = false;
  private seq = 0;
  private ring: { sessionId: string; seq: number; event: Record<string, unknown> }[] = [];
  /** 已投递给客户端的最大 seq（按会话），用于补发时按 (sessionId, seq) 去重。 */
  private deliveredSeq = new Map<string, number>();
  private sessions = new Map<string, SessionRecord>();
  private workspaces: WorkspaceSummary[] = [];
  private changes: GitChangedFile[] = [];
  private diffLines: Record<string, GitDiffLine[]> = {};
  private fileTree: FsTreeNode[] = [];
  private fileChildren: Record<string, FsTreeNode[]> = {};
  private fileContents: Record<string, string> = {};
  private providers: MaskedProviderConfig[] = [];
  private extensions: ExtensionItem[] = [];
  private schedules: ScheduledTask[] = [];
  private memoryTier: MemoryTier = "low";
  private discarded: { backupId: string; cwd: string; path: string; file: GitChangedFile; lines: GitDiffLine[] }[] =
    [];
  private activeRuns = new Map<string, ActiveRun>();
  private messageListeners = new Set<(message: ServerWsMessage) => void>();
  private connectionListeners = new Set<(state: "connected" | "reconnecting" | "disconnected") => void>();
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  constructor() {
    this.seed();
  }

  /* ------------------------------ 初始化 ------------------------------ */

  private seed(): void {
    this.workspaces = cloneData(INITIAL_WORKSPACES);
    this.sessions.clear();

    for (const summary of INITIAL_SESSIONS) {
      const history = INITIAL_HISTORIES[summary.id];
      const initial = cloneData(summary);
      const record: SessionRecord = {
        summary: initial,
        messages: history ? cloneData(history.messages) : [],
        model: history?.model ?? initial.lastModel ?? null,
        provider: history?.provider ?? null,
        thinkingLevel: history?.thinkingLevel ?? initial.lastThinkingLevel ?? null,
        contextUsage: history?.contextUsage ?? null,
        totalTokens: history?.totalTokens ?? 0,
        totalCostUsd: history?.totalCostUsd ?? 0,
        leafEntryId: history?.leafEntryId ?? null,
        workerRssMb: initial.workerStatus && initial.workerStatus !== null ? (initial.id === "s-sqlite" ? 0 : 118) : 0,
        queue: [],
        pendingUi: cloneData(INITIAL_PENDING_UI[summary.id] ?? []),
        widgets: {},
        statusMap: {},
      };
      if (summary.id === "s-worker") {
        record.queue.push({
          id: "q-worker-1",
          kind: "followUp",
          text: "完成后顺便更新 README 的内存档位说明",
          images: [],
          createdAt: nowIso(),
        });
      }
      this.sessions.set(summary.id, record);
    }

    this.changes = cloneData(INITIAL_CHANGES);
    this.diffLines = cloneData(INITIAL_DIFF_LINES);
    this.fileTree = cloneData(INITIAL_FILE_TREE);
    this.fileChildren = cloneData(INITIAL_FILE_CHILDREN);
    this.fileContents = cloneData(INITIAL_FILE_CONTENTS);
    this.providers = cloneData(INITIAL_PROVIDERS);
    this.extensions = cloneData(INITIAL_PLUGINS);
    this.schedules = cloneData(INITIAL_SCHEDULES);
    this.memoryTier = "low";
  }

  getMode(): "mock" {
    return "mock";
  }

  /* ------------------------------ 连接与事件 ------------------------------ */

  connect(): void {
    this.connected = true;
    this.emitConnection("connected");
  }

  disconnect(): void {
    this.connected = false;
    for (const run of this.activeRuns.values()) this.cancelRun(run);
    this.activeRuns.clear();
    this.emitConnection("disconnected");
  }

  reconnect(): void {
    if (this.reconnectTimer) return;
    this.emitConnection("reconnecting");
    const lastSeq = this.seq;

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connected = true;
      this.emitConnection("connected");

      const activeId = [...this.sessions.values()].find(
        (item) => item.summary.workerStatus === "running",
      )?.summary.id;
      const replayable = activeId
        ? this.ring.filter((entry) => entry.sessionId === activeId && entry.seq > lastSeq)
        : [];

      if (activeId && replayable.length > 0) {
        // 仍在环形缓冲窗口内：按序增量补发，并按 (sessionId, seq) 去重
        for (const item of replayable) {
          this.emitRpcEventOnce(item.sessionId, item.seq, item.event);
        }
        this.emitMessage({
          type: "error",
          error: { code: "INTERNAL_ERROR", message: `已恢复连接，补发 ${replayable.length} 条事件` },
        });
        return;
      }

      if (activeId) {
        // 无增量可补：下发完整快照校准运行态
        const record = this.sessions.get(activeId);
        if (record) this.emitMessage({ type: "threadSnapshot", ...this.buildSnapshot(record) });
      }

      this.emitMessage({
        type: "error",
        error: {
          code: "INTERNAL_ERROR",
          message: "已恢复连接，状态快照已校准",
        },
      });
    }, 1800);
  }

  /**
   * 订阅会话事件流。
   * 携带 `lastSeq` 且仍落在环形缓冲窗口内时按序增量补发，否则下发完整快照校准。
   */
  subscribe(sessionId: string, lastSeq?: number): void {
    const record = this.sessions.get(sessionId);
    if (!record) return;

    const buffered = this.ring.filter((item) => item.sessionId === sessionId && item.seq > (lastSeq ?? 0));
    const oldestSeq = this.ring[0]?.seq ?? 0;
    const withinWindow = lastSeq !== undefined && lastSeq >= oldestSeq - 1;
    if (withinWindow) {
      for (const item of buffered) {
        this.emitRpcEventOnce(item.sessionId, item.seq, item.event);
      }
      return;
    }
    this.emitMessage({ type: "threadSnapshot", ...this.buildSnapshot(record) });
  }

  unsubscribe(_sessionId: string): void {
    /* Mock 模式无需真实退订 */
  }

  send(message: ClientWsMessage): void {
    switch (message.type) {
      case "ping":
        this.emitMessage({ type: "pong", ts: Date.now() });
        break;
      case "subscribe":
        this.subscribe(message.sessionId, message.lastSeq);
        break;
      case "unsubscribe":
        this.unsubscribe(message.sessionId);
        break;
      case "prompt":
        this.handlePrompt(message);
        break;
      case "steer":
        this.handleQueuedPrompt(message.sessionId, "steer", message.message, message.images);
        break;
      case "followUp":
        this.handleQueuedPrompt(message.sessionId, "followUp", message.message, message.images);
        break;
      case "abort":
        this.handleAbort(message.sessionId, message.requestId);
        break;
      case "clearQueue":
        this.handleClearQueue(message.sessionId, message.requestId);
        break;
      case "setModel":
        this.applyModel(message.sessionId, message.provider, message.modelId);
        this.reply(requestIdOf(message), message.sessionId, true, {});
        break;
      case "setThinkingLevel":
        this.applyThinkingLevel(message.sessionId, message.level);
        this.reply(requestIdOf(message), message.sessionId, true, {});
        break;
      case "compact":
        this.applyCompact(message.sessionId, message.customInstructions);
        this.reply(requestIdOf(message), message.sessionId, true, {});
        break;
      case "getCommands":
        this.reply(requestIdOf(message), message.sessionId, true, SLASH_COMMANDS);
        break;
      case "getModels":
        this.reply(requestIdOf(message), message.sessionId, true, this.listModelRefs());
        break;
      case "extensionUiResponse":
        this.handleExtensionUiResponse(message.sessionId, message.id, message);
        break;
      default:
        break;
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

  /* ------------------------------ 内部事件发射 ------------------------------ */

  private emitMessage(message: ServerWsMessage): void {
    for (const listener of [...this.messageListeners]) listener(message);
  }

  private emitConnection(state: "connected" | "reconnecting" | "disconnected"): void {
    for (const listener of [...this.connectionListeners]) listener(state);
  }

  private reply(requestId: string, sessionId: string, success: boolean, data: unknown): void {
    this.emitMessage({ type: "commandResult", requestId, sessionId, success, data });
  }

  private pushRpcEvent(sessionId: string, event: Record<string, unknown>): void {
    this.seq += 1;
    const seq = this.seq;
    this.ring.push({ sessionId, seq, event });
    if (this.ring.length > RING_CAPACITY) this.ring.shift();
    this.deliveredSeq.set(sessionId, seq);
    this.emitMessage({ type: "rpcEvent", sessionId, seq, event });
  }

  /** `(sessionId, seq)` 去重：已投递过的序号不会重复下发。 */
  private emitRpcEventOnce(sessionId: string, seq: number, event: Record<string, unknown>): void {
    const seen = this.deliveredSeq.get(sessionId) ?? 0;
    if (seq <= seen) return;
    this.deliveredSeq.set(sessionId, seq);
    this.emitMessage({ type: "rpcEvent", sessionId, seq, event });
  }

  private emitMetrics(): void {
    this.emitMessage({ type: "systemMetrics", metrics: this.buildMetrics() });
  }

  private emitWorkerState(sessionId: string, status: WorkerStatus | null, reason?: string): void {
    const record = this.sessions.get(sessionId);
    if (record) {
      record.summary.workerStatus = status;
      record.summary.updatedAt = nowIso();
    }
    this.emitMessage({ type: "workerStateChanged", sessionId, status, ...(reason ? { reason } : {}) });
    this.emitMetrics();
  }

  /* ------------------------------ 状态快照 ------------------------------ */

  private buildQueue(record: SessionRecord): QueueState {
    return {
      steering: record.queue.filter((q) => q.kind === "steer").map((q) => q.text),
      followUp: record.queue.filter((q) => q.kind === "followUp").map((q) => q.text),
    };
  }

  private buildSnapshot(record: SessionRecord): ThreadSnapshot {
    const assistant = [...record.messages].reverse().find((m): m is AssistantMessage => m.role === "assistant");
    return {
      sessionId: record.summary.id,
      seq: this.seq,
      status: record.summary.workerStatus ?? "idle",
      isStreaming: Boolean(assistant?.isStreaming),
      isCompacting: false,
      model: this.resolveModelRef(record.model),
      thinkingLevel: record.thinkingLevel,
      availableThinkingLevels: ["off", "low", "medium", "high"],
      contextUsage: record.contextUsage,
      partialAssistant: assistant ?? null,
      activeTools: Object.fromEntries(
        (assistant?.tools ?? []).filter((t) => t.status === "running").map((t) => [t.toolCallId, t]),
      ),
      queue: this.buildQueue(record),
      pendingUiRequests: cloneData(record.pendingUi) as unknown as Record<string, unknown>[],
      statusMap: { ...record.statusMap },
      widgets: { ...record.widgets },
    };
  }

  private resolveModelRef(modelId: string | null) {
    const all = this.listModelRefs();
    return all.find((m) => m.id === modelId) ?? all[0] ?? null;
  }

  private listModelRefs() {
    return this.providers.flatMap((provider) =>
      provider.models.map((model) => ({
        provider: provider.id,
        id: model.id,
        name: model.name,
        contextWindow: model.contextWindow,
        reasoning: model.reasoning,
      })),
    );
  }

  private buildMetrics(): SystemMetrics {
    const tier = TIER_CONFIG[this.memoryTier];
    const active = [...this.sessions.values()].filter((record) => record.workerRssMb > 0);
    const usedMb = Math.min(tier.totalMb, tier.baseMb + active.reduce((sum, r) => sum + r.workerRssMb, 0));
    const availableMb = Math.max(0, tier.totalMb - usedMb);
    const MB = 1024 * 1024;

    return {
      memoryTier: this.memoryTier,
      hostTotalBytes: tier.totalMb * MB,
      hostAvailableBytes: availableMb * MB,
      serverRssBytes: tier.serverRssMb * MB,
      serverHeapUsedBytes: Math.round(tier.serverRssMb * 0.42 * MB),
      maxWorkers: tier.maxWorkers,
      idleTtlSec: tier.idleTtlSec,
      activeWorkerCount: active.length,
      updatedAt: nowIso(),
      workers: active.map((record) => ({
        sessionId: record.summary.id,
        cwd: record.summary.cwd,
        title: record.summary.title,
        status: record.summary.workerStatus ?? "idle",
        lastActiveAt: record.summary.updatedAt,
        idleSec: Math.max(0, Math.round((Date.now() - Date.parse(record.summary.updatedAt)) / 1000)),
        rssBytes: record.workerRssMb * MB,
        pendingUiCount: record.pendingUi.length,
      })),
    };
  }

  /* ------------------------------ 系统接口 ------------------------------ */

  async getHealth(): Promise<HealthResponse> {
    await delay(MOCK_DELAY_MS);
    return {
      version: "0.1.0",
      piAvailable: true,
      piVersion: "1.12.0",
      authRequired: false,
      hasConfiguredProvider: this.providers.length > 0,
    };
  }

  async getSystemMetrics(): Promise<SystemMetrics> {
    await delay(MOCK_DELAY_MS);
    return this.buildMetrics();
  }

  /* ------------------------------ 工作区接口 ------------------------------ */

  async listWorkspaces(q?: string): Promise<WorkspaceSummary[]> {
    await delay(MOCK_DELAY_MS / 2);
    const query = (q ?? "").trim().toLowerCase();
    const items = query
      ? this.workspaces.filter(
          (ws) => ws.name.toLowerCase().includes(query) || ws.path.toLowerCase().includes(query),
        )
      : this.workspaces;
    return cloneData(
      items.map((ws) => ({
        ...ws,
        sessionCount: [...this.sessions.values()].filter((s) => s.summary.cwd === ws.path).length,
      })),
    );
  }

  async createWorkspace(body: { path: string }): Promise<WorkspaceSummary> {
    await delay(MOCK_DELAY_MS);
    const path = body.path.trim().replace(/\/+$/, "");
    if (!path.startsWith("/") && !/^[A-Za-z]:[\\/]/.test(path)) {
      throw new Error("请输入绝对目录路径");
    }
    const existing = this.workspaces.find((ws) => ws.path === path);
    if (existing) return cloneData(existing);

    const name = path.split(/[\\/]/).filter(Boolean).pop() ?? path;
    const created: WorkspaceSummary = {
      path,
      name,
      sessionCount: 0,
      lastUpdatedAt: nowIso(),
    };
    this.workspaces.push(created);
    return cloneData(created);
  }

  /* ------------------------------ 会话接口 ------------------------------ */

  async listSessions(params?: {
    cwd?: string;
    q?: string;
    limit?: number;
    offset?: number;
  }): Promise<SessionSummary[]> {
    await delay(MOCK_DELAY_MS / 2);
    let items = [...this.sessions.values()].map((s) => s.summary);
    if (params?.cwd) items = items.filter((s) => s.cwd === params.cwd);
    if (params?.q) {
      const query = params.q.toLowerCase();
      items = items.filter((s) => s.title.toLowerCase().includes(query));
    }
    if (params?.offset) items = items.slice(params.offset);
    if (params?.limit) items = items.slice(0, params.limit);
    return cloneData(items);
  }

  async createSession(body: {
    cwd: string;
    title?: string;
    model?: string;
    thinkingLevel?: string;
  }): Promise<SessionSummary> {
    await delay(MOCK_DELAY_MS);
    const id = uid("s");
    const created = this.insertSession({
      id,
      cwd: body.cwd,
      title: body.title?.trim() || "新建对话线程",
      model: body.model ?? null,
      thinkingLevel: body.thinkingLevel ?? null,
    });
    return cloneData(created);
  }

  private insertSession(input: {
    id: string;
    cwd: string;
    title: string;
    model?: string | null;
    thinkingLevel?: string | null;
    parentSession?: string | null;
    messages?: ChatMessage[];
  }): SessionSummary {
    const summary: SessionSummary = {
      id: input.id,
      cwd: input.cwd,
      title: input.title,
      filePath: `${input.cwd}/.pi-sessions/${input.id}.jsonl`,
      parentSession: input.parentSession ?? null,
      createdAt: nowIso(),
      updatedAt: nowIso(),
      messageCount: input.messages?.length ?? 0,
      lastModel: input.model ?? "claude-sonnet-4-5",
      lastThinkingLevel: input.thinkingLevel ?? "medium",
      workerStatus: "idle",
    };
    this.sessions.set(summary.id, {
      summary,
      messages: input.messages ? cloneData(input.messages) : [],
      model: summary.lastModel,
      provider: "anthropic",
      thinkingLevel: summary.lastThinkingLevel,
      contextUsage: { tokens: 0, contextWindow: 200_000, percent: 0 },
      totalTokens: 0,
      totalCostUsd: 0,
      leafEntryId: null,
      workerRssMb: 0,
      queue: [],
      pendingUi: [],
      widgets: {},
      statusMap: {},
    });
    return summary;
  }

  async getSessionHistory(sessionId: string): Promise<SessionHistoryResponse> {
    await delay(MOCK_DELAY_MS / 2);
    const record = this.requireSession(sessionId);
    return cloneData({
      sessionId,
      cwd: record.summary.cwd,
      title: record.summary.title,
      messages: record.messages,
      model: record.model,
      provider: record.provider,
      thinkingLevel: record.thinkingLevel,
      contextUsage: record.contextUsage,
      totalTokens: record.totalTokens,
      totalCostUsd: record.totalCostUsd,
      leafEntryId: record.leafEntryId,
      updatedAt: record.summary.updatedAt,
    });
  }

  async forkSession(sessionId: string, body: { entryId: string }): Promise<SessionSummary> {
    await delay(MOCK_DELAY_MS);
    const record = this.requireSession(sessionId);
    const cutIndex = record.messages.findIndex(
      (m) => ("entryId" in m && m.entryId === body.entryId) || m.id === body.entryId,
    );
    const sliced = cutIndex === -1 ? cloneData(record.messages) : cloneData(record.messages.slice(0, cutIndex + 1));
    const created = this.insertSession({
      id: uid("s-fork"),
      cwd: record.summary.cwd,
      title: `${record.summary.title}（分叉）`,
      model: record.model,
      thinkingLevel: record.thinkingLevel,
      parentSession: sessionId,
      messages: sliced,
    });
    return cloneData(created);
  }

  async cloneSession(sessionId: string): Promise<SessionSummary> {
    await delay(MOCK_DELAY_MS);
    const record = this.requireSession(sessionId);
    const created = this.insertSession({
      id: uid("s-clone"),
      cwd: record.summary.cwd,
      title: `${record.summary.title}（克隆）`,
      model: record.model,
      thinkingLevel: record.thinkingLevel,
      parentSession: sessionId,
      messages: cloneData(record.messages),
    });
    return cloneData(created);
  }

  async renameSession(sessionId: string, body: { title: string }): Promise<SessionSummary> {
    await delay(MOCK_DELAY_MS / 2);
    const record = this.requireSession(sessionId);
    const title = body.title.trim();
    if (!title) throw new Error("会话标题不能为空");
    record.summary.title = title;
    record.summary.updatedAt = nowIso();
    return cloneData(record.summary);
  }

  async deleteSession(sessionId: string): Promise<void> {
    await delay(MOCK_DELAY_MS / 2);
    const run = this.activeRuns.get(sessionId);
    if (run) {
      this.cancelRun(run);
      this.activeRuns.delete(sessionId);
    }
    if (this.sessions.size <= 1) throw new Error("至少保留一个会话");
    this.sessions.delete(sessionId);
    this.emitMetrics();
  }

  /* ------------------------------ Worker 接口 ------------------------------ */

  async listWorkers(): Promise<SystemMetrics["workers"]> {
    await delay(MOCK_DELAY_MS / 2);
    return this.buildMetrics().workers;
  }

  async stopWorker(sessionId: string): Promise<{ stopped: boolean }> {
    await delay(MOCK_DELAY_MS / 2);
    const record = this.requireSession(sessionId);
    const run = this.activeRuns.get(sessionId);
    if (run) {
      this.cancelRun(run);
      this.activeRuns.delete(sessionId);
      this.finishAssistantWithAbort(record);
    }
    record.workerRssMb = 0;
    if (record.summary.workerStatus === "running") record.summary.workerStatus = "idle";
    this.emitWorkerState(sessionId, record.summary.workerStatus ?? "idle", "worker stopped");
    return { stopped: true };
  }

  /* ------------------------------ Git 接口 ------------------------------ */

  async getGitStatus(cwd: string): Promise<GitStatusResponse> {
    await delay(MOCK_DELAY_MS / 2);
    return {
      cwd,
      isRepo: true,
      branch: "main",
      files: cloneData(this.changes),
      additions: this.changes.reduce((sum, f) => sum + f.additions, 0),
      deletions: this.changes.reduce((sum, f) => sum + f.deletions, 0),
      updatedAt: nowIso(),
    };
  }

  async getGitDiff(cwd: string, path: string): Promise<GitDiffResponse> {
    await delay(MOCK_DELAY_MS / 2);
    const file = this.changes.find((f) => f.path === path);
    const lines = cloneData(this.diffLines[path] ?? []);
    return {
      cwd,
      path,
      status: file?.status ?? "M",
      unified: lines.map((line) => line.text).join("\n"),
      lines,
      additions: file?.additions ?? 0,
      deletions: file?.deletions ?? 0,
      isBinary: path.endsWith(".png") || path.endsWith(".jpg"),
      truncated: false,
    };
  }

  async discardGitChange(body: { cwd: string; path: string }): Promise<{ backupId: string; expiresAt: string }> {
    await delay(MOCK_DELAY_MS / 2);
    const index = this.changes.findIndex((f) => f.path === body.path);
    if (index === -1) throw new Error("文件不在变更列表中");
    const file = this.changes[index];
    const lines = this.diffLines[body.path] ?? [];
    this.changes.splice(index, 1);
    delete this.diffLines[body.path];
    const backupId = uid("bk");
    this.discarded.unshift({ backupId, cwd: body.cwd, path: body.path, file, lines });
    return { backupId, expiresAt: new Date(Date.now() + 5 * 60_000).toISOString() };
  }

  async undoDiscard(cwd: string, backupId: string): Promise<{ restored: boolean }> {
    await delay(MOCK_DELAY_MS / 2);
    const index = this.discarded.findIndex((item) => item.backupId === backupId);
    if (index === -1) return { restored: false };
    const [item] = this.discarded.splice(index, 1);
    if (!this.changes.some((f) => f.path === item.path)) this.changes.unshift(item.file);
    this.diffLines[item.path] = item.lines;
    void cwd;
    return { restored: true };
  }

  /* ------------------------------ 文件系统接口 ------------------------------ */

  async listFsTree(cwd: string, rel = ""): Promise<FsTreeResponse> {
    await delay(MOCK_DELAY_MS / 4);
    const entries = rel ? cloneData(this.fileChildren[rel] ?? []) : cloneData(this.fileTree);
    return { cwd, rel, entries, truncated: false };
  }

  async searchFs(cwd: string, q: string): Promise<FsSearchResponse> {
    await delay(MOCK_DELAY_MS / 4);
    const query = q.trim().toLowerCase();
    const hits = WORKSPACE_FILES.filter((f) => f.path.toLowerCase().includes(query)).map((f) => ({
      rel: f.path,
      name: f.path.split("/").pop() ?? f.path,
      isDirectory: false,
      score: 1,
    }));
    return { cwd, query: q, hits, truncated: false };
  }

  async readFsFile(cwd: string, rel: string): Promise<FsFilePreviewResponse> {
    await delay(MOCK_DELAY_MS / 2);
    const asset = getImageAsset(rel);
    if (asset) {
      return {
        cwd,
        rel,
        name: asset.downloadName,
        kind: "image",
        mimeType: rel.endsWith(".svg") ? "image/svg+xml" : "image/png",
        sizeBytes: rel.endsWith(".svg") ? 3_100 : 48_200,
        truncated: false,
        language: null,
        content: asset.src,
        mtimeMs: Date.now(),
      };
    }
    const content = this.fileContents[rel];
    if (content === undefined) throw new Error("文件不存在");
    const language = rel.endsWith(".ts")
      ? "typescript"
      : rel.endsWith(".tsx")
        ? "tsx"
        : rel.endsWith(".json")
          ? "json"
          : rel.endsWith(".md")
            ? "markdown"
            : null;
    return {
      cwd,
      rel,
      name: rel.split("/").pop() ?? rel,
      kind: "text",
      mimeType: rel.endsWith(".json") ? "application/json" : "text/plain",
      sizeBytes: content.length,
      truncated: false,
      language,
      content,
      mtimeMs: Date.now(),
    };
  }

  rawFileUrl(cwd: string, rel: string): string {
    const asset = getImageAsset(rel);
    if (asset) return asset.src;
    return `/api/fs/raw?cwd=${encodeURIComponent(cwd)}&rel=${encodeURIComponent(rel)}`;
  }

  /* ------------------------------ 模型与 Provider ------------------------------ */

  private providersResponse(): ProvidersResponse {
    const firstProvider = this.providers[0] ?? null;
    const firstModel = firstProvider?.models[0] ?? null;
    return {
      providers: cloneData(this.providers),
      defaultProviderId: firstProvider?.id ?? null,
      defaultModelId: firstModel?.id ?? null,
    };
  }

  async listProviders(): Promise<ProvidersResponse> {
    await delay(MOCK_DELAY_MS / 2);
    return this.providersResponse();
  }

  async upsertProvider(id: string, body: ProviderUpsertRequest): Promise<ProvidersResponse> {
    await delay(MOCK_DELAY_MS / 2);
    if (!/^https?:\/\//.test(body.baseUrl)) throw new Error("Base URL 需以 http(s):// 开头");
    if (body.apiKey && (/^[A-Z_][A-Z0-9_]*=/.test(body.apiKey) || /\s|["']/.test(body.apiKey))) {
      throw new Error("密钥格式不合法");
    }

    const existing = this.providers.find((p) => p.id === id);
    let maskedKey = existing?.maskedKey ?? null;
    let hasKey = existing?.hasKey ?? false;
    if (body.clearApiKey) {
      maskedKey = null;
      hasKey = false;
    } else if (body.apiKey) {
      maskedKey = `${body.apiKey.slice(0, 3)}****${body.apiKey.slice(-4)}`;
      hasKey = true;
    }

    const next: MaskedProviderConfig = {
      id,
      name: body.name,
      protocol: body.protocol,
      baseUrl: body.baseUrl,
      hasKey,
      maskedKey,
      models: cloneData(body.models),
      updatedAt: nowIso(),
    };

    if (existing) {
      const index = this.providers.findIndex((p) => p.id === id);
      this.providers[index] = next;
    } else {
      this.providers.push(next);
    }
    return this.providersResponse();
  }

  async deleteProvider(id: string): Promise<ProvidersResponse> {
    await delay(MOCK_DELAY_MS / 2);
    this.providers = this.providers.filter((p) => p.id !== id);
    return this.providersResponse();
  }

  async probeProvider(body: { providerId?: string; protocol: string; baseUrl: string }): Promise<ProbeProviderResponse> {
    const latency = 84 + Math.floor(Math.random() * 140);
    await delay(latency);
    if (!/^https?:\/\//.test(body.baseUrl)) {
      return { ok: false, statusCode: null, latencyMs: latency, message: "地址格式不合法" };
    }
    return { ok: true, statusCode: 200, latencyMs: latency, message: null };
  }

  async discoverModels(body: DiscoverModelsRequest): Promise<DiscoverModelsResponse> {
    await delay(320);
    const provider = body.providerId ? this.providers.find((p) => p.id === body.providerId) : undefined;
    if (!provider) {
      return { ok: false, models: [], statusCode: 404, message: "未找到对应 Provider" };
    }
    const candidateId = `${provider.id}-reasoner-latest`;
    const already = provider.models.some((m) => m.id === candidateId);
    return {
      ok: true,
      models: already
        ? []
        : [{ id: candidateId, name: `${provider.name} Reasoner`, contextWindow: 200_000 }],
      statusCode: 200,
      message: already ? "暂无可导入的新模型" : null,
    };
  }

  /* ------------------------------ 扩展 UI ------------------------------ */

  async getPendingUiRequests(sessionId: string): Promise<ExtensionUiRequest[]> {
    await delay(MOCK_DELAY_MS / 4);
    return cloneData(this.requireSession(sessionId).pendingUi);
  }

  private handleExtensionUiResponse(
    sessionId: string,
    id: string,
    response: { value?: string; confirmed?: boolean; cancelled?: boolean },
  ): void {
    const record = this.sessions.get(sessionId);
    if (!record) return;
    const index = record.pendingUi.findIndex((item) => item.id === id);
    if (index === -1) return;
    const request = record.pendingUi[index];
    record.pendingUi.splice(index, 1);

    const answered = response.cancelled
      ? "已取消"
      : response.value ?? (response.confirmed === undefined ? "" : response.confirmed ? "已确认" : "已拒绝");
    record.statusMap[request.method] = answered;
    record.messages.push({
      id: uid("ex"),
      role: "compact",
      timestamp: nowIso(),
      summary: `已响应扩展弹窗：${answered || request.title}`,
      tokensBefore: null,
      tokensAfter: null,
      auto: false,
    });
    if (record.summary.workerStatus === "waitingUi") {
      record.summary.workerStatus = "idle";
    }
    this.clearActiveRun(sessionId);
    this.emitWorkerState(sessionId, record.summary.workerStatus ?? "idle", "extension ui handled");
  }

  async respondExtensionUi(
    sessionId: string,
    id: string,
    response: { value?: string; confirmed?: boolean; cancelled?: boolean },
  ): Promise<{ handled: boolean }> {
    await delay(MOCK_DELAY_MS / 4);
    this.handleExtensionUiResponse(sessionId, id, response);
    return { handled: true };
  }

  private triggerExtensionUi(
    sessionId: string,
    method: ExtensionUiRequest["method"],
    options?: Partial<ExtensionUiRequest>,
  ): ExtensionUiRequest {
    const request: ExtensionUiRequest = {
      id: uid("ui"),
      method,
      title: options?.title ?? EXTENSION_UI_DEFAULTS[method].title,
      message: options?.message ?? EXTENSION_UI_DEFAULTS[method].message,
      options: options?.options ?? EXTENSION_UI_DEFAULTS[method].options,
      placeholder: options?.placeholder ?? EXTENSION_UI_DEFAULTS[method].placeholder,
      prefill: options?.prefill ?? EXTENSION_UI_DEFAULTS[method].prefill,
      timeoutMs: options?.timeoutMs ?? null,
      receivedAt: nowIso(),
    };
    const record = this.requireSession(sessionId);
    record.pendingUi.push(request);
    record.statusMap.pendingUi = request.id;
    this.pushRpcEvent(sessionId, {
      type: "extension_ui_request",
      id: request.id,
      method: request.method,
      title: request.title,
      message: request.message,
      options: request.options,
      placeholder: request.placeholder,
      prefill: request.prefill,
      timeoutMs: request.timeoutMs,
    });
    this.emitWorkerState(sessionId, "waitingUi", "extension ui request");
    return request;
  }

  /** 演示入口：按方法触发一次扩展 UI 阻塞弹窗（select / confirm / input / editor）。 */
  async simulateExtensionUi(
    sessionId: string,
    method: ExtensionUiRequest["method"] = "select",
  ): Promise<ExtensionUiRequest> {
    await delay(MOCK_DELAY_MS / 4);
    return cloneData(this.triggerExtensionUi(sessionId, method));
  }

  /* ------------------------------ 插件与定时任务 ------------------------------ */

  async listExtensions(): Promise<ExtensionItem[]> {
    await delay(MOCK_DELAY_MS / 4);
    return cloneData(this.extensions);
  }

  async setExtensionEnabled(id: string, enabled: boolean): Promise<ExtensionItem[]> {
    await delay(MOCK_DELAY_MS / 6);
    this.extensions = this.extensions.map((item) => (item.id === id ? { ...item, enabled } : item));
    return cloneData(this.extensions);
  }

  async listSchedules(): Promise<ScheduledTask[]> {
    await delay(MOCK_DELAY_MS / 4);
    return cloneData(this.schedules);
  }

  async createSchedule(task: Omit<ScheduledTask, "id" | "nextRunAt" | "lastRunAt">): Promise<ScheduledTask[]> {
    await delay(MOCK_DELAY_MS / 2);
    const created: ScheduledTask = {
      ...task,
      id: uid("tk"),
      nextRunAt: this.computeNextRun(task),
      lastRunAt: null,
    };
    this.schedules.unshift(created);
    return cloneData(this.schedules);
  }

  private computeNextRun(task: Pick<ScheduledTask, "frequency" | "timeOfDay" | "intervalMinutes" | "runAt">): string {
    if (task.frequency === "once" && task.runAt) return task.runAt;
    if (task.frequency === "interval" && task.intervalMinutes) {
      return new Date(Date.now() + task.intervalMinutes * 60_000).toISOString();
    }
    return new Date(Date.now() + 24 * 3600_000).toISOString();
  }

  async setScheduleEnabled(id: string, enabled: boolean): Promise<ScheduledTask[]> {
    await delay(MOCK_DELAY_MS / 6);
    this.schedules = this.schedules.map((task) => (task.id === id ? { ...task, enabled } : task));
    return cloneData(this.schedules);
  }

  async deleteSchedule(id: string): Promise<ScheduledTask[]> {
    await delay(MOCK_DELAY_MS / 6);
    this.schedules = this.schedules.filter((task) => task.id !== id);
    return cloneData(this.schedules);
  }

  async runScheduleNow(id: string): Promise<{ triggered: boolean }> {
    await delay(MOCK_DELAY_MS);
    this.schedules = this.schedules.map((task) => (task.id === id ? { ...task, lastRunAt: nowIso() } : task));
    return { triggered: true };
  }

  async setMemoryTier(tier: MemoryTier): Promise<SystemMetrics> {
    await delay(MOCK_DELAY_MS / 4);
    this.memoryTier = tier;
    const metrics = this.buildMetrics();
    this.emitMessage({ type: "systemMetrics", metrics });
    return metrics;
  }

  /* ------------------------------ 对话指令 ------------------------------ */

  private requireSession(sessionId: string): SessionRecord {
    const record = this.sessions.get(sessionId);
    if (!record) throw new Error(`会话不存在：${sessionId}`);
    return record;
  }

  private clearActiveRun(sessionId: string): void {
    const run = this.activeRuns.get(sessionId);
    if (run) {
      this.cancelRun(run);
      this.activeRuns.delete(sessionId);
    }
  }

  private cancelRun(run: ActiveRun): void {
    run.cancelled = true;
    for (const timer of run.timers) clearTimeout(timer);
    for (const interval of run.intervals) clearInterval(interval);
    run.timers.clear();
    run.intervals.clear();
  }

  private applyModel(sessionId: string, provider: string, modelId: string): void {
    const record = this.sessions.get(sessionId);
    if (!record) return;
    record.model = modelId;
    record.provider = provider;
    record.summary.lastModel = modelId;
  }

  private applyThinkingLevel(sessionId: string, level: string): void {
    const record = this.sessions.get(sessionId);
    if (!record) return;
    record.thinkingLevel = level;
    record.summary.lastThinkingLevel = level;
  }

  private applyCompact(sessionId: string, customInstructions?: string): void {
    const record = this.sessions.get(sessionId);
    if (!record) return;
    const before = record.contextUsage?.tokens ?? record.totalTokens;
    const after = Math.max(8_000, Math.round(before * 0.28));
    record.contextUsage = {
      tokens: after,
      contextWindow: record.contextUsage?.contextWindow ?? 200_000,
      percent: Math.round((after / (record.contextUsage?.contextWindow ?? 200_000)) * 100),
    };
    record.totalTokens = after;
    record.messages.push({
      id: uid("cmp"),
      role: "compact",
      timestamp: nowIso(),
      summary: customInstructions
        ? `上下文已压缩：${Math.round(before / 1000)}k → ${Math.round(after / 1000)}k Token`
        : `上下文已压缩：${Math.round(before / 1000)}k → ${Math.round(after / 1000)}k Token`,
      tokensBefore: before,
      tokensAfter: after,
      auto: false,
    });
    this.emitMessage({ type: "threadSnapshot", ...this.buildSnapshot(record) });
  }

  private handleQueuedPrompt(
    sessionId: string,
    kind: "steer" | "followUp",
    message: string,
    images?: ImageAttachment[],
  ): void {
    const record = this.sessions.get(sessionId);
    if (!record) return;
    record.queue.push({
      id: uid("q"),
      kind,
      text: message || "附带图片继续分析",
      images: images ?? [],
      createdAt: nowIso(),
    });
    this.pushRpcEvent(sessionId, {
      type: "queue_update",
      steering: this.buildQueue(record).steering,
      followUp: this.buildQueue(record).followUp,
    });
  }

  private handleAbort(sessionId: string, requestId: string): void {
    const record = this.sessions.get(sessionId);
    if (!record) return;
    this.stopSessionRun(record);
    this.reply(requestId, sessionId, true, { aborted: true });
  }

  private handleClearQueue(sessionId: string, requestId: string): void {
    const record = this.sessions.get(sessionId);
    if (!record) return;
    const restored = { steering: this.buildQueue(record).steering, followUp: this.buildQueue(record).followUp };
    record.queue = [];
    this.reply(requestId, sessionId, true, restored);
    this.pushRpcEvent(sessionId, { type: "queue_update", steering: [], followUp: [] });
  }

  private findLastAssistant(record: SessionRecord): AssistantMessage | null {
    for (let i = record.messages.length - 1; i >= 0; i -= 1) {
      const message = record.messages[i];
      if (message.role === "assistant") return message;
    }
    return null;
  }

  private stopSessionRun(record: SessionRecord): void {
    const sessionId = record.summary.id;
    const run = this.activeRuns.get(sessionId);
    if (run) {
      this.cancelRun(run);
      this.activeRuns.delete(sessionId);
    }
    this.finishAssistantWithAbort(record);
    record.queue = [];
    this.pushRpcEvent(sessionId, { type: "queue_update", steering: [], followUp: [] });
    this.emitWorkerState(sessionId, "idle", "aborted");
  }

  private finishAssistantWithAbort(record: SessionRecord): void {
    const assistant = this.findLastAssistant(record);
    if (!assistant) return;
    if (assistant.isStreaming) {
      assistant.isStreaming = false;
      assistant.phase = "aborted";
      assistant.tools = assistant.tools.map((tool) =>
        tool.status === "running"
          ? { ...tool, status: "aborted" as const, finishedAt: nowIso() }
          : tool,
      );
      if (!assistant.text.trim()) assistant.text = "已停止当前生成。";
      else if (!assistant.text.endsWith("（已停止）")) assistant.text = `${assistant.text}（已停止）`;
      record.summary.updatedAt = nowIso();
    }
  }

  /* ------------------------------ prompt 流式场景 ------------------------------ */

  private handlePrompt(message: Extract<ClientWsMessage, { type: "prompt" }>): void {
    const { requestId, sessionId, message: text, images } = message;
    const record = this.sessions.get(sessionId);
    if (!record) {
      this.reply(requestId, sessionId, false, undefined);
      return;
    }

    if (record.summary.workerStatus === "running") {
      this.handleQueuedPrompt(sessionId, message.streamingBehavior === "followUp" ? "followUp" : "steer", text, images);
      this.reply(requestId, sessionId, true, { disposition: "queued" });
      return;
    }

    if (text.trim().startsWith("/") && !text.trim().startsWith("/skill:") && !text.trim().startsWith("/template:")) {
      if (text.trim() === "/compact") this.applyCompact(sessionId);
      this.reply(requestId, sessionId, true, { disposition: "handled" });
      return;
    }

    const tier = TIER_CONFIG[this.memoryTier];
    if (record.workerRssMb <= 0) {
      const active = [...this.sessions.values()].filter((item) => item.workerRssMb > 0);
      if (active.length >= tier.maxWorkers) {
        const idle = active.find(
          (item) => item.summary.workerStatus !== "running" && item.summary.workerStatus !== "waitingUi",
        );
        if (!idle) {
          this.reply(requestId, sessionId, false, { code: "WORKER_LIMIT_REACHED" });
          this.emitMessage({
            type: "error",
            error: {
              code: "WORKER_LIMIT_REACHED",
              message: `活跃 Worker 已达上限 (${tier.maxWorkers})，请先回收空闲进程`,
            },
          });
          return;
        }
        idle.workerRssMb = 0;
        this.emitMetrics();
      }
      record.workerRssMb = 112;
    }

    this.reply(requestId, sessionId, true, { disposition: "started" });
    this.startRun(record, text || "请分析这张图片", images ?? []);
  }

  private startRun(record: SessionRecord, text: string, images: ImageAttachment[]): void {
    const sessionId = record.summary.id;
    const startedAt = Date.now();
    const scenario = buildScenario(text, record.model ?? "claude-sonnet-4-5", record.provider ?? "anthropic");

    const userMessage: ChatMessage = {
      id: uid("u"),
      role: "user",
      entryId: uid("e"),
      timestamp: nowIso(),
      text,
      images: cloneData(images),
    };
    record.messages.push(userMessage);

    const assistant: AssistantMessage = {
      id: uid("a"),
      role: "assistant",
      entryId: uid("e"),
      timestamp: nowIso(),
      model: record.model,
      provider: record.provider,
      thinking: "",
      thinkingDurationMs: null,
      tools: [],
      phase: record.thinkingLevel === "off" ? "tools" : "thinking",
      text: "",
      codeBlocks: [],
      images: [],
      usageTokens: null,
      costUsd: null,
      durationMs: null,
      isStreaming: true,
    };
    record.messages.push(assistant);
    record.leafEntryId = assistant.entryId;

    const before = record.contextUsage?.tokens ?? record.totalTokens;
    const contextWindow = record.contextUsage?.contextWindow ?? 200_000;
    const nextTokens = Math.min(contextWindow, before + 4200);
    record.contextUsage = { tokens: nextTokens, contextWindow, percent: Math.round((nextTokens / contextWindow) * 100) };
    record.totalTokens = nextTokens;
    record.summary.updatedAt = nowIso();

    this.emitWorkerState(sessionId, "running");
    this.emitMessage({ type: "threadSnapshot", ...this.buildSnapshot(record) });

    const timers = new Set<ReturnType<typeof setTimeout>>();
    const intervals = new Set<ReturnType<typeof setInterval>>();
    const run: ActiveRun = { sessionId, assistantId: assistant.id, timers, intervals, cancelled: false, startedAt };
    this.activeRuns.set(sessionId, run);

    const later = (fn: () => void, ms: number) => {
      const handle = setTimeout(() => {
        timers.delete(handle);
        if (run.cancelled) return;
        fn();
      }, ms);
      timers.add(handle);
    };

    const emitDelta = (contentIndex: number, field: "thinking_delta" | "text_delta", delta: string) => {
      this.pushRpcEvent(sessionId, {
        type: "message_update",
        messageId: assistant.id,
        contentIndex,
        delta,
        field,
      });
    };

    const thinking = scenario.thinking;
    const shouldThink = record.thinkingLevel !== "off" && thinking.length > 0;

    const runTools = (toolIndex: number): void => {
      if (run.cancelled) return;
      if (toolIndex >= scenario.tools.length) {
        later(startAnswer, 220);
        return;
      }
      const spec = scenario.tools[toolIndex];
      const tool: ToolExecutionItem = {
        toolCallId: uid("tc"),
        toolName: spec.toolName,
        args: spec.args,
        status: "running",
        output: "",
        isError: false,
        durationMs: null,
        startedAt: nowIso(),
        finishedAt: null,
        miniDiff: spec.miniDiff ?? null,
      };
      assistant.phase = "tools";
      assistant.tools.push(tool);
      record.statusMap.toolName = spec.toolName;
      this.pushRpcEvent(sessionId, {
        type: "tool_execution_start",
        toolCallId: tool.toolCallId,
        toolName: tool.toolName,
        args: tool.args,
      });

      let lineIndex = 0;
      const step = () => {
        if (run.cancelled) return;
        if (lineIndex < spec.streamLines.length) {
          const line = spec.streamLines[lineIndex];
          tool.output = `${tool.output ?? ""}${tool.output ? "\n" : ""}${line}`;
          this.pushRpcEvent(sessionId, {
            type: "tool_execution_update",
            toolCallId: tool.toolCallId,
            partial: tool.output,
          });
          lineIndex += 1;
          later(step, 170);
          return;
        }
        tool.status = "done";
        tool.durationMs = spec.durationMs;
        tool.finishedAt = nowIso();
        this.pushRpcEvent(sessionId, {
          type: "tool_execution_end",
          toolCallId: tool.toolCallId,
          isError: false,
          durationMs: tool.durationMs,
        });
        later(() => runTools(toolIndex + 1), 140);
      };
      later(step, 160);
    };

    const startAnswer = (): void => {
      if (run.cancelled) return;
      assistant.thinkingDurationMs = Math.max(800, Date.now() - startedAt);
      assistant.phase = "answering";
      const segments = [scenario.lead, ...scenario.bullets];
      let cursor = 0;
      const interval = setInterval(() => {
        if (run.cancelled) {
          clearInterval(interval);
          intervals.delete(interval);
          return;
        }
        const previous = cursor;
        cursor += 6;
        const chunk = segments.join("").slice(previous, cursor);
        if (chunk) {
          assistant.text += chunk;
          emitDelta(1, "text_delta", chunk);
        }
        if (cursor >= segments.join("").length) {
          clearInterval(interval);
          intervals.delete(interval);
          finish();
        }
      }, 28);
      intervals.add(interval);
    };

    const finish = (): void => {
      assistant.isStreaming = false;
      assistant.phase = "done";
      assistant.usageTokens = 1800 + Math.floor(Math.random() * 900);
      assistant.costUsd = Number((assistant.usageTokens * 0.000004).toFixed(4));
      assistant.durationMs = Date.now() - startedAt;
      assistant.codeBlocks = scenario.codeBlocks;
      if (scenario.assetPath) {
        const asset = getImageAsset(scenario.assetPath);
        if (asset) {
          assistant.images = [
            {
              id: uid("img"),
              mimeType: scenario.assetPath.endsWith(".svg") ? "image/svg+xml" : "image/png",
              data: asset.src,
              alt: scenario.assetTitle,
              path: scenario.assetPath,
              width: asset.natW,
              height: asset.natH,
            },
          ];
          this.pushRpcEvent(sessionId, { type: "assistant_image", path: scenario.assetPath });
        }
      }
      record.summary.updatedAt = nowIso();
      this.activeRuns.delete(sessionId);
      this.pushRpcEvent(sessionId, { type: "agent_settled", aborted: false });
      this.emitWorkerState(sessionId, "idle", "agent_settled");

      if (record.queue.length > 0) {
        const next = record.queue.shift();
        if (next) {
          this.pushRpcEvent(sessionId, {
            type: "queue_update",
            steering: this.buildQueue(record).steering,
            followUp: this.buildQueue(record).followUp,
          });
          this.startRun(record, next.text, next.images);
        }
      }
    };

    if (shouldThink) {
      let cursor = 0;
      const interval = setInterval(() => {
        if (run.cancelled) {
          clearInterval(interval);
          intervals.delete(interval);
          return;
        }
        cursor += 4;
        const next = thinking.slice(0, cursor);
        const delta = next.slice(assistant.thinking.length);
        if (delta) {
          assistant.thinking = next;
          emitDelta(0, "thinking_delta", delta);
        }
        if (cursor >= thinking.length) {
          clearInterval(interval);
          intervals.delete(interval);
          later(() => runTools(0), 140);
        }
      }, 28);
      intervals.add(interval);
    } else {
      assistant.phase = "tools";
      later(() => runTools(0), 100);
    }

    this.emitMessage({ type: "threadSnapshot", ...this.buildSnapshot(record) });
  }
}

/* -------------------------------------------------------------------------- */
/* 场景生成                                                                    */
/* -------------------------------------------------------------------------- */

interface ToolSpec {
  toolName: string;
  args: Record<string, unknown>;
  streamLines: string[];
  durationMs: number;
  miniDiff?: MiniDiffLine[];
}

interface Scenario {
  thinking: string;
  tools: ToolSpec[];
  lead: string;
  bullets: string[];
  codeBlocks: { language: string; code: string }[];
  assetPath: string | null;
  assetTitle: string;
}

function buildScenario(text: string, _model: string, _provider: string): Scenario {
  const shortPrompt = (text.slice(0, 26) || "当前请求").replace(/[「」]/g, "");
  const wantsVisual = /图|表|架构|内存|曲线|截图|预览|报告|bench/i.test(text);
  const isArch = /架构|拓扑|链路/.test(text);

  if (wantsVisual && isArch) {
    return {
      thinking: `正在梳理「${shortPrompt}」的组件拓扑：客户端通过本地 SSH 隧道接入轻量 Node 服务端，按需拉起 pi 子进程并复用 LF JSONL 协议通信，准备生成架构示意并核验节点关系。`,
      tools: [
        {
          toolName: "read",
          args: { path: "SPEC.md" },
          durationMs: 46,
          streamLines: [
            "120: ### 3.4 SSH 隧道断线无感续接",
            "134: 严禁使用 node:readline，必须按 0x0A (LF) 切分",
            "147: 回合结束判定以 agent_settled 为准",
          ],
        },
        {
          toolName: "bash",
          args: { command: "node scripts/render-arch-svg.mjs" },
          durationMs: 196,
          streamLines: [
            "collecting nodes: browser, ssh-tunnel, node-server, worker-pool",
            "layout edges: HTTP/WS + LF JSONL + sqlite index",
            "wrote assets/architecture-overview.svg (840 × 440 px)",
          ],
        },
        {
          toolName: "edit",
          args: { path: "assets/architecture-overview.svg" },
          durationMs: 88,
          streamLines: ["✓ valid SVG structure and dark surface contrast", "✓ zero external font dependencies"],
          miniDiff: [
            { kind: "ctx", text: "<rect x=\"628\" y=\"106\" width=\"176\" height=\"96\" rx=\"12\"" },
            { kind: "add", text: "  fill=\"#1B2230\" stroke=\"#2563EB\"/>" },
            { kind: "del", text: "  fill=\"#181C24\" stroke=\"#374151\"/>" },
          ],
        },
      ],
      lead: `已完成「${shortPrompt}」的架构图生成，核心数据流与进程边界如下：`,
      bullets: [
        "浏览器通过本地 SSH 端口转发连接 Node 服务，断线重连携带 lastSeq 增量补发。",
        "历史浏览保持 0 个 pi 子进程，首条消息发送时按内存档位懒启动 Worker。",
        "点击下方图片可全屏放大查看，或点击右侧定位在工作区预览中对比。",
      ],
      codeBlocks: [],
      assetPath: "assets/architecture-overview.svg",
      assetTitle: "pi-codex-webui 轻量架构与 SSH 链路图",
    };
  }

  if (wantsVisual) {
    return {
      thinking: `正在分析「${shortPrompt}」对应的 1GB VPS 内存采样数据：先读取 Worker 池档位阈值，再汇总空闲回收前后的 RSS 曲线并输出可视化报告图。`,
      tools: [
        {
          toolName: "read",
          args: { path: "src/server/worker-pool.ts" },
          durationMs: 38,
          streamLines: [
            '10: if (gb <= 2) return { memoryTier: "low", maxWorkers: 2, idleTtlSec: 180 };',
            "24: export function selectEvictCandidate(workers) {",
            '25:   return workers.filter(w => w.status === "idle" && w.pendingUiCount === 0)',
          ],
        },
        {
          toolName: "bash",
          args: { command: "pnpm bench:memory --tier low" },
          durationMs: 242,
          streamLines: [
            "sampling baseline server RSS ... 46 MB",
            "spawning worker #1 (pi --mode rpc) ... +118 MB (total 164 MB)",
            "idle TTL 180s reached -> reclaimed worker #1 ... 49 MB",
            "saved plot: assets/vps-memory-profile.png (960 × 480 px)",
          ],
        },
        {
          toolName: "bash",
          args: { command: "git status --short" },
          durationMs: 52,
          streamLines: ["M src/server/worker-pool.ts", "A assets/vps-memory-profile.png"],
        },
      ],
      lead: "已完成 1GB VPS 内存占用排查并生成实测曲线报告，核心结论如下：",
      bullets: [
        "静态托管与历史会话浏览阶段服务端常驻 RSS 稳定在 46 至 49 MB。",
        "单个活跃 pi Worker 峰值约 118 MB，1GB 档位上限 2 路并发，空闲 180 秒自动回收。",
        "点击下方报告图可全屏放大检查细节，或点击右侧定位同步打开原图。",
      ],
      codeBlocks: [],
      assetPath: "assets/vps-memory-profile.png",
      assetTitle: "1GB VPS 内存占用曲线实测",
    };
  }

  return {
    thinking: `已收到「${shortPrompt}」，先确认当前工作区变更范围与相关实现文件，再执行最小测试校验并输出精简结论。`,
    tools: [
      {
        toolName: "read",
        args: { path: "src/server/rpc-client.ts" },
        durationMs: 34,
        streamLines: [
          "1: export class LfJsonlDecoder {",
          "2:   private buffer = Buffer.alloc(0);",
          "3:   push(chunk: Buffer): string[] {",
        ],
      },
      {
        toolName: "bash",
        args: { command: "pnpm test test/rpc-framing.test.ts" },
        durationMs: 168,
        streamLines: [
          "RUN  v3.2.0 /srv/apps/pi-codex-webui",
          "✓ splits strictly on LF (0x0A)",
          "✓ preserves U+2028 and U+2029 inside JSON string values",
          "Tests: 3 passed, 3 total",
        ],
      },
      {
        toolName: "edit",
        args: { path: "src/server/worker-pool.ts" },
        durationMs: 74,
        streamLines: ["✓ patched idle eviction guard", "✓ 2 files changed, 18 insertions(+), 4 deletions(-)"],
        miniDiff: [
          { kind: "del", text: '  return { memoryTier: "standard", maxWorkers: 4, idleTtlSec: 600 };' },
          { kind: "add", text: "  if (gb <= 2) {" },
          { kind: "add", text: '    return { memoryTier: "low", maxWorkers: 2, idleTtlSec: 180 };' },
          { kind: "add", text: "  }" },
        ],
      },
    ],
    lead: `已按要求处理「${shortPrompt}」，验证通过后的核心结论如下：`,
    bullets: [
      "严格 LF 字节分帧已稳定运行，完整保留 JSON 字符串内的 U+2028 与 U+2029。",
      "流式过程信息（思考与工具输出）在完成后已自动收起，点击上方摘要行可随时展开核查。",
      "可在右侧变更审查对比最新 Diff，或在运行期间使用插话引导实时补充指令。",
    ],
    codeBlocks: [
      {
        language: "typescript",
        code: `let idx = this.buffer.indexOf(0x0a);\nif (idx !== -1) {\n  const line = this.buffer.subarray(0, idx);\n}`,
      },
    ],
    assetPath: null,
    assetTitle: "",
  };
}

/* -------------------------------------------------------------------------- */
/* 导出辅助                                                                    */
/* -------------------------------------------------------------------------- */

function requestIdOf(message: ClientWsMessage): string {
  if ("requestId" in message) return message.requestId;
  return uid("req");
}

/** 创建 Mock 传输实例。 */
export function createMockTransport(): CodexTransport {
  return new MockTransport();
}

/** 导出供类型层引用的辅助类型（避免未使用告警）。 */
export type MockSlashCommands = SlashCommandItem[];
