import { execFile } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { appendFile, mkdir, rename, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

import {
  applyImageBudget,
  computeLoopGuardTurnSignature,
  computeTurnSignature,
  countUserTurns,
  estimateNonImageBytes,
  formatImageBudgetStatus,
  getPinnedForSession,
  hasInlineImages,
  ImagePayloadRecoveryState,
  ImageReadLoopGuard,
  readImageBudgetConfigCached,
  type ImageCompressor,
  type ImageCompressResult,
  type RecoveryAttemptSnapshot,
} from "./image-budget-core.js";

type Message = {
  role?: string;
  content?: unknown;
  toolCallId?: string;
  stopReason?: string;
  errorMessage?: string;
  summary?: unknown;
  command?: unknown;
  output?: unknown;
};

interface ExtensionHookCtx {
  cwd?: string;
  ui?: {
    setStatus?: (key: string, value: string) => void;
    notify?: (message: string, level?: "info" | "warning" | "error") => void;
  };
}

interface PiExtensionApi {
  on(
    name: "before_agent_start",
    handler: () => Promise<unknown> | unknown,
  ): void;
  on(
    name: "tool_call",
    handler: (
      event: { toolName: string; toolCallId?: string; input?: Record<string, unknown> },
      ctx?: ExtensionHookCtx,
    ) => Promise<{ block: true; reason: string } | undefined> | { block: true; reason: string } | undefined,
  ): void;
  on(
    name: "tool_result",
    handler: (
      event: {
        toolName: string;
        toolCallId?: string;
        input?: Record<string, unknown>;
        content?: unknown;
        isError?: boolean;
      },
      ctx?: ExtensionHookCtx,
    ) => Promise<{ content?: Array<Record<string, unknown>> } | undefined> | { content?: Array<Record<string, unknown>> } | undefined,
  ): void;
  on(
    name: "before_provider_request",
    handler: (
      event: { type?: "before_provider_request"; payload: unknown },
      ctx?: ExtensionHookCtx,
    ) => Promise<unknown> | unknown,
  ): void;
  on(
    name: "after_provider_response",
    handler: (
      event: { type?: "after_provider_response"; status: number; headers?: Record<string, string> },
      ctx?: ExtensionHookCtx,
    ) => Promise<void> | void,
  ): void;
  on(
    name: "message_end",
    handler: (
      event: { type?: "message_end"; message: Message },
      ctx?: ExtensionHookCtx,
    ) => Promise<void> | void,
  ): void;
  // Keep "context" overload last for backwards compatibility with mock hook capturers.
  on(
    name: "context",
    handler: (
      event: { messages: Message[] },
      ctx?: ExtensionHookCtx,
    ) => Promise<{ messages: Message[] } | undefined>,
  ): void;
}

type Resize = (
  input: Buffer, mimeType: string,
  options: { maxWidth: number; maxHeight: number; maxBytes: number; jpegQuality: number },
) => Promise<{ data?: string | Uint8Array; mimeType?: string } | Uint8Array | null>;

const cache = new Map<string, ImageCompressResult>();
let resizePromise: Promise<Resize | undefined> | undefined;

async function findResize(): Promise<Resize | undefined> {
  const entry = process.argv[1];
  if (!entry) return;
  let dir = dirname(realpathSync(entry));
  for (let depth = 0; depth <= 6; depth++) {
    for (const subdir of ["dist/utils", "utils"]) {
      const file = join(dir, subdir, "image-resize-core.js");
      if (!existsSync(file)) continue;
      try {
        const mod = await import(pathToFileURL(file).href);
        if (typeof mod.resizeImageInProcess === "function") return mod.resizeImageInProcess;
      } catch {
        // 不同版本的 pi 可能缺少可选图像依赖。
      }
    }
    if (dirname(dir) === dir) break;
    dir = dirname(dir);
  }
}

const pillowScript = `
import io, sys
from PIL import Image, ImageOps
max_dim = int(sys.argv[1])
max_raw = int(sys.argv[2])
with Image.open(sys.stdin.buffer) as image:
    image = ImageOps.exif_transpose(image)
    image.thumbnail((max_dim, max_dim))
    image = image.convert("RGB")
    output = None
    for step in range(3):
        if step:
            image = image.resize(tuple(max(1, int(d * 0.75)) for d in image.size), Image.Resampling.LANCZOS)
        for quality in ((56, 44) if step else (80, 68, 56, 44)):
            output = io.BytesIO()
            image.save(output, "JPEG", quality=quality, optimize=True)
            if output.tell() <= max_raw:
                sys.stdout.buffer.write(output.getvalue())
                sys.exit(0)
    if output is not None:
        sys.stdout.buffer.write(output.getvalue())
`;

export function compressWithPillow(input: Buffer, maxDim: number, targetMaxBytes: number): Promise<ImageCompressResult | null> {
  const maxRawBytes = Math.max(32 * 1024, Math.floor((targetMaxBytes * 3) / 4));
  return new Promise((resolve) => {
    const child = execFile("python3", ["-c", pillowScript, String(maxDim), String(maxRawBytes)], {
      timeout: 6000, maxBuffer: 32 * 1024 * 1024, encoding: "buffer",
    }, (error, stdout) => {
      resolve(error || !stdout.length ? null : { data: stdout.toString("base64"), mimeType: "image/jpeg" });
    });
    child.stdin?.on("error", () => resolve(null));
    child.stdin?.end(input);
  });
}

const defaultCompressor: ImageCompressor = async (base64, mimeType, { maxDim, targetMaxBytes }) => {
  const input = Buffer.from(base64, "base64");
  try {
    const resize = await (resizePromise ??= findResize());
    if (resize) {
      const res = await resize(input, mimeType, {
        maxWidth: maxDim, maxHeight: maxDim, maxBytes: targetMaxBytes, jpegQuality: 82,
      });
      const value = res instanceof Uint8Array ? res : res?.data;
      const data = typeof value === "string" ? value :
        value instanceof Uint8Array ? Buffer.from(value).toString("base64") : "";
      if (data && data.length < base64.length) {
        const outputType = res instanceof Uint8Array ? undefined : res?.mimeType;
        return { data, mimeType: outputType || (data.startsWith("/9j/") ? "image/jpeg" : mimeType) };
      }
    }
  } catch {
    // 继续尝试本机 Pillow。
  }
  return compressWithPillow(input, maxDim, targetMaxBytes).catch(() => null);
};

const TELEMETRY_MAX_BYTES = 256 * 1024;
let telemetryQueue: Promise<void> = Promise.resolve();

export interface ImageBudgetTelemetryEntry {
  at: string;
  sessionId: string | null;
  event: "request" | "response" | "backoff";
  payloadBytes: number | null;
  imageCount: number;
  imageBase64Bytes: number;
  omittedImages: number;
  compressedCount: number;
  nonImageBytes: number;
  extraOverheadBytes: number;
  effectiveBudgetBytes: number | null;
  configuredBudgetMb: number | null;
  degraded: "backoff" | "emergency" | null;
  upstreamStatus: number | null;
  elapsedMs: number | null;
  backoffLevel: number;
}

export function appendImageBudgetTelemetry(
  agentDir: string | undefined,
  entry: ImageBudgetTelemetryEntry,
): void {
  if (!agentDir) return;
  const line = JSON.stringify(entry) + "\n";
  telemetryQueue = telemetryQueue
    .then(async () => {
      const cacheDir = join(agentDir, "cache");
      const logFile = join(cacheDir, "image-budget.log");
      await mkdir(cacheDir, { recursive: true, mode: 0o700 });
      try {
        const st = await stat(logFile);
        if (st.size + Buffer.byteLength(line, "utf8") > TELEMETRY_MAX_BYTES) {
          await rename(logFile, logFile + ".1");
        }
      } catch {
        // 日志文件尚不存在时忽略。
      }
      await appendFile(logFile, line, { encoding: "utf8", mode: 0o600 });
    })
    .catch(() => {
      // 诊断日志异常不得影响主请求链路。
    });
}

function buildTelemetryEntry(
  event: ImageBudgetTelemetryEntry["event"],
  attempt: RecoveryAttemptSnapshot | null,
  backoffLevel: number,
  upstreamStatus: number | null,
  sessionId: string | undefined,
): ImageBudgetTelemetryEntry {
  const effectiveBudget = attempt?.effectiveBudgetBytes;
  return {
    at: new Date().toISOString(),
    sessionId: sessionId ?? null,
    event,
    payloadBytes: attempt?.wirePayloadBytes ?? null,
    imageCount: attempt?.wireImageCount ?? attempt?.imageCount ?? 0,
    imageBase64Bytes: attempt?.wireImageBytes ?? attempt?.imageBytes ?? 0,
    omittedImages: attempt?.omittedImages ?? 0,
    compressedCount: attempt?.compressedCount ?? 0,
    nonImageBytes: attempt?.nonImageBytes ?? 0,
    extraOverheadBytes: attempt?.extraOverheadBytes ?? 0,
    effectiveBudgetBytes:
      typeof effectiveBudget === "number" && Number.isFinite(effectiveBudget) ? effectiveBudget : null,
    configuredBudgetMb: attempt?.configuredBudgetMb ?? null,
    degraded: attempt?.degraded ?? null,
    upstreamStatus,
    elapsedMs: attempt ? Math.max(0, Date.now() - attempt.startedAt) : null,
    backoffLevel,
  };
}

export default function registerWebUiImageBudget(pi: PiExtensionApi) {
  let lastStatus = "";
  const recovery = new ImagePayloadRecoveryState();
  const readLoopGuard = new ImageReadLoopGuard();

  pi.on("before_agent_start", () => {
    readLoopGuard.resetTurn();
    return undefined;
  });

  pi.on("tool_call", (event, ctx) =>
    readLoopGuard.checkBeforeRead(event.toolName, event.input, ctx?.cwd, event.toolCallId),
  );

  pi.on("tool_result", (event, ctx) => {
    const res = readLoopGuard.inspectToolResult(
      event.toolName,
      event.input,
      event.content,
      ctx?.cwd,
      event.isError,
      event.toolCallId,
    );
    return res.replaced ? { content: res.content } : undefined;
  });

  const handleEscalation = (
    ctx: ExtensionHookCtx | undefined,
    notifyText: string | undefined,
    attempt: RecoveryAttemptSnapshot | undefined,
    status: number,
    backoffLevel: number,
  ) => {
    if (notifyText) {
      try {
        ctx?.ui?.notify?.(notifyText, "warning");
      } catch {}
    }
    appendImageBudgetTelemetry(
      process.env.PI_WEBUI_AGENT_DIR,
      buildTelemetryEntry("backoff", attempt ?? recovery.getAttempt(), backoffLevel, status, process.env.PI_WEBUI_SESSION_ID),
    );
  };

  pi.on("before_provider_request", (event) => {
    recovery.recordProviderPayload(event?.payload);
    const attempt = recovery.getAttempt();
    if (attempt && (attempt.imageCount > 0 || (attempt.wireImageCount ?? 0) > 0 || attempt.degraded)) {
      appendImageBudgetTelemetry(
        process.env.PI_WEBUI_AGENT_DIR,
        buildTelemetryEntry("request", attempt, recovery.getBackoffLevel(), null, process.env.PI_WEBUI_SESSION_ID),
      );
    }
    return undefined;
  });

  pi.on("after_provider_response", (event, ctx) => {
    const status = event?.status;
    const res = recovery.recordProviderResponse(status);
    const attempt = res.attempt ?? recovery.getAttempt();
    if (res.escalated) {
      handleEscalation(ctx, res.notifyText, attempt ?? undefined, res.status, res.backoffLevel);
    } else if (
      attempt &&
      (attempt.imageCount > 0 || (attempt.wireImageCount ?? 0) > 0 || attempt.degraded || status === 413 || status === 502)
    ) {
      appendImageBudgetTelemetry(
        process.env.PI_WEBUI_AGENT_DIR,
        buildTelemetryEntry("response", attempt, res.backoffLevel, status ?? null, process.env.PI_WEBUI_SESSION_ID),
      );
    }
  });

  pi.on("message_end", (event, ctx) => {
    const res = recovery.recordAssistantMessageEnd(event?.message);
    if (res.escalated) {
      handleEscalation(ctx, res.notifyText, res.attempt, res.status, res.backoffLevel);
    }
  });

  // Keep "context" registered last for backwards compatibility with mock hook capturers.
  pi.on("context", async (event, ctx) => {
    const agentDir = process.env.PI_WEBUI_AGENT_DIR;
    const sessionId = process.env.PI_WEBUI_SESSION_ID;
    const turnSignature = computeTurnSignature(event.messages);
    readLoopGuard.syncTurnSignature(computeLoopGuardTurnSignature(event.messages));
    if (!hasInlineImages(event.messages)) {
      recovery.beginTextOnlyAttempt({
        nonImageBytes: estimateNonImageBytes(event.messages),
        lastTurn: countUserTurns(event.messages),
      });
      if (lastStatus !== "") {
        try {
          ctx?.ui?.setStatus?.("image-budget", "");
        } catch {}
        lastStatus = "";
      }
      return undefined;
    }
    if (!agentDir) return undefined;
    const cfg = readImageBudgetConfigCached(agentDir);
    const configKey = JSON.stringify(cfg.budgetMb);
    recovery.syncConfig(configKey);
    const currentTurn = countUserTurns(event.messages);
    const overrides = recovery.getContextOverrides(currentTurn, cfg.budgetMb, turnSignature);
    const result = await applyImageBudget(event.messages, {
      budgetMb: cfg.budgetMb,
      pinnedIds: cfg.budgetMb === null && overrides.overrideBudgetBytes === undefined
        ? undefined
        : getPinnedForSession(cfg, sessionId),
      compressImage: defaultCompressor,
      cache,
      extraOverheadBytes: overrides.extraOverheadBytes,
      overrideBudgetBytes: overrides.overrideBudgetBytes,
      overrideMaxKeptImages: overrides.overrideMaxKeptImages,
      degradedMode: overrides.degradedMode,
    });
    recovery.beginAttempt({
      configKey,
      configuredBudgetMb: cfg.budgetMb,
      stats: result.stats,
      lastTurn: result.stats.lastTurn ?? currentTurn,
      turnSignature,
    });
    const nextStatus = formatImageBudgetStatus(result.stats);
    if (nextStatus !== lastStatus) {
      try {
        ctx?.ui?.setStatus?.("image-budget", nextStatus);
      } catch {}
      lastStatus = nextStatus;
    }
    return result.changed ? { messages: result.messages } : undefined;
  });
}
