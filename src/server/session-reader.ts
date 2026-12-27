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

function splitJsonlLines(buf: Buffer): string[] {
  const text = buf.toString("utf8");
  const rawLines = text.split("\n");
  const lines: string[] = [];
  for (let i = 0; i < rawLines.length; i += 1) {
    let line = rawLines[i]!;
    if (line.endsWith("\r")) {
      line = line.slice(0, -1);
    }
    if (i === 0 && line.charCodeAt(0) === 0xfeff) {
      line = line.slice(1);
    }
    if (line.length > 0) {
      lines.push(line);
    }
  }
  return lines;
}

function parseJsonlRecords(buf: Buffer): RawRecord[] {
  const lines = splitJsonlLines(buf);
  const records: RawRecord[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (!line.trim()) {
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(line);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        records.push(parsed as RawRecord);
      }
    } catch {
      // Tolerates malformed or partially flushed trailing JSONL lines.
    }
  }
  return records;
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

function extractToolUiResource(
  toolName: string,
  msg: Record<string, unknown>,
): ToolUiResourceRef | null {
  const recMeta =
    msg._meta && typeof msg._meta === "object" ? (msg._meta as Record<string, unknown>) : null;
  const details =
    msg.details && typeof msg.details === "object" ? (msg.details as Record<string, unknown>) : null;
  const detailsMeta =
    details?._meta && typeof details._meta === "object"
      ? (details._meta as Record<string, unknown>)
      : null;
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
  let stat;
  try {
    stat = await fs.stat(filePath);
  } catch {
    return null;
  }
  if (!stat.isFile()) {
    return null;
  }

  let buf: Buffer;
  try {
    buf = await fs.readFile(filePath);
  } catch {
    return null;
  }

  const records = parseJsonlRecords(buf);
  if (records.length === 0) {
    return null;
  }

  const { header, branch } = extractActiveBranch(records);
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
        if (msgModel) {
          lastModel = msgModel;
        }
      }
    }
  }

  return {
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
}

/**
 * Projects a native `pi` v3 session file's active branch into `SessionHistoryResponse`.
 */
export async function readSessionHistory(
  filePath: string,
  fallbackSessionId?: string,
  options?: { lazyImages?: boolean },
): Promise<SessionHistoryResponse> {
  const buf = await fs.readFile(filePath);
  const records = parseJsonlRecords(buf);
  const { header, branch } = extractActiveBranch(records);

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
  let latestUsageTokens: number | null = null;
  let leafEntryId: string | null = null;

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

    if (entry.type === "session_info") {
      const name = asNonEmptyString(entry.name);
      if (name) {
        explicitTitle = name.trim();
      }
      continue;
    }

    if (entry.type === "model_change") {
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
        if (msgModel) {
          model = msgModel;
        }
        if (msgProvider) {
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
          latestUsageTokens = tokens;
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
        const toolCallId = asNonEmptyString(msg.toolCallId);
        if (toolCallId) {
          const owner = toolCallOwners.get(toolCallId);
          if (owner) {
            const { output, images } = extractToolResultContent(
              msg.content,
              options?.lazyImages ? { sessionId, branchIndex: i } : undefined,
            );
            const isError = Boolean(msg.isError);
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
          contextWindow: 0,
          percent: null,
        }
      : null;

  return {
    sessionId,
    cwd,
    title: explicitTitle ?? firstUserSnippet ?? DEFAULT_TITLE,
    messages,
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

  const buf = await fs.readFile(filePath);
  const records = parseJsonlRecords(buf);
  const { branch } = extractActiveBranch(records);
  const entry = branch[branchIndex];
  if (!entry || entry.type !== "message" || !entry.message || typeof entry.message !== "object") {
    return null;
  }
  const msg = entry.message as Record<string, unknown>;
  const expectedRole = kind === "u" ? "user" : "toolResult";
  if (msg.role !== expectedRole || !Array.isArray(msg.content)) {
    return null;
  }
  const block = msg.content[blockIndex];
  if (!block || typeof block !== "object") {
    return null;
  }
  const rec = block as Record<string, unknown>;
  if (rec.type !== "image" || typeof rec.data !== "string" || typeof rec.mimeType !== "string") {
    return null;
  }

  const rawData = rec.data.replace(/^data:[^;]+;base64,/i, "");
  const data = Buffer.from(rawData, "base64");
  const etag = `"${createHash("sha256").update(data).digest("hex").slice(0, 24)}"`;
  return { data, mimeType: rec.mimeType, etag };
}

/**
 * Creates a new v3 draft `.jsonl` session file on disk under `<agentDir>/sessions/<encoded>/`.
 */
export async function createDraftSessionFile(
  agentDir: string,
  cwd: string,
  opts?: { title?: string; model?: string; thinkingLevel?: string },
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
  const buf = await fs.readFile(filePath);
  const records = parseJsonlRecords(buf);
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

  const needsLeadingLf = buf.length > 0 && buf[buf.length - 1] !== 0x0a;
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
