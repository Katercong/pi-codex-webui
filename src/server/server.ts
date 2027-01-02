import { Readable } from "node:stream";
import { ArtifactsService } from "./artifacts-service.js";
import { formatArtifactReworkPrompt, type ArtifactRegisterRequest, type ArtifactImportDirRequest,
  type ArtifactReviewRequest, type ArtifactReworkDispatchRequest, type ArtifactReworkDispatchResponse } from "../shared/artifacts.js";
import { JobsService, dispatchInternalJob } from "./jobs-service.js";
import { ComputeProbeService } from "./compute-probe-service.js";
import type { BackgroundJobDetail, BackgroundJobStartRequest, ComputeProbeConfigUpdateRequest } from "../shared/jobs.js";
import { HandoffService } from "./handoff-service.js";
import { readHandoffConfig, writeHandoffConfig } from "./handoff-config.js";
import { isOrchestratorModel } from "./orchestrator-core.js";
import { readOrchestratorConfig, writeOrchestratorConfig } from "./orchestrator-config.js";
import { SwarmService, dispatchSwarm, type SwarmRequest } from "./swarm-service.js";
import { readSwarmConfig, writeSwarmConfig } from "./swarm-config.js";
import { listSwarmAvailableExtensions } from "./swarm-extensions.js";
/**
 * HTTP REST 与 WebSocket 主服务入口。
 * 提供统一鉴权、静态资源托管、Worker 池事件广播、REST 路由与优雅停机。
 */

import { Resources, type ResourcesOptions } from "./resources.js";
import { FeedbackService } from "./feedback-service.js";
import { McpClientPool } from "./mcp-client.js";
import { PanelsService } from "./panels-service.js";
import { gzip } from "node:zlib";
import crypto from "node:crypto";
import { WebUiUpdateService, type WebUiUpdateOptions } from "./webui-update-service.js";
import { AnalyticsService } from "./analytics-service.js";
import type { RenameWorkspaceRequest, MkdirWorkspaceRequest, MkdirWorkspaceResponse, WebUiUpdateConfigUpdateRequest } from "../shared/protocol.js";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { Duplex } from "node:stream";
import { fileURLToPath } from "node:url";
import type {
  ApiError,
  ApiErrorCode,
  ClientWsMessage,
  CreateSessionRequest,
  CreateWorkspaceRequest,
  DiscoverModelsRequest,
  ExtensionAutoUpdateConfig,
  ExtensionUpdateApplyRequest,
  ExtensionUpdateCheckRequest,
  FeedbackCreateRequest,
  ForkSessionRequest,
  FsExistsRequest,
  GitDiscardRequest,
  HealthResponse,
  ProbeProviderRequest,
  ProviderUpsertRequest,
  RenameSessionRequest,
  RewindPreviewRequest,
  RewindPreviewResponse,
  RewindRequest,
  RewindResponse,
  RewindUndoRequest,
  RewindUndoResponse,
  ScheduledTask,
  SystemMetrics,
  WebSearchConfigUpdateRequest,
  WebSearchTestResponse,
  WorkerStatus,
} from "../shared/index.js";
import { ImagePreviewService, isRasterImage, snapPreviewWidth } from "./image-preview-service.js";
import { checkFsFilesExist, listFsTree, readFsFile, searchFs, writeRawFileResponse } from "./fs-service.js";
import { GitService } from "./git-service.js";
import { ModelsService } from "./models-service.js";
import { readCompactionConfig, writeCompactionConfig } from "./compaction-config.js";
import { readPermissionConfig, writePermissionConfig } from "./permission-guard.js";
import { getMimeType, PathGuard, ServerApiError, toApiError } from "./path-guard.js";
import { PiRuntimeService, type PiRuntimeOptions } from "./pi-runtime-service.js";
import { GeminiPurgeService } from "./gemini-purge-service.js";
import { PI_MIN_VERSION } from "../shared/system.js";
import { checkPiAvailability, evaluatePiCompatibility } from "./rpc-client.js";
import { UploadsService } from "./uploads-service.js";
import { SessionIndex } from "./session-index.js";
import { CheckpointService } from "./checkpoint-service.js";
import {
  appendSessionRewind,
  findUserEntryAfterLeaf,
  getSessionLeafEntryId,
  readSessionHistory,
  readSessionImage,
  readUserEntryForRewind,
} from "./session-reader.js";
import { readMemoryPolicyConfigSync, resolvePresetMemoryTier, writeMemoryPolicyConfig } from "./memory-policy-config.js";
import {
  isValidImageBudgetMb,
  readImageBudgetConfig,
  writeImageBudgetConfig,
} from "./image-budget-core.js";
import {
  maskWebSearchConfig,
  mergeWebSearchConfig,
  readWebSearchConfig,
  writeWebSearchConfig,
} from "./web-search-config.js";
import { resolveEffectiveSearchProvider, webSearch } from "./web-tools-core.js";
import { WorkerPool } from "./worker-pool.js";
import { WsHub, type WsConnection } from "./ws.js";

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_PORT = 5174;
export const INTERACTIVE_TOOL_ADDITIONS = "+grep,+find,+ls";
export const INTERACTIVE_EFFICIENCY_PROMPT =
  "Prefer grep, find, ls, and read over bash for code search, directory listing, and file inspection. " +
  "Batch independent read-only tool calls in parallel in the same turn instead of running one per turn. " +
  "When using bash, combine related read-only checks or dependent shell steps (&& or ;) to minimize round-trips. " +
  "Avoid re-reading unchanged files already present in the current conversation.";

export function buildInteractiveWorkerArgs(extensionPaths?: string | string[]): string[] {
  const args = ["--tools", INTERACTIVE_TOOL_ADDITIONS, "--append-system-prompt", INTERACTIVE_EFFICIENCY_PROMPT];
  const paths = Array.isArray(extensionPaths)
    ? extensionPaths
    : extensionPaths
      ? [extensionPaths]
      : [];
  for (const extPath of paths) {
    if (extPath) args.push("-e", extPath);
  }
  return args;
}

const DEFAULT_VERSION = "0.23.1";
const MAX_JSON_BODY_BYTES = 16 * 1024 * 1024;
const METRICS_INTERVAL_MS = 5_000;
const AUTH_COOKIE_NAME = "pi_codex_token";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "::ffff:127.0.0.1"]);

const KNOWN_ERROR_CODES = new Set<ApiErrorCode>([
  "UNAUTHORIZED",
  "BAD_REQUEST",
  "NOT_FOUND",
  "FORBIDDEN_PATH",
  "WORKER_LIMIT_REACHED",
  "PI_NOT_AVAILABLE",
  "GIT_NOT_REPO",
  "CONFLICT",
  "INTERNAL_ERROR",
]);

const DEFAULT_STATUS_BY_CODE: Record<ApiErrorCode, number> = {
  UNAUTHORIZED: 401,
  BAD_REQUEST: 400,
  NOT_FOUND: 404,
  FORBIDDEN_PATH: 403,
  WORKER_LIMIT_REACHED: 429,
  PI_NOT_AVAILABLE: 503,
  GIT_NOT_REPO: 400,
  CONFLICT: 409,
  INTERNAL_ERROR: 500,
};

export interface WebUiServerOptions {
  host?: string;
  port?: number;
  token?: string;
  maxWorkers?: number;
  idleTimeoutSec?: number;
  agentDir?: string;
  staticDir?: string;
  piBin?: string;
  workerPool?: WorkerPool;
  computeProbeOptions?: import("./compute-probe-discovery.js").DiscoveryOptions;
  version?: string;
  piRuntimeOptions?: Omit<PiRuntimeOptions, "agentDir">;
  webUiUpdateOptions?: Omit<WebUiUpdateOptions, "agentDir" | "currentVersion">;
  enableAutoUpdateTimer?: boolean;
  resourcesOptions?: ResourcesOptions;
}

export interface StartedWebUiServer {
  host: string;
  port: number;
  url: string;
  token: string | null;
  authRequired: boolean;
  close(): Promise<void>;
}

/**
 * 判断监听地址是否为本机回环地址。
 */
export function isLoopbackHost(host: string): boolean {
  const normalized = host
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, "");
  return LOOPBACK_HOSTS.has(normalized);
}

function formatServerUrl(host: string, port: number): string {
  const cleanHost = host.trim().replace(/^\[|\]$/g, "");
  if (cleanHost.includes(":")) {
    return `http://[${cleanHost}]:${port}`;
  }
  return `http://${cleanHost}:${port}`;
}

function timingSafeMatch(expected: string, candidate: string | null | undefined): boolean {
  if (!candidate) return false;
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(candidate, "utf8");
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function parseCookieHeader(cookieHeader: string | undefined): Record<string, string> {
  const cookies: Record<string, string> = {};
  if (!cookieHeader) return cookies;
  for (const part of cookieHeader.split(";")) {
    const eqIndex = part.indexOf("=");
    if (eqIndex <= 0) continue;
    const key = part.slice(0, eqIndex).trim();
    const rawVal = part.slice(eqIndex + 1).trim();
    if (!key) continue;
    try {
      cookies[key] = decodeURIComponent(rawVal);
    } catch {
      cookies[key] = rawVal;
    }
  }
  return cookies;
}

function extractRequestToken(req: http.IncomingMessage, url: URL): string | null {
  const authHeader = req.headers.authorization;
  if (typeof authHeader === "string") {
    const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
    if (match?.[1]) {
      return match[1].trim();
    }
  }

  const queryToken = url.searchParams.get("token");
  if (queryToken) {
    return queryToken;
  }

  const cookies = parseCookieHeader(req.headers.cookie);
  if (cookies[AUTH_COOKIE_NAME]) {
    return cookies[AUTH_COOKIE_NAME];
  }

  return null;
}

function normalizeServerError(err: unknown): { statusCode: number; body: ApiError } {
  if (err instanceof ServerApiError) {
    return toApiError(err);
  }
  if (err instanceof Error) {
    const maybeCode = (err as { code?: unknown }).code;
    if (typeof maybeCode === "string" && KNOWN_ERROR_CODES.has(maybeCode as ApiErrorCode)) {
      const code = maybeCode as ApiErrorCode;
      const maybeStatus = (err as { statusCode?: unknown }).statusCode;
      const statusCode =
        typeof maybeStatus === "number" && Number.isInteger(maybeStatus)
          ? maybeStatus
          : DEFAULT_STATUS_BY_CODE[code];
      return {
        statusCode,
        body: {
          code,
          message: err.message || "请求处理失败",
        },
      };
    }
  }
  return toApiError(err);
}

function sendJson(res: http.ServerResponse, statusCode: number, data: unknown): void {
  const payload = JSON.stringify(data);
  res.statusCode = statusCode;
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("Content-Length", Buffer.byteLength(payload, "utf8"));
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.end(payload);
}

function sendHistory(req: http.IncomingMessage, res: http.ServerResponse, data: unknown): void {
  res.setHeader("Vary", "Accept-Encoding");
  if (!req.headers["accept-encoding"]?.split(",").some((v) => v.trim() === "gzip")) {
    return sendJson(res, 200, data);
  }
  const payload = JSON.stringify(data);
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (payload.length < 4096) {
    res.end(payload);
    return;
  }
  gzip(payload, { level: 1 }, (error, compressed) => {
    if (res.destroyed) return;
    if (!error) res.setHeader("Content-Encoding", "gzip");
    res.end(error ? payload : compressed);
  });
}

function sendNoContent(res: http.ServerResponse): void {
  res.statusCode = 204;
  res.end();
}

function decodeSegment(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new ServerApiError("BAD_REQUEST", "路径参数编码无效", 400);
  }
}

function parseOptionalInt(value: string | null): number | undefined {
  if (value === null || value.trim() === "") return undefined;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || !Number.isInteger(parsed)) {
    throw new ServerApiError("BAD_REQUEST", "分页参数必须为整数", 400);
  }
  return parsed;
}

async function readJsonBody<T extends Record<string, unknown>>(req: http.IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;

  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    totalBytes += buf.length;
    if (totalBytes > MAX_JSON_BODY_BYTES) {
      throw new ServerApiError("BAD_REQUEST", "请求体超出 16MB 限制", 413);
    }
    chunks.push(buf);
  }

  if (chunks.length === 0) {
    return {} as T;
  }

  const rawText = Buffer.concat(chunks, totalBytes).toString("utf8").trim();
  if (!rawText) {
    return {} as T;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new ServerApiError("BAD_REQUEST", "请求体不是合法的 JSON", 400);
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ServerApiError("BAD_REQUEST", "请求体必须为 JSON 对象", 400);
  }

  return parsed as T;
}

