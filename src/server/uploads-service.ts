import { randomBytes } from "node:crypto";
import { constants, type Stats } from "node:fs";
import * as fs from "node:fs/promises";
import type * as http from "node:http";
import * as path from "node:path";
import { pipeline } from "node:stream/promises";
import type { FsFilePreviewResponse, UploadedFileItem } from "../shared/protocol.js";
import { MAX_PREVIEW_BYTES, readFsFile } from "./fs-service.js";
import { getMimeType, isWithinDirectory, PathGuard, ServerApiError } from "./path-guard.js";

export const MAX_UPLOAD_FILE_BYTES = 50 * 1024 * 1024;
export const MAX_UPLOAD_PREVIEW_BYTES = MAX_PREVIEW_BYTES;
const MIME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9!#$&^_.+-]*\/[a-zA-Z0-9][a-zA-Z0-9!#$&^_.+-]*$/;

export function sanitizeUploadName(rawName: string): string {
  const name = path.posix.basename(rawName.replaceAll("\\", "/"))
    .replace(/[\x00-\x1f\x7f]/g, "")
    .replace(/\s+/gu, " ")
    .replace(/[^\p{L}\p{N}._ -]/gu, "_")
    .replace(/\.{2,}/g, ".")
    .replace(/^[. -]+|[. ]+$/g, "");
  if (!name) return "file";
  if (Buffer.byteLength(name) <= 120) return name;
  const ext = path.extname(name);
  const suffix = Buffer.byteLength(ext) <= 116 ? ext : "";
  let remaining = 120 - Buffer.byteLength(suffix);
  let stem = "";
  for (const char of name.slice(0, name.length - suffix.length)) {
    remaining -= Buffer.byteLength(char);
    if (remaining < 0) break;
    stem += char;
  }
  return stem.replace(/[. ]+$/, "") + suffix;
}

function forbidden(): never {
  throw new ServerApiError("FORBIDDEN_PATH", "禁止访问该上传路径", 403);
}

function child(parent: string, name: string): string {
  const target = path.resolve(parent, name);
  if (!name || name === "." || name === ".." || /[\\/:\x00-\x1f\x7f]/.test(name) ||
      target === parent || !isWithinDirectory(parent, target)) forbidden();
  return target;
}

function missing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException).code === "ENOENT";
}

async function checkedDirectory(parent: string, name: string, create: boolean) {
  const dir = child(parent, name);
  if (create) {
    await fs.mkdir(dir, { mode: 0o700 }).catch((err) => {
      if (err.code !== "EEXIST") throw err;
    });
  }
  if (!(await fs.lstat(dir)).isDirectory() || await fs.realpath(dir) !== dir) forbidden();
  return dir;
}

function itemFor(sessionId: string, file: string, stat: Stats): UploadedFileItem {
  const id = path.basename(file);
  return {
    id, sessionId, path: file,
    name: id.replace(/^[a-z0-9]+-[a-f0-9]{8}-(.+)$/, "$1"),
    sizeBytes: stat.size,
    mimeType: getMimeType(file),
    createdAt: new Date(stat.birthtimeMs || stat.mtimeMs).toISOString(),
  };
}

export class UploadsService {
  readonly uploadsRoot: string;

  constructor(private readonly agentDir: string) {
    this.uploadsRoot = path.join(path.resolve(agentDir), "uploads");
  }

  private validateSession(sessionId: string) {
    if (!/^[A-Za-z0-9._-]+$/.test(sessionId) || sessionId === "." || sessionId === "..") forbidden();
  }

  private async directory(sessionId: string, create = false) {
    this.validateSession(sessionId);
    if (create) await fs.mkdir(this.agentDir, { recursive: true, mode: 0o700 });
    const agent = await fs.realpath(this.agentDir);
    const root = await checkedDirectory(agent, path.basename(this.uploadsRoot), create);
    return checkedDirectory(root, sessionId, create);
  }

  private async resolveFile(sessionId: string, id: string) {
    this.validateSession(sessionId);
    child(child(this.uploadsRoot, sessionId), id);
    if (id.startsWith(".tmp-") || id !== id.trim()) forbidden();
    try {
      const dir = await this.directory(sessionId);
      const file = child(dir, id);
      const stat = await fs.lstat(file);
      if (!stat.isFile() || await fs.realpath(file) !== file) forbidden();
      return itemFor(sessionId, file, stat);
    } catch (err) {
      if (missing(err)) throw new ServerApiError("NOT_FOUND", "上传文件不存在", 404);
      throw err;
    }
  }

