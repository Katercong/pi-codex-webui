import { resolvePresetMemoryTier } from "./memory-policy-config.js";
import type { OrchestratorRuntimeState } from "../shared/orchestrator.js";
import { isOrchestratorModel, orchestratorEntryState } from "./orchestrator-core.js";
import { extractSwarmSnapshotFromToolResult, type SwarmSessionSnapshot } from "../shared/swarm.js";
import { latestSnapshot } from "./task-plan-core.js";
import { extractPlanSnapshotFromToolResult, type TaskPlanSnapshot } from "../shared/plan.js";
/**
 * 内存自适应 Worker 池：严格懒启动、LRU 空闲回收、防 OOM 限流、有界事件环形缓冲与状态快照重建。
 */

import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import type {
  ContextUsage,
  ExtensionUiMethod,
  ExtensionUiRequest,
  LiveActivitySnapshot,
  LiveActivityStage,
  MemoryTier,
  PresetMemoryTier,
  QueueState,
  RetryNotice,
  SystemMetrics,
  ThreadSnapshot,
  WidgetPayload,
  WorkerStatus,
  WorkerSummary,
} from "../shared/index.js";
import { decodeAskQuestionEnvelope } from "./ask-question-core.js";
import { PiRpcClient, type RpcResponse } from "./rpc-client.js";

const GB = 1024 * 1024 * 1024;
const MB = 1024 * 1024;
const DEFAULT_REAPER_INTERVAL_MS = 15_000;

const TIER_POLICIES: Record<PresetMemoryTier, TierPolicy> = {
  low: {
    memoryTier: "low",
    maxWorkers: 2,
    idleTtlSec: 180,
    maxEvents: 512,
    maxEventBytes: 1 * MB,
  },
  standard: {
    memoryTier: "standard",
    maxWorkers: 4,
    idleTtlSec: 420,
    maxEvents: 1024,
    maxEventBytes: 2 * MB,
  },
  high: {
    memoryTier: "high",
    maxWorkers: 6,
    idleTtlSec: 600,
    maxEvents: 2048,
    maxEventBytes: 4 * MB,
  },
};

const DIALOG_UI_METHODS = new Set<ExtensionUiMethod>(["select", "confirm", "input", "editor"]);

/**
 * 将 `pi --mode rpc` 推送的原始阻塞型 `extension_ui_request` 规范化为共享 `ExtensionUiRequest`。
 * 若 `method === "input"` 且 `placeholder` 携带 `ask_question` 协议信封，自动解码并清空原始 `placeholder`。
 */
export function normalizePendingUiRequest(event: Record<string, unknown>): ExtensionUiRequest {
  const id = typeof event.id === "string" ? event.id : "";
  const rawMethod = typeof event.method === "string" ? event.method : "input";
  const method: ExtensionUiMethod = DIALOG_UI_METHODS.has(rawMethod as ExtensionUiMethod)
    ? (rawMethod as ExtensionUiMethod)
    : "input";
  const title = typeof event.title === "string" && event.title.trim() ? event.title : "扩展确认";
  const message = typeof event.message === "string" ? event.message : null;
  const options = Array.isArray(event.options) ? event.options.map((item) => String(item)) : null;
  const rawPlaceholder = typeof event.placeholder === "string" ? event.placeholder : null;
  const prefill = typeof event.prefill === "string" ? event.prefill : null;
  const timeoutRaw =
    typeof event.timeoutMs === "number"
      ? event.timeoutMs
      : typeof event.timeout === "number"
        ? event.timeout
        : null;
  const timeoutMs = timeoutRaw !== null && Number.isFinite(timeoutRaw) && timeoutRaw > 0 ? timeoutRaw : null;
  const receivedAt = typeof event.receivedAt === "string" ? event.receivedAt : new Date().toISOString();

  if (method === "input") {
    const decoded = decodeAskQuestionEnvelope(rawPlaceholder);
    if (decoded) {
      return {
        id,
        method,
        title: decoded.title || title,
        message,
        options: null,
        placeholder: null,
        prefill,
        timeoutMs,
        receivedAt,
        kind: "askQuestion",
        askQuestion: decoded,
      };
    }
  }

  return {
    id,
    method,
    title,
    message,
    options,
    placeholder: rawPlaceholder,
    prefill,
    timeoutMs,
    receivedAt,
    kind: "standard",
    askQuestion: null,
  };
}

export interface TierPolicy {
  memoryTier: MemoryTier;
  maxWorkers: number;
  idleTtlSec: number;
  maxEvents: number;
  maxEventBytes: number;
}

export interface BufferedRpcEvent {
  seq: number;
  event: Record<string, unknown>;
  byteLength: number;
}

export interface SubscribeResult {
  mode: "replay" | "snapshot";
  events?: BufferedRpcEvent[];
  snapshot?: ThreadSnapshot;
}

export interface PiRpcClientLike extends EventEmitter {
  start(): void;
  sendCommand(command: string, payload?: Record<string, unknown>, timeoutMs?: number): Promise<RpcResponse>;
  sendRaw(obj: Record<string, unknown>): Promise<void>;
  getStderrTail(): string;
  getPid(): number | null;
  isAlive(): boolean;
  gracefulClose(sigtermMs?: number, sigkillMs?: number): Promise<void>;
}

export interface WorkerPoolOptions {
  piBin?: string;
  maxWorkers?: number;
  idleTtlSec?: number;
  memoryTier?: MemoryTier;
  reaperIntervalMs?: number;
  initialStateHandshake?: boolean;
  clientFactory?: (opts: { sessionId: string; cwd: string; filePath: string }) => PiRpcClientLike;
}

class WorkerPoolError extends Error {
  readonly code: string;
  readonly statusCode: number;

  constructor(code: string, statusCode: number, message: string) {
    super(message);
    this.name = "WorkerPoolError";
    this.code = code;
    this.statusCode = statusCode;
  }
}

interface PartialAssistantState {
  role: "assistant";
  blocks: Record<number, Record<string, unknown>>;
  thinking: string;
  text: string;
  message?: Record<string, unknown>;
}

interface WorkerRecord {
  runId: string;
  sessionId: string;
  cwd: string;
  filePath: string;
  title: string;
  client: PiRpcClientLike;
  status: WorkerStatus;
  isStreaming: boolean;
  isCompacting: boolean;
  compactionReason: "manual" | "threshold" | "overflow" | null;
  retryState: RetryNotice | null;
  liveActivity: LiveActivitySnapshot | null;
  model: unknown | null;
  orchestratorState: OrchestratorRuntimeState | null;
  thinkingLevel: string | null;
  availableThinkingLevels: string[];
  contextUsage: ContextUsage | null;
  partialAssistant: PartialAssistantState | Record<string, unknown> | null;
  latestSwarm: SwarmSessionSnapshot | null;
  latestPlan: TaskPlanSnapshot | null;
  activeTools: Record<string, unknown>;
  queue: QueueState;
  lastTurnAborted: boolean;
  pendingUiRequests: ExtensionUiRequest[];
  statusMap: Record<string, string>;
  widgets: Record<string, WidgetPayload>;
  seq: number;
  events: BufferedRpcEvent[];
  totalEventBytes: number;
  lastActiveAt: number;
  stopping: boolean;
  recycleOnIdle?: boolean;
}

