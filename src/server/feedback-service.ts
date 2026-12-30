/**
 * 用户反馈持久化服务（零外部依赖）：
 * 将反馈条目原子写入 `<agentDir>/feedback/items.json`，并对诊断摘要执行敏感信息脱敏。
 */

import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";

import type {
  ConnectionState,
  FeedbackCategory,
  FeedbackCreateRequest,
  FeedbackDiagnostics,
  FeedbackEntry,
  FeedbackListResponse,
  WorkerStatus,
} from "../shared/index.js";
import { sanitizeSecretText } from "../shared/index.js";
import { ServerApiError } from "./path-guard.js";

export { sanitizeSecretText };

const VALID_CATEGORIES = new Set<FeedbackCategory>(["bug", "ux", "feature", "other"]);
const VALID_CONNECTION_STATES = new Set<ConnectionState>(["connected", "reconnecting", "disconnected"]);
const VALID_WORKER_STATUSES = new Set<WorkerStatus>([
  "starting",
  "idle",
  "running",
  "compacting",
  "waitingUi",
  "error",
]);
const MAX_FEEDBACK_ITEMS = 200;
const MAX_TITLE_LEN = 120;
const MAX_DESC_LEN = 4000;
const MAX_STEPS_LEN = 2000;
const MAX_DIAG_FIELD_LEN = 300;
const MAX_RECENT_ERROR_LEN = 600;

function redactAndClamp(raw: string, maxLen: number): string {
  const redacted = sanitizeSecretText(raw);
  return redacted.length > maxLen ? redacted.slice(0, maxLen) : redacted;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function isValidStoredEntry(value: unknown): value is FeedbackEntry {
  if (!isPlainObject(value)) return false;
  if (typeof value.id !== "string" || !value.id.trim()) return false;
  if (typeof value.category !== "string" || !VALID_CATEGORIES.has(value.category as FeedbackCategory)) {
    return false;
  }
  if (typeof value.title !== "string" || !value.title.trim()) return false;
  if (typeof value.description !== "string" || !value.description.trim()) return false;
  if (typeof value.steps !== "string") return false;
  if (typeof value.createdAt !== "string" || !value.createdAt.trim()) return false;
  if (value.diagnostics !== null && !isPlainObject(value.diagnostics)) return false;
  return true;
}

function clampString(value: unknown, maxLen: number): string | null {
  if (typeof value !== "string") return null;
  const cleaned = sanitizeSecretText(value.replace(/\0/g, "").trim());
  if (!cleaned) return null;
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen) : cleaned;
}

function sanitizeDiagnostics(
  raw: FeedbackDiagnostics | null | undefined,
  serverVersion: string,
): FeedbackDiagnostics {
  const connectionState: ConnectionState =
    raw && VALID_CONNECTION_STATES.has(raw.connectionState) ? raw.connectionState : "connected";
  const workerStatus: WorkerStatus | null =
    raw?.workerStatus && VALID_WORKER_STATUSES.has(raw.workerStatus) ? raw.workerStatus : null;
  return {
    version: clampString(raw?.version, 40) ?? serverVersion,
    modelId: clampString(raw?.modelId, MAX_DIAG_FIELD_LEN),
    thinkingLevel: clampString(raw?.thinkingLevel, 32),
    connectionState,
    workerStatus,
    viewport: clampString(raw?.viewport, 40),
    userAgent: clampString(raw?.userAgent, MAX_DIAG_FIELD_LEN),
    recentError: clampString(raw?.recentError, MAX_RECENT_ERROR_LEN),
  };
}

export class FeedbackService {
  private readonly storeFile: string;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(agentDir: string) {
    this.storeFile = path.join(agentDir, "feedback", "items.json");
  }

  private async readAll(): Promise<FeedbackEntry[]> {
    try {
      const raw = await fs.readFile(this.storeFile, "utf8");
      const parsed: unknown = JSON.parse(raw);
      if (!Array.isArray(parsed) || !parsed.every(isValidStoredEntry)) {
        throw new Error("反馈格式无效");
      }
      return parsed;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw new ServerApiError("INTERNAL_ERROR", "反馈存储无法读取，已阻止覆盖", 500);
    }
  }

  private async writeAll(items: FeedbackEntry[]): Promise<void> {
    await fs.mkdir(path.dirname(this.storeFile), { recursive: true });
    const tmp = `${this.storeFile}.${randomUUID()}`;
    try {
      await fs.writeFile(tmp, JSON.stringify(items, null, 2) + "\n", { flag: "wx", mode: 0o600 });
      await fs.rename(tmp, this.storeFile);
    } catch (err) {
      await fs.unlink(tmp).catch(() => undefined);
      throw err;
    }
  }

