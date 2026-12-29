import { createHash, randomUUID } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";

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

const externalImage = /^(?:\/|https?:\/\/)/i;
const emptyDataUri = /^data:[^,]*;base64,$/i;

export function hasInlineImages(messages: readonly Message[]): boolean {
  for (const { role, content } of messages) {
    if ((role !== "user" && role !== "toolResult") || !Array.isArray(content)) continue;
    for (const block of content) {
      if (block?.type !== "image") continue;
      const data = block.data;
      // Equivalent to checking rawData(data).length without slicing a large data URI.
      if (typeof data === "string" && data.length && !externalImage.test(data) && !emptyDataUri.test(data)) return true;
    }
  }
  return false;
}

function rawData(data: string): string {
  return data.replace(/^data:[^,]*;base64,/i, "");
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
}

const MB = 1024 * 1024;
function formatMb(bytes: number): string {
  return (bytes / MB).toFixed(1) + " MB";
}

export function formatImageBudgetStatus(stats: ImageBudgetStats): string {
  if (!stats.totalImages) return "";
  const status = `带图 ${stats.keptImages} 张 · 约 ${formatMb(stats.keptBytes)}`;
  if (stats.unlimited) return status + " · 不限";
  return stats.omittedImages ? status + ` · 已省略 ${stats.omittedImages} 张` : status;
}

interface Message {
  role?: string;
  content?: unknown;
  toolCallId?: string;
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

function scan(messages: readonly Message[]) {
  let turn = -1;
  let assistantStep = -1;
  const paths = new Map<string, string>();
  const images: Candidate[] = [];
  messages.forEach(({ role, content, toolCallId }, msgIndex) => {
    const user = role === "user";
    if (user) turn++;
    if (role === "assistant") assistantStep++;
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
      if (!block.data || externalImage.test(block.data)) return;
      const raw = rawData(block.data);
      if (!raw) return;
      images.push({
        msgIndex, blockIndex, turn, assistantStep, user, sourcePath, raw,
        hash: imageHash(raw), bytes: Buffer.byteLength(raw),
        mimeType: block.mimeType || block.data.match(/^data:([^;,]+)/i)?.[1] || "image/png",
      });
    });
  });
  return { images, lastTurn: turn };
}

function estimateNonImageBytes(messages: readonly Message[]): number {
  let bytes = 0;
  for (const msg of messages) {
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

export async function applyImageBudget<T extends Message>(
  messages: readonly T[], options: ImageBudgetOptions,
): Promise<{ messages: T[]; changed: boolean; stats: ImageBudgetStats }> {
  const { images, lastTurn } = scan(messages);
  const nonImageBytes = estimateNonImageBytes(messages);
  const originalBytes = images.reduce((n, img) => n + img.bytes, 0);
  if (options.budgetMb === null) {
    return {
      messages: messages as T[], changed: false,
      stats: {
        totalImages: images.length, keptImages: images.length, omittedImages: 0,
        keptBytes: originalBytes, originalBytes, compressedCount: 0, budgetBytes: Number.POSITIVE_INFINITY,
        nonImageBytes, ephemeralOmitted: 0, unlimited: true,
      },
    };
  }
  const rawBudgetBytes = options.budgetMb * MB;
  // 扣减文本/工具参数请求体余量，避免超长文本叠加图片意外撞上网关上限。
  const HEADROOM_STEP = 128 * 1024;
  const reservedNonImageBytes = nonImageBytes > 0 ? Math.ceil(nonImageBytes / HEADROOM_STEP) * HEADROOM_STEP : 0;
  const budgetBytes = Math.max(512 * 1024, rawBudgetBytes - reservedNonImageBytes);

  function tier(img: Candidate) {
    const pins = options.pinnedIds;
    if (pins?.has(img.hash) || (img.sourcePath && pins?.has(img.sourcePath))) return 3;
    if (img.turn >= Math.max(0, lastTurn - 1)) return 2;
    return img.turn === 0 && img.user ? 1 : 0;
  }

  // 同一轮内的新批次也会替代已读的临时图片。
  const temporary = images.filter((img) => !img.user && tier(img) < 3);
  const latestToolImageStep = temporary.reduce((step, img) => Math.max(step, img.assistantStep), -1);
  const recentCutoff = Math.max(0, lastTurn - 1);
  const omitted = new Set(temporary.filter((img) => img.turn < recentCutoff ||
    (latestToolImageStep >= 0 && img.assistantStep < latestToolImageStep)));
  const ephemeralOmitted = omitted.size;

  const active = images.filter((img) => !omitted.has(img));
  const preset = IMAGE_BUDGET_OPTIONS.find(value => value === options.budgetMb);
  const maxKeptImages = options.maxKeptImages ??
    (preset === undefined ? Number.POSITIVE_INFINITY : { 2: 6, 4: 8, 8: 12 }[preset]);
  const crowded = preset !== undefined && active.length >= 6;
  if (options.compressImage) {
    for (const img of active) {
      if (img.bytes > (crowded ? 220 : 300) * 1024) {
        await compress(img, options, crowded ? 1280 : 1536, (crowded ? 200 : 280) * 1024);
      }
    }
  }

  const total = () => active.reduce((n, img) => n + img.bytes, 0);
  let keptBytes = total();
  if (options.compressImage && keptBytes > budgetBytes) {
    const count = Math.max(1, Math.min(active.length, maxKeptImages));
    const tightTarget = Math.max(96 * 1024, Math.floor((budgetBytes / count) * 0.85));
    for (const img of active) {
      if (img.bytes > tightTarget) await compress(img, options, 1024, tightTarget);
    }
    keptBytes = total();
  }

  if (keptBytes > budgetBytes || active.length > maxKeptImages) {
    let keptCount = 0;
    const targetBytes = Math.max(512 * 1024, Math.floor(budgetBytes * 0.75));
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
    if (!keptBytes && active.length && active[0].bytes <= Math.floor(budgetBytes * 1.25)) {
      omitted.delete(active[0]);
      keptBytes = active[0].bytes;
    }
  }

  let next = messages as T[];
  let compressedCount = 0;
  for (const img of images) {
    const { msgIndex, blockIndex, compressed, sourcePath } = img;
    if (compressed) compressedCount++;
    if (!compressed && !omitted.has(img)) continue;
    if (next === messages) next = messages.slice();
    if (next[msgIndex] === messages[msgIndex]) {
      next[msgIndex] = { ...messages[msgIndex], content: (messages[msgIndex].content as unknown[]).slice() };
    }
    const blocks = next[msgIndex].content as Record<string, unknown>[];
    blocks[blockIndex] = omitted.has(img) ? {
      type: "text",
      text: sourcePath
        ? `[历史图片已省流省略 · 路径: ${sourcePath} · 如需细看请重新 read]`
        : "[历史图片已省流省略 · 如需细看请重新读取原文件]",
    } : { ...blocks[blockIndex], ...compressed };
  }
  return {
    messages: next, changed: next !== messages,
    stats: {
      totalImages: images.length, keptImages: images.length - omitted.size,
      omittedImages: omitted.size, keptBytes, originalBytes, compressedCount,
      budgetBytes, nonImageBytes, ephemeralOmitted,
    },
  };
}
