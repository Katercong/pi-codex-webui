import { createHash, randomUUID } from "node:crypto";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { homedir as osHomedir } from "node:os";
import { isAbsolute, join, normalize, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { ServerApiError } from "./path-guard.js";

export type ImageBudgetPresetMb = 2 | 4 | 8;
export type ImageBudgetMb = number | null;
export const MIN_CUSTOM_IMAGE_BUDGET_MB = 0.5;
export const IMAGE_BUDGET_OPTIONS = [2, 4, 8] as const;
export const DEFAULT_IMAGE_BUDGET_MB: ImageBudgetMb = 4;
export interface PersistedImageBudget {
  budgetMb: ImageBudgetMb;
  pinnedBySession?: Record<string, string[]>;
}

const configPath = (dir: string) => join(dir, "webui-image-budget.json");
const defaults = (): PersistedImageBudget => ({ budgetMb: DEFAULT_IMAGE_BUDGET_MB });

export function isValidImageBudgetMb(value: unknown): value is ImageBudgetMb {
  return value === null || (typeof value === "number" && Number.isFinite(value) && value >= MIN_CUSTOM_IMAGE_BUDGET_MB);
}

export function normalizeImageBudgetMb(value: ImageBudgetMb): ImageBudgetMb {
  if (value === null || value > Number.MAX_VALUE / 100) return value;
  return Math.round(value * 100) / 100;
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function parseConfig(text: string): PersistedImageBudget {
  const cfg: unknown = JSON.parse(text);
  if (!record(cfg) || !isValidImageBudgetMb(cfg.budgetMb) ||
      Object.keys(cfg).some(key => key !== "budgetMb" && key !== "pinnedBySession")) {
    throw new Error("无效的图片上下文配置");
  }
  const pins = cfg.pinnedBySession;
  if (pins === undefined) return { budgetMb: cfg.budgetMb };
  if (!record(pins) || !Object.values(pins).every(
    (ids) => Array.isArray(ids) && ids.every((id) => typeof id === "string"),
  )) throw new Error("无效的固定图片列表");
  return { budgetMb: cfg.budgetMb, pinnedBySession: pins as Record<string, string[]> };
}

export function readImageBudgetConfigSync(agentDir: string): PersistedImageBudget {
  try {
    return parseConfig(readFileSync(configPath(agentDir), "utf8"));
  } catch {
    return defaults();
  }
}

type ConfigEntry =
  | { exists: false; config: PersistedImageBudget }
  | { exists: true; ino: number; mtimeMs: number; size: number; config: PersistedImageBudget };
const configCache = new Map<string, ConfigEntry>();

export function readImageBudgetConfigCached(agentDir: string): PersistedImageBudget {
  const file = configPath(agentDir);
  const cached = configCache.get(agentDir);
  let st;
  try {
    st = statSync(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") return defaults();
    if (cached?.exists === false) return cached.config;
    const config = defaults();
    configCache.set(agentDir, { exists: false, config });
    return config;
  }
  const { ino, mtimeMs, size } = st;
  if (cached?.exists && cached.ino === ino && cached.mtimeMs === mtimeMs && cached.size === size) {
    return cached.config;
  }
  try {
    const config = parseConfig(readFileSync(file, "utf8"));
    configCache.set(agentDir, { exists: true, ino, mtimeMs, size, config });
    return config;
  } catch {
    configCache.delete(agentDir);
    return defaults();
  }
}

export async function readImageBudgetConfig(agentDir: string): Promise<PersistedImageBudget> {
  try {
    return parseConfig(await readFile(configPath(agentDir), "utf8"));
  } catch {
    return defaults();
  }
}

export async function writeImageBudgetConfig(
  agentDir: string,
  patch: Partial<PersistedImageBudget>,
): Promise<PersistedImageBudget> {
  let cfg: PersistedImageBudget;
  try {
    cfg = parseConfig(await readFile(configPath(agentDir), "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
      throw new ServerApiError("BAD_REQUEST", "图片上下文配置文件损坏，拒绝覆盖", 400);
    }
    cfg = defaults();
  }
  if (patch.budgetMb !== undefined) {
    if (!isValidImageBudgetMb(patch.budgetMb)) throw new ServerApiError("BAD_REQUEST", "无效的图片上下文上限", 400);
    cfg.budgetMb = normalizeImageBudgetMb(patch.budgetMb);
  }
  if (patch.pinnedBySession !== undefined) cfg.pinnedBySession = patch.pinnedBySession;
  await mkdir(agentDir, { recursive: true });
  const file = configPath(agentDir);
  const tmp = file + "." + randomUUID() + ".tmp";
  try {
    await writeFile(tmp, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    await rename(tmp, file);
  } finally {
    await unlink(tmp).catch(() => {});
  }
  return cfg;
}

export function getPinnedForSession(cfg: PersistedImageBudget, sessionId: string | undefined): Set<string> {
  const ids = sessionId && cfg.pinnedBySession?.[sessionId];
  return new Set(Array.isArray(ids) ? ids : []);
}

const EMPTY_DATA_URI_RE = /^data:[^,]*;base64,\s*$/i;
const EXTERNAL_SCHEME_RE = /^(?:https?:\/\/|blob:|file:\/\/)/i;
const BASE64_CHARS_RE = /^[A-Za-z0-9+/=\r\n\t ]+$/;
const ALPHA_PATH_RE = /^\/[a-z]+(?:\/[a-z]+)*$/i;

export function isExternalImageRef(data: string): boolean {
  const trimmed = data.trim();
  if (!trimmed) return false;
  if (/^data:/i.test(trimmed)) return false;
  if (EXTERNAL_SCHEME_RE.test(trimmed)) return true;
  if (!trimmed.startsWith("/")) return false;
  if (/^\/api\//i.test(trimmed)) return true;
  if (trimmed.startsWith("/9j/")) return false;
  if (!BASE64_CHARS_RE.test(trimmed)) return true;
  const compact = trimmed.replace(/\s+/g, "");
  if (ALPHA_PATH_RE.test(compact)) return true;
  if (compact.length < 16 && compact.length % 4 !== 0) return true;
  return false;
}

export function hasInlineImages(messages: readonly Message[]): boolean {
  for (const { role, content } of messages) {
    if ((role !== "user" && role !== "toolResult") || !Array.isArray(content)) continue;
    for (const block of content) {
      if (block?.type !== "image") continue;
      const data = block.data;
      if (typeof data !== "string" || !data.trim().length) continue;
      if (isExternalImageRef(data) || EMPTY_DATA_URI_RE.test(data.trim())) continue;
      return true;
    }
  }
  return false;
}

function rawData(data: string): string {
  return data.trim().replace(/^data:[^,]*;base64,/i, "");
}

function inferMimeType(raw: string, declared?: unknown): string {
  if (typeof declared === "string" && declared.trim()) return declared;
  if (raw.startsWith("/9j/")) return "image/jpeg";
  if (raw.startsWith("UklGR")) return "image/webp";
  return "image/png";
}

export function imageHash(base64Data: string): string {
  return createHash("sha256").update(rawData(base64Data)).digest("hex").slice(0, 16);
}

export interface ImageCompressResult {
  data: string;
  mimeType: string;
}
export type ImageCompressor = (
  base64: string, mimeType: string, opts: { maxDim: number; targetMaxBytes: number },
) => Promise<ImageCompressResult | null>;

export interface ImageBudgetOptions {
  budgetMb: ImageBudgetMb;
  pinnedIds?: ReadonlySet<string>;
  compressImage?: ImageCompressor;
  cache?: Map<string, ImageCompressResult>;
  maxKeptImages?: number;
  maxCacheEntries?: number;
  extraOverheadBytes?: number;
  overrideBudgetBytes?: number;
  overrideMaxKeptImages?: number;
  degradedMode?: "backoff" | "emergency";
}

export interface ImageBudgetStats {
  unlimited?: boolean;
  totalImages: number;
  keptImages: number;
  omittedImages: number;
  keptBytes: number;
  originalBytes: number;
  compressedCount: number;
  budgetBytes: number;
  nonImageBytes?: number;
  ephemeralOmitted?: number;
  degraded?: "backoff" | "emergency";
  extraOverheadBytes?: number;
  lastTurn?: number;
}

const MB = 1024 * 1024;
export const DEFAULT_PROTOCOL_OVERHEAD_BYTES = 256 * 1024;
function formatMb(bytes: number): string {
  return (bytes / MB).toFixed(1) + " MB";
}

export function formatImageBudgetStatus(stats: ImageBudgetStats): string {
  if (stats.degraded === "emergency" && stats.keptImages === 0) {
    return `已紧急省略 ${stats.omittedImages} 张图`;
  }
  if (!stats.totalImages) return "";
  const status = `带图 ${stats.keptImages} 张 · 约 ${formatMb(stats.keptBytes)}`;
  if (stats.unlimited && !stats.degraded) return status + " · 不限";
  const withOmitted = stats.omittedImages ? status + ` · 已省略 ${stats.omittedImages} 张` : status;
  return stats.degraded === "backoff" ? withOmitted + " · 已降载" : withOmitted;
}

interface Message {
  role?: string;
  content?: unknown;
  toolCallId?: string;
  summary?: unknown;
  command?: unknown;
  output?: unknown;
}

interface Candidate {
  msgIndex: number;
  blockIndex: number;
  turn: number;
  assistantStep: number;
  user: boolean;
  sourcePath?: string;
  hash: string;
  raw: string;
  mimeType: string;
  bytes: number;
  compressed?: ImageCompressResult;
}

function toolPath(block: Record<string, unknown>): string | undefined {
  for (const args of [block.args, block.arguments, block.input]) {
    if (!record(args)) continue;
    for (const key of ["path", "file", "filePath", "filename"]) {
      const value = args[key];
      if (typeof value === "string" && value.trim()) return value.trim();
    }
  }
}

export function countUserTurns(messages: readonly Message[]): number {
  let turn = -1;
  for (const msg of messages) {
    if (msg.role === "user") turn++;
  }
  return turn;
}

function extractLastUserText(messages: readonly Message[]): string {
  let lastUserText = "";
  for (const msg of messages) {
    if (msg.role !== "user") continue;
    if (typeof msg.content === "string") {
      lastUserText = msg.content;
    } else if (Array.isArray(msg.content)) {
      lastUserText = msg.content
        .filter((b): b is { type?: string; text?: string } => Boolean(b && typeof b === "object"))
        .filter((b) => b.type === "text" && typeof b.text === "string")
        .map((b) => b.text!)
        .join("\n");
    } else {
      lastUserText = "";
    }
  }
  return lastUserText;
}

export function computeTurnSignature(messages: readonly Message[]): string {
  let lastTurn = -1;
  let hasCompaction = false;
  for (const msg of messages) {
    if (msg.role === "compactionSummary" || msg.role === "branchSummary") {
      hasCompaction = true;
    } else if (msg.role === "user") {
      lastTurn += 1;
    }
  }
  const digest = createHash("sha256").update(extractLastUserText(messages)).digest("hex").slice(0, 12);
  return `${hasCompaction ? 1 : 0}:${lastTurn}:${digest}`;
}

export function computeLoopGuardTurnSignature(messages: readonly Message[]): string {
  const digest = createHash("sha256").update(extractLastUserText(messages)).digest("hex").slice(0, 12);
  return digest;
}

function scan(messages: readonly Message[]) {
  let turn = -1;
  let assistantStep = -1;
  let lastCompactionIndex = -1;
  const paths = new Map<string, string>();
  const images: Candidate[] = [];
  messages.forEach(({ role, content, toolCallId }, msgIndex) => {
    const user = role === "user";
    if (user) turn++;
    if (role === "assistant") assistantStep++;
    if (role === "compactionSummary" || role === "branchSummary") {
      lastCompactionIndex = msgIndex;
      return;
    }
    if (!Array.isArray(content)) return;
    if (role === "assistant") {
      for (const block of content) {
        if (block?.type !== "toolCall" && block?.type !== "tool-call") continue;
        const id = block.id ?? block.toolCallId;
        const path = toolPath(block);
        if (typeof id === "string" && path) paths.set(id, path);
      }
      return;
    }
    if (!user && role !== "toolResult") return;
    const text = content.filter((b) => b?.type === "text" && typeof b.text === "string")
      .map((b) => b.text).join("\n");
    const uploads = text.split("[已上传文件]").slice(1).join("\n").split(/\r?\n/)
      .filter((line) => line.startsWith("- "))
      .map((line) => line.split(" | ").slice(3).join(" | ").trim());
    const fallback = /(?:^|[\s"'（(：:])((?:[A-Za-z]:)?[^\s"'<>]+?\.(?:png|jpe?g|webp|gif|bmp))(?=$|[\s"'）),，。;:])/i;
    const toolSource = user ? undefined : paths.get(toolCallId ?? "") ?? text.match(fallback)?.[1];
    let ordinal = 0;
    content.forEach((block, blockIndex) => {
      if (block?.type !== "image" || typeof block.data !== "string") return;
      const sourcePath = user ? uploads[ordinal++] : toolSource;
      if (!block.data.trim() || isExternalImageRef(block.data)) return;
      const raw = rawData(block.data);
      if (!raw) return;
      const declaredMime = typeof block.mimeType === "string" && block.mimeType.trim()
        ? block.mimeType
        : block.data.trim().match(/^data:([^;,]+)/i)?.[1];
      images.push({
        msgIndex, blockIndex, turn, assistantStep, user, sourcePath, raw,
        hash: imageHash(raw), bytes: Buffer.byteLength(raw),
        mimeType: inferMimeType(raw, declaredMime),
      });
    });
  });
  return { images, lastTurn: turn, lastCompactionIndex, hasCompactionSummary: lastCompactionIndex >= 0 };
}

export function estimateNonImageBytes(messages: readonly Message[]): number {
  let bytes = 0;
  for (const msg of messages) {
    if (typeof msg.summary === "string") bytes += Buffer.byteLength(msg.summary);
    if (typeof msg.command === "string") bytes += Buffer.byteLength(msg.command);
    if (typeof msg.output === "string") bytes += Buffer.byteLength(msg.output);
    if (typeof msg.content === "string") {
      bytes += Buffer.byteLength(msg.content);
      continue;
    }
    if (!Array.isArray(msg.content)) continue;
    for (const block of msg.content) {
      if (!block || typeof block !== "object") continue;
      const rec = block as Record<string, unknown>;
      if (rec.type === "image") continue;
      if (typeof rec.text === "string") bytes += Buffer.byteLength(rec.text);
      else if (typeof rec.thinking === "string") bytes += Buffer.byteLength(rec.thinking);
      else {
        try {
          bytes += Buffer.byteLength(JSON.stringify(rec));
        } catch {
          // 忽略不可序列化块
        }
      }
    }
  }
  return bytes;
}

async function compress(img: Candidate, options: ImageBudgetOptions, maxDim: number, targetMaxBytes: number) {
  const { cache, compressImage, maxCacheEntries = 64 } = options;
  if (!compressImage) return;
  const key = `${img.hash}:${maxDim}:${targetMaxBytes}`;
  let result = cache?.get(key);
  if (!result) {
    try {
      result = await compressImage(img.raw, img.mimeType, { maxDim, targetMaxBytes }) ?? undefined;
    } catch {
      return;
    }
  }
  if (!result?.data) return;
  const data = rawData(result.data);
  const bytes = Buffer.byteLength(data);
  if (!bytes || bytes >= img.bytes) return;
  img.compressed = { data, mimeType: result.mimeType };
  img.bytes = bytes;
  if (cache) {
    cache.delete(key);
    cache.set(key, img.compressed);
    while (cache.size > Math.max(0, maxCacheEntries)) cache.delete(cache.keys().next().value!);
  }
}

function formatOmittedPlaceholder(
  sourcePath: string | undefined,
  reason: "emergency" | "backoff" | "duplicate" | "duplicateEvicted" | "turnCap" | "history",
): string {
  if (reason === "emergency" || reason === "backoff") {
    return sourcePath
      ? `[图片因请求体上限已省略 · 路径: ${sourcePath} · 请勿重复 read，请先基于已有信息作答或缩小对比范围]`
      : "[图片因请求体上限已省略 · 请勿重复读取，请先基于已有信息作答]";
  }
  if (reason === "duplicate") {
    return sourcePath
      ? `[重复读取的旧图副本已省略 · 路径: ${sourcePath} · 最新版本已保留在上下文中，请勿重复 read]`
      : "[重复读取的旧图副本已省略 · 最新版本已保留，请勿重复读取]";
  }
  if (reason === "duplicateEvicted") {
    return sourcePath
      ? `[重复读取的旧图副本已省略 · 路径: ${sourcePath} · 请勿重复 read 同一文件，请基于已读信息作答或改用拼图对比]`
      : "[重复读取的旧图副本已省略 · 请勿重复读取，请基于已读信息作答]";
  }
  if (reason === "turnCap") {
    return sourcePath
      ? `[当前回合图片已达上下文上限而省略 · 路径: ${sourcePath} · 请勿重复 read 同一文件，请基于已读信息作答或改用拼图对比]`
      : "[当前回合图片已达上下文上限而省略 · 请勿重复读取，请基于已读信息作答]";
  }
  return sourcePath
    ? `[历史回合图片已省流省略 · 路径: ${sourcePath} · 如未必要请勿重复 read]`
    : "[历史回合图片已省流省略 · 请优先基于已有上下文作答]";
}

export const MAX_SAME_TURN_IMAGE_READS = 2;

function extractInputPath(input: Record<string, unknown> | undefined): string | undefined {
  if (!input) return undefined;
  for (const key of ["path", "file", "filePath", "filename"]) {
    const value = input[key];
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

function defaultCanonicalizePath(resolvedPath: string): string {
  try {
    return realpathSync(resolvedPath);
  } catch {
    return resolvedPath;
  }
}

function resolveReadInputPath(
  input: Record<string, unknown> | undefined,
  cwd: string | undefined,
  home: string,
  canonicalize: (resolvedPath: string) => string,
): { rawPath: string; resolvedPath: string } | null {
  const rawPath = extractInputPath(input);
  if (!rawPath) return null;
  let normalizedRaw = rawPath;
  if (/^file:\/\//i.test(rawPath)) {
    try {
      normalizedRaw = fileURLToPath(rawPath);
    } catch {
      // Keep rawPath fallback if URL is malformed
    }
  }
  const expanded =
    normalizedRaw === "~"
      ? home
      : normalizedRaw.startsWith("~/")
        ? join(home, normalizedRaw.slice(2))
        : normalizedRaw;
  const absPath = isAbsolute(expanded) ? resolve(expanded) : resolve(cwd || process.cwd(), expanded);
  return { rawPath, resolvedPath: canonicalize(absPath) };
}

function defaultStatStamp(resolvedPath: string): string | null {
  try {
    const st = statSync(resolvedPath);
    return `${st.mtimeMs}:${st.size}`;
  } catch {
    return null;
  }
}

export class ImageReadLoopGuard {
  private readonly maxReads: number;
  private readonly statPath: (resolvedPath: string) => string | null;
  private readonly canonicalizePath: (resolvedPath: string) => string;
  private readonly getHomeDir: () => string;
  private lastTurnSignature: string | undefined;
  private readonly turnPathRecords = new Map<string, { count: number; stamp: string | null; rawPath: string }>();
  private readonly turnHashCounts = new Map<string, number>();
  private readonly inFlightReads = new Map<string, { resolvedPath: string; stamp: string | null }>();

  constructor(options?: {
    maxReads?: number;
    statPath?: (resolvedPath: string) => string | null;
    canonicalizePath?: (resolvedPath: string) => string;
    homedir?: () => string;
  }) {
    this.maxReads = Math.max(1, Math.floor(options?.maxReads ?? MAX_SAME_TURN_IMAGE_READS));
    this.statPath = options?.statPath ?? defaultStatStamp;
    this.canonicalizePath = options?.canonicalizePath ?? defaultCanonicalizePath;
    this.getHomeDir = options?.homedir ?? osHomedir;
  }

  resetTurn(): void {
    this.turnPathRecords.clear();
    this.turnHashCounts.clear();
    this.inFlightReads.clear();
  }

  syncTurnSignature(signature: string): void {
    // A new context hook marks the start of the next model step, so any lingering in-flight
    // tool_call reservations from an aborted/cancelled previous step can be safely cleared.
    this.inFlightReads.clear();
    if (this.lastTurnSignature !== undefined && this.lastTurnSignature !== signature) {
      this.resetTurn();
    }
    this.lastTurnSignature = signature;
  }

  private countInFlightForPath(resolvedPath: string, stamp: string | null): number {
    let n = 0;
    for (const entry of this.inFlightReads.values()) {
      if (entry.resolvedPath === resolvedPath && entry.stamp === stamp) n++;
    }
    return n;
  }

  checkBeforeRead(
    toolName: string,
    input: Record<string, unknown> | undefined,
    cwd?: string,
    toolCallId?: string,
  ): { block: true; reason: string } | undefined {
    if (toolName !== "read") return undefined;
    const resolved = resolveReadInputPath(input, cwd, this.getHomeDir(), this.canonicalizePath);
    if (!resolved) return undefined;
    const stamp = this.statPath(resolved.resolvedPath);
    const rec = this.turnPathRecords.get(resolved.resolvedPath);
    if (!rec) {
      if (toolCallId) {
        this.inFlightReads.set(toolCallId, { resolvedPath: resolved.resolvedPath, stamp });
      }
      return undefined;
    }
    // Unverifiable file stat (null) must not permanently hard-block at tool_call; rely on tool_result hash guard.
    if (rec.stamp === null || stamp === null) {
      if (rec.stamp === null && stamp !== null) {
        this.turnPathRecords.delete(resolved.resolvedPath);
      }
      if (toolCallId) {
        this.inFlightReads.set(toolCallId, { resolvedPath: resolved.resolvedPath, stamp });
      }
      return undefined;
    }
    if (stamp !== rec.stamp) {
      this.turnPathRecords.delete(resolved.resolvedPath);
      if (toolCallId) {
        this.inFlightReads.set(toolCallId, { resolvedPath: resolved.resolvedPath, stamp });
      }
      return undefined;
    }
    const inFlight = this.countInFlightForPath(resolved.resolvedPath, stamp);
    if (rec.count + inFlight >= this.maxReads) {
      return {
        block: true,
        reason: `当前回合已重复读取同一未变更图片 ${rec.rawPath}（${rec.count + inFlight} 次），已触发防循环熔断。请勿继续重复 read 同一文件，请直接基于已获取的视觉信息作答，或先将多张候选图拼成一张对比图后再一次性查看。`,
      };
    }
    if (toolCallId) {
      this.inFlightReads.set(toolCallId, { resolvedPath: resolved.resolvedPath, stamp });
    }
    return undefined;
  }

  inspectToolResult(
    toolName: string,
    input: Record<string, unknown> | undefined,
    content: unknown,
    cwd?: string,
    isError?: boolean,
    toolCallId?: string,
  ): { replaced: boolean; content?: Array<Record<string, unknown>> } {
    const preRead = toolCallId ? this.inFlightReads.get(toolCallId) : undefined;
    if (toolCallId) this.inFlightReads.delete(toolCallId);

    if (toolName !== "read" || isError || !Array.isArray(content)) {
      return { replaced: false };
    }
    const inlineImageIndices: Array<{ index: number; hash: string }> = [];
    for (let i = 0; i < content.length; i++) {
      const block = content[i];
      if (!record(block) || block.type !== "image" || typeof block.data !== "string") continue;
      if (!block.data.trim() || isExternalImageRef(block.data) || EMPTY_DATA_URI_RE.test(block.data.trim())) {
        continue;
      }
      const raw = rawData(block.data);
      if (!raw) continue;
      inlineImageIndices.push({ index: i, hash: imageHash(raw) });
    }
    if (inlineImageIndices.length === 0) return { replaced: false };

    const resolved = resolveReadInputPath(input, cwd, this.getHomeDir(), this.canonicalizePath);
    let pathExceeded = false;
    if (resolved) {
      const postStamp = this.statPath(resolved.resolvedPath);
      const mutatedMidRead =
        preRead !== undefined &&
        preRead.resolvedPath === resolved.resolvedPath &&
        preRead.stamp !== null &&
        postStamp !== null &&
        preRead.stamp !== postStamp;

      if (mutatedMidRead) {
        // File changed between tool_call and tool_result; do not credit stale V1 image against V2's budget.
        this.turnPathRecords.delete(resolved.resolvedPath);
      } else {
        const effectiveStamp = preRead?.resolvedPath === resolved.resolvedPath ? preRead.stamp : postStamp;
        const existing = this.turnPathRecords.get(resolved.resolvedPath);
        if (effectiveStamp === null) {
          this.turnPathRecords.set(resolved.resolvedPath, {
            count: existing && existing.stamp === null ? existing.count + 1 : 1,
            stamp: null,
            rawPath: resolved.rawPath,
          });
        } else {
          const reset = !existing || existing.stamp !== effectiveStamp;
          const nextCount = reset ? 1 : existing.count + 1;
          this.turnPathRecords.set(resolved.resolvedPath, {
            count: nextCount,
            stamp: effectiveStamp,
            rawPath: resolved.rawPath,
          });
          pathExceeded = nextCount > this.maxReads;
        }
      }
    }

    const displayPath = resolved?.rawPath ?? "原文件";
    let nextContent: Array<Record<string, unknown>> | null = null;
    for (const item of inlineImageIndices) {
      const nextHashCount = (this.turnHashCounts.get(item.hash) ?? 0) + 1;
      this.turnHashCounts.set(item.hash, nextHashCount);
      if (pathExceeded || nextHashCount > this.maxReads) {
        if (!nextContent) nextContent = content.slice() as Array<Record<string, unknown>>;
        nextContent[item.index] = {
          type: "text",
          text: `[已触发同回合重复读图熔断 · 路径: ${displayPath} · 相同图片本回合已读取多次，已省略重复图片数据以避免上下文与会话膨胀，请直接基于已有信息作答或改用拼图对比]`,
        };
      }
    }
    return nextContent ? { replaced: true, content: nextContent } : { replaced: false };
  }
}

export async function applyImageBudget<T extends Message>(
  messages: readonly T[], options: ImageBudgetOptions,
): Promise<{ messages: T[]; changed: boolean; stats: ImageBudgetStats }> {
  const { images, lastTurn, lastCompactionIndex, hasCompactionSummary } = scan(messages);
  const nonImageBytes = estimateNonImageBytes(messages);
  const extraOverheadBytes = Math.max(0, Math.floor(options.extraOverheadBytes ?? 0));
  const originalBytes = images.reduce((n, img) => n + img.bytes, 0);
  const hasOverride = options.overrideBudgetBytes !== undefined;

  if (!hasOverride && options.budgetMb === null) {
    return {
      messages: messages as T[], changed: false,
      stats: {
        totalImages: images.length, keptImages: images.length, omittedImages: 0,
        keptBytes: originalBytes, originalBytes, compressedCount: 0, budgetBytes: Number.POSITIVE_INFINITY,
        nonImageBytes, extraOverheadBytes, ephemeralOmitted: 0, unlimited: true, lastTurn,
      },
    };
  }

  const emergencyZero = hasOverride && (
    Math.max(0, Math.floor(options.overrideBudgetBytes!)) === 0 ||
    options.overrideMaxKeptImages === 0
  );
  if (emergencyZero) {
    const degraded = options.degradedMode ?? "emergency";
    let next = messages as T[];
    for (const img of images) {
      const { msgIndex, blockIndex, sourcePath } = img;
      if (next === messages) next = messages.slice();
      if (next[msgIndex] === messages[msgIndex]) {
        next[msgIndex] = { ...messages[msgIndex], content: (messages[msgIndex].content as unknown[]).slice() };
      }
      const blocks = next[msgIndex].content as Record<string, unknown>[];
      blocks[blockIndex] = {
        type: "text",
        text: formatOmittedPlaceholder(sourcePath, "emergency"),
      };
    }
    return {
      messages: next, changed: next !== messages,
      stats: {
        totalImages: images.length, keptImages: 0, omittedImages: images.length,
        keptBytes: 0, originalBytes, compressedCount: 0, budgetBytes: 0,
        nonImageBytes, extraOverheadBytes, ephemeralOmitted: 0, degraded, lastTurn,
      },
    };
  }

  const totalNonImage = nonImageBytes + extraOverheadBytes;
  const HEADROOM_STEP = 128 * 1024;
  const reservedNonImageBytes = totalNonImage > 0 ? Math.ceil(totalNonImage / HEADROOM_STEP) * HEADROOM_STEP : 0;
  const configuredRawBudgetBytes = options.budgetMb === null ? Number.POSITIVE_INFINITY : options.budgetMb * MB;
  const configuredRemainingBytes = options.budgetMb === null
    ? Number.POSITIVE_INFINITY
    : Math.max(0, configuredRawBudgetBytes - reservedNonImageBytes);
  const rawBudgetBytes = hasOverride
    ? Math.max(0, Math.floor(options.overrideBudgetBytes!))
    : configuredRawBudgetBytes;
  const budgetBytes = hasOverride
    ? Math.min(rawBudgetBytes, configuredRemainingBytes)
    : configuredRemainingBytes;
  const degraded = hasOverride ? (options.degradedMode ?? "backoff") : options.degradedMode;

  function tier(img: Candidate) {
    const pins = options.pinnedIds;
    if (pins?.has(img.hash) || (img.sourcePath && pins?.has(img.sourcePath))) return 3;
    if (img.turn >= Math.max(0, lastTurn - 1)) return 2;
    return !hasCompactionSummary && img.turn === 0 && img.user ? 1 : 0;
  }

  // 压缩边界前的未固定图片与早于当前用户回合的临时看图立即淘汰；当前回合内仅去重旧副本，避免多图对比触发重读循环。
  const omitted = new Set<Candidate>();
  const duplicateOmitted = new Set<Candidate>();
  for (const img of images) {
    if (hasCompactionSummary && img.msgIndex < lastCompactionIndex && tier(img) < 3) {
      omitted.add(img);
    }
  }
  const temporary = images.filter((img) => !img.user && tier(img) < 3 && !omitted.has(img));
  const currentTurnTemp: Candidate[] = [];
  for (const img of temporary) {
    if (img.turn < lastTurn) {
      omitted.add(img);
    } else {
      currentTurnTemp.push(img);
    }
  }
  currentTurnTemp.sort((a, b) => b.msgIndex - a.msgIndex || b.blockIndex - a.blockIndex);
  const normalizeDedupPath = (p: string): string => normalize(p.trim());
  const seenPathToMsg = new Map<string, number>();
  const seenHashes = new Set<string>();
  for (const img of currentTurnTemp) {
    const normPath = img.sourcePath ? normalizeDedupPath(img.sourcePath) : undefined;
    const newerMsgForPath = normPath ? seenPathToMsg.get(normPath) : undefined;
    const isOlderPathCopy = newerMsgForPath !== undefined && newerMsgForPath !== img.msgIndex;
    const isDuplicateHash = seenHashes.has(img.hash);
    // Track path across distinct messages independently of hash dedup so chains like
    // a.png(V1) -> a.png(V2) -> b.png(V2) also retire stale a.png(V1).
    if (normPath && newerMsgForPath === undefined) {
      seenPathToMsg.set(normPath, img.msgIndex);
    }
    if (isOlderPathCopy || isDuplicateHash) {
      omitted.add(img);
      duplicateOmitted.add(img);
    } else {
      seenHashes.add(img.hash);
    }
  }
  const ephemeralOmitted = omitted.size;

  const active = images.filter((img) => !omitted.has(img));
  const preset = hasOverride ? undefined : IMAGE_BUDGET_OPTIONS.find(value => value === options.budgetMb);
  const maxKeptImages = hasOverride
    ? (options.overrideMaxKeptImages ?? options.maxKeptImages ?? 4)
    : (options.maxKeptImages ??
      (preset === undefined ? Number.POSITIVE_INFINITY : { 2: 6, 4: 8, 8: 12 }[preset]));
  const crowded = preset !== undefined && active.length >= 6;
  if (options.compressImage && budgetBytes > 0) {
    const proactiveThreshold = hasOverride ? 160 * 1024 : (crowded ? 220 : 300) * 1024;
    const proactiveMaxDim = hasOverride || crowded ? 1280 : 1536;
    const proactiveTarget = hasOverride ? 180 * 1024 : (crowded ? 200 : 280) * 1024;
    for (const img of active) {
      if (img.bytes > proactiveThreshold) {
        await compress(img, options, proactiveMaxDim, proactiveTarget);
      }
    }
  }

  const total = () => active.reduce((n, img) => n + img.bytes, 0);
  let keptBytes = total();
  if (options.compressImage && keptBytes > budgetBytes && budgetBytes > 0) {
    const count = Math.max(1, Math.min(active.length, maxKeptImages));
    const minTarget = hasOverride ? 64 * 1024 : 96 * 1024;
    const factor = hasOverride ? 0.8 : 0.85;
    const tightTarget = Math.max(minTarget, Math.floor((budgetBytes / count) * factor));
    for (const img of active) {
      if (img.bytes > tightTarget) await compress(img, options, 1024, tightTarget);
    }
    keptBytes = total();
  }

  if (keptBytes > budgetBytes || active.length > maxKeptImages) {
    let keptCount = 0;
    const targetBytes = hasOverride
      ? budgetBytes
      : Math.min(budgetBytes, Math.max(256 * 1024, Math.floor(budgetBytes * 0.75)));
    active.sort((a, b) => tier(b) - tier(a) || Number(b.user) - Number(a.user)
      || b.msgIndex - a.msgIndex || b.blockIndex - a.blockIndex);
    keptBytes = 0;
    for (const img of active) {
      const limit = tier(img) >= 2 ? budgetBytes : targetBytes;
      if (keptCount < maxKeptImages && keptBytes + img.bytes <= limit) {
        keptCount++;
        keptBytes += img.bytes;
      } else omitted.add(img);
    }
    if (
      !hasOverride &&
      !keptBytes &&
      budgetBytes > 0 &&
      active.length &&
      active[0].bytes <= Math.floor(budgetBytes * 1.25) &&
      totalNonImage + active[0].bytes <= rawBudgetBytes
    ) {
      omitted.delete(active[0]);
      keptBytes = active[0].bytes;
    }
  }

  const keptHashes = new Set<string>();
  const keptPaths = new Set<string>();
  for (const img of images) {
    if (omitted.has(img)) continue;
    keptHashes.add(img.hash);
    if (img.sourcePath) keptPaths.add(normalizeDedupPath(img.sourcePath));
  }

  let next = messages as T[];
  let compressedCount = 0;
  for (const img of images) {
    const { msgIndex, blockIndex, compressed, sourcePath } = img;
    const isOmitted = omitted.has(img);
    if (compressed && !isOmitted) compressedCount++;
    if (!compressed && !isOmitted) continue;
    if (next === messages) next = messages.slice();
    if (next[msgIndex] === messages[msgIndex]) {
      next[msgIndex] = { ...messages[msgIndex], content: (messages[msgIndex].content as unknown[]).slice() };
    }
    const blocks = next[msgIndex].content as Record<string, unknown>[];
    const hasKeptReplacement =
      keptHashes.has(img.hash) || (sourcePath !== undefined && keptPaths.has(normalizeDedupPath(sourcePath)));
    blocks[blockIndex] = isOmitted ? {
      type: "text",
      text: formatOmittedPlaceholder(
        sourcePath,
        hasOverride
          ? "backoff"
          : duplicateOmitted.has(img)
            ? hasKeptReplacement
              ? "duplicate"
              : "duplicateEvicted"
            : img.turn === lastTurn
              ? "turnCap"
              : "history",
      ),
    } : { ...blocks[blockIndex], ...compressed };
  }
  return {
    messages: next, changed: next !== messages,
    stats: {
      totalImages: images.length, keptImages: images.length - omitted.size,
      omittedImages: omitted.size, keptBytes, originalBytes, compressedCount,
      budgetBytes, nonImageBytes, extraOverheadBytes, ephemeralOmitted, lastTurn,
      ...(degraded ? { degraded } : {}),
    },
  };
}

export function isPayloadFailureStatus(status: number | undefined): boolean {
  return status === 413 || status === 502;
}

const PAYLOAD_TOO_LARGE_RE = /\b413\b|payload too large|request entity too large|entity too large|body too large|content too large/i;
const BAD_GATEWAY_RE = /\b502\b|bad gateway/i;

export function isPayloadFailureErrorMessage(
  errorMessage: string | undefined,
): { matched: boolean; status?: number } {
  if (!errorMessage) return { matched: false };
  if (PAYLOAD_TOO_LARGE_RE.test(errorMessage)) return { matched: true, status: 413 };
  if (BAD_GATEWAY_RE.test(errorMessage)) return { matched: true, status: 502 };
  return { matched: false };
}

export interface InspectedPayloadStats {
  payloadBytes: number;
  imageCount: number;
  imageBase64Bytes: number;
}

export function inspectProviderPayload(payload: unknown): InspectedPayloadStats {
  let payloadBytes = 0;
  try {
    const serialized = JSON.stringify(payload);
    payloadBytes = typeof serialized === "string" ? Buffer.byteLength(serialized, "utf8") : 0;
  } catch {
    payloadBytes = 0;
  }

  let imageCount = 0;
  let imageBase64Bytes = 0;
  const seen = new WeakSet<object>();

  const countImage = (value: unknown) => {
    if (typeof value !== "string") return;
    const trimmed = value.trim();
    if (!trimmed || isExternalImageRef(trimmed) || EMPTY_DATA_URI_RE.test(trimmed)) return;
    const raw = rawData(trimmed);
    if (!raw) return;
    imageCount += 1;
    imageBase64Bytes += Buffer.byteLength(raw, "utf8");
  };

  const walk = (node: unknown) => {
    if (!node || typeof node !== "object") return;
    if (seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const item of node) walk(item);
      return;
    }
    const rec = node as Record<string, unknown>;
    if (rec.type === "image_url" || rec.type === "input_image") {
      const iu = rec.image_url;
      if (typeof iu === "string") countImage(iu);
      else if (record(iu) && typeof iu.url === "string") countImage(iu.url);
    } else if (rec.type === "image") {
      if (typeof rec.data === "string") countImage(rec.data);
      else if (record(rec.source) && rec.source.type === "base64" && typeof rec.source.data === "string") {
        countImage(rec.source.data);
      }
    }
    if (record(rec.inlineData) && typeof rec.inlineData.data === "string") {
      countImage(rec.inlineData.data);
    }
    if (record(rec.inline_data) && typeof rec.inline_data.data === "string") {
      countImage(rec.inline_data.data);
    }
    for (const value of Object.values(rec)) {
      if (value && typeof value === "object") walk(value);
    }
  };

  walk(payload);
  return { payloadBytes, imageCount, imageBase64Bytes };
}

export interface RecoveryAttemptSnapshot {
  seq: number;
  configKey: string;
  configuredBudgetMb: ImageBudgetMb;
  imageCount: number;
  imageBytes: number;
  omittedImages: number;
  compressedCount: number;
  nonImageBytes: number;
  extraOverheadBytes: number;
  effectiveBudgetBytes: number;
  lastTurn: number;
  turnSignature?: string;
  degraded?: "backoff" | "emergency";
  startedAt: number;
  wirePayloadBytes?: number;
  wireImageCount?: number;
  wireImageBytes?: number;
  failedRecorded: boolean;
  succeededRecorded: boolean;
}

export interface RecoveryFailureResult {
  escalated: boolean;
  backoffLevel: number;
  status: number;
  notifyText?: string;
  attempt?: RecoveryAttemptSnapshot;
}

export interface RecoveryContextOverrides {
  extraOverheadBytes: number;
  overrideBudgetBytes?: number;
  overrideMaxKeptImages?: number;
  degradedMode?: "backoff" | "emergency";
}

const MAX_OBSERVED_OVERHEAD_BYTES = 4 * MB;

export class ImagePayloadRecoveryState {
  private readonly now: () => number;
  private lastConfigKey: string | null = null;
  private observedOverheadBytes = DEFAULT_PROTOCOL_OVERHEAD_BYTES;
  private backoffLevel = 0;
  private overrideBudgetBytes: number | undefined;
  private overrideMaxKeptImages: number | undefined;
  private safeCeilingBytes: number | undefined;
  private safeCeilingMaxImages: number | undefined;
  private emergencyZeroTurn: number | null = null;
  private emergencyTurnSignature: string | undefined;
  private seq = 0;
  private currentAttempt: RecoveryAttemptSnapshot | null = null;

  constructor(options?: { now?: () => number }) {
    this.now = options?.now ?? (() => Date.now());
  }

  getAttempt(): RecoveryAttemptSnapshot | null {
    return this.currentAttempt;
  }

  getBackoffLevel(): number {
    return this.backoffLevel;
  }

  getObservedOverheadBytes(): number {
    return this.observedOverheadBytes;
  }

  getSafeCeiling(): { bytes?: number; maxImages?: number } {
    return { bytes: this.safeCeilingBytes, maxImages: this.safeCeilingMaxImages };
  }

  syncConfig(configKey: string): boolean {
    if (this.lastConfigKey === null) {
      this.lastConfigKey = configKey;
      return false;
    }
    if (this.lastConfigKey === configKey) return false;
    this.lastConfigKey = configKey;
    this.backoffLevel = 0;
    this.overrideBudgetBytes = undefined;
    this.overrideMaxKeptImages = undefined;
    this.safeCeilingBytes = undefined;
    this.safeCeilingMaxImages = undefined;
    this.emergencyZeroTurn = null;
    this.emergencyTurnSignature = undefined;
    return true;
  }

  getContextOverrides(
    currentTurn: number,
    configuredBudgetMb: ImageBudgetMb,
    turnSignature?: string,
  ): RecoveryContextOverrides {
    const emergencyChanged =
      this.emergencyZeroTurn !== null &&
      (currentTurn !== this.emergencyZeroTurn ||
        (turnSignature !== undefined &&
          this.emergencyTurnSignature !== undefined &&
          turnSignature !== this.emergencyTurnSignature));
    if (emergencyChanged) {
      this.safeCeilingBytes = configuredBudgetMb === null
        ? 2 * MB
        : Math.min(2 * MB, Math.floor(configuredBudgetMb * MB * 0.6));
      this.safeCeilingMaxImages = 2;
      this.backoffLevel = 0;
      this.overrideBudgetBytes = undefined;
      this.overrideMaxKeptImages = undefined;
      this.emergencyZeroTurn = null;
      this.emergencyTurnSignature = undefined;
    }

    if (this.overrideBudgetBytes !== undefined) {
      return {
        extraOverheadBytes: this.observedOverheadBytes,
        overrideBudgetBytes: this.overrideBudgetBytes,
        overrideMaxKeptImages: this.overrideMaxKeptImages,
        degradedMode: this.overrideBudgetBytes === 0 ? "emergency" : "backoff",
      };
    }

    if (this.safeCeilingBytes !== undefined) {
      const configuredBytes = configuredBudgetMb === null ? Number.POSITIVE_INFINITY : configuredBudgetMb * MB;
      if (this.safeCeilingBytes < configuredBytes) {
        return {
          extraOverheadBytes: this.observedOverheadBytes,
          overrideBudgetBytes: this.safeCeilingBytes,
          overrideMaxKeptImages: this.safeCeilingMaxImages,
          ...(this.backoffLevel > 0 ? { degradedMode: "backoff" as const } : {}),
        };
      }
    }

    return { extraOverheadBytes: this.observedOverheadBytes };
  }

  beginAttempt(params: {
    configKey: string;
    configuredBudgetMb: ImageBudgetMb;
    stats: ImageBudgetStats;
    lastTurn: number;
    turnSignature?: string;
  }): RecoveryAttemptSnapshot {
    this.seq += 1;
    const attempt: RecoveryAttemptSnapshot = {
      seq: this.seq,
      configKey: params.configKey,
      configuredBudgetMb: params.configuredBudgetMb,
      imageCount: params.stats.keptImages,
      imageBytes: params.stats.keptBytes,
      omittedImages: params.stats.omittedImages,
      compressedCount: params.stats.compressedCount,
      nonImageBytes: params.stats.nonImageBytes ?? 0,
      extraOverheadBytes: params.stats.extraOverheadBytes ?? this.observedOverheadBytes,
      effectiveBudgetBytes: params.stats.budgetBytes,
      lastTurn: params.lastTurn,
      turnSignature: params.turnSignature,
      degraded: params.stats.degraded,
      startedAt: this.now(),
      failedRecorded: false,
      succeededRecorded: false,
    };
    this.currentAttempt = attempt;
    return attempt;
  }

  beginTextOnlyAttempt(params?: {
    configKey?: string;
    configuredBudgetMb?: ImageBudgetMb;
    nonImageBytes?: number;
    lastTurn?: number;
  }): RecoveryAttemptSnapshot {
    this.seq += 1;
    const attempt: RecoveryAttemptSnapshot = {
      seq: this.seq,
      configKey: params?.configKey ?? this.lastConfigKey ?? "",
      configuredBudgetMb: params?.configuredBudgetMb ?? null,
      imageCount: 0,
      imageBytes: 0,
      omittedImages: 0,
      compressedCount: 0,
      nonImageBytes: params?.nonImageBytes ?? 0,
      extraOverheadBytes: this.observedOverheadBytes,
      effectiveBudgetBytes: Number.POSITIVE_INFINITY,
      lastTurn: params?.lastTurn ?? -1,
      startedAt: this.now(),
      failedRecorded: false,
      succeededRecorded: false,
    };
    this.currentAttempt = attempt;
    return attempt;
  }

  recordProviderPayload(payload: unknown): InspectedPayloadStats {
    const inspected = inspectProviderPayload(payload);
    const attempt = this.currentAttempt;
    if (attempt) {
      attempt.wirePayloadBytes = inspected.payloadBytes;
      attempt.wireImageCount = inspected.imageCount;
      attempt.wireImageBytes = inspected.imageBase64Bytes;
      if (inspected.payloadBytes > 0) {
        const wireNonImage = Math.max(0, inspected.payloadBytes - inspected.imageBase64Bytes);
        const delta = Math.max(0, wireNonImage - attempt.nonImageBytes);
        const observed = Math.min(
          MAX_OBSERVED_OVERHEAD_BYTES,
          Math.max(DEFAULT_PROTOCOL_OVERHEAD_BYTES, delta + 64 * 1024),
        );
        this.observedOverheadBytes = observed;
      }
    }
    return inspected;
  }

  recordProviderResponse(status: number | undefined): RecoveryFailureResult {
    if (typeof status === "number" && status >= 200 && status < 300) {
      this.recordSuccess();
      return { escalated: false, backoffLevel: this.backoffLevel, status, attempt: this.currentAttempt ?? undefined };
    }
    if (isPayloadFailureStatus(status)) {
      return this.recordFailure(status!);
    }
    return {
      escalated: false,
      backoffLevel: this.backoffLevel,
      status: status ?? 0,
      attempt: this.currentAttempt ?? undefined,
    };
  }

  recordAssistantMessageEnd(message: { role?: string; stopReason?: string; errorMessage?: string } | undefined): RecoveryFailureResult {
    if (!message || message.role !== "assistant") {
      return { escalated: false, backoffLevel: this.backoffLevel, status: 0 };
    }
    if (message.stopReason === "error") {
      const hit = isPayloadFailureErrorMessage(message.errorMessage);
      if (hit.matched && hit.status) {
        return this.recordFailure(hit.status);
      }
      return { escalated: false, backoffLevel: this.backoffLevel, status: 0, attempt: this.currentAttempt ?? undefined };
    }
    if (message.stopReason !== "aborted") {
      this.recordSuccess();
    }
    return { escalated: false, backoffLevel: this.backoffLevel, status: 200, attempt: this.currentAttempt ?? undefined };
  }

  recordFailure(status: number): RecoveryFailureResult {
    const attempt = this.currentAttempt;
    if (!attempt || attempt.failedRecorded) {
      return { escalated: false, backoffLevel: this.backoffLevel, status, attempt: attempt ?? undefined };
    }
    const sentImageCount = Math.max(attempt.imageCount, attempt.wireImageCount ?? 0);
    if (sentImageCount <= 0) {
      return { escalated: false, backoffLevel: this.backoffLevel, status, attempt };
    }
    attempt.failedRecorded = true;
    const sentImageBytes = Math.max(attempt.imageBytes, attempt.wireImageBytes ?? 0);
    const nextLevel = Math.min(3, this.backoffLevel + 1);
    this.backoffLevel = nextLevel;

    if (nextLevel === 1 && sentImageBytes > 256 * 1024) {
      this.overrideBudgetBytes = Math.max(256 * 1024, Math.min(4 * MB, Math.floor(sentImageBytes * 0.5)));
      this.overrideMaxKeptImages = Math.max(1, Math.min(4, Math.ceil(sentImageCount / 2)));
      return {
        escalated: true,
        backoffLevel: this.backoffLevel,
        status,
        notifyText: `上游网关返回 ${status}，下次请求将自动压缩并缩减历史图片`,
        attempt,
      };
    }

    if (nextLevel <= 2) {
      const nextBytes = Math.min(MB, Math.floor(sentImageBytes * 0.4));
      if (nextBytes >= 192 * 1024 && sentImageCount > 1) {
        this.backoffLevel = 2;
        this.overrideBudgetBytes = nextBytes;
        this.overrideMaxKeptImages = Math.min(2, Math.max(1, Math.min(sentImageCount - 1, 2)));
        return {
          escalated: true,
          backoffLevel: this.backoffLevel,
          status,
          notifyText: `上游网关返回 ${status}，下次请求将自动压缩并缩减历史图片`,
          attempt,
        };
      }
    }

    this.backoffLevel = 3;
    this.overrideBudgetBytes = 0;
    this.overrideMaxKeptImages = 0;
    this.emergencyZeroTurn = attempt.lastTurn;
    this.emergencyTurnSignature = attempt.turnSignature;
    return {
      escalated: true,
      backoffLevel: this.backoffLevel,
      status,
      notifyText: `上游网关持续返回 ${status}，下次请求将临时省略图片以恢复会话`,
      attempt,
    };
  }

  recordSuccess(): void {
    const attempt = this.currentAttempt;
    if (!attempt || attempt.succeededRecorded) return;
    attempt.succeededRecorded = true;
    if (this.backoffLevel > 0 && this.backoffLevel < 3) {
      const ceilingBytes = Math.max(256 * 1024, this.overrideBudgetBytes ?? attempt.imageBytes);
      this.safeCeilingBytes = ceilingBytes;
      this.safeCeilingMaxImages = Math.max(1, this.overrideMaxKeptImages ?? attempt.imageCount);
      this.backoffLevel = 0;
      this.overrideBudgetBytes = undefined;
      this.overrideMaxKeptImages = undefined;
    } else if (this.backoffLevel >= 3) {
      this.backoffLevel = 0;
      // 保持 emergencyZeroTurn 直至下一用户轮自动松绑，避免当前轮重发原图再次撞墙。
    }
  }
}