  private enqueueWrite<T>(fn: () => Promise<T>): Promise<T> {
    const task = this.writeChain.then(fn);
    this.writeChain = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  async list(limit = 50, offset = 0): Promise<FeedbackListResponse> {
    const safeLimit = Number.isFinite(limit) ? Math.max(1, Math.min(200, Math.floor(limit))) : 50;
    const safeOffset = Number.isFinite(offset) ? Math.max(0, Math.floor(offset)) : 0;
    const all = await this.readAll();
    const items = all.slice(safeOffset, safeOffset + safeLimit);
    return {
      items,
      total: all.length,
      limit: safeLimit,
      offset: safeOffset,
      hasMore: safeOffset + items.length < all.length,
    };
  }

  async create(body: FeedbackCreateRequest, serverVersion: string): Promise<FeedbackEntry> {
    if (!isPlainObject(body)) {
      throw new ServerApiError("BAD_REQUEST", "反馈内容无效", 400);
    }
    if (typeof body.category !== "string" || !VALID_CATEGORIES.has(body.category as FeedbackCategory)) {
      throw new ServerApiError("BAD_REQUEST", "反馈类型无效", 400);
    }
    if (body.includeDiagnostics !== undefined && typeof body.includeDiagnostics !== "boolean") {
      throw new ServerApiError("BAD_REQUEST", "includeDiagnostics 必须为布尔值", 400);
    }
    if (body.steps !== undefined && typeof body.steps !== "string") {
      throw new ServerApiError("BAD_REQUEST", "复现步骤必须为字符串", 400);
    }
    if (body.diagnostics !== undefined && body.diagnostics !== null && !isPlainObject(body.diagnostics)) {
      throw new ServerApiError("BAD_REQUEST", "诊断信息格式无效", 400);
    }

    const category = body.category as FeedbackCategory;
    const rawTitle = typeof body.title === "string" ? body.title.replace(/\0/g, "").trim() : "";
    const rawDescription =
      typeof body.description === "string" ? body.description.replace(/\0/g, "").trim() : "";
    const rawSteps = typeof body.steps === "string" ? body.steps.replace(/\0/g, "").trim() : "";

    if (!rawTitle || rawTitle.length > MAX_TITLE_LEN) {
      throw new ServerApiError("BAD_REQUEST", `反馈标题长度需在 1 至 ${MAX_TITLE_LEN} 字之间`, 400);
    }
    if (!rawDescription || rawDescription.length > MAX_DESC_LEN) {
      throw new ServerApiError("BAD_REQUEST", `反馈描述长度需在 1 至 ${MAX_DESC_LEN} 字之间`, 400);
    }
    if (rawSteps.length > MAX_STEPS_LEN) {
      throw new ServerApiError("BAD_REQUEST", `复现步骤不能超过 ${MAX_STEPS_LEN} 字`, 400);
    }

    const title = redactAndClamp(rawTitle, MAX_TITLE_LEN);
    const description = redactAndClamp(rawDescription, MAX_DESC_LEN);
    const steps = redactAndClamp(rawSteps, MAX_STEPS_LEN);

    const hasDiagnosticsObject = isPlainObject(body.diagnostics);
    const shouldIncludeDiagnostics =
      body.includeDiagnostics === true || (body.includeDiagnostics !== false && hasDiagnosticsObject);

    const entry: FeedbackEntry = {
      id: randomUUID(),
      category,
      title,
      description,
      steps,
      createdAt: new Date().toISOString(),
      diagnostics: shouldIncludeDiagnostics
        ? sanitizeDiagnostics(hasDiagnosticsObject ? body.diagnostics : undefined, serverVersion)
        : null,
    };

    return this.enqueueWrite(async () => {
      const existing = await this.readAll();
      const next = [entry, ...existing].slice(0, MAX_FEEDBACK_ITEMS);
      await this.writeAll(next);
      return entry;
    });
  }

  async remove(id: string): Promise<boolean> {
    const trimmed = id.trim();
    if (!trimmed) return false;
    return this.enqueueWrite(async () => {
      const existing = await this.readAll();
      const next = existing.filter((item) => item.id !== trimmed);
      if (next.length === existing.length) return false;
      await this.writeAll(next);
      return true;
    });
  }
}