/**
 * 根据宿主机总内存（或显式覆盖参数）计算 Worker 池策略（SPEC §3.2）。
 */
export function resolveTierPolicy(
  totalBytes: number,
  overrides?: { maxWorkers?: number; idleTtlSec?: number; memoryTier?: MemoryTier },
): TierPolicy {
  let inferredTier: PresetMemoryTier;
  if (totalBytes <= 2 * GB) {
    inferredTier = "low";
  } else if (totalBytes <= 6 * GB) {
    inferredTier = "standard";
  } else {
    inferredTier = "high";
  }

  const tier = overrides?.memoryTier ?? inferredTier;
  if (tier === "custom") {
    const base = TIER_POLICIES[inferredTier];
    const positive = (value: number | undefined, fallback: number) =>
      value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : fallback;
    const maxWorkers = positive(overrides?.maxWorkers, base.maxWorkers);
    return {
      ...TIER_POLICIES[resolvePresetMemoryTier(tier, maxWorkers)],
      memoryTier: tier,
      maxWorkers,
      idleTtlSec: positive(overrides?.idleTtlSec, base.idleTtlSec),
    };
  }
  const base = TIER_POLICIES[tier];

  const maxWorkers =
    overrides?.maxWorkers !== undefined && Number.isFinite(overrides.maxWorkers) && overrides.maxWorkers >= 1
      ? Math.floor(overrides.maxWorkers)
      : base.maxWorkers;

  const idleTtlSec =
    overrides?.idleTtlSec !== undefined && Number.isFinite(overrides.idleTtlSec) && overrides.idleTtlSec >= 1
      ? Math.floor(overrides.idleTtlSec)
      : base.idleTtlSec;

  return {
    memoryTier: base.memoryTier,
    maxWorkers,
    idleTtlSec,
    maxEvents: base.maxEvents,
    maxEventBytes: base.maxEventBytes,
  };
}

/**
 * 采集宿主机总内存与可用内存；Linux 优先读取 `/proc/meminfo` 的 `MemAvailable`。
 */
export function collectHostMemory(): { totalBytes: number; availableBytes: number } {
  const totalBytes = os.totalmem();

  if (process.platform === "linux") {
    try {
      const meminfo = fs.readFileSync("/proc/meminfo", "utf8");
      const match = /^MemAvailable:\s+(\d+)\s+kB$/m.exec(meminfo);
      if (match) {
        const availableBytes = Number(match[1]) * 1024;
        if (Number.isFinite(availableBytes) && availableBytes >= 0) {
          return { totalBytes, availableBytes };
        }
      }
    } catch {
      // 回退到 os.freemem()
    }
  }

  return {
    totalBytes,
    availableBytes: os.freemem(),
  };
}

function readProcessRssBytes(pid: number | null): number | null {
  if (pid === null || process.platform !== "linux") return null;
  try {
    const statm = fs.readFileSync(`/proc/${pid}/statm`, "utf8").trim().split(/\s+/);
    const residentPages = Number(statm[1]);
    if (Number.isFinite(residentPages) && residentPages >= 0) {
      return residentPages * 4096;
    }
  } catch {
    // 忽略进程读取失败
  }
  return null;
}

function extractContextWindow(model: unknown): number | null {
  if (!model || typeof model !== "object") return null;
  const cw = (model as Record<string, unknown>).contextWindow;
  return typeof cw === "number" && Number.isFinite(cw) && cw > 0 ? cw : null;
}

function estimateTokensFromSummary(summary: unknown): number {
  return typeof summary === "string" ? Math.ceil(summary.length / 4) : 0;
}

function recomputeContextUsageForModel(worker: WorkerRecord): void {
  const contextWindow = extractContextWindow(worker.model);
  if (!contextWindow || !worker.contextUsage) return;
  const { tokens } = worker.contextUsage;
  worker.contextUsage = {
    ...worker.contextUsage, contextWindow,
    ...(tokens && tokens > 0 ? { percent: Math.min(100, Math.round((tokens / contextWindow) * 1000) / 10) } : {}),
  };
}

function extractToolTargetFromArgs(args: unknown): string | null {
  if (!args || typeof args !== "object" || Array.isArray(args)) return null;
  const rec = args as Record<string, unknown>;
  for (const key of ["path", "file", "filePath", "filename", "command", "query", "pattern", "url"]) {
    const val = rec[key];
    if (typeof val === "string" && val.trim()) return val.trim().slice(0, 120);
  }
  return null;
}

function extractToolCallPreview(
  sub: Record<string, unknown>,
  contentIndex: number,
): { id: string | null; toolName: string | null; toolTarget: string | null } {
  const directName = typeof sub.toolName === "string" && sub.toolName.trim() ? sub.toolName.trim() : null;
  const directId = typeof sub.id === "string" && sub.id.trim() ? sub.id.trim() : null;
  const toolCallObj =
    sub.toolCall && typeof sub.toolCall === "object" && !Array.isArray(sub.toolCall)
      ? (sub.toolCall as Record<string, unknown>)
      : null;
  const partialObj =
    sub.partial && typeof sub.partial === "object" && !Array.isArray(sub.partial)
      ? (sub.partial as Record<string, unknown>)
      : null;
  const partialContent = Array.isArray(partialObj?.content) ? partialObj.content : null;
  const blockObj =
    partialContent &&
    partialContent[contentIndex] &&
    typeof partialContent[contentIndex] === "object" &&
    !Array.isArray(partialContent[contentIndex])
      ? (partialContent[contentIndex] as Record<string, unknown>)
      : null;

  const blockName =
    typeof toolCallObj?.name === "string" && toolCallObj.name.trim()
      ? toolCallObj.name.trim()
      : typeof blockObj?.name === "string" && blockObj.name.trim()
        ? blockObj.name.trim()
        : null;
  const blockId =
    typeof toolCallObj?.id === "string" && toolCallObj.id.trim()
      ? toolCallObj.id.trim()
      : typeof blockObj?.id === "string" && blockObj.id.trim()
        ? blockObj.id.trim()
        : null;
  const target =
    extractToolTargetFromArgs(toolCallObj?.arguments ?? toolCallObj?.args) ??
    extractToolTargetFromArgs(blockObj?.arguments ?? blockObj?.args);

  return {
    id: directId ?? blockId,
    toolName: directName ?? blockName,
    toolTarget: target,
  };
}

