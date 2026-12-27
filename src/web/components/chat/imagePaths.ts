import type { GeneratedImageAsset } from "../../../shared/index.js";

const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif|bmp|avif)$/i;
const MAX_AUTO_IMAGES = 16;

function normalizeSlashes(p: string): string {
  return p.replace(/\\/g, "/");
}

function isSafeRelative(rel: string): boolean {
  if (!rel || rel.includes("\0") || rel.startsWith("/") || /^[A-Za-z]:/.test(rel)) return false;
  return !rel.split("/").some((seg) => seg === "..");
}

function extractRawPathCandidates(text: string): string[] {
  if (!text) return [];
  const found: string[] = [];
  const push = (raw: string | undefined) => {
    if (!raw) return;
    let candidate = raw.trim().replace(/^['"`(（]+|['"`）),，。;:!！?？]+$/g, "");
    if (!candidate) return;
    if (/^(?:https?:\/\/|data:|blob:|mailto:)/i.test(candidate)) return;
    if (!IMAGE_EXT_RE.test(candidate)) return;
    found.push(candidate);
  };

  // Markdown image/link targets: ![alt](path) or [label](path)
  const mdLinkRe = /!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  let m: RegExpExecArray | null;
  while ((m = mdLinkRe.exec(text)) !== null) {
    push(m[1]);
  }

  // Inline code: `path/to/image.png`
  const codeRe = /`([^`\r\n]+)`/g;
  while ((m = codeRe.exec(text)) !== null) {
    push(m[1]);
  }

  // Bare paths in prose or tool outputs (skip inside already-matched URLs)
  const bareRe =
    /(?:^|[\s"'`（(：:=])((?:\/|[A-Za-z]:[\\/]|[A-Za-z0-9._-]+[\\/])[^\s"'`<>()（）,，。;:=]+?\.(?:png|jpe?g|webp|gif|bmp|avif))(?=$|[\s"'`）),，。;:!！?？])/gi;
  while ((m = bareRe.exec(text)) !== null) {
    push(m[1]);
  }

  return found;
}

function resolveCandidateToAsset(
  rawCandidate: string,
  options: {
    cwd: string | null;
    rawFileUrl: (cwd: string, rel: string) => string;
    rawUploadUrl: (sessionId: string, id: string) => string;
  },
): GeneratedImageAsset | null {
  if (rawCandidate.includes("\0")) return null;
  const cleaned = normalizeSlashes(rawCandidate.trim()).replace(/^\.\//, "");
  if (!IMAGE_EXT_RE.test(cleaned)) return null;

  // 1. Uploaded file directory: .../uploads/<sessionId>/<uploadId>
  const uploadMatch = /(?:^|\/)uploads\/([A-Za-z0-9._-]+)\/([^/]+)$/.exec(cleaned);
  if (uploadMatch && uploadMatch[1] && uploadMatch[2] && uploadMatch[2] !== ".." && uploadMatch[2] !== ".") {
    const sessionId = uploadMatch[1];
    const uploadId = uploadMatch[2];
    const src = options.rawUploadUrl(sessionId, uploadId);
    return {
      id: `path-up-${sessionId}-${uploadId}`,
      mimeType: guessMimeFromPath(uploadId),
      data: src,
      alt: uploadId,
      path: cleaned,
      width: null,
      height: null,
    };
  }

  // 2. Workspace relative or absolute path under cwd
  if (!options.cwd) return null;
  const normCwd = normalizeSlashes(options.cwd).replace(/\/+$/, "");
  let rel: string | null = null;

  if (cleaned.startsWith("/") || /^[A-Za-z]:\//.test(cleaned)) {
    const lowerCleaned = cleaned.toLowerCase();
    const lowerCwd = normCwd.toLowerCase();
    if (lowerCleaned.startsWith(`${lowerCwd}/`)) {
      rel = cleaned.slice(normCwd.length + 1);
    } else {
      return null;
    }
  } else {
    rel = cleaned;
  }

  rel = rel.replace(/^\/+/, "");
  if (!isSafeRelative(rel)) return null;

  const src = options.rawFileUrl(options.cwd, rel);
  const tail = rel.split("/").pop() || rel;
  return {
    id: `path-ws-${rel}`,
    mimeType: guessMimeFromPath(tail),
    data: src,
    alt: tail,
    path: rel,
    width: null,
    height: null,
  };
}

function guessMimeFromPath(name: string): string {
  const lower = name.toLowerCase();
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".gif")) return "image/gif";
  if (lower.endsWith(".bmp")) return "image/bmp";
  if (lower.endsWith(".avif")) return "image/avif";
  return "image/png";
}

