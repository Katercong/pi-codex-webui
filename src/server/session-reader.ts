import { HANDOFF_CUSTOM_ENTRY_TYPE, parseHandoffLinkInfo, type HandoffLinkInfo } from "../shared/handoff.js";
import type { OrchestratorRuntimeState } from "../shared/orchestrator.js";
import { isOrchestratorModel, orchestratorEntryState, phaseBoundary } from "./orchestrator-core.js";
import { extractSwarmSnapshotFromToolResult, type SwarmSessionSnapshot } from "../shared/swarm.js";
import { latestSnapshot, PLAN_CUSTOM_ENTRY_TYPE } from "./task-plan-core.js";
import { extractPlanSnapshotFromToolResult, parseTaskPlanSnapshot, type TaskPlanSnapshot } from "../shared/plan.js";
/**
 * Native `pi` v3 JSONL session file reader, tree projector, and file writer.
 * Pure Node.js ESM with strict LF splitting (preserving U+2028/U+2029).
 */

import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type {
  AssistantMessage,
  BranchSummaryMessage,
  ChatCodeBlock,
  ChatMessage,
  CompactMessage,
  ContextUsage,
  GeneratedImageAsset,
  ImageAttachment,
  MiniDiffLine,
  ProcessPhase,
  SessionHistoryResponse,
  ToolExecutionItem,
  ToolUiResourceRef,
  UserMessage,
} from "../shared/index.js";

export interface SessionIndexEntry {
  id: string;
  filePath: string;
  cwd: string;
  title: string;
  parentSession: string | null;
  createdAt: string;
  updatedAt: string;
  mtimeMs: number;
  fileSize: number;
  messageCount: number;
  searchText: string;
  lastModel: string | null;
  lastThinkingLevel: string | null;
}

interface RawRecord {
  type?: unknown;
  id?: unknown;
  parentId?: unknown;
  timestamp?: unknown;
  cwd?: unknown;
  parentSession?: unknown;
  name?: unknown;
  provider?: unknown;
  modelId?: unknown;
  model?: unknown;
  thinkingLevel?: unknown;
  summary?: unknown;
  tokensBefore?: unknown;
  tokensAfter?: unknown;
  fromHook?: unknown;
  auto?: unknown;
  fromId?: unknown;
  fromEntryId?: unknown;
  message?: unknown;
  [key: string]: unknown;
}

function estimateTextAndImageTokensFromContent(content: unknown): number {
  let chars = typeof content === "string" ? content.length : 0;
  let images = 0;
  if (Array.isArray(content)) {
    for (const block of content) {
      if (block?.type === "image") images++;
      else if (typeof block?.text === "string") chars += block.text.length;
    }
  }
  return Math.ceil(chars / 4) + images * 1200;
}

const DEFAULT_TITLE = "新会话";
const MAX_SNIPPET_LEN = 48;

/**
 * Encodes a workspace path using `pi`'s directory naming convention: `--<sanitized>--`.
 */