function updateContextUsageFromUsage(worker: WorkerRecord, usage: unknown): void {
  if (!usage || typeof usage !== "object") return;
  const rec = usage as Record<string, unknown>;
  const totalTokens =
    typeof rec.totalTokens === "number" && Number.isFinite(rec.totalTokens) ? rec.totalTokens : null;
  if (totalTokens === null || totalTokens <= 0) return;

  const contextWindow = worker.contextUsage?.contextWindow ?? extractContextWindow(worker.model) ?? 0;
  const percent =
    contextWindow > 0 ? Math.min(100, Math.round((totalTokens / contextWindow) * 1000) / 10) : null;
  worker.contextUsage = {
    tokens: totalTokens,
    estimated: false,
    contextWindow,
    percent,
  };
}

/**
 * 管理所有按需懒启动的 `pi --mode rpc` 子进程、事件缓冲与内存自适应驱逐。
 */
export class WorkerPool extends EventEmitter {
  private readonly options: WorkerPoolOptions;
  private readonly workers = new Map<string, WorkerRecord>();
  private readonly startingPromises = new Map<string, Promise<void>>();
  private spawnMutex: Promise<void> = Promise.resolve();
  private policy: TierPolicy;
  private reaperTimer: ReturnType<typeof setInterval> | null = null;
  private disposed = false;

  constructor(options: WorkerPoolOptions = {}) {
    super();
    this.options = options;
    const host = collectHostMemory();
    this.policy = resolveTierPolicy(host.totalBytes, {
      maxWorkers: options.maxWorkers,
      idleTtlSec: options.idleTtlSec,
      memoryTier: options.memoryTier,
    });

    const intervalMs = options.reaperIntervalMs ?? DEFAULT_REAPER_INTERVAL_MS;
    if (intervalMs > 0) {
      this.reaperTimer = setInterval(() => {
        this.reapIdleWorkers();
      }, intervalMs);
      this.reaperTimer.unref();
    }
  }

  async ensureWorker(
    sessionId: string,
    cwd: string,
    filePath: string,
    title: string,
    extraArgs?: string[],
    extraEnv?: Record<string, string>,
  ): Promise<void> {
    if (this.disposed) {
      throw new WorkerPoolError("CONFLICT", 409, "WorkerPool has been disposed");
    }

    const inFlight = this.startingPromises.get(sessionId);
    if (inFlight) {
      return inFlight;
    }

    const existing = this.workers.get(sessionId);
    if (existing && !existing.stopping && existing.client.isAlive() && existing.status !== "error") {
      existing.lastActiveAt = Date.now();
      if (title) existing.title = title;
      if (cwd) existing.cwd = cwd;
      return;
    }

    const startPromise = this.enqueueSpawn(async () => {
      if (this.disposed) {
        throw new WorkerPoolError("CONFLICT", 409, "WorkerPool has been disposed");
      }

      const current = this.workers.get(sessionId);
      if (current && !current.stopping && current.client.isAlive() && current.status !== "error") {
        current.lastActiveAt = Date.now();
        if (title) current.title = title;
        if (cwd) current.cwd = cwd;
        return { alreadyReady: true } as const;
      }

      if (current) {
        await this.stopWorker(sessionId, "respawn");
      }

      await this.evictIfAtCapacity();

      const client = this.createClient(sessionId, cwd, filePath, extraArgs, extraEnv);
      const worker: WorkerRecord = {
        sessionId,
        cwd,
        filePath,
        title,
        client,
        status: "starting",
        isStreaming: false,
        isCompacting: false,
        compactionReason: null,
        retryState: null,
        liveActivity: {
          stage: "starting",
          stageStartedAt: new Date().toISOString(),
        },
        model: null,
        orchestratorState: null,
        thinkingLevel: null,
        availableThinkingLevels: [],
        contextUsage: null,
        partialAssistant: null,
        latestSwarm: null,
        latestPlan: null,
        activeTools: {},
        queue: { steering: [], followUp: [] },
        lastTurnAborted: false,
        pendingUiRequests: [],
        statusMap: {},
        widgets: {},
        runId: crypto.randomUUID(),
        seq: 0,
        events: [],
        totalEventBytes: 0,
        lastActiveAt: Date.now(),
        stopping: false,
      };

      this.workers.set(sessionId, worker);
      this.attachClientListeners(worker);
      this.emit("workerStateChanged", { sessionId, status: "starting" as WorkerStatus });

      try {
        client.start();
      } catch (err) {
        this.workers.delete(sessionId);
        this.emit("workerStateChanged", {
          sessionId,
          status: null,
          reason: "start_failed",
        });
        throw err;
      }

      return { alreadyReady: false, worker, client } as const;
    }).then(async (slot) => {
      if (slot.alreadyReady) return;
      const { worker, client } = slot;
      const shouldHandshake = this.options.initialStateHandshake ?? !this.options.clientFactory;
      if (shouldHandshake && client.isAlive()) {
        try {
          const stateRes = await client.sendCommand("get_state", undefined, 5_000);
          if (this.workers.get(sessionId) === worker && !worker.stopping &&
              stateRes.success && stateRes.data && typeof stateRes.data === "object") {
            this.applyStateData(worker, stateRes.data as Record<string, unknown>);
          }
        } catch {
          // 若进程已退出则外层判定
        }
      }

      if (!client.isAlive() && this.workers.get(sessionId) !== worker) {
        throw new WorkerPoolError("INTERNAL_ERROR", 500, "pi worker exited during startup");
      }

      if (this.workers.get(sessionId) === worker && !worker.stopping) {
        const nextStatus = this.computeStatus(worker);
        if (nextStatus !== worker.status) {
          worker.status = nextStatus;
          this.emit("workerStateChanged", { sessionId, status: nextStatus });
        }
        this.emit("metricsChanged", this.getSystemMetrics());
      }
    });

    this.startingPromises.set(sessionId, startPromise);
    try {
      await startPromise;
    } finally {
      if (this.startingPromises.get(sessionId) === startPromise) {
        this.startingPromises.delete(sessionId);
      }
    }
  }

  subscribe(sessionId: string, lastSeq?: number): SubscribeResult | null {
    const worker = this.workers.get(sessionId);
    if (!worker) return null;

    if (lastSeq !== undefined && Number.isInteger(lastSeq) && lastSeq >= 0) {
      const earliestSeq = worker.events.length > 0 ? worker.events[0].seq : worker.seq + 1;
      const currentSeq = worker.seq;
      if (lastSeq >= earliestSeq - 1 && lastSeq <= currentSeq) {
        return {
          mode: "replay",
          events: worker.events.filter((item) => item.seq > lastSeq),
        };
      }
    }

    return {
      mode: "snapshot",
      snapshot: this.buildSnapshot(worker),
    };
  }

  getLastTurnAborted(sessionId: string) {
    return this.workers.get(sessionId)?.lastTurnAborted ?? false;
  }

  getSnapshot(sessionId: string): ThreadSnapshot | null {
    const worker = this.workers.get(sessionId);
    return worker ? this.buildSnapshot(worker) : null;
  }

  hasWorker(sessionId: string): boolean {
    return this.workers.has(sessionId);
  }

  getWorkerStatus(sessionId: string): WorkerStatus | null {
    return this.workers.get(sessionId)?.status ?? null;
  }

