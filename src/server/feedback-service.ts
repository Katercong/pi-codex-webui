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
import { ServerApiError } from "./path-guard.js";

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

export function sanitizeSecretText(raw: string): string {
  return raw
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [已脱敏]")
    .replace(/\bsk-[A-Za-z0-9_-]{8,}\b/gi, "sk-[已脱敏]")
    .replace(/\bAIza[0-9A-Za-z_-]{16,}\b/g, "AIza[已脱敏]")
    .replace(
      /((["'])\b(?:api[_-]?key|access[_-]?token|token|secret|password)\2\s*:\s*)("(?:\\(?:.|$)|[^"\\])*(?:"|$)|'(?:\\(?:.|$)|[^'\\])*(?:'|$)|[^\s'"&;,}\]]+)/gi,
      (_, prefix: string, keyQuote: string, value: string) => {
        const quote = value.startsWith("'") ? "'" : value.startsWith('"') || keyQuote === '"' ? '"' : "";
        return prefix + quote + "[已脱敏]" + quote;
      },
    )
    .replace(
      /(\b(?:api[_-]?key|access[_-]?token|token|secret|password)\s*[:=]\s*)("(?:\\(?:.|$)|[^"\\])*(?:"|$)|'(?:\\(?:.|$)|[^'\\])*(?:'|$)|[^\s'"&;,]+)/gi,
      (_, prefix: string, value: string) => {
        const quote = value.startsWith("'") ? "'" : value.startsWith('"') ? '"' : "";
        return prefix + quote + "[已脱敏]" + quote;
      },
    );
}

function clampString(value: unknown, maxLen: number): string | null {
  if (typeof value !== "string") return null;
  const cleaned = sanitizeSecretText(value.replace(/\0/g, "").trim());
  if (!cleaned) return null;
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen) : cleaned;
}

function sanitizeDiagnostics(
  raw: FeedbackDiagnostics | undefined,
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
      if (!Array.isArray(parsed)) throw new Error("反馈格式无效");
      return parsed;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw new ServerApiError("INTERNAL_ERROR", "反馈存储无法读取，已阻止覆盖", 500);
    }
  }

  private async writeAll(items: FeedbackEntry[]): Promise<void> {
    await fs.mkdir(path.dirname(this.storeFile), { recursive: true });
    const tmp = `${this.storeFile}.${randomUUID()}`;
    await fs.writeFile(tmp, JSON.stringify(items, null, 2) + "\n", { flag: "wx", mode: 0o600 });
    await fs.rename(tmp, this.storeFile);
  }

  private enqueueWrite<T>(fn: () => Promise<T>): Promise<T> {
    const task = this.writeChain.then(fn);
    this.writeChain = task.then(
      () => undefined,
      () => undefined,
    );
    return task;
  }

  async list(limit = 50): Promise<FeedbackListResponse> {
    const safeLimit = Number.isFinite(limit) ? Math.max(1, Math.min(200, Math.floor(limit))) : 50;
    const all = await this.readAll();
    return {
      items: all.slice(0, safeLimit),
      total: all.length,
    };
  }

  async create(body: FeedbackCreateRequest, serverVersion: string): Promise<FeedbackEntry> {
    if (!body || typeof body !== "object") {
      throw new ServerApiError("BAD_REQUEST", "反馈内容无效", 400);
    }
    const category: FeedbackCategory = VALID_CATEGORIES.has(body.category) ? body.category : "other";
    const title = typeof body.title === "string" ? body.title.replace(/\0/g, "").trim() : "";
    const description =
      typeof body.description === "string" ? body.description.replace(/\0/g, "").trim() : "";
    const steps = typeof body.steps === "string" ? body.steps.replace(/\0/g, "").trim() : "";

    if (!title || title.length > MAX_TITLE_LEN) {
      throw new ServerApiError("BAD_REQUEST", `反馈标题长度需在 1 至 ${MAX_TITLE_LEN} 字之间`, 400);
    }
    if (!description || description.length > MAX_DESC_LEN) {
      throw new ServerApiError("BAD_REQUEST", `反馈描述长度需在 1 至 ${MAX_DESC_LEN} 字之间`, 400);
    }
    if (steps.length > MAX_STEPS_LEN) {
      throw new ServerApiError("BAD_REQUEST", `复现步骤不能超过 ${MAX_STEPS_LEN} 字`, 400);
    }

    const entry: FeedbackEntry = {
      id: randomUUID(),
      category,
      title,
      description,
      steps,
      createdAt: new Date().toISOString(),
      diagnostics: body.includeDiagnostics === false ? null : sanitizeDiagnostics(body.diagnostics, serverVersion),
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