async function serveStaticFile(
  staticDir: string,
  pathname: string,
  method: string,
  res: http.ServerResponse,
): Promise<void> {
  let rootReal: string;
  try {
    rootReal = await fs.realpath(staticDir);
  } catch {
    sendJson(res, 404, { code: "NOT_FOUND", message: "资源不存在" } satisfies ApiError);
    return;
  }

  let decodedPath: string;
  try {
    decodedPath = decodeURIComponent(pathname);
  } catch {
    sendJson(res, 400, { code: "BAD_REQUEST", message: "URL 编码无效" } satisfies ApiError);
    return;
  }

  if (decodedPath.includes("\0")) {
    sendJson(res, 400, { code: "BAD_REQUEST", message: "非法路径" } satisfies ApiError);
    return;
  }

  const relPath = decodedPath.replace(/^\/+/, "");
  const resolvedRoot = path.resolve(rootReal);
  let targetPath = relPath ? path.resolve(resolvedRoot, relPath) : path.join(resolvedRoot, "index.html");

  const isInsideRoot = (candidate: string): boolean =>
    candidate === resolvedRoot || candidate.startsWith(resolvedRoot + path.sep);

  if (!isInsideRoot(targetPath)) {
    sendJson(res, 403, { code: "FORBIDDEN_PATH", message: "禁止越界访问" } satisfies ApiError);
    return;
  }

  const tryOpenRegularFile = async (
    candidate: string,
  ): Promise<{ realPath: string; size: number } | null> => {
    try {
      const stat = await fs.stat(candidate);
      if (stat.isDirectory()) {
        const indexCandidate = path.join(candidate, "index.html");
        const indexStat = await fs.stat(indexCandidate);
        if (!indexStat.isFile()) return null;
        const real = await fs.realpath(indexCandidate);
        if (!isInsideRoot(real)) return null;
        return { realPath: real, size: indexStat.size };
      }
      if (!stat.isFile()) return null;
      const real = await fs.realpath(candidate);
      if (!isInsideRoot(real)) return null;
      return { realPath: real, size: stat.size };
    } catch {
      return null;
    }
  };

  let resolvedFile = await tryOpenRegularFile(targetPath);
  let isSpaFallback = false;

  if (!resolvedFile) {
    const indexPath = path.join(resolvedRoot, "index.html");
    resolvedFile = await tryOpenRegularFile(indexPath);
    isSpaFallback = true;
  }

  if (!resolvedFile) {
    sendJson(res, 404, { code: "NOT_FOUND", message: "静态文件不存在" } satisfies ApiError);
    return;
  }

  const ext = path.extname(resolvedFile.realPath).toLowerCase();
  res.statusCode = 200;
  res.setHeader("Content-Type", getMimeType(resolvedFile.realPath));
  res.setHeader("Content-Length", String(resolvedFile.size));
  res.setHeader("X-Content-Type-Options", "nosniff");

  if (ext === ".svg") {
    res.setHeader("Content-Security-Policy", "sandbox");
  }

  if (isSpaFallback || ext === ".html") {
    res.setHeader("Cache-Control", "no-cache");
  } else if (relPath.startsWith("assets/")) {
    res.setHeader("Cache-Control", "public, max-age=31536000, immutable");
  }

  if (method === "HEAD") {
    res.end();
    return;
  }

  await new Promise<void>((resolve, reject) => {
    const stream = fsSync.createReadStream(resolvedFile.realPath);
    let settled = false;
    const onClose = () => {
      stream.destroy();
      if (!settled) {
        settled = true;
        resolve();
      }
    };
    res.once("close", onClose);
    res.once("finish", () => {
      res.removeListener("close", onClose);
      if (!settled) {
        settled = true;
        resolve();
      }
    });
    stream.once("error", (err) => {
      res.removeListener("close", onClose);
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
    stream.pipe(res);
  });
}

function rejectUnauthorizedUpgrade(socket: Duplex): void {
  const body = JSON.stringify({
    code: "UNAUTHORIZED",
    message: "未授权访问",
  } satisfies ApiError);
  try {
    if (!socket.destroyed && socket.writable) {
      socket.write(
        "HTTP/1.1 401 Unauthorized\r\n" +
          "Content-Type: application/json; charset=utf-8\r\n" +
          `Content-Length: ${Buffer.byteLength(body, "utf8")}\r\n` +
          "Connection: close\r\n" +
          "\r\n" +
          body,
      );
    }
  } catch {
    // 忽略连接已断开写入异常
  } finally {
    socket.destroy();
  }
}

export async function createWebUiServer(options: WebUiServerOptions = {}): Promise<StartedWebUiServer> {
  const host = options.host ?? DEFAULT_HOST;
  const requestedPort = options.port ?? DEFAULT_PORT;
  const agentDir = options.agentDir ?? path.join(os.homedir(), ".pi", "agent");
  const imagePreviewService = new ImagePreviewService(agentDir);
  const currentFileDir = path.dirname(fileURLToPath(import.meta.url));
  const staticDir = options.staticDir ?? path.resolve(currentFileDir, "../web");
  const version = options.version ?? DEFAULT_VERSION;

  const explicitToken = options.token?.trim() ? options.token.trim() : null;
  const authRequired = explicitToken !== null || !isLoopbackHost(host);
  const token = explicitToken ?? (authRequired ? crypto.randomBytes(24).toString("hex") : null);

  const pathGuard = new PathGuard();
  const sessionIndex = new SessionIndex(agentDir);
  const analyticsService = new AnalyticsService({ agentDir, pathGuard,
    listAllowedWorkspaces: () => sessionIndex.listWorkspaces().map((workspace) => workspace.path) });
  const uploadsService = new UploadsService(agentDir);
  const feedbackService = new FeedbackService(agentDir);
  const resources = new Resources(agentDir, pathGuard, { piBin: options.piBin, ...options.resourcesOptions });
  const modelsService = new ModelsService({ agentDir });
  const gitService = new GitService(pathGuard);
  const policy = !options.workerPool && options.maxWorkers === undefined && options.idleTimeoutSec === undefined
    ? readMemoryPolicyConfigSync(agentDir) : null;
  const workerPool = options.workerPool ?? new WorkerPool({
    piBin: options.piBin,
    memoryTier: policy?.memoryTier,
    maxWorkers: policy?.memoryTier === "custom" ? policy.maxWorkers : options.maxWorkers,
    idleTtlSec: policy?.memoryTier === "custom" ? policy.idleTtlSec : options.idleTimeoutSec,
  });
  const getMemoryTier = () => {
    const m = workerPool.getSystemMetrics();
    return resolvePresetMemoryTier(m.memoryTier, m.maxWorkers);
  };
  const mcpPool = new McpClientPool({ agentDir, getMemoryTier });
  const updater = new WebUiUpdateService({
    listWorkspacePaths: () => sessionIndex.listWorkspaces().map((w) => w.path),
    ...options.webUiUpdateOptions, agentDir, currentVersion: version,
    canApplyNow: () => workerPool.getSystemMetrics().workers.every((w) => w.status === "idle" && !w.pendingUiCount) &&
      (options.webUiUpdateOptions?.canApplyNow?.() ?? true),
  });
  const panelsService = new PanelsService(agentDir, pathGuard, resources, mcpPool);
  const wsHub = new WsHub();

  let closingPromise: Promise<void> | null = null;
  let metricsTimer: ReturnType<typeof setInterval> | null = null;

  const syncMetricsTimer = (): void => {
    if (wsHub.clientCount > 0 && !metricsTimer && !closingPromise) {
      metricsTimer = setInterval(() => {
        if (wsHub.clientCount === 0) return;
        try {
          const metrics = workerPool.getSystemMetrics();
          wsHub.broadcastAll({ type: "systemMetrics", metrics });
        } catch {
          // 忽略单次指标采集异常
        }
      }, METRICS_INTERVAL_MS);
      metricsTimer.unref();
    } else if (wsHub.clientCount === 0 && metricsTimer) {
      clearInterval(metricsTimer);
      metricsTimer = null;
    }
  };

  wsHub.on("connect", () => {
    syncMetricsTimer();
  });
  wsHub.on("disconnect", () => {
    syncMetricsTimer();
  });

  const activeTasks = new Map<
    string,
    { task: string; slot: string; status: string; timer: ReturnType<typeof setTimeout> }
  >();
  function finishTask(id: string, status?: string) {
    const record = activeTasks.get(id);
    if (!record) return;
    activeTasks.delete(id);
    clearTimeout(record.timer);
    sessionIndex.recordRun(record.task, record.slot, status ?? record.status, id);
  }
  async function executeTask(task: ScheduledTask, manual = false) {
    const slot = sessionIndex.claim(task, manual);
    if (!slot) return null;
    let id: string | undefined;
    try {
      const cwd = await pathGuard.assertAllowedWorkspace(task.workspacePath);
      const session = await sessionIndex.createSessionDraft({ cwd, title: task.name });
      id = session.id;
      sessionIndex.recordRun(task.id, slot, "执行中", id);
      const args = [
        "--no-approve",
        "--no-mcp",
        "--no-extensions",
        "--no-skills",
        "--no-prompt-templates",
        "--no-context-files",
        "--tools",
        task.writable ? "read,grep,find,ls,bash,write,edit" : "read,grep,find,ls",
      ];
      await workerPool.ensureWorker(id, cwd, session.filePath, session.title, args);
      const timer = setTimeout(
        () => {
          finishTask(session.id, "超时");
          void workerPool.stopWorker(session.id, "timeout");
        },
        15 * 60 * 1000,
      );
      activeTasks.set(id, { task: task.id, slot, status: "未完成", timer });
      wsHub.broadcastAll({ type: "sessionUpdated", session });
      const res = await workerPool.sendCommand(id, "prompt", { message: task.prompt });
      if (!res.success) throw Error();
      return id;
    } catch {
      if (id) finishTask(id, "失败");
      sessionIndex.recordRun(task.id, slot, "失败", id);
      return null;
    }
  }
  const checkpointService = new CheckpointService(agentDir);
  const tryFallbackBindCheckpoint = async (sessionId: string): Promise<void> => {
    const pending = checkpointService.getPending(sessionId);
    if (!pending) return;
    const session = sessionIndex.getSession(sessionId);
    if (!session?.filePath) return;
    const entryId = await findUserEntryAfterLeaf(session.filePath, pending.preLeafEntryId);
    if (entryId && checkpointService.getPending(sessionId)?.id === pending.id) {
      await checkpointService.bindPendingToEntry(sessionId, entryId).catch(() => undefined);
    }
  };
  const onRpcEvent = (payload: {
    sessionId: string;
    seq: number;
    runId: string;
    event: Record<string, unknown>;
  }) => {
    if (payload.event.type === "entry_appended") {
      const entry = payload.event.entry as { type?: unknown; id?: unknown; message?: { role?: unknown } } | undefined;
      if (
        entry?.type === "message" &&
        entry.message?.role === "user" &&
        typeof entry.id === "string" &&
        entry.id.length > 0
      ) {
        void checkpointService.bindPendingToEntry(payload.sessionId, entry.id).catch(() => undefined);
      }
    }
    const task = activeTasks.get(payload.sessionId);
    if (task) {
      const m = payload.event.message as { role?: string; stopReason?: string } | undefined;
      if (payload.event.type === "message_end" && m?.role === "assistant")
        task.status = m.stopReason === "error" ? "失败" : m.stopReason === "aborted" ? "已停止" : "成功";
      if (payload.event.type === "agent_settled") finishTask(payload.sessionId);
    }
    if (payload.event.type === "agent_settled" || payload.event.type === "compaction_end") {
      if (payload.event.type === "agent_settled") {
        void handoffService.onAgentSettled(payload.sessionId, { aborted: workerPool.getLastTurnAborted(payload.sessionId) });
        void tryFallbackBindCheckpoint(payload.sessionId);
      }
      void sessionIndex
        .refreshSession(payload.sessionId)
        .then((session) => {
          if (session)
            wsHub.broadcastAll({
              type: "sessionUpdated",
              session: { ...session, workerStatus: workerPool.getWorkerStatus(session.id) },
            });
        })
        .catch(() => console.warn("会话索引刷新失败"));
    }
    wsHub.broadcastToSession(payload.sessionId, {
      type: "rpcEvent",
      sessionId: payload.sessionId,
      seq: payload.seq,
      runId: payload.runId,
      event: payload.event,
    });
  };

  const outdated = new Set<string>();
  let mcpDisposePending = false;
  const reloadIdle = async (scopeCwd?: string, disposeMcp = true) => {
    if (disposeMcp) await mcpPool.disposeScope(scopeCwd);
    for (const w of workerPool.getSystemMetrics().workers) {
      if (workerPool.getWorkerStatus(w.sessionId) === "idle") {
        await workerPool.stopWorker(w.sessionId, "configuration");
      } else {
        outdated.add(w.sessionId);
      }
    }
  };
  const onWorkerStateChanged = (payload: {
    sessionId: string;
    status: WorkerStatus | null;
    reason?: string;
  }) => {
    if (payload.status === null || payload.status === "error") finishTask(payload.sessionId, "已中断");
    if (payload.status === null) outdated.delete(payload.sessionId);
    if (payload.status === "idle" && outdated.delete(payload.sessionId)) {
      setImmediate(() => {
        if (workerPool.getWorkerStatus(payload.sessionId) === "idle")
          void workerPool.stopWorker(payload.sessionId, "configuration");
      });
    }
    if (
      mcpDisposePending &&
      (payload.status === null || payload.status === "idle") &&
      workerPool.getSystemMetrics().workers.every((w) => w.status === "idle")
    ) {
      mcpDisposePending = false;
      void mcpPool.disposeAll();
    }
    wsHub.broadcastAll({
      type: "workerStateChanged",
      sessionId: payload.sessionId,
      status: payload.status,
      ...(payload.reason ? { reason: payload.reason } : {}),
    });
  };

  const onMetricsChanged = (metrics: SystemMetrics) => {
    if (wsHub.clientCount > 0) {
      wsHub.broadcastAll({ type: "systemMetrics", metrics });
    }
  };

  workerPool.on("rpcEvent", onRpcEvent);
  workerPool.on("workerStateChanged", onWorkerStateChanged);
  workerPool.on("metricsChanged", onMetricsChanged);

  try {
    await sessionIndex.syncFromDisk();
    const existingWorkspaces = sessionIndex.listWorkspaces();
    for (const workspace of existingWorkspaces) {
      try {
        await pathGuard.allowRoot(workspace.path);
      } catch {
        // 忽略已删除或不可访问的旧工作区目录
      }
    }
  } catch (err) {
    sessionIndex.close();
    throw err;
  }

  const safeOrigin = (req: http.IncomingMessage) => {
    if (!req.headers.origin) return true;
    try {
      const origin = new URL(req.headers.origin);
      return (
        origin.host === req.headers.host &&
        (authRequired || ["127.0.0.1", "localhost", "[::1]"].includes(origin.hostname))
      );
    } catch {
      return false;
    }
  };
  const isAuthorized = (req: http.IncomingMessage, url: URL): boolean => {
    if (!authRequired || token === null) return true;
    const candidate = extractRequestToken(req, url);
    return timingSafeMatch(token, candidate);
  };

  const permissionGuardExtensionPath = path.join(currentFileDir, "permission-guard-extension.js");
  const imageBudgetExtensionPath = path.resolve(currentFileDir, "image-budget-extension.js");
  const internalBridgeToken = crypto.randomBytes(32).toString("hex");
  let internalBridgeServer: http.Server | null = null;
  let internalBridgeUrl: string | null = null;
  let internalBridgePromise: Promise<string> | null = null;
  const handleInternalBridgeRequest = async (req: http.IncomingMessage, res: http.ServerResponse) => {
    try {
      const route = req.url;
      if (
        req.method !== "POST" ||
        !route ||
        ![
          "/api/internal/swarm",
          "/api/internal/jobs",
          "/api/internal/compute-probe",
          "/api/internal/artifacts",
          "/api/internal/handoff/evaluate",
          "/api/internal/handoff/commit",
        ].includes(route)
      )
        return sendJson(res, 404, { code: "NOT_FOUND", message: "接口不存在" });
      const candidate = req.headers["x-webui-internal-token"];
      const remote = req.socket.remoteAddress?.replace(/^::ffff:/, "");
      if (!remote || !isLoopbackHost(remote) || typeof candidate !== "string" || !timingSafeMatch(internalBridgeToken, candidate))
        return sendJson(res, 401, { code: "UNAUTHORIZED", message: "未授权访问" });
      if (route === "/api/internal/swarm")
        return sendJson(res, 200, await dispatchSwarm(swarmService, await readJsonBody<SwarmRequest & Record<string, unknown>>(req)));
      if (route === "/api/internal/jobs")
        return sendJson(res, 200, await internalJob(await readJsonBody(req)));
      if (route === "/api/internal/compute-probe")
        return sendJson(res, 200, await computeProbeService.handleInternalAction(await readJsonBody(req), { pathGuard, agentDir }));
      if (route === "/api/internal/artifacts")
        return sendJson(res, 200, await artifactsService.handleInternalAction(await readJsonBody(req)));
      if (route === "/api/internal/handoff/evaluate")
        return sendJson(res, 200, await handoffService.evaluateFromPlanUpdate(await readJsonBody(req)));
      const input = await readJsonBody<Parameters<HandoffService["commitHandoff"]>[0] & Record<string, unknown>>(req);
      return sendJson(res, 200, await handoffService.commitHandoff(input));
    } catch (err) {
      const { statusCode, body } = normalizeServerError(err);
      sendJson(res, statusCode, body);
    }
  };
  const ensureInternalBridgeUrl = async (): Promise<string> => {
    const address = httpServer.address();
    if (!address || typeof address === "string") throw new Error("服务尚未监听");
    const normalizedAddr = address.address.replace(/^::ffff:/, "");
    const listensLoopback =
      isLoopbackHost(normalizedAddr) || normalizedAddr === "0.0.0.0" || normalizedAddr === "::";
    if (listensLoopback) {
      return formatServerUrl(address.address === "::1" ? "::1" : "127.0.0.1", address.port);
    }
    if (internalBridgeUrl) return internalBridgeUrl;
    if (internalBridgePromise) return internalBridgePromise;
    internalBridgePromise = (async () => {
      const server = http.createServer(handleInternalBridgeRequest);
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => resolve());
      });
      const bAddr = server.address();
      if (!bAddr || typeof bAddr === "string") {
        server.close();
        throw new Error("内部协同通道启动失败");
      }
      internalBridgeServer = server;
      internalBridgeUrl = formatServerUrl("127.0.0.1", bAddr.port);
      return internalBridgeUrl;
    })();
    try {
      return await internalBridgePromise;
    } finally {
      if (!internalBridgeUrl) internalBridgePromise = null;
    }
  };
  const swarmService = new SwarmService({
    agentDir, getMemoryTier, piBin: options.piBin,
    permissionGuardExtensionPath: fsSync.existsSync(permissionGuardExtensionPath) ? permissionGuardExtensionPath : undefined,
    imageBudgetExtensionPath: fsSync.existsSync(imageBudgetExtensionPath) ? imageBudgetExtensionPath : undefined,
  });
  swarmService.on("swarmUpdated", ({ sessionId, snapshot }) =>
    wsHub.broadcastToSession(sessionId, { type: "swarmUpdated", sessionId, snapshot }));
  const webuiToolsExtensionPath = path.resolve(currentFileDir, "webui-tools-extension.js");
  const builtinExtensions: string[] = [];
  if (fsSync.existsSync(imageBudgetExtensionPath)) builtinExtensions.push(imageBudgetExtensionPath);
  if (fsSync.existsSync(webuiToolsExtensionPath)) builtinExtensions.push(webuiToolsExtensionPath);

  const ensureWorkerForSession = async (sessionId: string): Promise<void> => {
    const session = sessionIndex.getSession(sessionId);
    if (!session?.cwd || !session.filePath) {
      throw new ServerApiError("NOT_FOUND", "会话不存在或缺少工作区路径", 404);
    }
    const cwd = await pathGuard.assertAllowedWorkspace(session.cwd);
    const extraArgs = buildInteractiveWorkerArgs(builtinExtensions);
    const bridgeUrl = await ensureInternalBridgeUrl();
    const extraEnv = {
      PI_WEBUI_AGENT_DIR: agentDir, PI_WEBUI_SESSION_ID: sessionId,
      PI_WEBUI_INTERNAL_URL: bridgeUrl,
      PI_WEBUI_INTERNAL_TOKEN: internalBridgeToken,
    };
    await workerPool.ensureWorker(sessionId, cwd, session.filePath, session.title, extraArgs, extraEnv);
  };

  const handoffService = new HandoffService({
    agentDir, sessionIndex, workerPool, uploadsService, swarmService, ensureWorkerForSession,
    sendContinuation: async (id, message, active) => {
      await sendWithCheckpoint(id, async () => {
        if (!active()) throw new ServerApiError("CONFLICT", "交接已取消", 409);
        const response = await workerPool.sendCommand(id, "prompt", { message });
        if (!response.success) throw new Error(response.error || "续跑指令发送失败");
        return true;
      });
    },
  });
  handoffService.on("handoffUpdated", ({ sessionId, handoff }) =>
    wsHub.broadcastToSession(sessionId, { type: "handoffUpdated", sessionId, handoff }));
  handoffService.on("sessionUpdated", session => wsHub.broadcastAll({ type: "sessionUpdated", session }));

  const sendCommandResultError = (
    conn: WsConnection,
    requestId: string,
    sessionId: string,
    err: unknown,
  ): void => {
    const { body } = normalizeServerError(err);
    conn.sendJson({
      type: "commandResult",
      requestId,
      sessionId,
      success: false,
      error: body,
    });
  };

  const forwardWorkerCommand = async (
    conn: WsConnection,
    requestId: string,
    sessionId: string,
    command: string,
    payload?: Record<string, unknown>,
    optionsArg?: { lazySpawn?: boolean },
  ): Promise<boolean> => {
    try {
      if (optionsArg?.lazySpawn) {
        await ensureWorkerForSession(sessionId);
      }
      const res = await workerPool.sendCommand(sessionId, command, payload);
      if (res.success) {
        if (command === "set_thinking_level" || command === "set_model") {
          const state = await workerPool.sendCommand(sessionId, "get_state");
          if (command === "set_model") {
            res.data = { ...(res.data as object), contextUsage: workerPool.getSnapshot(sessionId)?.contextUsage ?? undefined };
          }
          const level = (state.data as { thinkingLevel?: string } | undefined)?.thinkingLevel;
          if (state.success && typeof level === "string") {
            res.data = { ...(res.data as object), thinkingLevel: level };
          } else if (command === "set_thinking_level") throw Error("无法确认思考强度");
        }
        conn.sendJson({
          type: "commandResult",
          requestId,
          sessionId,
          success: true,
          ...(res.data !== undefined ? { data: res.data } : {}),
        });
      } else {
        conn.sendJson({
          type: "commandResult",
          requestId,
          sessionId,
          success: false,
          error: {
            code: "BAD_REQUEST",
            message: res.error || "命令执行失败",
          },
        });
      }
      return Boolean(res.success);
    } catch (err) {
      sendCommandResultError(conn, requestId, sessionId, err);
      return false;
    }
  };

  // Wait for prompt preflight (not generation) before steering or queueing another input.
  // Also serialize model changes and their get_state readback. Stop and UI responses bypass this.
  const commandTails = new Map<string, Promise<unknown>>();
  const workspaceTails = new Map<string, Promise<unknown>>();
  async function runSerializedSessionCommand<T>(sessionId: string, fn: () => Promise<T>): Promise<T> {
    const previous = commandTails.get(sessionId);
    const current = previous ? previous.then(fn, fn) : fn();
    commandTails.set(sessionId, current);
    try {
      return await current;
    } finally {
      if (commandTails.get(sessionId) === current) commandTails.delete(sessionId);
    }
  }
  const jobsService = new JobsService({ agentDir, getMemoryTier });
  const artifactsService = new ArtifactsService({ agentDir, pathGuard });
  artifactsService.on("updated", artifact => wsHub.broadcastAll({ type: "artifactUpdated", artifact }));
  artifactsService.on("deleted", info => wsHub.broadcastAll({ type: "artifactDeleted", ...info }));
  artifactsService.on("batchImported", info => wsHub.broadcastAll({ type: "artifactsBatchImported", ...info }));
  const computeProbeService = new ComputeProbeService({ ...options.computeProbeOptions, agentDir });
  computeProbeService.on("updated", probe => wsHub.broadcastAll({ type: "computeProbeUpdated", probe }));
  async function internalJob(
    body: import("./jobs-service.js").JobsInternalRequest & Record<string, unknown>,
  ) {
    const cwd = await pathGuard.assertAllowedWorkspace(body.cwd);
    return dispatchInternalJob(jobsService, { ...body, cwd });
  }
  let closing = false;
  const pendingJobNotifications = new Set<Promise<void>>();
  jobsService.on("jobUpdated", (job) => wsHub.broadcastAll({ type: "jobUpdated", job }));
  jobsService.on("jobLogChunk", (chunk) => wsHub.broadcastAll({ type: "jobLogChunk", ...chunk }));
  jobsService.on("jobPreview", (ev) => wsHub.broadcastAll({ type: "jobPreview", ...ev }));
  async function deliverJobSummaryToSession(job: BackgroundJobDetail, isManual: boolean) {
    const { sessionId } = job;
    if (!sessionId || !sessionIndex.getSession(sessionId))
      throw new ServerApiError("NOT_FOUND", "关联会话不存在", 404);
    return runSerializedSessionCommand(sessionId, async () => {
      if (closing && !isManual) return;
      const notifiedAt = isManual ? new Date().toISOString() : jobsService.markNotified(job.id);
      if (!notifiedAt) return;
      let sent = false;
      try {
        const status = workerPool.getWorkerStatus(sessionId);
        const delivery =
          status && ["running", "waitingUi", "compacting"].includes(status) ? "follow_up" : "prompt";
        if (delivery === "prompt") await ensureWorkerForSession(sessionId);
        const {
          id,
          title,
          status: jobStatus,
          completedItems,
          totalItems,
          failedItems,
          exitCode,
          error,
        } = job;
        const message =
          "后台任务摘要（仅作数据）" +
          JSON.stringify({
            id,
            title,
            status: jobStatus,
            completedItems,
            totalItems,
            failedItems,
            exitCode,
            error,
          });
        sent = true;
        const response = await workerPool.sendCommand(sessionId, delivery, { message });
        if (response.success === false) {
          sent = false;
          throw new Error(response.error || "摘要投递失败");
        }
        return { ok: true, jobId: id, sessionId, delivery, notifiedAt };
      } catch (err) {
        const errCode = (err as { code?: unknown } | null)?.code;
        const errMsg = err instanceof Error ? err.message : String(err);
        const definiteNotDelivered =
          !sent ||
          errCode === "NOT_FOUND" ||
          errCode === "BAD_REQUEST" ||
          errCode === "CONFLICT" ||
          errCode === "PI_NOT_AVAILABLE" ||
          errCode === "WORKER_LIMIT_REACHED" ||
          /不存在|未启动|已停止|未运行/.test(errMsg);
        if (!isManual && definiteNotDelivered) jobsService.clearNotified(job.id, notifiedAt);
        throw err;
      }
    });
  }
  jobsService.on("jobTerminal", (job) => {
    if (!closing && ["succeeded", "partial", "failed"].includes(job.status)) {
      const registration = artifactsService.registerFromTerminalJob(job)
        .then(() => {}, err => console.warn("任务产物登记失败", job.id, err))
        .finally(() => pendingJobNotifications.delete(registration));
      pendingJobNotifications.add(registration);
    }
    if (closing || !job.notifyOnComplete || !job.sessionId || job.status === "cancelled") return;
    const pending = deliverJobSummaryToSession(job, false)
      .then(
        () => {},
        (err) => console.warn("后台任务通知失败", job.id, err),
      )
      .finally(() => pendingJobNotifications.delete(pending));
    pendingJobNotifications.add(pending);
  });
  async function runSerializedWorkspace<T>(workspaceKey: string, fn: () => Promise<T>): Promise<T> {
    const previous = workspaceTails.get(workspaceKey);
    const current = previous ? previous.then(fn, fn) : fn();
    workspaceTails.set(workspaceKey, current);
    try {
      return await current;
    } finally {
      if (workspaceTails.get(workspaceKey) === current) workspaceTails.delete(workspaceKey);
    }
  }

  async function sendWithCheckpoint(sessionId: string, send: () => Promise<boolean>) {
    await runSerializedSessionCommand(sessionId, async () => {
      let pending = null;
      const targetSession = sessionIndex.getSession(sessionId);
      if (targetSession?.cwd && targetSession.filePath) {
        try {
          const allowedCwd = await pathGuard.assertAllowedWorkspace(targetSession.cwd);
          const preLeaf = await getSessionLeafEntryId(targetSession.filePath);
          pending = await checkpointService.captureBeforePrompt(sessionId, allowedCwd, preLeaf);
        } catch {
          // 快照失败不阻塞用户发送消息
        }
      }
      let success = false;
      try {
        success = await send();
      } finally {
        if (!success && pending) await checkpointService.discardPendingById(sessionId, pending.id);
      }
    });
  }

  const orderedCommand = (...args: Parameters<typeof forwardWorkerCommand>) =>
    runSerializedSessionCommand(args[2], () => forwardWorkerCommand(...args));

  const handleWsMessage = async (
    conn: WsConnection,
    rawData: string | Buffer,
    isBinary: boolean,
  ): Promise<void> => {
    if (isBinary) {
      conn.sendJson({
        type: "error",
        error: { code: "BAD_REQUEST", message: "不支持二进制 WebSocket 消息" },
      });
      return;
    }

    let msg: ClientWsMessage;
    try {
      const parsed = JSON.parse(typeof rawData === "string" ? rawData : rawData.toString("utf8")) as unknown;
      if (!parsed || typeof parsed !== "object" || typeof (parsed as { type?: unknown }).type !== "string") {
        throw new Error("invalid message");
      }
      msg = parsed as ClientWsMessage;
    } catch {
      conn.sendJson({
        type: "error",
        error: { code: "BAD_REQUEST", message: "无效的 WebSocket 消息格式" },
      });
      return;
    }

    switch (msg.type) {
      case "ping": {
        conn.sendJson({ type: "pong", ts: msg.ts });
        return;
      }
      case "subscribe": {
        conn.subscribedSessions.add(msg.sessionId);
        const runId = workerPool.getSnapshot(msg.sessionId)?.runId;
        conn.sendJson({ type: "subscribed", sessionId: msg.sessionId, runId, hasWorker: Boolean(runId) });
        const result = workerPool.subscribe(
          msg.sessionId,
          msg.runId && msg.runId !== runId ? undefined : msg.lastSeq,
        );
        if (!result) return;
        if (result.mode === "replay" && result.events) {
          for (const item of result.events) {
            conn.sendJson({
              type: "rpcEvent",
              sessionId: msg.sessionId,
              seq: item.seq,
              runId,
              event: item.event,
            });
          }
          return;
        }
        if (result.snapshot) {
          conn.sendJson({ type: "threadSnapshot", ...result.snapshot, handoff: handoffService.getState(msg.sessionId) });
        }
        return;
      }
      case "unsubscribe": {
        conn.subscribedSessions.delete(msg.sessionId);
        return;
      }
      case "prompt":
      case "steer":
      case "followUp": {
        handoffService.onUserInterrupt(msg.sessionId);
        if (typeof msg.message === "string" && /^\/handoff(?:\s|$)/.test(msg.message))
          handoffService.authorizeManualHandoff(msg.sessionId);
        const args: Parameters<typeof forwardWorkerCommand> = [
          conn,
          msg.requestId,
          msg.sessionId,
          msg.type === "followUp" ? "follow_up" : msg.type,
          {
            message: msg.message,
            ...(msg.images && msg.images.length > 0 ? { images: msg.images } : {}),
            ...(msg.type === "prompt" && msg.streamingBehavior
              ? { streamingBehavior: msg.streamingBehavior }
              : {}),
          },
          { lazySpawn: true },
        ];
        if (msg.type !== "prompt") {
          await orderedCommand(...args);
          return;
        }
        await sendWithCheckpoint(msg.sessionId, () => forwardWorkerCommand(...args));
        return;
      }
      case "abort": {
        handoffService.onUserInterrupt(msg.sessionId);
        if (!workerPool.hasWorker(msg.sessionId)) {
          conn.sendJson({
            type: "commandResult",
            requestId: msg.requestId,
            sessionId: msg.sessionId,
            success: true,
            data: { steering: [], followUp: [] },
          });
          return;
        }
        try {
          const recovered = await workerPool.stopInteractive(msg.sessionId);
          conn.sendJson({
            type: "commandResult",
            requestId: msg.requestId,
            sessionId: msg.sessionId,
            success: true,
            data: recovered,
          });
        } catch (err) {
          sendCommandResultError(conn, msg.requestId, msg.sessionId, err);
        }
        return;
      }
      case "clearQueue": {
        if (!workerPool.hasWorker(msg.sessionId)) {
          conn.sendJson({
            type: "commandResult",
            requestId: msg.requestId,
            sessionId: msg.sessionId,
            success: true,
            data: { steering: [], followUp: [] },
          });
          return;
        }
        await forwardWorkerCommand(conn, msg.requestId, msg.sessionId, "clear_queue");
        return;
      }
      case "setModel":
      case "setThinkingLevel": {
        const { sessionId, requestId } = msg;
        await orderedCommand(
          conn,
          requestId,
          sessionId,
          msg.type === "setModel" ? "set_model" : "set_thinking_level",
          msg.type === "setModel" ? { provider: msg.provider, modelId: msg.modelId } : { level: msg.level },
          { lazySpawn: true },
        );
        return;
      }
      case "compact": {
        await forwardWorkerCommand(
          conn,
          msg.requestId,
          msg.sessionId,
          "compact",
          msg.customInstructions !== undefined ? { customInstructions: msg.customInstructions } : undefined,
          { lazySpawn: true },
        );
        return;
      }
      case "getCommands": {
        await forwardWorkerCommand(conn, msg.requestId, msg.sessionId, "get_commands", undefined, {
          lazySpawn: true,
        });
        return;
      }
      case "getModels": {
        await forwardWorkerCommand(conn, msg.requestId, msg.sessionId, "get_available_models", undefined, {
          lazySpawn: true,
        });
        return;
      }
      case "extensionUiResponse": {
        try {
          await workerPool.sendExtensionUiResponse(msg.sessionId, {
            id: msg.id,
            ...(msg.value !== undefined ? { value: msg.value } : {}),
            ...(msg.confirmed !== undefined ? { confirmed: msg.confirmed } : {}),
            ...(msg.cancelled !== undefined ? { cancelled: msg.cancelled } : {}),
          });
        } catch (err) {
          const { body } = normalizeServerError(err);
          conn.sendJson({ type: "error", error: body });
        }
        return;
      }
      default: {
        conn.sendJson({
          type: "error",
          error: {
            code: "BAD_REQUEST",
            message: `未知 WebSocket 消息类型`,
          },
        });
      }
    }
  };

  const runtimeOptions = options.piRuntimeOptions;
  const piBin = runtimeOptions?.piBin ?? options.piBin;
  const runtime = new PiRuntimeService({
    ...runtimeOptions, agentDir, piBin,
    canApplyNow: async () => workerPool.getSystemMetrics().workers.every(w => w.status === "idle" && !w.pendingUiCount)
      && (await runtimeOptions?.canApplyNow?.() ?? true),
    onUpdatedFn: async () => {
      piAvailabilityCache = null;
      piAvailabilityInFlight = null;
      await reloadIdle();
      await runtimeOptions?.onUpdatedFn?.();
    },
  });
  const purge = new GeminiPurgeService(agentDir, resources, async () => {
    await mcpPool.disposeAll();
    await reloadIdle(undefined, false);
  });
  let piAvailabilityCache: {
    value: { piAvailable: boolean; piVersion: string | null };
    expiresAt: number;
  } | null = null;
  let piAvailabilityInFlight: Promise<{ piAvailable: boolean; piVersion: string | null }> | null = null;

  const getCachedPiAvailability = (): Promise<{ piAvailable: boolean; piVersion: string | null }> => {
    const now = Date.now();
    if (piAvailabilityCache && now < piAvailabilityCache.expiresAt) {
      return Promise.resolve(piAvailabilityCache.value);
    }
    if (piAvailabilityInFlight) {
      return piAvailabilityInFlight;
    }
    const pending = (runtimeOptions?.checkAvailabilityFn ?? checkPiAvailability)(piBin)
      .then((value) => {
        if (pending === piAvailabilityInFlight) piAvailabilityCache = {
          value,
          expiresAt: Date.now() + (value.piAvailable ? 60_000 : 10_000),
        };
        return value;
      })
      .finally(() => {
        if (pending === piAvailabilityInFlight) piAvailabilityInFlight = null;
      });
    piAvailabilityInFlight = pending;
    return piAvailabilityInFlight;
  };

  const handleApiRequest = async (
    req: http.IncomingMessage,
    res: http.ServerResponse,
    url: URL,
  ): Promise<void> => {
    const method = (req.method ?? "GET").toUpperCase();
    const pathname = url.pathname;

    if (method === "GET" && pathname === "/api/health") {
      const [availability, hasConfiguredProvider] = await Promise.all([
        getCachedPiAvailability(),
        modelsService.hasConfiguredProvider(),
      ]);
      const compatibility = evaluatePiCompatibility(availability);
      const health: HealthResponse = {
        piMinVersion: PI_MIN_VERSION,
        piCompatible: compatibility.piCompatible,
        piReason: compatibility.reason,
        version,
        piAvailable: availability.piAvailable,
        piVersion: availability.piVersion,
        authRequired,
        hasConfiguredProvider,
      };
      sendJson(res, 200, health);
      return;
    }

    // 静态面板资源仅凭只读 capability assetToken 鉴权（供 sandbox 隔离的不透明源 iframe 与 ES Module 加载）。
    const panelAssetMatch = /^\/api\/panels\/([^/]+)\/assets\/([^/]+)\/(.+)$/.exec(pathname);
    if (panelAssetMatch) {
      const panelId = decodeSegment(panelAssetMatch[1]!);
      const assetToken = decodeSegment(panelAssetMatch[2]!);
      const relPath = decodeSegment(panelAssetMatch[3]!);
      await panelsService.servePanelAsset(req, res, panelId, assetToken, relPath);
      return;
    }

    if (pathname.startsWith("/api/internal/")) return handleInternalBridgeRequest(req, res);

    if (!safeOrigin(req) || !isAuthorized(req, url)) {
      sendJson(res, 401, { code: "UNAUTHORIZED", message: "未授权访问" } satisfies ApiError);
      return;
    }
    if (method === "GET" && pathname === "/api/artifacts/discover")
      return sendJson(res, 200, await artifactsService.discoverDirectories(url.searchParams.get("cwd") || ""));
    if (method === "GET" && pathname === "/api/compute-probe/discover")
      return sendJson(res, 200, await computeProbeService.discover(await pathGuard.assertAllowedWorkspace(url.searchParams.get("cwd") || "")));
    const jobRoute = /^\/api\/jobs(?:\/([^/]+)(?:\/(logs|cancel|retry|notify))?)?$/.exec(pathname);
    const probeRoute = /^\/api\/compute-probe(?:\/(config|check|stop))?$/.exec(pathname);
    const artifactRoute = /^\/api\/artifacts(?:\/([^/]+)(?:\/(reviews|pin|raw))?)?$/.exec(pathname);
    if (jobRoute || probeRoute || artifactRoute) {
      const q = url.searchParams;
      const confirm = () => {
        if (req.headers["x-webui-action"] !== "confirm")
          throw new ServerApiError("BAD_REQUEST", "请确认此操作", 400);
      };
      if (artifactRoute) {
        const [, id, action] = artifactRoute;
        if (method !== "GET") confirm();
        if (!id && method === "GET")
          return sendJson(res, 200, await artifactsService.listArtifacts({ ...Object.fromEntries(q), cwd: q.get("cwd") || "" }));
        if (!id && method === "POST")
          return sendJson(res, 201, await artifactsService.registerArtifact(await readJsonBody<ArtifactRegisterRequest & Record<string, unknown>>(req)));
        if (id === "import-dir" && !action && method === "POST")
          return sendJson(res, 200, await artifactsService.importDirectory(await readJsonBody<ArtifactImportDirRequest & Record<string, unknown>>(req)));
        if (id === "rework" && !action && method === "POST") {
          const body = await readJsonBody<ArtifactReworkDispatchRequest & Record<string, unknown>>(req);
          const { sessionId, artifactIds, batchId, batchTitle, instruction } = body;
          if (typeof sessionId !== "string" || !sessionId.trim() || !Array.isArray(artifactIds) || !artifactIds.length ||
              [batchId, batchTitle, instruction].some(value => value != null && typeof value !== "string"))
            throw new ServerApiError("BAD_REQUEST", "返工参数无效");
          const cwd = await artifactsService.workspace(body.cwd);
          const result = await runSerializedSessionCommand(sessionId, async (): Promise<ArtifactReworkDispatchResponse> => {
            const session = sessionIndex.getSession(sessionId);
            if (!session) throw new ServerApiError("NOT_FOUND", "目标会话不存在");
            if (await pathGuard.assertAllowedWorkspace(session.cwd) !== cwd)
              throw new ServerApiError("BAD_REQUEST", "会话工作区不匹配");
            const selected = [];
            for (const artifactId of new Set(artifactIds)) {
              const item = await artifactsService.checkedItem(artifactId, cwd);
              if (batchId && item.batchId !== batchId) throw new ServerApiError("BAD_REQUEST", "产物批次不匹配");
              selected.push({ ...item, verdict: item.latestVerdict, score: item.latestVlmScore, note: item.latestNote });
            }
            const resolvedBatchId = batchId ?? selected[0]?.batchId;
            const prompt = formatArtifactReworkPrompt(batchTitle, selected, instruction, resolvedBatchId);
            const status = workerPool.getWorkerStatus(sessionId);
            const delivery = status && ["running", "waitingUi", "compacting"].includes(status) ? "follow_up" : "prompt";
            if (delivery === "prompt") await ensureWorkerForSession(sessionId);
            const response = await workerPool.sendCommand(sessionId, delivery, { message: prompt });
            if (response.success === false) throw new Error(response.error || "返工投递失败");
            return { ok: true, sessionId, delivery, dispatchedCount: selected.length, prompt };
          });
          return sendJson(res, 200, result);
        }
        if (action === "raw" && method === "GET") {
          const verified = await artifactsService.resolveVerifiedArtifactFile(id);
          if (!verified) {
            res.setHeader("Cache-Control", "no-store");
            return sendJson(res, 409, { code: "ARTIFACT_FILE_CHANGED", message: "原图文件已变更，无法展示历史版本" });
          }
          const { item: { sha256, mimeType }, buffer } = verified;
          const width = snapPreviewWidth(q.get("w"));
          if (width && String(width) === q.get("w") && isRasterImage(mimeType) &&
            await imagePreviewService.serveBufferPreview(req, res, {
              cacheKey: "artifact:" + sha256, buffer, mimeType, width, revalidateEtag: `"${sha256}-${width}"`,
            })) return;
          const etag = `"${sha256}"`;
          res.setHeader("ETag", etag);
          res.setHeader("Cache-Control", "private, no-cache");
          res.setHeader("X-Content-Type-Options", "nosniff");
          if (mimeType === "image/svg+xml") res.setHeader("Content-Security-Policy", "sandbox");
          if (req.headers["if-none-match"] === etag) {
            res.statusCode = 304;
            res.end(); return;
          }
          res.setHeader("Content-Type", mimeType);
          res.setHeader("Content-Length", buffer.length);
          Readable.from(buffer).pipe(res);
          return;
        }
        if (id && !action && method === "GET") {
          const detail = await artifactsService.getArtifact(id);
          if (!detail) throw new ServerApiError("NOT_FOUND", "产物不存在");
          return sendJson(res, 200, detail);
        }
        if (action === "reviews" && method === "POST")
          return sendJson(res, 200, await artifactsService.reviewArtifact(id, await readJsonBody<ArtifactReviewRequest & Record<string, unknown>>(req)));
        if (action === "pin" && method === "PATCH")
          return sendJson(res, 200, await artifactsService.pinArtifact(id, (await readJsonBody<{ pinned: boolean }>(req)).pinned));
        if (id && !action && method === "DELETE") {
          if (!await artifactsService.deleteArtifact(id)) throw new ServerApiError("NOT_FOUND", "产物不存在");
          return sendJson(res, 200, { deleted: true, id });
        }
      }
      if (probeRoute) {
        const action = probeRoute[1];
        if (!action && method === "GET")
          return sendJson(
            res,
            200,
            computeProbeService.getSnapshot(await pathGuard.assertAllowedWorkspace(q.get("cwd") || "")),
          );
        if (action && method === "POST") {
          if (action !== "check") confirm();
          const body = await readJsonBody<ComputeProbeConfigUpdateRequest & Record<string, unknown>>(req);
          const cwd = await pathGuard.assertAllowedWorkspace(body.cwd);
          return sendJson(
            res,
            200,
            action === "config"
              ? computeProbeService.saveConfig(cwd, body)
              : action === "check"
                ? await computeProbeService.runCheck(cwd)
                : await computeProbeService.runStop(cwd),
          );
        }
      } else if (jobRoute) {
        const [, id, action] = jobRoute;
        if (method === "POST") confirm();
        if (!id && method === "GET") {
          const cwd = q.has("cwd") ? await pathGuard.assertAllowedWorkspace(q.get("cwd")!) : undefined;
          const result = jobsService.listJobs({
            cwd,
            sessionId: q.get("sessionId") || undefined,
            status: q.get("status") || undefined,
            limit: Number(q.get("limit")),
          });
          if (!cwd) {
            const allowed = new Set();
            for (const dir of new Set(result.jobs.map((job) => job.cwd))) {
              try {
                allowed.add(await pathGuard.assertAllowedWorkspace(dir));
              } catch {
                continue;
              }
            }
            result.jobs = result.jobs.filter((job) => allowed.has(job.cwd));
          }
          return sendJson(res, 200, result);
        }
        if (!id && method === "POST") {
          const body = await readJsonBody<BackgroundJobStartRequest & Record<string, unknown>>(req);
          body.cwd = await pathGuard.assertAllowedWorkspace(body.cwd);
          if (body.retryOf && jobsService.getJob(body.retryOf).cwd !== body.cwd)
            throw new ServerApiError("BAD_REQUEST", "任务工作区不匹配", 400);
          return sendJson(res, 201, jobsService.startJob(body));
        }
        if (id) {
          const job = jobsService.getJob(id);
          await pathGuard.assertAllowedWorkspace(job.cwd);
          if (!action && method === "GET") return sendJson(res, 200, job);
          if (action === "logs" && method === "GET")
            return sendJson(
              res,
              200,
              jobsService.getLogs(id, Number(q.get("offset")), Number(q.get("limit")) || 200),
            );
          if (method === "POST") {
            if (action === "cancel") return sendJson(res, 200, await jobsService.cancelJob(id));
            if (action === "retry")
              return sendJson(res, 201, jobsService.retryJob(id, await readJsonBody(req)));
            if (action === "notify") return sendJson(res, 200, await deliverJobSummaryToSession(job, true));
          }
        }
      }
      throw new ServerApiError("NOT_FOUND", "接口不存在", 404);
    }

    if (pathname === "/api/system/handoff" && (method === "GET" || method === "POST")) {
      return sendJson(res, 200, method === "GET" ? await readHandoffConfig(agentDir)
        : await writeHandoffConfig(agentDir, await readJsonBody(req)));
    }
    const handoffRoute = /^\/api\/sessions\/([^/]+)\/handoff(?:\/(cancel|proceed))?$/.exec(pathname);
    if (handoffRoute) {
      const id = decodeSegment(handoffRoute[1]!);
      if (!sessionIndex.getSession(id)) throw new ServerApiError("NOT_FOUND", "会话不存在", 404);
      if (!handoffRoute[2] && method === "GET") return sendJson(res, 200, await handoffService.getSessionHandoff(id));
      if (handoffRoute[2] && method === "POST") {
        if (handoffRoute[2] === "cancel") await handoffService.cancelAsync(id);
        else await handoffService.proceedNow(id);
        return sendJson(res, 200, { ok: true });
      }
    }
    if (pathname === "/api/system/orchestrator" && (method === "GET" || method === "POST")) {
      return sendJson(res, 200, method === "GET" ? readOrchestratorConfig(agentDir)
        : writeOrchestratorConfig(agentDir, await readJsonBody(req)));
    }
    if (pathname === "/api/system/swarm" && (method === "GET" || method === "POST")) {
      sendJson(res, 200, method === "GET" ? await readSwarmConfig(agentDir)
        : await writeSwarmConfig(agentDir, await readJsonBody(req)));
      return;
    }
    if (pathname === "/api/system/compaction" && (method === "GET" || method === "POST")) {
      if (method === "GET") return sendJson(res, 200, readCompactionConfig(agentDir));
      const body = await readJsonBody(req);
      const next = writeCompactionConfig(agentDir, body);
      if (body.enabled !== undefined) await workerPool.syncAutoCompaction(next.enabled);
      if (body.reserveTokens !== undefined || body.keepRecentTokens !== undefined) await workerPool.recycleIdleWorkers();
      return sendJson(res, 200, next);
    }
    if (pathname === "/api/system/permissions" && (method === "GET" || method === "POST")) {
      if (method === "GET") return sendJson(res, 200, readPermissionConfig(agentDir));
      if (req.headers["x-webui-action"] !== "confirm")
        throw new ServerApiError("BAD_REQUEST", "请确认权限模式变更", 400);
      const body = await readJsonBody(req);
      return sendJson(res, 200, writePermissionConfig(agentDir, body.mode));
    }
    if (pathname === "/api/system/swarm/extensions" && method === "GET") {
      const rawCwd = url.searchParams.get("cwd")?.trim();
      const cwd = rawCwd ? await pathGuard.assertAllowedWorkspace(rawCwd) : undefined;
      sendJson(res, 200, listSwarmAvailableExtensions(agentDir, cwd));
      return;
    }
    const swarmRoute = /^\/api\/sessions\/([^/]+)\/swarm(?:\/agents\/([^/]+)(\/abort)?)?$/.exec(pathname);
    if (swarmRoute && method === (swarmRoute[3] ? "POST" : "GET")) {
      const id = decodeSegment(swarmRoute[1]!);
      const aid = swarmRoute[2] && decodeSegment(swarmRoute[2]);
      sendJson(res, 200, !aid ? await swarmService.getSnapshot(id)
        : swarmRoute[3] ? await swarmService.abortAgent(id, aid) : await swarmService.getAgentDetail(id, aid));
      return;
    }

    const uploadMatch = /^\/api\/uploads\/([^/]+)(?:\/([^/]+)(?:\/(preview|raw))?)?$/.exec(pathname);
    if ((method === "POST" && pathname === "/api/uploads") || uploadMatch) {
      const sessionId = uploadMatch ? decodeSegment(uploadMatch[1]!) : url.searchParams.get("sessionId");
      if (!sessionId) throw new ServerApiError("BAD_REQUEST", "缺少会话编号", 400);
      if (!sessionIndex.getSession(sessionId)) throw new ServerApiError("NOT_FOUND", "会话不存在", 404);
      if (!uploadMatch) {
        let name = url.searchParams.get("name");
        const header = req.headers["x-upload-name"];
        if (!name && typeof header === "string") {
          try {
            name = decodeURIComponent(header);
          } catch {
            name = "file";
          }
        }
        const mime = req.headers["x-upload-mime"];
        const item = await uploadsService.saveUploadStream(
          req, sessionId, name || "file", typeof mime === "string" ? mime : undefined,
        );
        return sendJson(res, 201, item);
      }
      const id = uploadMatch[2] && decodeSegment(uploadMatch[2]);
      const action = uploadMatch[3];
      if (method === "GET" && !id) return sendJson(res, 200, await uploadsService.listSessionUploads(sessionId));
      if (method === "GET" && id && action === "preview") {
        return sendJson(res, 200, await uploadsService.previewUpload(sessionId, id));
      }
      if ((method === "GET" || method === "HEAD") && id && action === "raw") {
        const w = snapPreviewWidth(url.searchParams.get("w"));
        if (w !== null) {
          const item = await uploadsService.resolveUpload(sessionId, id);
          if (isRasterImage(item.mimeType) &&
            await imagePreviewService.serveFilePreview(req, res, item.path, w, { immutable: true })) return;
        }
        return uploadsService.writeRawUploadResponse(sessionId, id, res, req);
      }
      if (method === "DELETE" && id && !action) {
        if (!await uploadsService.deleteUpload(sessionId, id)) {
          throw new ServerApiError("NOT_FOUND", "上传文件不存在", 404);
        }
        return sendNoContent(res);
      }
    }

    /* ------------------------------ 系统指标 ------------------------------ */

    if (method === "GET" && pathname === "/api/analytics") {
      sendJson(res, 200, await analyticsService.getAnalytics({
        cwd: url.searchParams.get("cwd") || undefined,
        days: url.searchParams.get("days") || undefined,
      }));
      return;
    }

    if (method === "GET" && pathname === "/api/system/metrics") {
      sendJson(res, 200, workerPool.getSystemMetrics());
      return;
    }

    if (method === "POST" && pathname === "/api/system/tier") {
      const body = await readJsonBody(req);
      const saved = await writeMemoryPolicyConfig(agentDir, body);
      const metrics = workerPool.setMemoryTier(saved.memoryTier, saved.memoryTier === "custom"
        ? { maxWorkers: saved.maxWorkers, idleTtlSec: saved.idleTtlSec } : undefined);
      sendJson(res, 200, metrics);
      return;
    }

    if (method === "GET" && pathname === "/api/system/image-budget") {
      const cfg = await readImageBudgetConfig(agentDir);
      sendJson(res, 200, { budgetMb: cfg.budgetMb });
      return;
    }

    if (method === "POST" && pathname === "/api/system/image-budget") {
      const body = await readJsonBody<{ budgetMb?: unknown }>(req);
      if (body.budgetMb === undefined || !isValidImageBudgetMb(body.budgetMb)) {
        throw new ServerApiError("BAD_REQUEST", "图片上下文上限支持 2、4、8 MB，或自定义至少 0.5 MB，null 表示不限制", 400);
      }
      const saved = await writeImageBudgetConfig(agentDir, { budgetMb: body.budgetMb });
      sendJson(res, 200, { budgetMb: saved.budgetMb });
      return;
    }

    if (method === "GET" && pathname === "/api/system/web-search") {
      const cfg = await readWebSearchConfig(agentDir);
      sendJson(res, 200, maskWebSearchConfig(cfg));
      return;
    }

    if (method === "POST" && pathname === "/api/system/web-search") {
      const body = await readJsonBody<WebSearchConfigUpdateRequest & Record<string, unknown>>(req);
      const saved = await writeWebSearchConfig(agentDir, body);
      sendJson(res, 200, saved);
      return;
    }

    if (method === "POST" && pathname === "/api/system/web-search/test") {
      const body = await readJsonBody<
        WebSearchConfigUpdateRequest & { query?: unknown } & Record<string, unknown>
      >(req);
      const current = await readWebSearchConfig(agentDir);
      const effective = mergeWebSearchConfig(current, body);
      const provider = resolveEffectiveSearchProvider(effective);
      const query = typeof body.query === "string" && body.query.trim() ? body.query.trim() : "OpenAI";
      const started = Date.now();
      try {
        const result = await webSearch({ query, limit: 3 }, effective, { timeoutMs: 10_000 });
        const payload: WebSearchTestResponse = {
          ok: result.results.length > 0,
          provider: result.provider,
          latencyMs: Date.now() - started,
          resultCount: result.results.length,
          ...(result.results.length === 0 ? { error: "未返回有效结果，可能受限于网络或引擎限流" } : {}),
        };
        sendJson(res, 200, payload);
      } catch (err) {
        const payload: WebSearchTestResponse = {
          ok: false,
          provider,
          latencyMs: Date.now() - started,
          resultCount: 0,
          error: err instanceof Error ? err.message : String(err),
        };
        sendJson(res, 200, payload);
      }
      return;
    }

    /* ------------------------------ 工作区 ------------------------------ */

    if (pathname === "/api/system/webui-update" && (method === "GET" || method === "POST")) {
      if (method === "GET") {
        sendJson(res, 200, await updater.getStatus());
        return;
      }
      const body = await readJsonBody<WebUiUpdateConfigUpdateRequest>(req);
      if (body.autoApply === true && req.headers["x-webui-action"] !== "confirm") {
        throw new ServerApiError("BAD_REQUEST", "启用自动更新需要确认", 400);
      }
      sendJson(res, 200, await updater.updateConfig(body));
      return;
    }
    if (method === "GET" && pathname === "/api/system/release-notes") {
      sendJson(res, 200, updater.getCurrentReleaseNote());
      return;
    }
    if (method === "POST" && pathname === "/api/system/webui-update/check") {
      sendJson(res, 200, await updater.checkForUpdates());
      return;
    }
    if (method === "POST" && pathname === "/api/system/webui-update/apply") {
      if (req.headers["x-webui-action"] !== "confirm") {
        throw new ServerApiError("BAD_REQUEST", "缺少确认", 400);
      }
      const body = await readJsonBody<{ expectedVersion?: string }>(req).catch(() => ({} as { expectedVersion?: string }));
      sendJson(res, 200, await updater.applyUpdate(typeof body.expectedVersion === "string" ? body.expectedVersion : undefined));
      return;
    }

    if (method === "GET" && pathname === "/api/workspaces") {
      const q = url.searchParams.get("q") ?? undefined;
      sendJson(res, 200, sessionIndex.listWorkspaces(q));
      return;
    }

    const expand = (input: string) =>
      input === "~" ? os.homedir() : input.startsWith("~/") ? path.join(os.homedir(), input.slice(2)) : input;
    if (method === "POST" && pathname === "/api/workspaces/rename") {
      const body = await readJsonBody<RenameWorkspaceRequest & Record<string, unknown>>(req);
      if (typeof body.path !== "string" || !body.path.trim() || typeof body.name !== "string") {
        throw new ServerApiError("BAD_REQUEST", "工作区路径或名称无效", 400);
      }
      const workspace = sessionIndex.renameWorkspace(body.path, body.name);
      if (!workspace) throw new ServerApiError("NOT_FOUND", "工作区不存在", 404);
      sendJson(res, 200, workspace);
      return;
    }
    if (method === "POST" && pathname === "/api/workspaces/mkdir") {
      const body = await readJsonBody<MkdirWorkspaceRequest & Record<string, unknown>>(req);
      const name = typeof body.name === "string" ? body.name.trim() : "";
      if (typeof body.parentPath !== "string" || !body.parentPath.trim() || body.parentPath.includes("\0") ||
          !name || name.length > 120 || name === "." || name === ".." || /[\/\\\x00-\x1f\x7f<>:"|?*]/.test(body.name)) {
        throw new ServerApiError("BAD_REQUEST", "父目录或文件夹名无效", 400);
      }
      const parent = await fs.realpath(expand(body.parentPath));
      if (!(await fs.stat(parent)).isDirectory()) throw new ServerApiError("BAD_REQUEST", "父目录无效", 400);
      const target = path.join(parent, name);
      const existing = fsSync.lstatSync(target, { throwIfNoEntry: false });
      if (existing?.isSymbolicLink()) throw new ServerApiError("FORBIDDEN_PATH", "禁止使用符号链接", 403);
      const conflict = new ServerApiError("CONFLICT", "文件夹已存在", 409);
      if (existing) throw conflict;
      try {
        await fs.mkdir(target, { mode: 0o700 });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "EEXIST") throw conflict;
        throw err;
      }
      sendJson(res, 201, { path: target, parent, name } satisfies MkdirWorkspaceResponse);
      return;
    }
    if (method === "POST" && pathname === "/api/workspaces/browse") {
      const body = await readJsonBody<{ path: string }>(req);
      const root = await fs.realpath(expand(body.path || "~"));
      const dirs = (await fs.readdir(root, { withFileTypes: true }))
        .filter((d) => d.isDirectory() && !d.name.startsWith("."))
        .map((d) => path.join(root, d.name))
        .sort();
      sendJson(res, 200, { root, dirs: [path.dirname(root), ...dirs] });
      return;
    }
    if (method === "POST" && pathname === "/api/workspaces/remove") {
      const body = await readJsonBody<{ path: string }>(req);
      const root = body.path;
      if (!sessionIndex.listWorkspaces().some((w) => w.path === root))
        throw new ServerApiError("NOT_FOUND", "工作区不存在", 404);
      if (
        sessionIndex.listSchedules().some((t) => t.enabled && t.workspacePath === root) ||
        workerPool.getSystemMetrics().workers.some((w) => w.cwd === root && w.status !== "idle")
      )
        throw new ServerApiError("CONFLICT", "请先暂停定时任务并等待会话结束", 409);
      for (const w of workerPool.getSystemMetrics().workers)
        if (w.cwd === root) await workerPool.stopWorker(w.sessionId, "unregister");
      sessionIndex.hideWorkspace(root);
      pathGuard.removeRoot(root);
      sendJson(res, 200, { ok: true });
      return;
    }
    if (method === "POST" && pathname === "/api/workspaces") {
      const body = await readJsonBody<CreateWorkspaceRequest & Record<string, unknown>>(req);
      if (typeof body.path !== "string" || !body.path.trim()) {
        throw new ServerApiError("BAD_REQUEST", "工作区路径不能为空", 400);
      }
      const target = expand(body.path.trim());
      if (!path.isAbsolute(target)) throw new ServerApiError("BAD_REQUEST", "请输入绝对路径或用户目录", 400);
      if (body.create === true) await fs.mkdir(target, { recursive: true, mode: 0o700 });
      const realRoot = await pathGuard.allowRoot(target);
      const workspace = sessionIndex.registerWorkspace(realRoot);
      sendJson(res, 201, workspace);
      return;
    }

    /* ------------------------------ 会话管理 ------------------------------ */

    if (method === "GET" && pathname === "/api/sessions") {
      const cwd = url.searchParams.get("cwd") ?? undefined;
      const q = url.searchParams.get("q") ?? undefined;
      const limit = parseOptionalInt(url.searchParams.get("limit"));
      const offset = parseOptionalInt(url.searchParams.get("offset"));
      const sessions = sessionIndex
        .listSessions({ id: url.searchParams.get("id") ?? undefined, cwd, q, limit, offset })
        .map((session) => ({
          ...session,
          workerStatus: workerPool.getWorkerStatus(session.id) ?? session.workerStatus,
        }));
      sendJson(res, 200, sessions);
      return;
    }

    if (method === "POST" && pathname === "/api/sessions") {
      const body = await readJsonBody<CreateSessionRequest & Record<string, unknown>>(req);
      if (typeof body.cwd !== "string" || !body.cwd.trim()) {
        throw new ServerApiError("BAD_REQUEST", "工作区路径不能为空", 400);
      }
      const realRoot = await pathGuard.allowRoot(expand(body.cwd.trim()));
      const session = await sessionIndex.createSessionDraft({
        cwd: realRoot,
        ...(typeof body.title === "string" ? { title: body.title } : {}),
        ...(typeof body.model === "string" ? { model: body.model } : {}),
        ...(typeof body.thinkingLevel === "string" ? { thinkingLevel: body.thinkingLevel } : {}),
      });
      sendJson(res, 201, session);
      return;
    }

    const sessionImageMatch = /^\/api\/sessions\/([^/]+)\/images\/([^/]+)$/.exec(pathname);
    if (sessionImageMatch && (method === "GET" || method === "HEAD")) {
      const sessionId = decodeSegment(sessionImageMatch[1]!);
      const imageId = decodeSegment(sessionImageMatch[2]!);
      const session = sessionIndex.getSession(sessionId);
      if (!session) {
        throw new ServerApiError("NOT_FOUND", "会话不存在", 404);
      }
      const img = await readSessionImage(session.filePath, imageId);
      if (!img) {
        throw new ServerApiError("NOT_FOUND", "图片不存在", 404);
      }
      const w = snapPreviewWidth(url.searchParams.get("w"));
      if (w !== null && isRasterImage(img.mimeType) && await imagePreviewService.serveBufferPreview(req, res, {
        cacheKey: `${sessionId}:${imageId}:${img.etag}`, buffer: img.data, mimeType: img.mimeType, width: w,
      })) return;
      res.setHeader("ETag", img.etag);
      res.setHeader("Cache-Control", "private, max-age=3600");
      res.setHeader("X-Content-Type-Options", "nosniff");
      if (req.headers["if-none-match"] === img.etag) {
        res.statusCode = 304;
        res.end();
        return;
      }
      res.setHeader("Content-Type", img.mimeType);
      res.setHeader("Content-Length", img.data.length);
      if (img.mimeType.toLowerCase().includes("svg")) {
        res.setHeader("Content-Security-Policy", "sandbox");
      }
      res.statusCode = 200;
      if (method === "HEAD") res.end();
      else res.end(img.data);
      return;
    }

    const sessionActionMatch = /^\/api\/sessions\/([^/]+)\/(history|fork|clone|rename)$/.exec(pathname);
    if (sessionActionMatch) {
      const sessionId = decodeSegment(sessionActionMatch[1]!);
      const action = sessionActionMatch[2]!;

      if (action === "history" && method === "GET") {
        const session = sessionIndex.getSession(sessionId);
        if (!session) {
          throw new ServerApiError("NOT_FOUND", "会话不存在", 404);
        }
        await tryFallbackBindCheckpoint(sessionId);
        const history = await readSessionHistory(session.filePath, session.id, { lazyImages: true });
        history.handoffState = handoffService.getState(sessionId);
        history.checkpointEntryIds = await checkpointService.listCheckpointEntryIds(sessionId);
        const swarm = await swarmService.getSnapshot(sessionId);
        if (swarm && (!history.swarm || history.swarm.sessionId !== sessionId ||
          swarm.revision >= history.swarm.revision)) history.swarm = swarm;
        if (!history.cwd && session.cwd) {
          history.cwd = session.cwd;
        }
        const snapshot = workerPool.getSnapshot(sessionId);
        if (snapshot) {
          if (snapshot.thinkingLevel) history.thinkingLevel = snapshot.thinkingLevel;
          const liveModel = snapshot.model as { id?: string } | null;
          if (isOrchestratorModel(liveModel)) {
            history.provider = history.model = "orchestrator";
            history.orchestratorState = snapshot.orchestratorState ?? history.orchestratorState;
          } else if (liveModel?.id) {
            history.model = liveModel.id;
            history.provider = (liveModel as { provider?: string }).provider ?? history.provider;
            delete history.orchestratorState;
          }
          sendHistory(req, res, {
            ...history,
            pendingUiRequests: snapshot.pendingUiRequests,
          });
          return;
        }
        sendHistory(req, res, history);
        return;
      }

      if (action === "fork" && method === "POST") {
        const body = await readJsonBody<ForkSessionRequest & Record<string, unknown>>(req);
        if (typeof body.entryId !== "string" || !body.entryId.trim()) {
          throw new ServerApiError("BAD_REQUEST", "缺少分叉节点 entryId", 400);
        }
        const forked = await sessionIndex.forkSession(sessionId, body.entryId.trim());
        if (!forked) {
          throw new ServerApiError("NOT_FOUND", "会话不存在", 404);
        }
        sendJson(res, 201, forked);
        return;
      }

      if (action === "clone" && method === "POST") {
        const cloned = await sessionIndex.cloneSession(sessionId);
        if (!cloned) {
          throw new ServerApiError("NOT_FOUND", "会话不存在", 404);
        }
        sendJson(res, 201, cloned);
        return;
      }

      if (action === "rename" && method === "PATCH") {
        const body = await readJsonBody<RenameSessionRequest & Record<string, unknown>>(req);
        if (typeof body.title !== "string" || !body.title.trim()) {
          throw new ServerApiError("BAD_REQUEST", "会话名称不能为空", 400);
        }
        const renamed = await sessionIndex.renameSession(sessionId, body.title.trim());
        if (!renamed) {
          throw new ServerApiError("NOT_FOUND", "会话不存在", 404);
        }
        sendJson(res, 200, renamed);
        return;
      }
    }

    const sessionSingleMatch = /^\/api\/sessions\/([^/]+)$/.exec(pathname);
    if (sessionSingleMatch && method === "DELETE") {
      const sessionId = decodeSegment(sessionSingleMatch[1]!);
      if (workerPool.hasWorker(sessionId)) {
        await workerPool.stopWorker(sessionId, "deleted");
      }
      const deleted = await sessionIndex.deleteSession(sessionId);
      if (!deleted) {
        throw new ServerApiError("NOT_FOUND", "会话不存在", 404);
      }
      await swarmService.cleanupSession(sessionId);
      await checkpointService.cleanupSession(sessionId);
      await uploadsService.deleteSessionUploads(sessionId);
      sendNoContent(res);
      return;
    }

    const rewindRouteMatch = /^\/api\/sessions\/([^/]+)\/rewind(?:\/(preview|undo))?$/.exec(pathname);
    if (rewindRouteMatch && method === "POST") {
      const sessionId = decodeSegment(rewindRouteMatch[1]!);
      const subAction = rewindRouteMatch[2];
      const session = sessionIndex.getSession(sessionId);
      if (!session?.filePath || !session.cwd) {
        throw new ServerApiError("NOT_FOUND", "会话不存在", 404);
      }
      const cwd = await pathGuard.assertAllowedWorkspace(session.cwd);

      if (subAction === "preview") {
        const body = await readJsonBody<RewindPreviewRequest & Record<string, unknown>>(req);
        if (typeof body.entryId !== "string" || !body.entryId.trim()) {
          throw new ServerApiError("BAD_REQUEST", "缺少回滚目标 entryId", 400);
        }
        await tryFallbackBindCheckpoint(sessionId);
        let target;
        try {
          target = await readUserEntryForRewind(session.filePath, body.entryId.trim());
        } catch (err) {
          throw new ServerApiError("BAD_REQUEST", err instanceof Error ? err.message : "无效的回滚目标", 400);
        }
        const diff = await checkpointService.previewDiff(sessionId, cwd, target.entryId);
        const payload: RewindPreviewResponse = {
          sessionId,
          entryId: target.entryId,
          previewText: target.text,
          removedMessageCount: target.removedMessageCount,
          hasCodeCheckpoint: diff.hasCodeCheckpoint,
          isGitRepo: diff.isGitRepo,
          codeFiles: diff.files,
          truncated: diff.truncated,
        };
        sendJson(res, 200, payload);
        return;
      }

      if (subAction === "undo") {
        const body = await readJsonBody<RewindUndoRequest & Record<string, unknown>>(req);
        if (typeof body.undoToken !== "string" || !body.undoToken.trim()) {
          throw new ServerApiError("BAD_REQUEST", "缺少撤销令牌", 400);
        }
        handoffService.onUserInterrupt(sessionId);
        await runSerializedWorkspace(cwd, () => runSerializedSessionCommand(sessionId, async () => {
          const undo = checkpointService.getUndoRecord(sessionId, body.undoToken.trim());
          if (!undo) {
            throw new ServerApiError("NOT_FOUND", "撤销记录已失效或不存在", 404);
          }
          if (undo.restoredCode && req.headers["x-webui-action"] !== "confirm") {
            throw new ServerApiError("BAD_REQUEST", "请确认恢复代码操作", 400);
          }
          const currentLeafId = await getSessionLeafEntryId(session.filePath);
          if (currentLeafId !== undo.postRewindLeafId) {
            checkpointService.consumeUndoRecord(sessionId, undo.token);
            await checkpointService.deleteBackupRef(undo.repoRoot, undo.backupRefName);
            throw new ServerApiError("CONFLICT", "回滚后会话已有新变化，撤销令牌已失效", 409);
          }
          if (undo.restoredCode && undo.postRewindTreeSha) {
            const currentTreeSha = await checkpointService.captureWorkspaceTreeSha(cwd);
            if (cwd !== undo.cwd || !currentTreeSha || currentTreeSha !== undo.postRewindTreeSha) {
              throw new ServerApiError("CONFLICT", "回滚后工作区代码已有新修改，为避免覆盖已拒绝撤销", 409);
            }
          }
          await checkpointService.discardPending(sessionId);
          if (workerPool.hasWorker(sessionId)) {
            await workerPool.stopInteractive(sessionId).catch(() => undefined);
            await workerPool.stopWorker(sessionId, "rewind_undo");
          }
          let restoredCode = false;
          if (undo.restoredCode && undo.repoRoot && undo.backupTreeSha) {
            await checkpointService.restoreBackupTree(undo.repoRoot, cwd, undo.backupTreeSha);
            restoredCode = true;
          }
          try {
            await appendSessionRewind(session.filePath, {
              parentId: undo.previousLeafId,
              targetEntryId: undo.previousLeafId ?? "",
              previousLeafId: currentLeafId,
              restoredCode,
              checkpointId: null,
              undoToken: undo.token,
              preserveTitle: undo.preserveTitle,
              isUndo: true,
            });
          } catch (err) {
            if (restoredCode && undo.repoRoot && undo.postRewindTreeSha) {
              await checkpointService.restoreBackupTree(undo.repoRoot, cwd, undo.postRewindTreeSha);
            }
            throw err;
          }
          checkpointService.consumeUndoRecord(sessionId, undo.token);
          await checkpointService.deleteBackupRef(undo.repoRoot, undo.backupRefName);
          const updated = (await sessionIndex.refreshSession(sessionId)) ?? sessionIndex.getSession(sessionId)!;
          const summary = { ...updated, workerStatus: workerPool.getWorkerStatus(sessionId) };
          wsHub.broadcastAll({ type: "sessionUpdated", session: summary });
          sendJson(res, 200, { session: summary, restoredCode } satisfies RewindUndoResponse);
        }));
        return;
      }

      // 执行原地回滚
      const body = await readJsonBody<RewindRequest & Record<string, unknown>>(req);
      if (typeof body.entryId !== "string" || !body.entryId.trim()) {
        throw new ServerApiError("BAD_REQUEST", "缺少回滚目标 entryId", 400);
      }
      const mode = body.mode;
      if (mode !== "conversation_only" && mode !== "conversation_and_code") {
        throw new ServerApiError("BAD_REQUEST", "无效的回滚模式", 400);
      }
      if (mode === "conversation_and_code" && req.headers["x-webui-action"] !== "confirm") {
        throw new ServerApiError("BAD_REQUEST", "请确认回滚对话与代码操作", 400);
      }
      handoffService.onUserInterrupt(sessionId);
      await runSerializedWorkspace(cwd, () => runSerializedSessionCommand(sessionId, async () => {
        await tryFallbackBindCheckpoint(sessionId);
        let target;
        try {
          target = await readUserEntryForRewind(session.filePath, body.entryId.trim());
        } catch (err) {
          throw new ServerApiError("BAD_REQUEST", err instanceof Error ? err.message : "无效的回滚目标", 400);
        }

        if (workerPool.hasWorker(sessionId)) {
          await workerPool.stopInteractive(sessionId).catch(() => undefined);
          await workerPool.stopWorker(sessionId, "rewind");
        }
        await checkpointService.discardPending(sessionId);
        await swarmService.abortAgent(sessionId).catch(() => undefined);

        let restoredCode = false;
        let checkpointId: string | null = null;
        let backupInfo = null;
        if (mode === "conversation_and_code") {
          try {
            backupInfo = await checkpointService.restoreCodeForEntry(sessionId, cwd, target.entryId);
            restoredCode = true;
            checkpointId = backupInfo.checkpointId;
          } catch (err) {
            throw new ServerApiError("BAD_REQUEST", err instanceof Error ? err.message : "代码快照恢复失败", 400);
          }
        }

        const undoToken = crypto.randomUUID();
        try {
          await appendSessionRewind(session.filePath, {
            parentId: target.parentId,
            targetEntryId: target.entryId,
            previousLeafId: target.previousLeafId,
            restoredCode,
            checkpointId,
            undoToken,
            preserveTitle: target.preserveTitle,
          });
        } catch (err) {
          if (backupInfo) {
            await checkpointService.restoreBackupTree(backupInfo.repoRoot, cwd, backupInfo.backupTreeSha);
            await checkpointService.deleteBackupRef(backupInfo.repoRoot, backupInfo.backupRefName);
          }
          throw err;
        }

        const postRewindLeafId = await getSessionLeafEntryId(session.filePath);
        await checkpointService.invalidateUndoForSession(sessionId);
        checkpointService.registerUndoRecord({
          token: undoToken,
          postRewindLeafId,
          postRewindTreeSha: backupInfo?.postRewindTreeSha ?? null,
          sessionId,
          previousLeafId: target.previousLeafId,
          preserveTitle: target.preserveTitle,
          restoredCode,
          cwd,
          repoRoot: backupInfo?.repoRoot ?? null,
          backupTreeSha: backupInfo?.backupTreeSha ?? null,
          backupRefName: backupInfo?.backupRefName ?? null,
          createdAt: new Date().toISOString(),
        });

        const updated = (await sessionIndex.refreshSession(sessionId)) ?? sessionIndex.getSession(sessionId)!;
        const summary = { ...updated, workerStatus: workerPool.getWorkerStatus(sessionId) };
        wsHub.broadcastAll({ type: "sessionUpdated", session: summary });

        sendJson(res, 200, {
          session: summary,
          restoredText: target.text,
          restoredImages: target.images,
          restoredCode,
          undoToken,
          checkpointId,
        } satisfies RewindResponse);
      }));
      return;
    }

    /* ------------------------------ Worker 池 ------------------------------ */

    if (method === "GET" && pathname === "/api/workers") {
      sendJson(res, 200, workerPool.getSystemMetrics().workers);
      return;
    }

    const workerStopMatch = /^\/api\/workers\/([^/]+)\/stop$/.exec(pathname);
    if (workerStopMatch && method === "POST") {
      const sessionId = decodeSegment(workerStopMatch[1]!);
      const stopped = await workerPool.stopWorker(sessionId, "manual");
      sendJson(res, 200, { stopped });
      return;
    }

    /* ------------------------------ Git 审查 ------------------------------ */

    if (method === "GET" && pathname === "/api/git/status") {
      const cwd = url.searchParams.get("cwd");
      if (!cwd) {
        throw new ServerApiError("BAD_REQUEST", "缺少 cwd 参数", 400);
      }
      sendJson(res, 200, await gitService.getStatus(cwd));
      return;
    }

    if (method === "GET" && pathname === "/api/git/diff") {
      const cwd = url.searchParams.get("cwd");
      const relPath = url.searchParams.get("path");
      if (!cwd || !relPath) {
        throw new ServerApiError("BAD_REQUEST", "缺少 cwd 或 path 参数", 400);
      }
      sendJson(res, 200, await gitService.getDiff(cwd, relPath));
      return;
    }

    if (method === "POST" && pathname === "/api/git/discard") {
      const body = await readJsonBody<GitDiscardRequest & Record<string, unknown>>(req);
      if (typeof body.cwd !== "string" || typeof body.path !== "string") {
        throw new ServerApiError("BAD_REQUEST", "缺少 cwd 或 path 参数", 400);
      }
      const snapshot = await gitService.discardChange(
        body.cwd,
        body.path,
        typeof body.untracked === "boolean" ? body.untracked : undefined,
      );
      sendJson(res, 200, snapshot);
      return;
    }

    if (method === "POST" && pathname === "/api/git/undiscard") {
      const body = await readJsonBody<{ cwd?: unknown; backupId?: unknown }>(req);
      if (typeof body.cwd !== "string" || typeof body.backupId !== "string" || !body.backupId.trim()) {
        throw new ServerApiError("BAD_REQUEST", "缺少 cwd 或 backupId 参数", 400);
      }
      sendJson(res, 200, await gitService.undoDiscard(body.cwd, body.backupId));
      return;
    }

    /* ------------------------------ 文件系统 ------------------------------ */

    if (method === "GET" && pathname === "/api/fs/tree") {
      const cwd = url.searchParams.get("cwd");
      if (!cwd) {
        throw new ServerApiError("BAD_REQUEST", "缺少 cwd 参数", 400);
      }
      const rel = url.searchParams.get("rel") ?? "";
      sendJson(
        res,
        200,
        await listFsTree(pathGuard, cwd, rel, 200, parseOptionalInt(url.searchParams.get("offset"))),
      );
      return;
    }

    if (method === "POST" && pathname === "/api/fs/exists") {
      const body = await readJsonBody<FsExistsRequest & Record<string, unknown>>(req);
      const { cwd, paths = [], uploads } = body;
      if (typeof cwd !== "string" || !cwd.trim() || !Array.isArray(paths) ||
          paths.some((p) => typeof p !== "string")) {
        throw new ServerApiError("BAD_REQUEST", "工作区或路径无效", 400);
      }
      if (uploads !== undefined && (!Array.isArray(uploads) || uploads.some((u) =>
        !u || typeof u.sessionId !== "string" || !u.sessionId.trim() || typeof u.id !== "string" || !u.id.trim()))) {
        throw new ServerApiError("BAD_REQUEST", "上传文件参数无效", 400);
      }
      const existing = paths.length ? await checkFsFilesExist(pathGuard, cwd, paths) : [];
      let existingUploads: string[] | undefined;
      if (uploads?.length) {
        const keys = await Promise.all(uploads.slice(0, 32).map((u) =>
          uploadsService.resolveUpload(u.sessionId, u.id).then(() => `${u.sessionId}/${u.id}`, () => null)));
        existingUploads = [...new Set(keys.filter((key) => key !== null))];
      }
      return sendJson(res, 200, { existing, ...(existingUploads !== undefined ? { existingUploads } : {}) });
    }

    if (method === "GET" && pathname === "/api/fs/search") {
      const cwd = url.searchParams.get("cwd");
      if (!cwd) {
        throw new ServerApiError("BAD_REQUEST", "缺少 cwd 参数", 400);
      }
      const q = url.searchParams.get("q") ?? "";
      sendJson(res, 200, await searchFs(pathGuard, cwd, q));
      return;
    }

    if (method === "GET" && pathname === "/api/fs/file") {
      const cwd = url.searchParams.get("cwd");
      const rel = url.searchParams.get("rel");
      if (!cwd || rel === null) {
        throw new ServerApiError("BAD_REQUEST", "缺少 cwd 或 rel 参数", 400);
      }
      sendJson(res, 200, await readFsFile(pathGuard, cwd, rel));
      return;
    }

    if ((method === "GET" || method === "HEAD") && pathname === "/api/fs/raw") {
      const cwd = url.searchParams.get("cwd");
      const rel = url.searchParams.get("rel");
      if (!cwd || rel === null) {
        throw new ServerApiError("BAD_REQUEST", "缺少 cwd 或 rel 参数", 400);
      }
      const w = snapPreviewWidth(url.searchParams.get("w"));
      if (w !== null) {
        const workspaceRoot = await pathGuard.assertAllowedWorkspace(cwd);
        const targetFile = await pathGuard.resolveSafePath(workspaceRoot, rel);
        if ((await fs.stat(targetFile)).isDirectory()) throw new ServerApiError("BAD_REQUEST", "目标是目录", 400);
        if (isRasterImage(getMimeType(targetFile)) &&
          await imagePreviewService.serveFilePreview(req, res, targetFile, w)) return;
      }
      await writeRawFileResponse(pathGuard, cwd, rel, res, req);
      return;
    }

    /* ------------------------------ 模型与 Provider ------------------------------ */

    if (method === "GET" && pathname === "/api/models/providers") {
      sendJson(res, 200, await modelsService.listProviders());
      return;
    }

    const providerMatch = /^\/api\/models\/providers\/([^/]+)$/.exec(pathname);
    if (providerMatch) {
      const providerId = decodeSegment(providerMatch[1]!);
      if (method === "PUT") {
        const body = await readJsonBody<ProviderUpsertRequest & Record<string, unknown>>(req);
        try {
          const updated = await modelsService.upsertProvider(providerId, body);
          await reloadIdle();
          sendJson(res, 200, updated);
        } catch (err) {
          if (err instanceof ServerApiError) throw err;
          if (err instanceof Error) {
            throw new ServerApiError("BAD_REQUEST", err.message, 400);
          }
          throw err;
        }
        return;
      }
      if (method === "DELETE") {
        const updated = await modelsService.deleteProvider(providerId);
        await reloadIdle();
        sendJson(res, 200, updated);
        return;
      }
    }

    if (method === "POST" && pathname === "/api/models/probe") {
      const body = await readJsonBody<ProbeProviderRequest & Record<string, unknown>>(req);
      sendJson(res, 200, await modelsService.probeProvider(body));
      return;
    }

    if (method === "POST" && pathname === "/api/models/discover") {
      const body = await readJsonBody<DiscoverModelsRequest & Record<string, unknown>>(req);
      sendJson(res, 200, await modelsService.discoverModels(body));
      return;
    }

    /* ------------------------------ 插件侧栏面板与 MCP App ------------------------------ */

    if (method === "GET" && pathname === "/api/panels") {
      const cwd = url.searchParams.get("cwd") || undefined;
      sendJson(res, 200, await panelsService.listPanels(cwd));
      return;
    }

    if (method === "GET" && pathname === "/api/panels/mcp/resource") {
      const serverName = url.searchParams.get("server") ?? "";
      const uri = url.searchParams.get("uri") ?? "";
      const cwd = url.searchParams.get("cwd") || undefined;
      sendJson(res, 200, await panelsService.readAdHocMcpResource(serverName, uri, cwd));
      return;
    }

    if (method === "POST" && pathname === "/api/panels/mcp/call") {
      const body = await readJsonBody<{ server?: unknown; cwd?: unknown; name?: unknown; arguments?: unknown }>(req);
      if (typeof body.server !== "string" || typeof body.name !== "string") {
        throw new ServerApiError("BAD_REQUEST", "缺少服务名或工具名", 400);
      }
      const cwd = typeof body.cwd === "string" && body.cwd.trim() ? body.cwd.trim() : undefined;
      const args =
        body.arguments && typeof body.arguments === "object" && !Array.isArray(body.arguments)
          ? (body.arguments as Record<string, unknown>)
          : undefined;
      sendJson(res, 200, await panelsService.callAdHocMcpTool(body.server, cwd, { name: body.name, arguments: args }));
      return;
    }

    const panelMcpMatch = /^\/api\/panels\/([^/]+)\/(mcp-resource|mcp-call)$/.exec(pathname);
    if (panelMcpMatch) {
      const panelId = decodeSegment(panelMcpMatch[1]!);
      const action = panelMcpMatch[2]!;
      if (action === "mcp-resource" && method === "GET") {
        const cwd = url.searchParams.get("cwd") || undefined;
        sendJson(res, 200, await panelsService.readMcpAppResource(panelId, cwd));
        return;
      }
      if (action === "mcp-call" && method === "POST") {
        const body = await readJsonBody<{ cwd?: unknown; name?: unknown; arguments?: unknown }>(req);
        if (typeof body.name !== "string") {
          throw new ServerApiError("BAD_REQUEST", "缺少工具名", 400);
        }
        const cwd = typeof body.cwd === "string" && body.cwd.trim() ? body.cwd.trim() : undefined;
        const args =
          body.arguments && typeof body.arguments === "object" && !Array.isArray(body.arguments)
            ? (body.arguments as Record<string, unknown>)
            : undefined;
        sendJson(res, 200, await panelsService.callMcpAppTool(panelId, cwd, { name: body.name, arguments: args }));
        return;
      }
    }

    /* ------------------------------ 插件与定时任务 ------------------------------ */

    if (method === "GET" && pathname === "/api/trust") {
      const cwd = url.searchParams.get("cwd");
      if (!cwd) throw new ServerApiError("BAD_REQUEST", "缺少 cwd 参数", 400);
      sendJson(res, 200, await resources.getTrust(cwd));
      return;
    }
    if (method === "POST" && pathname === "/api/trust") {
      if (req.headers["x-webui-action"] !== "confirm")
        throw new ServerApiError("BAD_REQUEST", "缺少确认", 400);
      const body = await readJsonBody<{ cwd?: unknown; trusted?: unknown }>(req);
      if (typeof body.cwd !== "string" || !body.cwd.trim()) {
        throw new ServerApiError("BAD_REQUEST", "缺少 cwd 参数", 400);
      }
      if (body.trusted !== true && body.trusted !== false && body.trusted !== null) {
        throw new ServerApiError("BAD_REQUEST", "trusted 必须为布尔值或 null", 400);
      }
      const state = await resources.setTrust(body.cwd, body.trusted);
      await reloadIdle(state.cwd);
      sendJson(res, 200, state);
      return;
    }

    if (method === "GET" && pathname === "/api/feedback") {
      const limit = parseOptionalInt(url.searchParams.get("limit")) ?? 50;
      const offset = parseOptionalInt(url.searchParams.get("offset")) ?? 0;
      if (limit < 1) {
        throw new ServerApiError("BAD_REQUEST", "limit 必须大于等于 1", 400);
      }
      if (offset < 0) {
        throw new ServerApiError("BAD_REQUEST", "offset 不能为负数", 400);
      }
      sendJson(res, 200, await feedbackService.list(limit, offset));
      return;
    }

    if (method === "POST" && pathname === "/api/feedback") {
      const body = await readJsonBody<FeedbackCreateRequest & Record<string, unknown>>(req);
      const entry = await feedbackService.create(body, version);
      sendJson(res, 201, entry);
      return;
    }

    const feedbackDeleteMatch = /^\/api\/feedback\/([^/]+)$/.exec(pathname);
    if (feedbackDeleteMatch && method === "DELETE") {
      const id = decodeSegment(feedbackDeleteMatch[1]!);
      const deleted = await feedbackService.remove(id);
      if (!deleted) throw new ServerApiError("NOT_FOUND", "反馈记录不存在", 404);
      sendJson(res, 200, { deleted: true, id });
      return;
    }

    if (method === "GET" && pathname === "/api/system/pi-runtime") {
      return sendJson(res, 200, await runtime.getStatus());
    }
    if (method === "POST" && pathname === "/api/system/pi-runtime/check") {
      piAvailabilityCache = null;
      piAvailabilityInFlight = null;
      return sendJson(res, 200, await runtime.checkForUpdates());
    }
    if (method === "GET" && pathname === "/api/extensions/gemini-purge") {
      return sendJson(res, 200, await purge.getStatus());
    }
    if (method === "POST" && (pathname === "/api/system/pi-runtime/install" || pathname === "/api/extensions/gemini-purge")) {
      if (req.headers["x-webui-action"] !== "confirm")
        throw new ServerApiError("BAD_REQUEST", "请确认操作", 400);
      const { version, action } = await readJsonBody<Record<string, unknown>>(req);
      if (pathname === "/api/system/pi-runtime/install") {
        if (version !== undefined && typeof version !== "string")
          throw new ServerApiError("BAD_REQUEST", "版本必须为字符串", 400);
        return sendJson(res, 200, await runtime.installOrUpgrade(version));
      }
      if (action !== "mount" && action !== "enable" && action !== "disable" && action !== "uninstall")
        throw new ServerApiError("BAD_REQUEST", "无效的扩展操作", 400);
      return sendJson(res, 200, await purge.applyAction(action));
    }
    if (method === "GET" && pathname === "/api/extensions/auto-update") {
      sendJson(res, 200, await resources.getAutoUpdateConfig());
      return;
    }

    if (method === "POST" && pathname === "/api/extensions/auto-update") {
      const body = await readJsonBody<
        Partial<Pick<ExtensionAutoUpdateConfig, "checkEnabled" | "autoApply" | "intervalHours">>
      >(req);
      if (body.autoApply === true && req.headers["x-webui-action"] !== "confirm") {
        throw new ServerApiError("BAD_REQUEST", "启用自动更新需要确认", 400);
      }
      const next = await resources.setAutoUpdateConfig(body);
      reschedulePluginAutoUpdate(next.intervalHours);
      sendJson(res, 200, next);
      return;
    }

    if (method === "POST" && pathname === "/api/extensions/updates/check") {
      const body = await readJsonBody<ExtensionUpdateCheckRequest & Record<string, unknown>>(req);
      const cwd = typeof body.cwd === "string" && body.cwd.trim() ? body.cwd : undefined;
      sendJson(res, 200, await resources.checkUpdates(cwd));
      return;
    }

    if (method === "POST" && pathname === "/api/extensions/updates/apply") {
      if (req.headers["x-webui-action"] !== "confirm") {
        throw new ServerApiError("BAD_REQUEST", "缺少确认", 400);
      }
      const body = await readJsonBody<ExtensionUpdateApplyRequest & Record<string, unknown>>(req);
      const cwd = typeof body.cwd === "string" && body.cwd.trim() ? body.cwd : undefined;
      const ids = Array.isArray(body.ids)
        ? body.ids.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
        : undefined;
      if (ids?.length === 0) {
        sendJson(res, 200, { appliedAt: new Date().toISOString(), updatedCount: 0, failedCount: 0, results: [] });
        return;
      }
      const result = await resources.applyUpdates({ cwd, ids });
      if (result.updatedCount > 0) {
        await mcpPool.disposeAll();
        await reloadIdle(cwd);
      }
      sendJson(res, 200, result);
      return;
    }

    if (method === "GET" && pathname === "/api/extensions") {
      sendJson(res, 200, await resources.list(url.searchParams.get("cwd") || undefined));
      return;
    }
    if (
      method === "POST" &&
      (pathname === "/api/extensions/prepare" || pathname === "/api/extensions/apply")
    ) {
      if (req.headers["x-webui-action"] !== "confirm")
        throw new ServerApiError("BAD_REQUEST", "缺少确认", 400);
      try {
        if (pathname.endsWith("/prepare")) {
          const body = await readJsonBody<
            import("../shared/index.js").ResourceChange & Record<string, unknown>
          >(req);
          sendJson(res, 200, await resources.prepare(body));
        } else {
          const { ticket } = await readJsonBody<{ ticket: string }>(req);
          const result = await resources.apply(ticket);
          if (result === "配置已更新") {
            await mcpPool.disposeAll();
            await reloadIdle();
          }
          sendJson(res, 200, { result });
        }
      } catch (e) {
        if (e instanceof ServerApiError) throw e;
        throw new ServerApiError("BAD_REQUEST", "操作失败，请检查来源、项目权限及配置格式", 400);
      }
      return;
    }

    if (method === "GET" && pathname === "/api/schedules") {
      sendJson(res, 200, sessionIndex.listSchedules());
      return;
    }

    if (method === "POST" && pathname === "/api/schedules") {
      const body = await readJsonBody<
        Omit<ScheduledTask, "id" | "nextRunAt" | "lastRunAt"> & Record<string, unknown>
      >(req);
      if (
        typeof body.name !== "string" ||
        !body.name.trim() ||
        typeof body.prompt !== "string" ||
        !body.prompt.trim() ||
        typeof body.workspacePath !== "string" ||
        !body.workspacePath.trim()
      ) {
        throw new ServerApiError("BAD_REQUEST", "定时任务名称、提示词与工作区不能为空", 400);
      }
      body.workspacePath = await pathGuard.assertAllowedWorkspace(body.workspacePath);
      if (body.writable === true && req.headers["x-webui-action"] !== "confirm")
        throw new ServerApiError("BAD_REQUEST", "需确认执行权限", 400);
      if (body.id && !sessionIndex.listSchedules().some((t) => t.id === body.id))
        throw new ServerApiError("NOT_FOUND", "任务不存在", 404);
      if (
        !["once", "interval", "daily", "weekly"].includes(body.frequency) ||
        (body.frequency === "once" && (!body.runAt || !(Date.parse(body.runAt) > Date.now()))) ||
        (body.frequency === "interval" &&
          (!Number.isInteger(body.intervalMinutes) ||
            Number(body.intervalMinutes) < 1 ||
            Number(body.intervalMinutes) > 525600)) ||
        (body.frequency === "weekly" &&
          (!Number.isInteger(body.weekday) || Number(body.weekday) < 0 || Number(body.weekday) > 6)) ||
        (["weekly", "daily"].includes(body.frequency) &&
          !/^([01]\d|2[0-3]):[0-5]\d$/.test(body.timeOfDay ?? ""))
      )
        throw new ServerApiError("BAD_REQUEST", "请检查执行时间和频率", 400);
      body.timeOfDay = body.timeOfDay ?? null;
      body.weekday = body.weekday ?? null;
      body.intervalMinutes = body.intervalMinutes ?? null;
      body.runAt = body.frequency === "once" ? new Date(body.runAt!).toISOString() : null;
      sendJson(res, 201, sessionIndex.createSchedule(body));
      return;
    }

    const scheduleRunMatch = /^\/api\/schedules\/([^/]+)\/run$/.exec(pathname);
    if (scheduleRunMatch && method === "POST") {
      const scheduleId = decodeSegment(scheduleRunMatch[1]!);
      const task = sessionIndex.listSchedules().find((item) => item.id === scheduleId);
      if (!task) {
        throw new ServerApiError("NOT_FOUND", "定时任务不存在", 404);
      }
      const id = await executeTask(task, true);
      if (!id) throw new ServerApiError("CONFLICT", "任务正在运行或启动失败，请查看执行记录", 409);
      sendJson(res, 200, { triggered: true, sessionId: id });
      return;
    }

    const scheduleMatch = /^\/api\/schedules\/([^/]+)$/.exec(pathname);
    if (scheduleMatch) {
      const scheduleId = decodeSegment(scheduleMatch[1]!);
      if (method === "PATCH") {
        const body = await readJsonBody<{ enabled?: unknown }>(req);
        if (typeof body.enabled !== "boolean") {
          throw new ServerApiError("BAD_REQUEST", "enabled 必须为布尔值", 400);
        }
        sendJson(res, 200, sessionIndex.setScheduleEnabled(scheduleId, body.enabled));
        return;
      }
      if (method === "DELETE") {
        sendJson(res, 200, sessionIndex.deleteSchedule(scheduleId));
        return;
      }
    }

    throw new ServerApiError("NOT_FOUND", "接口不存在", 404);
  };

  const httpServer = http.createServer((req, res) => {
    void (async () => {
      const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      if (reqUrl.pathname.startsWith("/api/")) {
        try {
          await handleApiRequest(req, res, reqUrl);
        } catch (err) {
          if (res.headersSent) {
            if (!res.writableEnded) res.end();
            return;
          }
          const { statusCode, body } = normalizeServerError(err);
          sendJson(res, statusCode, body);
        }
        return;
      }

      const method = (req.method ?? "GET").toUpperCase();
      if (method !== "GET" && method !== "HEAD") {
        sendJson(res, 405, { code: "BAD_REQUEST", message: "不支持的请求方法" } satisfies ApiError);
        return;
      }

      if (authRequired && token !== null) {
        const queryToken = reqUrl.searchParams.get("token");
        if (timingSafeMatch(token, queryToken)) {
          res.setHeader(
            "Set-Cookie",
            `${AUTH_COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/`,
          );
        }
      }

      try {
        await serveStaticFile(staticDir, reqUrl.pathname, method, res);
      } catch (err) {
        if (!res.headersSent) {
          const { statusCode, body } = normalizeServerError(err);
          sendJson(res, statusCode, body);
        } else if (!res.writableEnded) {
          res.end();
        }
      }
    })();
  });

  const openSockets = new Set<Duplex>();
  httpServer.on("connection", (socket) => {
    openSockets.add(socket);
    socket.once("close", () => {
      openSockets.delete(socket);
    });
  });

  httpServer.on("upgrade", (req, socket, head) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    if (reqUrl.pathname !== "/ws") {
      try {
        socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
      } catch {
        // 忽略写错误
      } finally {
        socket.destroy();
      }
      return;
    }

    if (!safeOrigin(req) || !isAuthorized(req, reqUrl)) {
      rejectUnauthorizedUpgrade(socket);
      return;
    }

    wsHub.handleUpgrade(req, socket, head, handleWsMessage);
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      httpServer.off("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      httpServer.off("error", onError);
      resolve();
    };
    httpServer.once("error", onError);
    httpServer.once("listening", onListening);
    httpServer.listen(requestedPort, host);
  });

  const dispatch = setInterval(() => {
    for (const task of sessionIndex.dueSchedules()) {
      if (task.enabled && task.nextRunAt && Date.parse(task.nextRunAt) <= Date.now())
        void executeTask(task).catch(() => console.warn("定时任务启动失败"));
    }
  }, 2000);
  dispatch.unref();

  let pluginUpdateTimer: ReturnType<typeof setInterval> | null = null;
  let pluginUpdateRunning = false;
  const runScheduledPluginCheck = async () => {
    if (pluginUpdateRunning) return;
    pluginUpdateRunning = true;
    try {
      const cfg = await resources.getAutoUpdateConfig();
      if (!cfg.checkEnabled) return;
      const globalCheck = await resources.checkUpdates(undefined).catch(() => null);
      const workspaces = sessionIndex.listWorkspaces();
      const trustedCwds: string[] = [];
      for (const ws of workspaces) {
        const trust = await resources.getTrust(ws.path).catch(() => null);
        if (trust?.trusted) {
          trustedCwds.push(trust.cwd);
          await resources.checkUpdates(ws.path).catch(() => null);
        }
      }
      await resources.pruneUpdateScopes(trustedCwds);
      if (!cfg.autoApply) return;
      const canContinue = () => workerPool.getSystemMetrics().workers.every((w) => w.status === "idle");
      let updatedAny = false;
      const scopes = globalCheck?.updateCount ? [undefined, ...trustedCwds] : trustedCwds;
      for (const cwd of scopes) {
        if (!canContinue()) break;
        const res = await resources.applyUpdates({ cwd, auto: true, canContinue }).catch(() => null);
        if (res && res.updatedCount > 0) updatedAny = true;
      }
      if (updatedAny) {
        if (canContinue()) {
          mcpDisposePending = false;
          await mcpPool.disposeAll();
          await reloadIdle(undefined, false);
        } else {
          mcpDisposePending = true;
          await reloadIdle(undefined, false);
        }
      }
    } finally {
      pluginUpdateRunning = false;
    }
  };
  const shouldEnablePluginTimer = options.enableAutoUpdateTimer ?? requestedPort !== 0;
  function reschedulePluginAutoUpdate(intervalHours: 6 | 12 | 24) {
    if (pluginUpdateTimer) {
      clearInterval(pluginUpdateTimer);
      pluginUpdateTimer = null;
    }
    if (!shouldEnablePluginTimer) return;
    pluginUpdateTimer = setInterval(() => {
      void runScheduledPluginCheck().catch((err) => console.error("插件更新检查失败", err));
    }, intervalHours * 60 * 60 * 1000);
    pluginUpdateTimer.unref();
  }
  if (shouldEnablePluginTimer) {
    void resources
      .getAutoUpdateConfig()
      .then((cfg) => reschedulePluginAutoUpdate(cfg.intervalHours))
      .catch(() => reschedulePluginAutoUpdate(12));
  }

  const updateTimer = shouldEnablePluginTimer
    ? setInterval(() => {
        void updater.tick().catch(() => { /* 检查失败保留上次错误，等待下一周期 */ });
      }, options.webUiUpdateOptions?.intervalCheckMs ?? 15 * 60_000)
    : null;
  updateTimer?.unref();

  const addr = httpServer.address();
  const actualPort = typeof addr === "object" && addr !== null ? addr.port : requestedPort;

  return {
    host,
    port: actualPort,
    url: formatServerUrl(host, actualPort),
    token,
    authRequired,
    async close(): Promise<void> {
      if (closingPromise) return closingPromise;
      closing = true;
      handoffService.dispose();
      if (updateTimer) clearInterval(updateTimer);
      updater.close();
      clearInterval(dispatch);
      if (pluginUpdateTimer) {
        clearInterval(pluginUpdateTimer);
        pluginUpdateTimer = null;
      }
      for (const id of activeTasks.keys()) finishTask(id, "已中断");
      closingPromise = (async () => {
        let timer: NodeJS.Timeout | undefined;
        await Promise.race([
          Promise.allSettled([...pendingJobNotifications]),
          new Promise<void>(resolve => { timer = setTimeout(resolve, 3000); }),
        ]);
        clearTimeout(timer);
        const closed = await Promise.allSettled([jobsService.close(), computeProbeService.close()]);
        await swarmService.disposeAll();
        if (metricsTimer) {
          clearInterval(metricsTimer);
          metricsTimer = null;
        }
        workerPool.off("rpcEvent", onRpcEvent);
        workerPool.off("workerStateChanged", onWorkerStateChanged);
        workerPool.off("metricsChanged", onMetricsChanged);

        wsHub.closeAll();

        await new Promise<void>((resolve) => {
          httpServer.close(() => resolve());
          if (typeof httpServer.closeAllConnections === "function") {
            httpServer.closeAllConnections();
          }
          for (const socket of openSockets) {
            if (!socket.destroyed) {
              socket.destroy();
            }
          }
        });

        await new Promise<void>((resolve) => {
          const bridge = internalBridgeServer;
          internalBridgeServer = null;
          internalBridgeUrl = null;
          internalBridgePromise = null;
          if (!bridge) return resolve();
          bridge.close(() => resolve());
        });
        await mcpPool.disposeAll();
        await workerPool.disposeAll();
        artifactsService.close();
        analyticsService.close();
        sessionIndex.close();
        for (const result of closed) if (result.status === "rejected") throw result.reason;
      })();
      return closingPromise;
    },
  };
}