  async sendCommand(
    sessionId: string,
    command: string,
    payload?: Record<string, unknown>,
    timeoutMs?: number,
  ): Promise<RpcResponse> {
    const worker = this.workers.get(sessionId);
    if (!worker || worker.stopping || !worker.client.isAlive()) {
      throw new WorkerPoolError("NOT_FOUND", 404, `Worker not active for session: ${sessionId}`);
    }

    worker.lastActiveAt = Date.now();
    const res = await worker.client.sendCommand(command, payload, timeoutMs);

    if (res.success) {
      this.applyCommandSideEffects(worker, command, payload, res.data);
    }

    return res;
  }

  async sendExtensionUiResponse(
    sessionId: string,
    payload: { id: string; value?: string; confirmed?: boolean; cancelled?: boolean },
  ): Promise<void> {
    const worker = this.workers.get(sessionId);
    if (!worker || worker.stopping || !worker.client.isAlive()) {
      throw new WorkerPoolError("NOT_FOUND", 404, `Worker not active for session: ${sessionId}`);
    }

    worker.lastActiveAt = Date.now();
    const record: Record<string, unknown> = {
      type: "extension_ui_response",
      id: payload.id,
    };
    if (payload.value !== undefined) record.value = payload.value;
    if (payload.confirmed !== undefined) record.confirmed = payload.confirmed;
    if (payload.cancelled !== undefined) record.cancelled = payload.cancelled;

    await worker.client.sendRaw(record);
    if (this.workers.get(sessionId) !== worker || !worker.pendingUiRequests.some((item) => item.id === payload.id)) {
      return;
    }
    worker.pendingUiRequests = worker.pendingUiRequests.filter((item) => item.id !== payload.id);
    this.updateWorkerStatus(worker);
    this.handleRpcEvent(worker, { type: "extension_ui_resolved", id: payload.id });
  }

  async stopInteractive(sessionId: string): Promise<{ steering: string[]; followUp: string[] }> {
    const worker = this.workers.get(sessionId);
    if (!worker || worker.stopping || !worker.client.isAlive()) {
      throw new WorkerPoolError("NOT_FOUND", 404, `Worker not active for session: ${sessionId}`);
    }

    worker.lastTurnAborted = true;
    let steering: string[] = [];
    let followUp: string[] = [];

    try {
      const clearRes = await this.sendCommand(sessionId, "clear_queue");
      if (clearRes.success && clearRes.data && typeof clearRes.data === "object") {
        const data = clearRes.data as { steering?: unknown; followUp?: unknown };
        if (Array.isArray(data.steering)) {
          steering = data.steering.map((item) => String(item));
        }
        if (Array.isArray(data.followUp)) {
          followUp = data.followUp.map((item) => String(item));
        }
      }
    } finally {
      if (this.workers.get(sessionId) === worker && !worker.stopping && worker.client.isAlive()) {
        await this.sendCommand(sessionId, "abort");
      }
    }

    return { steering, followUp };
  }

  async syncAutoCompaction(enabled: boolean): Promise<void> {
    await Promise.allSettled([...this.workers.values()].map(async (worker) => {
      if (!worker.stopping && worker.client.isAlive())
        await worker.client.sendCommand("set_auto_compaction", { enabled });
    }));
  }

  async recycleIdleWorkers(): Promise<number> {
    const idle: WorkerRecord[] = [];
    for (const worker of this.workers.values()) {
      if (worker.stopping) continue;
      if (worker.status === "idle" && !worker.isStreaming && !worker.isCompacting && !worker.pendingUiRequests.length) {
        idle.push(worker);
      } else {
        worker.recycleOnIdle = true;
      }
    }
    const stopped = await Promise.all(idle.map((worker) => this.stopWorker(worker.sessionId, "compaction_config")));
    return stopped.filter(Boolean).length;
  }

  async stopWorker(sessionId: string, reason = "manual"): Promise<boolean> {
    const worker = this.workers.get(sessionId);
    if (!worker) return false;

    worker.stopping = true;
    this.workers.delete(sessionId);

    try {
      await worker.client.gracefulClose();
    } finally {
      this.emit("workerStateChanged", { sessionId, status: null, reason });
      this.emit("metricsChanged", this.getSystemMetrics());
    }
    return true;
  }

  setMemoryTier(tier: MemoryTier, custom?: { maxWorkers?: number; idleTtlSec?: number }): SystemMetrics {
    const host = collectHostMemory();
    this.policy = resolveTierPolicy(host.totalBytes, { memoryTier: tier, ...(tier === "custom" ? custom : {}) });
    const metrics = this.getSystemMetrics();
    this.emit("metricsChanged", metrics);
    return metrics;
  }

  getSystemMetrics(): SystemMetrics {
    const host = collectHostMemory();
    const mem = process.memoryUsage();
    const now = Date.now();

    const workers: WorkerSummary[] = [];
    for (const worker of this.workers.values()) {
      workers.push({
        sessionId: worker.sessionId,
        cwd: worker.cwd,
        title: worker.title,
        status: worker.status,
        lastActiveAt: new Date(worker.lastActiveAt).toISOString(),
        idleSec: Math.max(0, Math.floor((now - worker.lastActiveAt) / 1000)),
        rssBytes: readProcessRssBytes(worker.client.getPid()),
        pendingUiCount: worker.pendingUiRequests.length,
      });
    }

    return {
      memoryTier: this.policy.memoryTier,
      hostTotalBytes: host.totalBytes,
      hostAvailableBytes: host.availableBytes,
      serverRssBytes: mem.rss,
      serverHeapUsedBytes: mem.heapUsed,
      maxWorkers: this.policy.maxWorkers,
      idleTtlSec: this.policy.idleTtlSec,
      activeWorkerCount: this.workers.size,
      workers,
      updatedAt: new Date(now).toISOString(),
    };
  }

  async disposeAll(): Promise<void> {
    this.disposed = true;
    if (this.reaperTimer) {
      clearInterval(this.reaperTimer);
      this.reaperTimer = null;
    }

    const inFlight = [...this.startingPromises.values()];
    if (inFlight.length > 0) {
      await Promise.allSettled(inFlight);
    }

    const sessionIds = [...this.workers.keys()];
    await Promise.allSettled(sessionIds.map((id) => this.stopWorker(id, "shutdown")));
  }

  private enqueueSpawn<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.spawnMutex.then(fn);
    this.spawnMutex = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private async evictIfAtCapacity(): Promise<void> {
    while (this.workers.size >= this.policy.maxWorkers) {
      let lruIdle: WorkerRecord | null = null;
      for (const worker of this.workers.values()) {
        if (
          worker.status === "idle" &&
          worker.pendingUiRequests.length === 0 &&
          !worker.isStreaming &&
          !worker.isCompacting &&
          !worker.stopping
        ) {
          if (!lruIdle || worker.lastActiveAt < lruIdle.lastActiveAt) {
            lruIdle = worker;
          }
        }
      }

      if (!lruIdle) {
        throw new WorkerPoolError(
          "WORKER_LIMIT_REACHED",
          429,
          `已达到最大并发 Worker 上限 (${this.policy.maxWorkers})，且当前无空闲会话可回收`,
        );
      }

      await this.stopWorker(lruIdle.sessionId, "evicted_lru");
    }
  }