  async saveUploadStream(req: http.IncomingMessage, sessionId: string, originalName: string,
    declaredMime?: string): Promise<UploadedFileItem> {
    this.validateSession(sessionId);
    const tooLarge = () => new ServerApiError("BAD_REQUEST", "单文件大小不能超过 50 MB", 413);
    const length = req.headers["content-length"];
    if (length && /^\d+$/.test(length) && Number(length) > MAX_UPLOAD_FILE_BYTES) {
      req.resume();
      throw tooLarge();
    }
    const dir = await this.directory(sessionId, true);
    const id = Date.now().toString(36) + "-" + randomBytes(4).toString("hex") + "-" + sanitizeUploadName(originalName);
    const file = child(dir, id);
    const tmp = child(dir, ".tmp-" + id);
    const handle = await fs.open(tmp, "wx", 0o600);
    try {
      let size = 0;
      try {
        // Keep the HTTP socket available for a 413 response on chunked uploads.
        for await (const chunk of req.iterator({ destroyOnReturn: false })) {
          size += Buffer.byteLength(chunk);
          if (size > MAX_UPLOAD_FILE_BYTES) {
            req.resume();
            throw tooLarge();
          }
          await handle.writeFile(chunk);
        }
        if (req.aborted || (length && /^\d+$/.test(length) && size !== Number(length))) {
          throw new ServerApiError("BAD_REQUEST", "上传未完成", 400);
        }
      } finally {
        await handle.close();
      }
      if (await this.directory(sessionId) !== dir) forbidden();
      await fs.rename(tmp, file);
    } catch (err) {
      await fs.unlink(tmp).catch((e) => { if (!missing(e)) throw e; });
      throw err;
    }
    const item = await this.resolveFile(sessionId, id);
    if (declaredMime && MIME_PATTERN.test(declaredMime)) item.mimeType = declaredMime.toLowerCase();
    return item;
  }

  async listSessionUploads(sessionId: string): Promise<UploadedFileItem[]> {
    const files: { item: UploadedFileItem; time: number }[] = [];
    try {
      const dir = await this.directory(sessionId);
      for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
        if (!entry.isFile() || entry.name.startsWith(".tmp-")) continue;
        const file = child(dir, entry.name);
        const stat = await fs.lstat(file).catch((err) => {
          if (!missing(err)) throw err;
          return null;
        });
        if (stat?.isFile() && await fs.realpath(file) === file) {
          files.push({ item: itemFor(sessionId, file, stat), time: stat.mtimeMs });
        }
      }
    } catch (err) {
      if (!missing(err)) throw err;
    }
    return files.sort((a, b) => b.time - a.time).map(({ item }) => item);
  }

  async previewUpload(sessionId: string, id: string): Promise<FsFilePreviewResponse> {
    const item = await this.resolveFile(sessionId, id);
    const dir = path.dirname(item.path);
    const preview = await readFsFile(new PathGuard([dir]), dir, id);
    return { ...preview, rel: item.path, name: item.name, uploadRef: { sessionId, id } };
  }

  async resolveUpload(sessionId: string, id: string): Promise<UploadedFileItem> {
    return this.resolveFile(sessionId, id);
  }

  async writeRawUploadResponse(sessionId: string, id: string, res: http.ServerResponse, req?: http.IncomingMessage): Promise<void> {
    const item = await this.resolveFile(sessionId, id);
    res.setHeader("Content-Type", item.mimeType);
    res.setHeader("Content-Length", item.sizeBytes);
    res.setHeader("X-Content-Type-Options", "nosniff");
    if (/\.(svg|html?|xhtml|xml)$/i.test(id)) res.setHeader("Content-Security-Policy", "sandbox");
    const etag = `"u-${encodeURIComponent(item.id)}-${item.sizeBytes}"`;
    res.setHeader("ETag", etag);
    res.setHeader("Cache-Control", "private, max-age=3600");
    if (req?.headers["if-none-match"] === etag) res.statusCode = 304;
    if (res.statusCode === 304 || req?.method === "HEAD") {
      res.end();
      return;
    }
    const handle = await fs.open(item.path, constants.O_RDONLY | constants.O_NOFOLLOW);
    await pipeline(handle.createReadStream(), res);
  }

  async deleteUpload(sessionId: string, id: string): Promise<boolean> {
    try {
      await fs.unlink((await this.resolveFile(sessionId, id)).path);
      return true;
    } catch (err) {
      if (missing(err) || (err instanceof ServerApiError && err.code === "NOT_FOUND")) return false;
      throw err;
    }
  }

  async deleteSessionUploads(sessionId: string): Promise<void> {
    try {
      await fs.rm(await this.directory(sessionId), { recursive: true, force: true });
    } catch (err) {
      if (!missing(err)) throw err;
    }
  }
}