function collectArgPaths(args: Record<string, unknown> | undefined): string[] {
  if (!args || typeof args !== "object") return [];
  const out: string[] = [];
  for (const key of ["path", "file", "filePath", "filename", "output", "outputPath", "image"]) {
    const val = args[key];
    if (typeof val === "string" && IMAGE_EXT_RE.test(val.trim())) {
      out.push(val.trim());
    }
  }
  return out;
}

/**
 * 从助手正文、工具参数和工具输出中安全提取工作区/上传目录图片路径，用于前端自动懒加载预览。
 * 绝不把图片字节塞回模型上下文。
 */
export function extractLocalImageAssets(
  sources: {
    texts: string[];
    toolArgs?: Record<string, unknown>[];
    toolOutputs?: string[];
  },
  options: {
    cwd: string | null;
    rawFileUrl: (cwd: string, rel: string) => string;
    rawUploadUrl: (sessionId: string, id: string) => string;
    existingPaths?: ReadonlySet<string>;
    existingUrls?: ReadonlySet<string>;
  },
): GeneratedImageAsset[] {
  const candidates: string[] = [];
  for (const text of sources.texts) {
    candidates.push(...extractRawPathCandidates(text));
  }
  for (const args of sources.toolArgs ?? []) {
    candidates.push(...collectArgPaths(args));
  }
  for (const output of sources.toolOutputs ?? []) {
    candidates.push(...extractRawPathCandidates(output));
  }

  const seenPaths = new Set<string>(options.existingPaths ?? []);
  const seenUrls = new Set<string>(options.existingUrls ?? []);
  const assets: GeneratedImageAsset[] = [];

  for (const candidate of candidates) {
    if (assets.length >= MAX_AUTO_IMAGES) break;
    const asset = resolveCandidateToAsset(candidate, options);
    if (!asset) continue;
    const pathKey = asset.path ? normalizeSlashes(asset.path).toLowerCase() : "";
    if ((pathKey && seenPaths.has(pathKey)) || seenUrls.has(asset.data)) continue;
    if (pathKey) seenPaths.add(pathKey);
    seenUrls.add(asset.data);
    assets.push(asset);
  }

  return assets;
}

/**
 * 从 `tool_execution_end` 的 `result` 中实时提取工具返回的图片块，供对话流即时渲染。
 */
export function extractLiveToolImages(
  result: unknown,
  toolCallId: string,
  toolArgs?: Record<string, unknown>,
): GeneratedImageAsset[] {
  const blocks = Array.isArray(result)
    ? result
    : result && typeof result === "object" && Array.isArray((result as { content?: unknown }).content)
      ? ((result as { content: unknown[] }).content)
      : [];
  if (blocks.length === 0) return [];

  const hintedPath = collectArgPaths(toolArgs)[0] ?? null;
  const images: GeneratedImageAsset[] = [];
  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i];
    if (!block || typeof block !== "object") continue;
    const rec = block as Record<string, unknown>;
    if (rec.type !== "image" || typeof rec.data !== "string" || typeof rec.mimeType !== "string") continue;
    const itemPath = typeof rec.path === "string" && rec.path.trim() ? rec.path.trim() : hintedPath;
    const tail = itemPath ? normalizeSlashes(itemPath).split("/").pop() ?? null : null;
    images.push({
      id: `live-${toolCallId}-${i}`,
      mimeType: rec.mimeType,
      data: rec.data,
      alt: typeof rec.alt === "string" && rec.alt.trim() ? rec.alt.trim() : tail,
      path: itemPath,
      width: typeof rec.width === "number" ? rec.width : null,
      height: typeof rec.height === "number" ? rec.height : null,
    });
  }
  return images;
}

export function withImagePreviewWidth(src: string, width: number): string {
  if (!src.startsWith("/api/")) return src;
  const url = new URL(src, "http://localhost");
  const path = url.pathname;
  if (path !== "/api/fs/raw" && !(path.startsWith("/api/uploads/") && path.endsWith("/raw")) &&
      !(path.startsWith("/api/sessions/") && path.includes("/images/"))) return src;
  const skip = /\.(svg|gif)$/i;
  if (skip.test(path) || skip.test(url.searchParams.get("rel") ?? "")) return src;
  url.searchParams.set("w", String(width));
  return path + url.search + url.hash;
}

export function imageSources(src: string) {
  return { src, previewSrc: withImagePreviewWidth(src, 720), thumbSrc: withImagePreviewWidth(src, 160) };
}