  private createClient(
    sessionId: string,
    cwd: string,
    filePath: string,
    extraArgs?: string[],
    extraEnv?: Record<string, string>,
  ): PiRpcClientLike {
    if (this.options.clientFactory) {
      return this.options.clientFactory({ sessionId, cwd, filePath });
    }
    return new PiRpcClient({
      cwd,
      sessionFile: filePath,
      extraArgs,
      extraEnv,
      piBin: this.options.piBin,
    });
  }

  private attachClientListeners(worker: WorkerRecord): void {
    const { sessionId, client } = worker;

    client.on("event", (event: Record<string, unknown>) => {
      if (this.workers.get(sessionId) !== worker || worker.stopping) return;
      this.handleRpcEvent(worker, event);
    });

    client.on("error", () => {
      if (this.workers.get(sessionId) !== worker || worker.stopping) return;
      if (!client.isAlive()) {
        worker.status = "error";
        this.emit("workerStateChanged", { sessionId, status: "error" as WorkerStatus });
      }
    });

    client.on("exit", (info: { code: number | null; signal: NodeJS.Signals | null }) => {
      if (this.workers.get(sessionId) !== worker || worker.stopping) return;
      this.workers.delete(sessionId);
      const reason = info.signal ? `signal:${info.signal}` : `exit:${info.code ?? "null"}`;
      this.emit("workerStateChanged", { sessionId, status: null, reason });
      this.emit("metricsChanged", this.getSystemMetrics());
    });
  }

  private handleRpcEvent(worker: WorkerRecord, event: Record<string, unknown>): void {
    worker.lastActiveAt = Date.now();
    worker.seq += 1;

    const seq = worker.seq;
    const byteLength = Buffer.byteLength(JSON.stringify(event), "utf8");
    const entry: BufferedRpcEvent = { seq, event, byteLength };
    worker.events.push(entry);
    worker.totalEventBytes += byteLength;

    while (
      worker.events.length > this.policy.maxEvents ||
      (worker.events.length > 0 && worker.totalEventBytes > this.policy.maxEventBytes)
    ) {
      const removed = worker.events.shift();
      if (removed) {
        worker.totalEventBytes -= removed.byteLength;
      }
    }

    const normalizedEvent = this.applyEventToSnapshot(worker, event) ?? event;
    const finalByteLength =
      normalizedEvent === event ? byteLength : Buffer.byteLength(JSON.stringify(normalizedEvent), "utf8");
    if (normalizedEvent !== event) {
      entry.event = normalizedEvent;
      worker.totalEventBytes += finalByteLength - byteLength;
      entry.byteLength = finalByteLength;
    }
    this.emit("rpcEvent", { sessionId: worker.sessionId, runId: worker.runId, seq, event: normalizedEvent });
  }