export function encodeCwdDirName(cwd: string): string {
  const sanitized = cwd
    .trim()
    .replace(/[:\\/]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `--${sanitized || "root"}--`;
}

const MAX_CACHE_ENTRIES = 24;
const MAX_CACHE_BYTES = 16 * 1024 * 1024;
interface ParsedSessionFileCache {
  filePath: string;
  dev: number;
  ino: number;
  mtimeMs: number;
  size: number;
  completeOffset: number;
  completeRecordCount: number;
  tailSignature: Buffer;
  records: RawRecord[];
  recordRanges: { offset: number; length: number }[];
  hasStrippedImages: boolean;
  activeHeader: RawRecord | null;
  activeBranchIndices: number[];
  indexEntry: SessionIndexEntry | null;
  lazyHistory: { fallbackSessionId: string | undefined; response: SessionHistoryResponse } | null;
  approxBytes: number;
}
const cache = new Map<string, ParsedSessionFileCache>();
const loading = new Map<string, Promise<ParsedSessionFileCache>>();
const stats = { cacheHits: 0, incrementalReads: 0, fullReads: 0, imageTargetedReads: 0 };
let totalBytes = 0;
function removeCached(key: string) {
  totalBytes -= cache.get(key)?.approxBytes ?? 0;
  cache.delete(key);
}

export function invalidateSessionFileCache(filePath: string) {
  const key = path.resolve(filePath);
  removeCached(key);
  for (const k of loading.keys()) if (k.startsWith(key + "\0")) loading.delete(k);
}

export function clearSessionFileCache() {
  cache.clear();
  loading.clear();
  totalBytes = 0;
  Object.assign(stats, { cacheHits: 0, incrementalReads: 0, fullReads: 0, imageTargetedReads: 0 });
}

export function getSessionFileCacheStats() {
  return { entries: cache.size, approxBytes: totalBytes, ...stats };
}

function retain(entry: ParsedSessionFileCache, extra = 0) {
  removeCached(entry.filePath);
  entry.approxBytes += extra;
  cache.set(entry.filePath, entry);
  totalBytes += entry.approxBytes;
  while (cache.size > MAX_CACHE_ENTRIES || totalBytes > MAX_CACHE_BYTES)
    removeCached(cache.keys().next().value!);
}

function parseJsonlBufferChunk(buf: Buffer, baseOffset: number, isStartOfFile: boolean, strip = false) {
  const records: RawRecord[] = [];
  const recordRanges: ParsedSessionFileCache["recordRanges"] = [];
  let completeOffset = baseOffset,
    completeRecordCount = 0;
  for (let pos = 0; pos < buf.length;) {
    const lf = buf.indexOf(0x0a, pos);
    let lineStart = pos,
      lineEnd = lf < 0 ? buf.length : lf;
    if (buf[lineEnd - 1] === 13) lineEnd--;
    if (isStartOfFile && lineStart === 0 && buf[0] === 239 && buf[1] === 187 && buf[2] === 191)
      lineStart += 3;
    const line = buf.toString("utf8", lineStart, lineEnd);
    if (line.trim()) {
      try {
        const rec: unknown = JSON.parse(line);
        if (rec && typeof rec === "object" && !Array.isArray(rec)) {
          if (strip) stripImages(rec);
          records.push(rec as RawRecord);
          recordRanges.push({ offset: baseOffset + lineStart, length: lineEnd - lineStart });
        }
      } catch {
        /* Ignore malformed or partially flushed lines. */
      }
    }
    if (lf < 0) break;
    pos = lf + 1;
    completeOffset = baseOffset + pos;
    completeRecordCount = records.length;
  }
  return { records, recordRanges, completeOffset, completeRecordCount };
}

function parseJsonlRecords(buf: Buffer) {
  return parseJsonlBufferChunk(buf, 0, true).records;
}

// Keep estimates out of the records themselves so projections see only native fields.
const recordSizes = new WeakMap<object, { bytes: number; stripped: boolean }>();
function stripImages(record: object) {
  let stripped = false;
  let bytes = 256;
  const stack: object[] = [record];
  while (stack.length) {
    const block = stack.pop()! as RawRecord;
    if (
      block.type === "image" &&
      typeof block.mimeType === "string" &&
      typeof block.data === "string" &&
      block.data
    ) {
      block.data = "";
      stripped = true;
    }
    bytes += 64;
    for (const value of Object.values(block)) {
      bytes += 32;
      if (typeof value === "string") bytes += value.length * 2;
      else if (value && typeof value === "object") stack.push(value);
    }
  }
  recordSizes.set(record, { bytes, stripped });
}

async function readRange(
  filePath: string,
  offset: number,
  length: number,
  expected?: ParsedSessionFileCache,
) {
  const fh = await fs.open(filePath, "r");
  try {
    if (expected && !sameFile(expected, await fh.stat())) throw new Error("Session changed");
    const buf = Buffer.allocUnsafe(length);
    for (let pos = 0; pos < length;) {
      const { bytesRead } = await fh.read(buf, pos, length - pos, offset + pos);
      if (!bytesRead) throw new Error("Short session read");
      pos += bytesRead;
    }
    return buf;
  } finally {
    await fh.close();
  }
}
type FileStamp = Pick<ParsedSessionFileCache, "dev" | "ino" | "mtimeMs" | "size">;
function sameFile(a: FileStamp, b: FileStamp) {
  return a.dev === b.dev && a.ino === b.ino && a.mtimeMs === b.mtimeMs && a.size === b.size;
}

async function parseFile(
  filePath: string,
  stamp: FileStamp,
  old?: ParsedSessionFileCache,
): Promise<ParsedSessionFileCache> {
  let buf: Buffer | undefined,
    start = 0,
    skip = 0;
  if (old && stamp.dev === old.dev && stamp.ino === old.ino && stamp.size > old.size) {
    const verifyStart = old.completeOffset - old.tailSignature.length;
    const candidate = await readRange(filePath, verifyStart, stamp.size - verifyStart);
    if (candidate.subarray(0, old.tailSignature.length).equals(old.tailSignature)) {
      buf = candidate;
      start = verifyStart;
      skip = old.tailSignature.length;
      stats.incrementalReads++;
    }
  }
  // Copy the complete prefix so concurrent readers keep a consistent snapshot.
  const count = buf ? old!.completeRecordCount : 0;
  if (!buf) {
    buf = await fs.readFile(filePath);
    stats.fullReads++;
  }
  const chunk = parseJsonlBufferChunk(buf.subarray(skip), start + skip, start + skip === 0, true);
  const records = count ? old!.records.slice(0, count).concat(chunk.records) : chunk.records;
  const recordRanges = count
    ? old!.recordRanges.slice(0, count).concat(chunk.recordRanges)
    : chunk.recordRanges;
  const end = chunk.completeOffset - start;
  const { header, branch } = extractActiveBranch(records);
  const indices = new Map<RawRecord, number>();
  let approxBytes = 512,
    hasStrippedImages = false;
  records.forEach((rec, i) => {
    indices.set(rec, i);
    const meta = recordSizes.get(rec)!;
    approxBytes += meta.bytes;
    hasStrippedImages ||= meta.stripped;
  });
  return {
    filePath,
    ...stamp,
    records,
    recordRanges,
    completeOffset: chunk.completeOffset,
    completeRecordCount: count + chunk.completeRecordCount,
    tailSignature: Buffer.from(buf.subarray(Math.max(0, end - 64), end)),
    activeHeader: header,
    activeBranchIndices: branch.map((rec) => indices.get(rec)!),
    hasStrippedImages,
    approxBytes,
    indexEntry: null,
    lazyHistory: null,
  };
}

async function loadSessionFileCached(filePath: string) {
  filePath = path.resolve(filePath);
  try {
    const stat = await fs.stat(filePath);
    if (!stat.isFile()) {
      invalidateSessionFileCache(filePath);
      return null;
    }
    const old = cache.get(filePath);
    if (old && sameFile(old, stat)) {
      stats.cacheHits++;
      retain(old);
      return old;
    }
    const { dev, ino, mtimeMs, size } = stat;
    const key = filePath + "\0" + [dev, ino, mtimeMs, size].join(":");
    const pending = loading.get(key);
    if (pending) return await pending;
    const task = parseFile(filePath, { dev, ino, mtimeMs, size }, old);
    loading.set(key, task);
    try {
      const entry = await task;
      if (loading.get(key) === task && cache.get(filePath) === old) retain(entry);
      return entry;
    } finally {
      if (loading.get(key) === task) loading.delete(key);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    invalidateSessionFileCache(filePath);
    return null;
  }
}

function projection(entry: ParsedSessionFileCache) {
  return { header: entry.activeHeader, branch: entry.activeBranchIndices.map((i) => entry.records[i]!) };
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value : null;
}

function normalizeTimestamp(value: unknown, fallbackIso: string): string {
  if (typeof value === "string" && value.trim().length > 0) {
    return value;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return new Date(value).toISOString();
  }
  return fallbackIso;
}

function formatSnippetTitle(text: string): string {
  const collapsed = text.replace(/\s+/g, " ").trim();
  if (!collapsed) {
    return DEFAULT_TITLE;
  }
  if (collapsed.length <= MAX_SNIPPET_LEN) {
    return collapsed;
  }
  return `${collapsed.slice(0, MAX_SNIPPET_LEN - 1)}…`;
}

function extractUserContent(
  content: unknown,
  lazy?: { sessionId: string; branchIndex: number },
): { text: string; images: ImageAttachment[] } {
  if (typeof content === "string") {
    return { text: content, images: [] };
  }
  if (!Array.isArray(content)) {
    return { text: "", images: [] };
  }
  const textParts: string[] = [];
  const images: ImageAttachment[] = [];
  for (let blockIdx = 0; blockIdx < content.length; blockIdx += 1) {
    const block = content[blockIdx];
    if (!block || typeof block !== "object") {
      continue;
    }
    const rec = block as Record<string, unknown>;
    if (rec.type === "text" && typeof rec.text === "string") {
      textParts.push(rec.text);
    } else if (rec.type === "image" && typeof rec.data === "string" && typeof rec.mimeType === "string") {
      const data = lazy
        ? `/api/sessions/${encodeURIComponent(lazy.sessionId)}/images/u-${lazy.branchIndex}-${blockIdx}`
        : rec.data;
      images.push({
        type: "image",
        data,
        mimeType: rec.mimeType,
      });
    }
  }
  return { text: textParts.join("\n"), images };
}

function extractCodeBlocks(markdown: string): ChatCodeBlock[] {
  const blocks: ChatCodeBlock[] = [];
  const fenceRegex = /```([a-zA-Z0-9_+-]*)\r?\n([\s\S]*?)```/g;
  let match: RegExpExecArray | null = fenceRegex.exec(markdown);
  while (match !== null) {
    blocks.push({
      language: match[1] || "text",
      code: match[2] ?? "",
    });
    match = fenceRegex.exec(markdown);
  }
  return blocks;
}

function buildMiniDiff(toolName: string, args: Record<string, unknown>): MiniDiffLine[] | null {
  const normalized = toolName.toLowerCase();
  if (normalized !== "edit" && normalized !== "write") {
    return null;
  }
  const lines: MiniDiffLine[] = [];
  if (normalized === "edit") {
    const oldText =
      typeof args.oldText === "string"
        ? args.oldText
        : typeof args.old_string === "string"
          ? args.old_string
          : null;
    const newText =
      typeof args.newText === "string"
        ? args.newText
        : typeof args.new_string === "string"
          ? args.new_string
          : null;
    if (oldText !== null) {
      for (const line of oldText.split("\n").slice(0, 12)) {
        lines.push({ kind: "del", text: line });
      }
    }
    if (newText !== null) {
      for (const line of newText.split("\n").slice(0, 12)) {
        lines.push({ kind: "add", text: line });
      }
    }
  } else if (normalized === "write") {
    const content = typeof args.content === "string" ? args.content : null;
    if (content !== null) {
      for (const line of content.split("\n").slice(0, 12)) {
        lines.push({ kind: "add", text: line });
      }
    }
  }
  return lines.length > 0 ? lines : null;
}

function extractToolUiResource(toolName: string, msg: Record<string, unknown>): ToolUiResourceRef | null {
  const recMeta = msg._meta && typeof msg._meta === "object" ? (msg._meta as Record<string, unknown>) : null;
  const details =
    msg.details && typeof msg.details === "object" ? (msg.details as Record<string, unknown>) : null;
  const detailsMeta =
    details?._meta && typeof details._meta === "object" ? (details._meta as Record<string, unknown>) : null;
  const resultObj =
    msg.result && typeof msg.result === "object" ? (msg.result as Record<string, unknown>) : null;
  const resultMeta =
    resultObj?._meta && typeof resultObj._meta === "object"
      ? (resultObj._meta as Record<string, unknown>)
      : null;

  const pick = (meta: Record<string, unknown> | null): ToolUiResourceRef | null => {
    if (!meta) return null;
    const uiObj = meta.ui && typeof meta.ui === "object" ? (meta.ui as Record<string, unknown>) : null;
    const rawUri =
      (typeof uiObj?.resourceUri === "string" ? uiObj.resourceUri : null) ??
      (typeof meta["ui/resourceUri"] === "string" ? meta["ui/resourceUri"] : null);
    if (!rawUri || !rawUri.startsWith("ui://")) return null;
    const explicitServer =
      (typeof uiObj?.serverName === "string" && uiObj.serverName.trim() ? uiObj.serverName.trim() : null) ??
      (typeof details?.server === "string" && details.server.trim() ? details.server.trim() : null) ??
      (typeof details?.serverName === "string" && details.serverName.trim()
        ? details.serverName.trim()
        : null);
    const mcpMatch = /^mcp__([^_]+(?:-[^_]+)*)__/.exec(toolName);
    const serverName = explicitServer ?? mcpMatch?.[1];
    const title =
      typeof uiObj?.title === "string" && uiObj.title.trim() ? uiObj.title.trim().slice(0, 40) : undefined;
    return {
      uri: rawUri,
      ...(serverName ? { serverName } : {}),
      ...(title ? { title } : {}),
    };
  };

  return pick(recMeta) ?? pick(detailsMeta) ?? pick(resultMeta);
}

function extractToolResultContent(
  content: unknown,
  lazy?: { sessionId: string; branchIndex: number },
): {
  output: string;
  images: GeneratedImageAsset[];
} {
  if (typeof content === "string") {
    return { output: content, images: [] };
  }
  if (!Array.isArray(content)) {
    return { output: "", images: [] };
  }
  const textParts: string[] = [];
  const images: GeneratedImageAsset[] = [];
  for (let i = 0; i < content.length; i += 1) {
    const block = content[i];
    if (!block || typeof block !== "object") {
      continue;
    }
    const rec = block as Record<string, unknown>;
    if (rec.type === "text" && typeof rec.text === "string") {
      textParts.push(rec.text);
    } else if (rec.type === "image" && typeof rec.data === "string" && typeof rec.mimeType === "string") {
      const data = lazy
        ? `/api/sessions/${encodeURIComponent(lazy.sessionId)}/images/t-${lazy.branchIndex}-${i}`
        : rec.data;
      images.push({
        id: lazy ? `t-${lazy.branchIndex}-${i}` : `img-${i}-${randomUUID().slice(0, 8)}`,
        mimeType: rec.mimeType,
        data,
        alt: typeof rec.alt === "string" ? rec.alt : null,
        path: typeof rec.path === "string" ? rec.path : null,
        width: typeof rec.width === "number" ? rec.width : null,
        height: typeof rec.height === "number" ? rec.height : null,
      });
    }
  }
  return { output: textParts.join("\n"), images };
}

function extractActiveBranch(records: RawRecord[]): {
  header: RawRecord | null;
  branch: RawRecord[];
} {
  let header: RawRecord | null = null;
  const entries: RawRecord[] = [];
  for (const rec of records) {
    if (rec.type === "session" && !header) {
      header = rec;
      continue;
    }
    entries.push(rec);
  }
  if (entries.length === 0) {
    return { header, branch: [] };
  }

  const byId = new Map<string, RawRecord>();
  for (const entry of entries) {
    if (typeof entry.id === "string" && entry.id.length > 0) {
      byId.set(entry.id, entry);
    }
  }

  const lastEntry = entries[entries.length - 1]!;
  if (typeof lastEntry.id === "string" && byId.size > 0) {
    const chain: RawRecord[] = [];
    const seen = new Set<string>();
    let current: RawRecord | undefined = lastEntry;
    while (current) {
      const id = typeof current.id === "string" ? current.id : null;
      if (id) {
        if (seen.has(id)) {
          break;
        }
        seen.add(id);
      }
      chain.push(current);
      const parentId = typeof current.parentId === "string" ? current.parentId : null;
      if (!parentId) {
        break;
      }
      current = byId.get(parentId);
    }
    chain.reverse();
    if (chain.length > 0) {
      return { header, branch: chain };
    }
  }

  return { header, branch: entries };
}

function deriveSessionIdFromPath(filePath: string): string {
  const base = path.basename(filePath, ".jsonl");
  const idx = base.indexOf("_");
  return idx >= 0 && idx + 1 < base.length ? base.slice(idx + 1) : base;
}

function toTimestampFilenamePart(date: Date): string {
  return date.toISOString().replace(/[:.]/g, "-");
}

function parseUsageMetrics(usageRaw: unknown): {
  tokens: number | null;
  costUsd: number | null;
} {
  if (!usageRaw || typeof usageRaw !== "object") {
    return { tokens: null, costUsd: null };
  }
  const usage = usageRaw as Record<string, unknown>;
  let tokens: number | null = null;
  if (typeof usage.totalTokens === "number" && Number.isFinite(usage.totalTokens)) {
    tokens = usage.totalTokens;
  } else {
    const parts = [usage.input, usage.output, usage.cacheRead, usage.cacheWrite].filter(
      (v): v is number => typeof v === "number" && Number.isFinite(v),
    );
    if (parts.length > 0) {
      tokens = parts.reduce((acc, n) => acc + n, 0);
    }
  }
  let costUsd: number | null = null;
  if (usage.cost && typeof usage.cost === "object") {
    const total = (usage.cost as Record<string, unknown>).total;
    if (typeof total === "number" && Number.isFinite(total)) {
      costUsd = total;
    }
  }
  return { tokens, costUsd };
}

function computeDurationMs(startedAt: string, finishedAt: string): number | null {
  const start = Date.parse(startedAt);
  const end = Date.parse(finishedAt);
  if (Number.isFinite(start) && Number.isFinite(end) && end >= start) {
    return end - start;
  }
  return null;
}

/**
 * Reads lightweight metadata for a single `.jsonl` session file.
 */
export async function readSessionIndexEntry(filePath: string): Promise<SessionIndexEntry | null> {
  const stat = await loadSessionFileCached(filePath).catch(() => null);
  if (!stat || !stat.records.length) return null;
  if (stat.indexEntry) return { ...stat.indexEntry };
  const { header, branch } = projection(stat);
  if (!header && branch.length === 0) {
    return null;
  }

  const mtimeIso = new Date(stat.mtimeMs).toISOString();
  const id = asNonEmptyString(header?.id) ?? deriveSessionIdFromPath(filePath);
  const cwd = typeof header?.cwd === "string" ? header.cwd : "";
  const parentSession = asNonEmptyString(header?.parentSession);
  const createdAt = normalizeTimestamp(header?.timestamp, mtimeIso);

  let updatedAt = createdAt;
  let explicitTitle: string | null = null;
  let firstUserSnippet: string | null = null;
  const search: string[] = [];
  let messageCount = 0;
  let virtual = false;
  let lastModel: string | null = null;
  let lastThinkingLevel: string | null = null;

  for (const entry of branch) {
    if (entry.timestamp !== undefined) {
      updatedAt = normalizeTimestamp(entry.timestamp, updatedAt);
    }

    if (entry.type === "session_info") {
      const name = asNonEmptyString(entry.name);
      if (name) {
        explicitTitle = name.trim();
      }
      continue;
    }

    if (entry.type === "model_change") {
      virtual = isOrchestratorModel(entry);
      const modelId = asNonEmptyString(entry.modelId) ?? asNonEmptyString(entry.model);
      if (modelId) {
        lastModel = modelId;
      }
      continue;
    }

    if (entry.type === "thinking_level_change") {
      const level = asNonEmptyString(entry.thinkingLevel);
      if (level) {
        lastThinkingLevel = level;
      }
      continue;
    }

    if (entry.type === "message" && entry.message && typeof entry.message === "object") {
      const msg = entry.message as Record<string, unknown>;
      if (msg.role === "user") {
        messageCount += 1;
        if (typeof msg.content === "string") search.push(msg.content);
        else if (Array.isArray(msg.content))
          for (const block of msg.content) {
            if (block?.type === "text" && typeof block.text === "string") search.push(block.text);
          }
        if (!firstUserSnippet) {
          const { text } = extractUserContent(msg.content);
          const snippet = formatSnippetTitle(text);
          if (snippet !== DEFAULT_TITLE) {
            firstUserSnippet = snippet;
          }
        }
      } else if (msg.role === "assistant") {
        messageCount += 1;
        if (typeof msg.content === "string") search.push(msg.content);
        else if (Array.isArray(msg.content))
          for (const block of msg.content) {
            if (block?.type === "text" && typeof block.text === "string") search.push(block.text);
          }
        const msgModel = asNonEmptyString(msg.model);
        if (!virtual && msgModel) {
          lastModel = msgModel;
        }
      }
    }
  }

  stat.indexEntry = {
    id,
    filePath,
    cwd,
    title: explicitTitle ?? firstUserSnippet ?? DEFAULT_TITLE,
    parentSession,
    createdAt,
    updatedAt,
    mtimeMs: stat.mtimeMs,
    fileSize: stat.size,
    messageCount,
    searchText: search.join("\n").toLowerCase(),
    lastModel,
    lastThinkingLevel,
  };
  if (cache.get(stat.filePath) === stat) retain(stat, stat.indexEntry.searchText.length * 2 + 256);
  return { ...stat.indexEntry };
}

/**
 * Projects a native `pi` v3 session file's active branch into `SessionHistoryResponse`.
 */
export async function readSessionHistory(
  filePath: string,
  fallbackSessionId?: string,
  options?: { lazyImages?: boolean },
): Promise<SessionHistoryResponse> {
  const cached =
    options?.lazyImages || cache.has(path.resolve(filePath)) ? await loadSessionFileCached(filePath) : null;
  if (cached && options?.lazyImages) {
    if (!cached.lazyHistory || cached.lazyHistory.fallbackSessionId !== fallbackSessionId) {
      const response = projectHistory(filePath, projection(cached), fallbackSessionId, options);
      if (!cached.lazyHistory && cache.get(cached.filePath) === cached) retain(cached, cached.approxBytes);
      cached.lazyHistory = { fallbackSessionId, response };
    }
    return { ...cached.lazyHistory.response };
  }
  const source =
    cached && !cached.hasStrippedImages
      ? projection(cached)
      : extractActiveBranch(parseJsonlRecords(await fs.readFile(filePath)));
  return projectHistory(filePath, source, fallbackSessionId, options);
}

function projectHistory(
  filePath: string,
  { header, branch }: ReturnType<typeof extractActiveBranch>,
  fallbackSessionId?: string,
  options?: { lazyImages?: boolean },
): SessionHistoryResponse {
  const nowIso = new Date().toISOString();
  const sessionId = asNonEmptyString(header?.id) ?? fallbackSessionId ?? deriveSessionIdFromPath(filePath);
  const cwd = typeof header?.cwd === "string" ? header.cwd : "";
  let updatedAt = normalizeTimestamp(header?.timestamp, nowIso);
  let explicitTitle: string | null = null;
  let firstUserSnippet: string | null = null;
  let model: string | null = null;
  let provider: string | null = null;
  let thinkingLevel: string | null = null;
  let totalTokens = 0;
  let totalCostUsd = 0;
  let latestUsageEstimated = false;
  let latestUsageTokens: number | null = null;
  let leafEntryId: string | null = null;

  let virtual = false;
  let orchestratorState: OrchestratorRuntimeState | null = null;
  let role: OrchestratorRuntimeState["activeRole"] = "planner";
  let latestSwarm: SwarmSessionSnapshot | null = null;
  let handoffIncoming: HandoffLinkInfo | null = null, handoffOutgoing: HandoffLinkInfo | null = null;
  let latestPlan: TaskPlanSnapshot | null = null;
  const messages: ChatMessage[] = [];
  const toolCallOwners = new Map<string, { tool: ToolExecutionItem; assistant: AssistantMessage }>();

  for (let i = 0; i < branch.length; i += 1) {
    const entry = branch[i]!;
    const entryId = asNonEmptyString(entry.id);
    if (entryId) {
      leafEntryId = entryId;
    }
    const timestamp = normalizeTimestamp(entry.timestamp, updatedAt);
    updatedAt = timestamp;

    if (virtual) {
      const state = orchestratorEntryState(entry);
      if (state !== undefined) {
        orchestratorState = state;
        if (state) role = state.activeRole;
      }
      const boundary = entry.type === "message" && phaseBoundary(entry.message);
      if (boundary) role = boundary === "execute" ? "executor" : "planner";
    }
    if (entry.type === "custom" && entry.customType === HANDOFF_CUSTOM_ENTRY_TYPE) {
      const link = parseHandoffLinkInfo(entry.data);
      if (link?.direction === "incoming") handoffIncoming = link;
      if (link?.direction === "outgoing") handoffOutgoing = link;
      continue;
    }
    if (entry.type === "custom" && entry.customType === PLAN_CUSTOM_ENTRY_TYPE) {
      latestPlan = latestSnapshot(latestPlan, parseTaskPlanSnapshot(entry.data));
      continue;
    }
    if (entry.type === "session_info") {
      const name = asNonEmptyString(entry.name);
      if (name) {
        explicitTitle = name.trim();
      }
      continue;
    }

    if (entry.type === "model_change") {
      virtual = isOrchestratorModel(entry);
      if (!virtual) {
        orchestratorState = null;
        role = "planner";
      }
      const nextProvider = asNonEmptyString(entry.provider);
      const nextModel = asNonEmptyString(entry.modelId) ?? asNonEmptyString(entry.model);
      if (nextProvider) {
        provider = nextProvider;
      }
      if (nextModel) {
        model = nextModel;
      }
      continue;
    }

    if (entry.type === "thinking_level_change") {
      const level = asNonEmptyString(entry.thinkingLevel);
      if (level) {
        thinkingLevel = level;
      }
      continue;
    }

    if (entry.type === "compaction") {
      const compactMsg: CompactMessage = {
        id: entryId ?? `compact-${i}`,
        role: "compact",
        timestamp,
        summary: typeof entry.summary === "string" ? entry.summary : "",
        tokensBefore: typeof entry.tokensBefore === "number" ? entry.tokensBefore : null,
        tokensAfter: typeof entry.tokensAfter === "number" ? entry.tokensAfter : null,
        auto: Boolean(entry.fromHook ?? entry.auto ?? false),
      };
      latestUsageEstimated = !compactMsg.tokensAfter || !Number.isFinite(compactMsg.tokensAfter) || compactMsg.tokensAfter < 0;
      if (latestUsageEstimated) {
        let estimate = estimateTextAndImageTokensFromContent(compactMsg.summary);
        const kept = asNonEmptyString(entry.firstKeptEntryId);
        const start = kept ? branch.findIndex((item) => item.id === kept) : -1;
        for (let j = start; j >= 0 && j < i; j++) {
          const item = branch[j]!;
          const msg = item.message as Record<string, unknown> | undefined;
          if (item.type === "message" && msg && ["user", "assistant", "toolResult"].includes(String(msg.role)))
            estimate += estimateTextAndImageTokensFromContent(msg.content);
        }
        compactMsg.tokensAfter = estimate;
      }
      latestUsageTokens = compactMsg.tokensAfter ?? null;
      messages.push(compactMsg);
      continue;
    }

    if (entry.type === "branch_summary") {
      const branchMsg: BranchSummaryMessage = {
        id: entryId ?? `branch-${i}`,
        role: "branchSummary",
        timestamp,
        summary: typeof entry.summary === "string" ? entry.summary : "",
        fromEntryId: asNonEmptyString(entry.fromId) ?? asNonEmptyString(entry.fromEntryId) ?? null,
      };
      messages.push(branchMsg);
      continue;
    }

    if (entry.type === "message" && entry.message && typeof entry.message === "object") {
      const msg = entry.message as Record<string, unknown>;
      const msgTimestamp = normalizeTimestamp(msg.timestamp, timestamp);

      if (msg.role === "user") {
        const { text, images } = extractUserContent(
          msg.content,
          options?.lazyImages ? { sessionId, branchIndex: i } : undefined,
        );
        if (!firstUserSnippet) {
          const snippet = formatSnippetTitle(text);
          if (snippet !== DEFAULT_TITLE) {
            firstUserSnippet = snippet;
          }
        }
        const userMsg: UserMessage = {
          id: entryId ?? `user-${i}`,
          role: "user",
          entryId,
          timestamp: msgTimestamp,
          text,
          images,
        };
        messages.push(userMsg);
        continue;
      }

      if (msg.role === "assistant") {
        const msgModel = asNonEmptyString(msg.model);
        const msgProvider = asNonEmptyString(msg.provider);
        if (!virtual && msgModel) {
          model = msgModel;
        }
        if (!virtual && msgProvider) {
          provider = msgProvider;
        }

        const textParts: string[] = [];
        const thinkingParts: string[] = [];
        const tools: ToolExecutionItem[] = [];
        const aborted = msg.stopReason === "aborted";

        if (typeof msg.content === "string") {
          textParts.push(msg.content);
        } else if (Array.isArray(msg.content)) {
          for (const block of msg.content) {
            if (!block || typeof block !== "object") {
              continue;
            }
            const rec = block as Record<string, unknown>;
            if (rec.type === "text" && typeof rec.text === "string") {
              textParts.push(rec.text);
            } else if (rec.type === "thinking") {
              const thought =
                typeof rec.thinking === "string"
                  ? rec.thinking
                  : typeof rec.text === "string"
                    ? rec.text
                    : "";
              if (thought) {
                thinkingParts.push(thought);
              }
            } else if (rec.type === "toolCall") {
              const toolCallId = asNonEmptyString(rec.id) ?? `tool-${i}-${tools.length}`;
              const toolName = asNonEmptyString(rec.name) ?? "tool";
              const rawArgs = rec.arguments ?? rec.args;
              const args: Record<string, unknown> =
                rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
                  ? (rawArgs as Record<string, unknown>)
                  : {};
              const toolItem: ToolExecutionItem = {
                toolCallId,
                toolName,
                args,
                status: aborted ? "aborted" : "done",
                output: null,
                isError: false,
                durationMs: null,
                startedAt: msgTimestamp,
                finishedAt: null,
                miniDiff: buildMiniDiff(toolName, args),
              };
              tools.push(toolItem);
            }
          }
        }

        if (msg.stopReason === "error") {
          const detail = String(msg.errorMessage ?? "");
          const reason = [
            [/401|invalid api key/i, "鉴权失败，请检查密钥"],
            [/403|permission denied/i, "服务商拒绝访问，请检查模型权限"],
            [/404|route not found|model not found/i, "接口或模型不存在，请检查服务地址和模型"],
            [/429|rate limit/i, "请求过于频繁，请稍后重试"],
            [/timeout|timed out/i, "响应超时，请稍后重试"],
            [/fetch failed|network|econn/i, "网络连接失败，请检查网络"],
          ] as const;
          textParts.push(
            (textParts.length ? "\n\n" : "") +
              "模型请求失败，" +
              (reason.find(([pattern]) => pattern.test(detail))?.[1] ?? "请检查服务商配置后重试"),
          );
        }
        const fullText = textParts.join("");
        const { tokens, costUsd } = parseUsageMetrics(msg.usage);
        if (tokens !== null) {
          totalTokens += tokens;
          if (tokens > 0 && msg.stopReason !== "error" && msg.stopReason !== "aborted") {
            latestUsageTokens = tokens;
            latestUsageEstimated = false;
          }
        }
        if (costUsd !== null) {
          totalCostUsd += costUsd;
        }

        const phase: ProcessPhase = aborted ? "aborted" : "done";
        const assistantMsg: AssistantMessage = {
          id: entryId ?? `assistant-${i}`,
          role: "assistant",
          entryId,
          timestamp: msgTimestamp,
          ...(virtual ? { orchestratorRole: role } : {}),
          model: msgModel ?? model,
          provider: msgProvider ?? provider,
          thinking: thinkingParts.join("\n"),
          thinkingDurationMs: null,
          tools,
          phase,
          failed: msg.stopReason === "error",
          text: fullText,
          codeBlocks: extractCodeBlocks(fullText),
          images: [],
          usageTokens: tokens,
          costUsd,
          durationMs: null,
          isStreaming: false,
        };

        for (const tool of tools) {
          toolCallOwners.set(tool.toolCallId, { tool, assistant: assistantMsg });
        }
        messages.push(assistantMsg);
        continue;
      }

      if (msg.role === "toolResult") {
        const planSnapshot = extractPlanSnapshotFromToolResult(msg);
        const swarmSnapshot = extractSwarmSnapshotFromToolResult(msg);
        if (swarmSnapshot && (!latestSwarm || latestSwarm.sessionId !== swarmSnapshot.sessionId ||
          swarmSnapshot.revision > latestSwarm.revision)) latestSwarm = swarmSnapshot;
        latestPlan = latestSnapshot(latestPlan, planSnapshot);
        const toolCallId = asNonEmptyString(msg.toolCallId);
        if (toolCallId) {
          const owner = toolCallOwners.get(toolCallId);
          if (owner) {
            const { output, images } = extractToolResultContent(
              msg.content,
              options?.lazyImages ? { sessionId, branchIndex: i } : undefined,
            );
            const isError = Boolean(msg.isError);
            if (swarmSnapshot) owner.tool.swarmSnapshot = swarmSnapshot;
            if (planSnapshot) owner.tool.planSnapshot = planSnapshot;
            owner.tool.output = output;
            owner.tool.isError = isError;
            owner.tool.status = isError ? "error" : "done";
            owner.tool.finishedAt = msgTimestamp;
            owner.tool.durationMs = computeDurationMs(owner.tool.startedAt, msgTimestamp);
            const uiResource = extractToolUiResource(owner.tool.toolName, msg);
            if (uiResource) {
              owner.tool.uiResource = uiResource;
            }
            if (images.length > 0) {
              const hintedPath =
                asNonEmptyString(owner.tool.args.path) ??
                asNonEmptyString(owner.tool.args.file) ??
                asNonEmptyString(owner.tool.args.filePath);
              const hintedAlt = hintedPath ? path.basename(hintedPath.replace(/\\/g, "/")) : null;
              for (const img of images) {
                img.sourceToolName = owner.tool.toolName;
                img.toolCallId = owner.tool.toolCallId;
                if (!img.path && hintedPath) {
                  img.path = hintedPath;
                  if (!img.alt && hintedAlt) img.alt = hintedAlt;
                }
              }
              owner.assistant.images.push(...images);
            }
          }
        }
      }
    }
  }

  const contextUsage: ContextUsage | null =
    latestUsageTokens !== null
      ? {
          tokens: latestUsageTokens,
          ...(latestUsageEstimated ? { estimated: true } : {}),
          contextWindow: 0,
          percent: null,
        }
      : null;

  return {
    sessionId,
    cwd,
    title: explicitTitle ?? firstUserSnippet ?? DEFAULT_TITLE,
    messages,
    ...(virtual ? { orchestratorState } : {}),
    swarm: latestSwarm,
    latestPlan, handoffIncoming, handoffOutgoing,
    model,
    provider,
    thinkingLevel,
    contextUsage,
    totalTokens,
    totalCostUsd,
    leafEntryId,
    updatedAt,
  };
}

const SESSION_IMAGE_ID_RE = /^([ut])-(\d+)-(\d+)$/;

/**
 * Reads a single image block from a session's active branch by deterministic `imageId`.
 */
export async function readSessionImage(
  filePath: string,
  imageId: string,
): Promise<{ data: Buffer; mimeType: string; etag: string } | null> {
  const match = SESSION_IMAGE_ID_RE.exec(imageId);
  if (!match) return null;
  const kind = match[1]!;
  const branchIndex = Number(match[2]);
  const blockIndex = Number(match[3]);
  if (!Number.isInteger(branchIndex) || !Number.isInteger(blockIndex) || branchIndex < 0 || blockIndex < 0) {
    return null;
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    const cached = await loadSessionFileCached(filePath);
    const idx = cached?.activeBranchIndices[branchIndex];
    if (!cached || idx === undefined) return null;
    const range = cached.recordRanges[idx]!;
    try {
      const buf = await readRange(cached.filePath, range.offset, range.length, cached);
      const entry = JSON.parse(buf.toString("utf8").replace(/^\uFEFF/, ""));
      const msg = entry?.message;
      const rec = Array.isArray(msg?.content) ? msg.content[blockIndex] : null;
      if (
        entry?.type !== "message" ||
        entry.id !== cached.records[idx]!.id ||
        msg?.role !== (kind === "u" ? "user" : "toolResult") ||
        rec?.type !== "image" ||
        typeof rec.data !== "string" ||
        typeof rec.mimeType !== "string"
      )
        throw new Error("Invalid session image");
      stats.imageTargetedReads++;
      const rawData = rec.data.replace(/^data:[^;]+;base64,/i, "");
      const data = Buffer.from(rawData, "base64");
      const etag = `"${createHash("sha256").update(data).digest("hex").slice(0, 24)}"`;
      return { data, mimeType: rec.mimeType, etag };
    } catch {
      invalidateSessionFileCache(filePath);
    }
  }
  return null;
}

export async function appendSessionCustomEntry(filePath: string, customType: string, data: unknown) {
  const parentId = await getSessionLeafEntryId(filePath);
  const { size } = await fs.stat(filePath);
  const needsLf = size > 0 && (await readRange(filePath, size - 1, 1))[0] !== 10;
  const entry = { type: "custom", customType, data, id: randomUUID().slice(0, 8), parentId, timestamp: new Date().toISOString() };
  await fs.appendFile(filePath, (needsLf ? "\n" : "") + JSON.stringify(entry) + "\n");
  invalidateSessionFileCache(filePath);
  return entry.id;
}

export interface DraftExtras {
  parentSession?: string | null;
  initialPlan?: TaskPlanSnapshot | null;
  incomingHandoff?: HandoffLinkInfo | null;
}

/**
 * Creates a new v3 draft `.jsonl` session file on disk under `<agentDir>/sessions/<encoded>/`.
 */
export async function createDraftSessionFile(
  agentDir: string,
  cwd: string,
  opts?: DraftExtras & { title?: string; model?: string; thinkingLevel?: string },
): Promise<SessionIndexEntry> {
  const sessionDir = path.join(agentDir, "sessions", encodeCwdDirName(cwd));
  await fs.mkdir(sessionDir, { recursive: true });

  const now = new Date();
  const nowIso = now.toISOString();
  const sessionId = randomUUID();
  const filePath = path.join(sessionDir, `${toTimestampFilenamePart(now)}_${sessionId}.jsonl`);

  const lines: string[] = [
    JSON.stringify({
      type: "session",
      version: 3,
      id: sessionId,
      timestamp: nowIso,
      cwd,
      ...(opts?.parentSession ? { parentSession: opts.parentSession } : {}),
    }),
  ];

  let prevId: string | null = null;
  if (opts?.title?.trim()) {
    const entryId = randomUUID().slice(0, 8);
    lines.push(
      JSON.stringify({
        type: "session_info",
        id: entryId,
        parentId: prevId,
        timestamp: nowIso,
        name: opts.title.trim(),
      }),
    );
    prevId = entryId;
  }

  if (opts?.model?.trim()) {
    const rawModel = opts.model.trim();
    const slashIdx = rawModel.indexOf("/");
    const provider = slashIdx > 0 ? rawModel.slice(0, slashIdx) : undefined;
    const modelId = slashIdx > 0 ? rawModel.slice(slashIdx + 1) : rawModel;
    const entryId = randomUUID().slice(0, 8);
    lines.push(
      JSON.stringify({
        type: "model_change",
        id: entryId,
        parentId: prevId,
        timestamp: nowIso,
        ...(provider ? { provider } : {}),
        modelId,
      }),
    );
    prevId = entryId;
  }

  if (opts?.thinkingLevel?.trim()) {
    const entryId = randomUUID().slice(0, 8);
    lines.push(
      JSON.stringify({
        type: "thinking_level_change",
        id: entryId,
        parentId: prevId,
        timestamp: nowIso,
        thinkingLevel: opts.thinkingLevel.trim(),
      }),
    );
    prevId = entryId;
  }
  for (const [customType, data] of [[PLAN_CUSTOM_ENTRY_TYPE, opts?.initialPlan], [HANDOFF_CUSTOM_ENTRY_TYPE, opts?.incomingHandoff]]) {
    if (!data) continue;
    const id = randomUUID().slice(0, 8);
    lines.push(JSON.stringify({ type: "custom", customType, data, id, parentId: prevId, timestamp: nowIso }));
    prevId = id;
  }

  await fs.writeFile(filePath, `${lines.join("\n")}\n`, "utf8");
  const entry = await readSessionIndexEntry(filePath);
  if (!entry) {
    throw new Error(`Failed to read created session file: ${filePath}`);
  }
  return entry;
}

/**
 * Appends a `session_info` rename entry with LF line ending.
 */
export async function appendSessionRename(filePath: string, title: string): Promise<void> {
  const cached = await loadSessionFileCached(filePath);
  const records = cached?.records ?? parseJsonlRecords(await fs.readFile(filePath));
  const { size } = await fs.stat(filePath);
  let lastEntryId: string | null = null;
  for (let i = records.length - 1; i >= 0; i -= 1) {
    const rec = records[i]!;
    if (rec.type !== "session" && typeof rec.id === "string" && rec.id.length > 0) {
      lastEntryId = rec.id;
      break;
    }
  }

  const line = JSON.stringify({
    type: "session_info",
    id: randomUUID().slice(0, 8),
    parentId: lastEntryId,
    timestamp: new Date().toISOString(),
    name: title.trim(),
  });

  const needsLeadingLf = size > 0 && (await readRange(filePath, size - 1, 1))[0] !== 10;
  await fs.appendFile(filePath, `${needsLeadingLf ? "\n" : ""}${line}\n`, "utf8");
}

/**
 * Forks a session file by copying the branch prefix up to and including `entryId`.
 */
export async function forkSessionFile(
  sourcePath: string,
  entryId: string,
  agentDir: string,
  cwd: string,
): Promise<SessionIndexEntry> {
  const buf = await fs.readFile(sourcePath);
  const records = parseJsonlRecords(buf);

  let sourceHeader: RawRecord | null = null;
  const byId = new Map<string, RawRecord>();
  for (const rec of records) {
    if (rec.type === "session" && !sourceHeader) {
      sourceHeader = rec;
      continue;
    }
    if (typeof rec.id === "string" && rec.id.length > 0) {
      byId.set(rec.id, rec);
    }
  }

  const target = byId.get(entryId);
  if (!target) {
    throw new Error(`Entry not found for fork: ${entryId}`);
  }

  const prefix: RawRecord[] = [];
  const seen = new Set<string>();
  let current: RawRecord | undefined = target;
  while (current) {
    const id = typeof current.id === "string" ? current.id : null;
    if (id) {
      if (seen.has(id)) {
        break;
      }
      seen.add(id);
    }
    prefix.push(current);
    const parentId = typeof current.parentId === "string" ? current.parentId : null;
    if (!parentId) {
      break;
    }
    current = byId.get(parentId);
  }
  prefix.reverse();

  const sessionDir = path.join(agentDir, "sessions", encodeCwdDirName(cwd));
  await fs.mkdir(sessionDir, { recursive: true });

  const now = new Date();
  const newSessionId = randomUUID();
  const newFilePath = path.join(sessionDir, `${toTimestampFilenamePart(now)}_${newSessionId}.jsonl`);

  const newHeader = {
    type: "session",
    version: 3,
    id: newSessionId,
    timestamp: now.toISOString(),
    cwd,
    parentSession: asNonEmptyString(sourceHeader?.id) ?? null,
  };

  const lines = [JSON.stringify(newHeader), ...prefix.map((r) => JSON.stringify(r))];
  await fs.writeFile(newFilePath, `${lines.join("\n")}\n`, "utf8");

  const entry = await readSessionIndexEntry(newFilePath);
  if (!entry) {
    throw new Error(`Failed to read forked session file: ${newFilePath}`);
  }
  return entry;
}

export const REWIND_CUSTOM_ENTRY_TYPE = "webui-rewind";

/**
 * 读取会话当前活跃分支的叶节点 ID。
 */
export async function getSessionLeafEntryId(filePath: string): Promise<string | null> {
  const buf = await fs.readFile(filePath).catch(() => null);
  if (!buf) return null;
  const { branch } = extractActiveBranch(parseJsonlRecords(buf));
  for (let i = branch.length - 1; i >= 0; i -= 1) {
    const id = branch[i]?.id;
    if (typeof id === "string" && id.length > 0) return id;
  }
  return null;
}

/**
 * 兜底绑定：查找紧邻 `preLeafEntryId` 之后的第一条用户消息 entryId。
 */
export async function findUserEntryAfterLeaf(
  filePath: string,
  preLeafEntryId: string | null,
): Promise<string | null> {
  const buf = await fs.readFile(filePath).catch(() => null);
  if (!buf) return null;
  const { branch } = extractActiveBranch(parseJsonlRecords(buf));
  let seenPreLeaf = preLeafEntryId === null;
  for (const entry of branch) {
    if (!seenPreLeaf) {
      if (entry.id === preLeafEntryId) seenPreLeaf = true;
      continue;
    }
    if (
      entry.type === "message" &&
      entry.message &&
      typeof entry.message === "object" &&
      (entry.message as Record<string, unknown>).role === "user" &&
      typeof entry.id === "string" &&
      entry.id.length > 0
    ) {
      return entry.id;
    }
  }
  return null;
}

export interface RewindTargetInfo {
  entryId: string;
  parentId: string | null;
  previousLeafId: string | null;
  text: string;
  images: ImageAttachment[];
  removedMessageCount: number;
  preserveTitle: string | null;
}

/**
 * 读取指定用户消息用于原地回滚：返回其文本、图片、父节点、待移除消息数以及需保留的自定义标题。
 */
export async function readUserEntryForRewind(
  filePath: string,
  entryId: string,
): Promise<RewindTargetInfo> {
  const buf = await fs.readFile(filePath);
  const { branch } = extractActiveBranch(parseJsonlRecords(buf));

  const targetIdx = branch.findIndex((rec) => rec.id === entryId);
  if (targetIdx < 0) {
    throw new Error("未在当前分支找到指定消息，请刷新后重试");
  }
  const target = branch[targetIdx]!;
  if (
    target.type !== "message" ||
    !target.message ||
    typeof target.message !== "object" ||
    (target.message as Record<string, unknown>).role !== "user"
  ) {
    throw new Error("只能回滚到用户消息");
  }

  const parentId = typeof target.parentId === "string" && target.parentId.length > 0 ? target.parentId : null;
  let previousLeafId: string | null = null;
  for (let i = branch.length - 1; i >= 0; i -= 1) {
    const id = branch[i]?.id;
    if (typeof id === "string" && id.length > 0) {
      previousLeafId = id;
      break;
    }
  }

  const msg = target.message as Record<string, unknown>;
  const { text, images } = extractUserContent(msg.content);

  let removedMessageCount = 0;
  let preserveTitle: string | null = null;
  for (let i = targetIdx; i < branch.length; i += 1) {
    const item = branch[i]!;
    if (item.type === "message" && item.message && typeof item.message === "object") {
      const role = (item.message as Record<string, unknown>).role;
      if (role === "user" || role === "assistant") removedMessageCount += 1;
    }
    if (item.type === "session_info") {
      const name = asNonEmptyString(item.name);
      if (name) preserveTitle = name.trim();
    }
  }

  return {
    entryId,
    parentId,
    previousLeafId,
    text,
    images,
    removedMessageCount,
    preserveTitle,
  };
}

/**
 * 向会话 JSONL 追加一条原生 `custom` 回滚节点（不删改任何历史行），原地切换活跃分支。
 */
export async function appendSessionRewind(
  filePath: string,
  opts: {
    parentId: string | null;
    targetEntryId: string;
    previousLeafId: string | null;
    restoredCode: boolean;
    checkpointId: string | null;
    undoToken: string;
    preserveTitle?: string | null;
    isUndo?: boolean;
  },
): Promise<string> {
  const { size } = await fs.stat(filePath);
  const nowIso = new Date().toISOString();
  const rewindEntryId = randomUUID().slice(0, 8);
  const lines: string[] = [
    JSON.stringify({
      type: "custom",
      customType: REWIND_CUSTOM_ENTRY_TYPE,
      id: rewindEntryId,
      parentId: opts.parentId,
      timestamp: nowIso,
      data: {
        version: 1,
        targetEntryId: opts.targetEntryId,
        previousLeafId: opts.previousLeafId,
        restoredCode: opts.restoredCode,
        checkpointId: opts.checkpointId,
        undoToken: opts.undoToken,
        ...(opts.isUndo ? { isUndo: true } : {}),
      },
    }),
  ];

  if (opts.preserveTitle?.trim()) {
    lines.push(
      JSON.stringify({
        type: "session_info",
        id: randomUUID().slice(0, 8),
        parentId: rewindEntryId,
        timestamp: nowIso,
        name: opts.preserveTitle.trim(),
      }),
    );
  }

  const needsLeadingLf = size > 0 && (await readRange(filePath, size - 1, 1))[0] !== 10;
  await fs.appendFile(filePath, `${needsLeadingLf ? "\n" : ""}${lines.join("\n")}\n`, "utf8");
  invalidateSessionFileCache(filePath);
  return rewindEntryId;
}

/**
 * Clones the active branch of a session file into a new file titled `...（副本）`.
 */
export async function cloneSessionFile(
  sourcePath: string,
  agentDir: string,
  cwd: string,
): Promise<SessionIndexEntry> {
  const sourceIndex = await readSessionIndexEntry(sourcePath);
  if (!sourceIndex) {
    throw new Error(`Source session not found: ${sourcePath}`);
  }

  const buf = await fs.readFile(sourcePath);
  const records = parseJsonlRecords(buf);
  const { branch } = extractActiveBranch(records);

  const sessionDir = path.join(agentDir, "sessions", encodeCwdDirName(cwd));
  await fs.mkdir(sessionDir, { recursive: true });

  const now = new Date();
  const nowIso = now.toISOString();
  const newSessionId = randomUUID();
  const newFilePath = path.join(sessionDir, `${toTimestampFilenamePart(now)}_${newSessionId}.jsonl`);

  const newHeader = {
    type: "session",
    version: 3,
    id: newSessionId,
    timestamp: nowIso,
    cwd,
  };

  let lastId: string | null = null;
  for (let i = branch.length - 1; i >= 0; i -= 1) {
    const id = branch[i]?.id;
    if (typeof id === "string" && id.length > 0) {
      lastId = id;
      break;
    }
  }

  const renameEntry = {
    type: "session_info",
    id: randomUUID().slice(0, 8),
    parentId: lastId,
    timestamp: nowIso,
    name: `${sourceIndex.title}（副本）`,
  };

  const lines = [
    JSON.stringify(newHeader),
    ...branch.map((r) => JSON.stringify(r)),
    JSON.stringify(renameEntry),
  ];
  await fs.writeFile(newFilePath, `${lines.join("\n")}\n`, "utf8");

  const entry = await readSessionIndexEntry(newFilePath);
  if (!entry) {
    throw new Error(`Failed to read cloned session file: ${newFilePath}`);
  }
  return entry;
}
