import { execFile } from "node:child_process";
import { existsSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

import {
  applyImageBudget, formatImageBudgetStatus, getPinnedForSession, hasInlineImages, readImageBudgetConfigCached,
  type ImageCompressor, type ImageCompressResult,
} from "./image-budget-core.js";

type Message = { role?: string; content?: unknown; toolCallId?: string };
interface PiExtensionApi {
  on(name: "context", handler: (
    event: { messages: Message[] },
    ctx?: { ui?: { setStatus?: (key: string, value: string) => void } },
  ) => Promise<{ messages: Message[] } | undefined>): void;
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
with Image.open(sys.stdin.buffer) as image:
    image = ImageOps.exif_transpose(image)
    image.thumbnail((1536, 1536))
    image = image.convert("RGB")
    for quality in (82, 70, 55, 40):
        output = io.BytesIO()
        image.save(output, "JPEG", quality=quality, optimize=True)
        if output.tell() <= 340 * 1024:
            break
    sys.stdout.buffer.write(output.getvalue())
`;

function pillow(input: Buffer): Promise<ImageCompressResult | null> {
  return new Promise((resolve) => {
    const child = execFile("python3", ["-c", pillowScript], {
      timeout: 6000, maxBuffer: 32 * 1024 * 1024, encoding: "buffer",
    }, (error, stdout) => {
      resolve(error || !stdout.length ? null : { data: stdout.toString("base64"), mimeType: "image/jpeg" });
    });
    child.stdin?.on("error", () => resolve(null));
    child.stdin?.end(input);
  });
}

const defaultCompressor: ImageCompressor = async (base64, mimeType, { maxDim }) => {
  const input = Buffer.from(base64, "base64");
  try {
    const resize = await (resizePromise ??= findResize());
    if (resize) {
      const res = await resize(input, mimeType, {
        maxWidth: maxDim, maxHeight: maxDim, maxBytes: 340 * 1024, jpegQuality: 82,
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
  return pillow(input).catch(() => null);
};

export default function registerWebUiImageBudget(pi: PiExtensionApi) {
  let lastStatus = "";
  pi.on("context", async (event, ctx) => {
    if (!hasInlineImages(event.messages)) {
      if (lastStatus !== "") {
        try {
          ctx?.ui?.setStatus?.("image-budget", "");
        } catch {}
        lastStatus = "";
      }
      return undefined;
    }
    const agentDir = process.env.PI_WEBUI_AGENT_DIR;
    if (!agentDir) return undefined;
    const sessionId = process.env.PI_WEBUI_SESSION_ID;
    const cfg = readImageBudgetConfigCached(agentDir);
    const result = await applyImageBudget(event.messages, {
      budgetMb: cfg.budgetMb,
      pinnedIds: getPinnedForSession(cfg, sessionId),
      compressImage: defaultCompressor,
      cache,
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