  private applyEventToSnapshot(
    worker: WorkerRecord,
    event: Record<string, unknown>,
  ): Record<string, unknown> | void {
    const type = typeof event.type === "string" ? event.type : "";

    switch (type) {
      case "agent_start": {
        worker.lastTurnAborted = false;
        worker.isStreaming = true;
        this.setLiveActivity(worker, "waiting", {
          turnCount: 0,
          toolName: null,
          toolTarget: null,
          toolArgBytes: 0,
          thinkingChars: 0,
        });
        this.updateWorkerStatus(worker);
        break;
      }
      case "turn_start": {
        const nextTurn = (worker.liveActivity?.turnCount ?? 0) + 1;
        const keepSubmitting =
          worker.liveActivity?.stage === "submitting_tools" ||
          worker.liveActivity?.stage === "retrying" ||
          worker.liveActivity?.stage === "compacting";
        if (keepSubmitting && worker.liveActivity) {
          worker.liveActivity.turnCount = nextTurn;
        } else {
          this.setLiveActivity(worker, nextTurn > 1 ? "submitting_tools" : "waiting", {
            turnCount: nextTurn,
            toolName: null,
            toolTarget: null,
            toolArgBytes: 0,
          });
        }
        break;
      }
      case "agent_end": {
        if (event.willRetry === true) {
          worker.isStreaming = true;
          this.setLiveActivity(worker, "waiting");
          this.updateWorkerStatus(worker);
        }
        // 严格以 agent_settled 为准，agent_end 后仍可能有自动重试、压缩恢复或队列消息
        break;
      }
      case "agent_settled": {
        worker.isStreaming = false;
        worker.retryState = null;
        worker.compactionReason = null;
        worker.partialAssistant = null;
        worker.activeTools = {};
        worker.liveActivity = null;
        this.updateWorkerStatus(worker);
        break;
      }
      case "auto_retry_start": {
        worker.isStreaming = true;
        worker.retryState = {
          kind: "model",
          attempt: typeof event.attempt === "number" && Number.isFinite(event.attempt) ? event.attempt : 1,
          maxAttempts:
            typeof event.maxAttempts === "number" && Number.isFinite(event.maxAttempts)
              ? event.maxAttempts
              : 3,
          delayMs: typeof event.delayMs === "number" && Number.isFinite(event.delayMs) ? event.delayMs : 0,
          errorMessage: typeof event.errorMessage === "string" ? event.errorMessage : "",
          startedAt: new Date().toISOString(),
        };
        this.setLiveActivity(worker, "retrying", { toolName: null, toolTarget: null, toolArgBytes: 0 });
        this.updateWorkerStatus(worker);
        break;
      }
      case "auto_retry_end": {
        worker.retryState = null;
        if (worker.liveActivity?.stage === "retrying") {
          this.setLiveActivity(worker, "waiting");
        }
        break;
      }
      case "summarization_retry_scheduled": {
        worker.retryState = {
          kind: "summarization",
          attempt: typeof event.attempt === "number" && Number.isFinite(event.attempt) ? event.attempt : 1,
          maxAttempts:
            typeof event.maxAttempts === "number" && Number.isFinite(event.maxAttempts)
              ? event.maxAttempts
              : 3,
          delayMs: typeof event.delayMs === "number" && Number.isFinite(event.delayMs) ? event.delayMs : 0,
          errorMessage: typeof event.errorMessage === "string" ? event.errorMessage : "",
          startedAt: new Date().toISOString(),
        };
        this.setLiveActivity(worker, "retrying");
        break;
      }
      case "summarization_retry_finished": {
        worker.retryState = null;
        break;
      }
      case "message_start": {
        const msg = event.message;
        if (msg && typeof msg === "object" && (msg as Record<string, unknown>).role === "assistant") {
          const rec = msg as Record<string, unknown>;
          worker.isStreaming = true;
          worker.partialAssistant = {
            role: "assistant",
            blocks: {},
            thinking: "",
            text: "",
            message: rec,
          };
          this.setLiveActivity(worker, "model_connected", {
            activeModel: typeof rec.model === "string" ? rec.model : null,
            activeProvider: typeof rec.provider === "string" ? rec.provider : null,
            toolName: null,
            toolTarget: null,
            toolArgBytes: 0,
            thinkingChars: 0,
          });
          this.updateWorkerStatus(worker);
        }
        break;
      }
      case "message_update": {
        worker.isStreaming = true;
        this.applyMessageUpdate(worker, event);
        if (event.usage) {
          updateContextUsageFromUsage(worker, event.usage);
        }
        this.updateWorkerStatus(worker);
        break;
      }
      case "message_end": {
        const msg = event.message;
        if (msg && typeof msg === "object" && (msg as Record<string, unknown>).role === "assistant") {
          const rec = msg as Record<string, unknown>;
          worker.partialAssistant = rec;
          if (rec.stopReason === "aborted") worker.lastTurnAborted = true;
          if (rec.usage && rec.stopReason !== "error" && rec.stopReason !== "aborted") {
            updateContextUsageFromUsage(worker, rec.usage);
          }
        }
        break;
      }
      case "tool_execution_start": {
        const toolCallId = typeof event.toolCallId === "string" ? event.toolCallId : "";
        if (toolCallId) {
          worker.activeTools[toolCallId] = {
            toolCallId,
            toolName: typeof event.toolName === "string" ? event.toolName : "tool",
            args:
              event.args && typeof event.args === "object" && !Array.isArray(event.args) ? event.args : {},
            status: "running",
            output: null,
            isError: false,
            durationMs: null,
            startedAt: new Date().toISOString(),
            finishedAt: null,
          };
        }
        worker.isStreaming = true;
        this.setLiveActivity(worker, "tools", {
          toolName: typeof event.toolName === "string" ? event.toolName : null,
          toolTarget: extractToolTargetFromArgs(event.args),
          toolArgBytes: 0,
        });
        this.updateWorkerStatus(worker);
        break;
      }
      case "tool_execution_update": {
        const toolCallId = typeof event.toolCallId === "string" ? event.toolCallId : "";
        if (toolCallId && worker.activeTools[toolCallId]) {
          const existing = worker.activeTools[toolCallId] as Record<string, unknown>;
          worker.activeTools[toolCallId] = {
            ...existing,
            partialResult: event.partialResult ?? event.partial ?? existing.partialResult,
            output: typeof event.partial === "string" ? event.partial : existing.output,
          };
        }
        break;
      }
      case "tool_execution_end": {
        const planSnapshot = extractPlanSnapshotFromToolResult(event.result);
        const swarmSnapshot = extractSwarmSnapshotFromToolResult(event.result);
        if (swarmSnapshot && (!worker.latestSwarm || worker.latestSwarm.sessionId !== swarmSnapshot.sessionId ||
          swarmSnapshot.revision > worker.latestSwarm.revision)) worker.latestSwarm = swarmSnapshot;
        worker.latestPlan = latestSnapshot(worker.latestPlan, planSnapshot);
        const toolCallId = typeof event.toolCallId === "string" ? event.toolCallId : "";
        if (toolCallId) {
          const existing = (worker.activeTools[toolCallId] as Record<string, unknown> | undefined) ?? {
            toolCallId,
            toolName: typeof event.toolName === "string" ? event.toolName : "tool",
            args: {},
            startedAt: new Date().toISOString(),
          };
          const isError = Boolean(event.isError);
          worker.activeTools[toolCallId] = {
            ...existing,
            ...(swarmSnapshot ? { swarmSnapshot } : {}),
            ...(planSnapshot ? { planSnapshot } : {}),
            status: isError ? "error" : "done",
            isError,
            durationMs: typeof event.durationMs === "number" ? event.durationMs : null,
            result: event.result ?? existing.result,
            finishedAt: new Date().toISOString(),
          };
        }
        const hasRunningTool = Object.values(worker.activeTools).some(
          (item) => item && typeof item === "object" && (item as Record<string, unknown>).status === "running",
        );
        if (!hasRunningTool && !worker.isCompacting && !worker.retryState && worker.isStreaming) {
          this.setLiveActivity(worker, "submitting_tools", {
            toolName: null,
            toolTarget: null,
            toolArgBytes: 0,
          });
        }
        break;
      }
      case "queue_update": {
        worker.queue = {
          steering: Array.isArray(event.steering) ? event.steering.map((s) => String(s)) : [],
          followUp: Array.isArray(event.followUp) ? event.followUp.map((s) => String(s)) : [],
        };
        break;
      }
      case "compaction_start": {
        worker.isCompacting = true;
        worker.compactionReason =
          event.reason === "manual" || event.reason === "threshold" || event.reason === "overflow"
            ? event.reason
            : null;
        this.setLiveActivity(worker, "compacting", { toolName: null, toolTarget: null, toolArgBytes: 0 });
        this.updateWorkerStatus(worker);
        break;
      }
      case "compaction_end": {
        worker.isCompacting = false;
        worker.compactionReason = null;
        if (event.willRetry === true) {
          worker.isStreaming = true;
          this.setLiveActivity(worker, "waiting");
        } else if (!worker.isStreaming) {
          worker.liveActivity = null;
        }
        const result = event.result;
        if (result && typeof result === "object") {
          const { estimatedTokensAfter, summary } = result as Record<string, unknown>;
          const reported = typeof estimatedTokensAfter === "number" && Number.isFinite(estimatedTokensAfter) && estimatedTokensAfter > 0;
          const totalTokens = reported ? estimatedTokensAfter : estimateTokensFromSummary(summary);
          if (totalTokens > 0) {
            updateContextUsageFromUsage(worker, { totalTokens });
            if (worker.contextUsage) worker.contextUsage.estimated = !reported;
          }
        }
        this.updateWorkerStatus(worker);
        break;
      }
      case "thinking_level_changed": {
        if (typeof event.level === "string") {
          worker.thinkingLevel = event.level;
        }
        break;
      }
      case "entry_appended": {
        const state = orchestratorEntryState(event.entry);
        if (state !== undefined) worker.orchestratorState = state;
        break;
      }
      case "model_changed": {
        if (event.model !== undefined) {
          worker.model = event.model;
        } else if (event.modelId !== undefined) {
          worker.model = {
            provider: event.provider ?? null,
            id: event.modelId,
          };
        }
        if (!isOrchestratorModel(worker.model)) worker.orchestratorState = null;
        recomputeContextUsageForModel(worker);
        if (typeof event.thinkingLevel === "string") {
          worker.thinkingLevel = event.thinkingLevel;
        }
        break;
      }
      case "session_info_changed": {
        if (typeof event.name === "string" && event.name.length > 0) {
          worker.title = event.name;
        }
        break;
      }
      case "extension_ui_request": {
        return this.applyExtensionUiEvent(worker, event);
      }
      default:
        break;
    }
  }

  private applyMessageUpdate(worker: WorkerRecord, event: Record<string, unknown>): void {
    const partial: PartialAssistantState =
      worker.partialAssistant &&
      typeof worker.partialAssistant === "object" &&
      "blocks" in worker.partialAssistant
        ? (worker.partialAssistant as PartialAssistantState)
        : {
            role: "assistant",
            blocks: {},
            thinking: "",
            text: "",
          };
    worker.partialAssistant = partial;

    const ame = event.assistantMessageEvent;
    if (ame && typeof ame === "object" && !Array.isArray(ame)) {
      const sub = ame as Record<string, unknown>;
      const subType = typeof sub.type === "string" ? sub.type : "";
      const idx = typeof sub.contentIndex === "number" ? sub.contentIndex : 0;

      switch (subType) {
        case "text_start": {
          partial.blocks[idx] = { type: "text", text: "" };
          this.setLiveActivity(worker, "answering", { toolName: null, toolTarget: null, toolArgBytes: 0 });
          break;
        }
        case "text_delta": {
          const delta = typeof sub.delta === "string" ? sub.delta : "";
          const blk = partial.blocks[idx] ?? { type: "text", text: "" };
          blk.text = `${typeof blk.text === "string" ? blk.text : ""}${delta}`;
          partial.blocks[idx] = blk;
          partial.text += delta;
          this.setLiveActivity(worker, "answering", { toolName: null, toolTarget: null, toolArgBytes: 0 });
          break;
        }
        case "text_end": {
          if (typeof sub.content !== "string" || !sub.content.length) break;
          const content = sub.content;
          partial.blocks[idx] = { type: "text", text: content };
          partial.text = this.joinBlocksText(partial.blocks, "text", "text");
          break;
        }
        case "thinking_start": {
          partial.blocks[idx] = { type: "thinking", thinking: "" };
          this.setLiveActivity(worker, "thinking", {
            toolName: null,
            toolTarget: null,
            toolArgBytes: 0,
            thinkingChars: partial.thinking.length,
          });
          break;
        }
        case "thinking_delta": {
          const delta = typeof sub.delta === "string" ? sub.delta : "";
          const blk = partial.blocks[idx] ?? { type: "thinking", thinking: "" };
          blk.thinking = `${typeof blk.thinking === "string" ? blk.thinking : ""}${delta}`;
          partial.blocks[idx] = blk;
          partial.thinking += delta;
          this.setLiveActivity(worker, "thinking", {
            toolName: null,
            toolTarget: null,
            toolArgBytes: 0,
            thinkingChars: partial.thinking.length,
          });
          break;
        }
        case "thinking_end": {
          if (typeof sub.content !== "string" || !sub.content.length) break;
          const content = sub.content;
          partial.blocks[idx] = { type: "thinking", thinking: content };
          partial.thinking = this.joinBlocksText(partial.blocks, "thinking", "thinking");
          if (worker.liveActivity?.stage === "thinking") {
            worker.liveActivity.thinkingChars = partial.thinking.length;
          }
          break;
        }
        case "toolcall_start": {
          const preview = extractToolCallPreview(sub, idx);
          partial.blocks[idx] = {
            type: "toolCall",
            id: preview.id ?? sub.id,
            name: preview.toolName ?? sub.toolName,
            partialArgs: "",
          };
          this.setLiveActivity(worker, "tool_preparing", {
            toolName: preview.toolName,
            toolTarget: preview.toolTarget,
            toolArgBytes: 0,
          });
          break;
        }
        case "toolcall_delta": {
          const delta = typeof sub.delta === "string" ? sub.delta : "";
          const preview = extractToolCallPreview(sub, idx);
          const blk = partial.blocks[idx] ?? { type: "toolCall", partialArgs: "" };
          if (!blk.name && preview.toolName) blk.name = preview.toolName;
          blk.partialArgs = `${typeof blk.partialArgs === "string" ? blk.partialArgs : ""}${delta}`;
          partial.blocks[idx] = blk;
          const nextBytes =
            (worker.liveActivity?.stage === "tool_preparing" ? worker.liveActivity.toolArgBytes ?? 0 : 0) +
            Buffer.byteLength(delta, "utf8");
          this.setLiveActivity(worker, "tool_preparing", {
            toolName:
              preview.toolName ??
              (typeof blk.name === "string" ? blk.name : null) ??
              worker.liveActivity?.toolName ??
              null,
            toolTarget: preview.toolTarget ?? worker.liveActivity?.toolTarget ?? null,
            toolArgBytes: nextBytes,
          });
          break;
        }
        case "toolcall_end": {
          const preview = extractToolCallPreview(sub, idx);
          partial.blocks[idx] =
            sub.toolCall && typeof sub.toolCall === "object"
              ? (sub.toolCall as Record<string, unknown>)
              : { type: "toolCall" };
          const hasRunningTool = Object.values(worker.activeTools).some(
            (item) => item && typeof item === "object" && (item as Record<string, unknown>).status === "running",
          );
          if (!hasRunningTool) {
            this.setLiveActivity(worker, "tool_preparing", {
              toolName: preview.toolName ?? worker.liveActivity?.toolName ?? null,
              toolTarget: preview.toolTarget ?? worker.liveActivity?.toolTarget ?? null,
              toolArgBytes: worker.liveActivity?.toolArgBytes ?? 0,
            });
          }
          break;
        }
        default:
          break;
      }
      return;
    }

    const field = typeof event.field === "string" ? event.field : "";
    const delta = typeof event.delta === "string" ? event.delta : "";
    if (field === "text_delta" && delta) {
      partial.text += delta;
    } else if (field === "thinking_delta" && delta) {
      partial.thinking += delta;
    }
  }

  private joinBlocksText(
    blocks: Record<number, Record<string, unknown>>,
    blockType: string,
    key: string,
  ): string {
    return Object.keys(blocks)
      .map(Number)
      .sort((a, b) => a - b)
      .map((idx) => blocks[idx])
      .filter((blk) => blk && blk.type === blockType && typeof blk[key] === "string")
      .map((blk) => blk[key] as string)
      .join("");
  }

  private applyExtensionUiEvent(
    worker: WorkerRecord,
    event: Record<string, unknown>,
  ): Record<string, unknown> | void {
    const method = typeof event.method === "string" ? event.method : "";
    if (DIALOG_UI_METHODS.has(method as ExtensionUiMethod)) {
      const normalized = normalizePendingUiRequest(event);
      if (normalized.id && !worker.pendingUiRequests.some((req) => req.id === normalized.id)) {
        worker.pendingUiRequests.push(normalized);
      }
      this.setLiveActivity(worker, "waiting_ui", {
        toolName: null,
        toolTarget: normalized.title || null,
      });
      this.updateWorkerStatus(worker);
      if (normalized.kind === "askQuestion") {
        return {
          ...event,
          title: normalized.title,
          placeholder: null,
          kind: normalized.kind,
          askQuestion: normalized.askQuestion,
          receivedAt: normalized.receivedAt,
        };
      }
      return {
        ...event,
        kind: normalized.kind,
        timeoutMs: normalized.timeoutMs,
        receivedAt: normalized.receivedAt,
      };
    }

    if (method === "setStatus") {
      const key = typeof event.statusKey === "string" ? event.statusKey : "";
      if (!key) return;
      if (typeof event.statusText === "string" && event.statusText.length > 0) {
        worker.statusMap[key] = event.statusText;
      } else {
        delete worker.statusMap[key];
      }
      return;
    }

    if (method === "setWidget") {
      const key = typeof event.widgetKey === "string" ? event.widgetKey : "";
      if (!key) return;
      if (Array.isArray(event.widgetLines)) {
        worker.widgets[key] = {
          lines: event.widgetLines.map((line) => String(line)),
          placement: event.widgetPlacement === "belowEditor" ? "belowEditor" : "aboveEditor",
        };
      } else {
        delete worker.widgets[key];
      }
      return;
    }

    if (method === "setTitle" && typeof event.title === "string") {
      worker.title = event.title;
    }
  }

  private applyCommandSideEffects(
    worker: WorkerRecord,
    command: string,
    payload: Record<string, unknown> | undefined,
    data: unknown,
  ): void {
    if (command === "prompt" && data && typeof data === "object") {
      const disposition = (data as Record<string, unknown>).disposition;
      if (disposition === "started") {
        worker.isStreaming = true;
        this.updateWorkerStatus(worker);
      }
      return;
    }

    if (command === "set_model" && data !== undefined) {
      worker.model = data;
      if (!isOrchestratorModel(data)) worker.orchestratorState = null;
      recomputeContextUsageForModel(worker);
      return;
    }

    if (command === "set_thinking_level" && payload && typeof payload.level === "string") {
      worker.thinkingLevel = payload.level;
      return;
    }

    if (command === "get_state" && data && typeof data === "object") {
      this.applyStateData(worker, data as Record<string, unknown>);
      this.updateWorkerStatus(worker);
      return;
    }

    if (command === "get_available_thinking_levels" && data && typeof data === "object") {
      const levels = (data as Record<string, unknown>).levels;
      if (Array.isArray(levels)) {
        worker.availableThinkingLevels = levels.map((l) => String(l));
      }
      return;
    }

    if (command === "clear_queue") {
      worker.queue = { steering: [], followUp: [] };
      return;
    }

    if (command === "abort") {
      worker.isStreaming = false;
      this.updateWorkerStatus(worker);
    }
  }

  private applyStateData(worker: WorkerRecord, data: Record<string, unknown>): void {
    if (data.model !== undefined) {
      worker.model = data.model;
      if (!isOrchestratorModel(data.model)) worker.orchestratorState = null;
    }
    const usage = data.contextUsage as Partial<ContextUsage> | undefined;
    if (typeof usage?.tokens === "number" && Number.isFinite(usage.tokens) && usage.tokens > 0) {
      updateContextUsageFromUsage(worker, { totalTokens: usage.tokens });
      if (worker.contextUsage) worker.contextUsage.estimated = usage.estimated === true;
    }
    recomputeContextUsageForModel(worker);
    if (typeof data.thinkingLevel === "string") worker.thinkingLevel = data.thinkingLevel;
    if (typeof data.isStreaming === "boolean") worker.isStreaming = data.isStreaming;
    if (typeof data.isCompacting === "boolean") worker.isCompacting = data.isCompacting;
    if (typeof data.sessionName === "string" && data.sessionName.length > 0) {
      worker.title = data.sessionName;
    }
  }

  private computeStatus(worker: WorkerRecord): WorkerStatus {
    if (worker.status === "error" && !worker.client.isAlive()) return "error";
    if (worker.pendingUiRequests.length > 0) return "waitingUi";
    if (worker.isCompacting) return "compacting";
    if (worker.isStreaming) return "running";
    return "idle";
  }

  private updateWorkerStatus(worker: WorkerRecord): void {
    const next = this.computeStatus(worker);
    if (next !== worker.status) {
      worker.status = next;
      this.emit("workerStateChanged", { sessionId: worker.sessionId, status: next });
    }
    if (
      next === "idle" &&
      worker.recycleOnIdle &&
      !worker.stopping &&
      !worker.isStreaming &&
      !worker.isCompacting &&
      !worker.pendingUiRequests.length
    ) {
      worker.recycleOnIdle = false;
      void this.stopWorker(worker.sessionId, "compaction_config");
    }
  }

  private setLiveActivity(
    worker: WorkerRecord,
    stage: LiveActivityStage,
    patch?: Partial<Omit<LiveActivitySnapshot, "stage" | "stageStartedAt">>,
  ): void {
    const prev = worker.liveActivity;
    const sameStage = prev?.stage === stage;
    worker.liveActivity = {
      ...(prev ?? {}),
      ...patch,
      stage,
      stageStartedAt: sameStage && prev?.stageStartedAt ? prev.stageStartedAt : new Date().toISOString(),
    };
  }

  private buildSnapshot(worker: WorkerRecord): ThreadSnapshot {
    const widgetsCopy: Record<string, WidgetPayload> = {};
    for (const [k, v] of Object.entries(worker.widgets)) {
      widgetsCopy[k] = { lines: [...v.lines], placement: v.placement };
    }

    return {
      sessionId: worker.sessionId,
      seq: worker.seq,
      runId: worker.runId,
      status: worker.status,
      isStreaming: worker.isStreaming,
      isCompacting: worker.isCompacting,
      compactionReason: worker.compactionReason,
      retryState: worker.retryState ? { ...worker.retryState } : null,
      liveActivity: worker.liveActivity ? { ...worker.liveActivity } : null,
      model: worker.model,
      orchestratorState: worker.orchestratorState,
      thinkingLevel: worker.thinkingLevel,
      availableThinkingLevels: [...worker.availableThinkingLevels],
      contextUsage: worker.contextUsage ? { ...worker.contextUsage } : null,
      partialAssistant: worker.partialAssistant ? structuredClone(worker.partialAssistant) : null,
      swarm: worker.latestSwarm ? structuredClone(worker.latestSwarm) : null,
      latestPlan: worker.latestPlan ? structuredClone(worker.latestPlan) : null,
      activeTools: { ...worker.activeTools },
      queue: {
        steering: [...worker.queue.steering],
        followUp: [...worker.queue.followUp],
      },
      pendingUiRequests: worker.pendingUiRequests.map((item) => structuredClone(item)) as unknown as Record<string, unknown>[],
      statusMap: { ...worker.statusMap },
      widgets: widgetsCopy,
    };
  }

  private reapIdleWorkers(): void {
    const now = Date.now();
    const ttlMs = this.policy.idleTtlSec * 1000;
    for (const worker of this.workers.values()) {
      if (
        worker.status === "idle" &&
        worker.pendingUiRequests.length === 0 &&
        !worker.isStreaming &&
        !worker.isCompacting &&
        !worker.stopping &&
        now - worker.lastActiveAt >= ttlMs
      ) {
        void this.stopWorker(worker.sessionId, "idle_timeout");
      }
    }
  }
}
