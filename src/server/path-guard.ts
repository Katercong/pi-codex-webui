import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import type { ApiError, ApiErrorCode } from "../shared/index.js";

const DEFAULT_STATUS_CODES: Record<ApiErrorCode, number> = {
  UNAUTHORIZED: 401,
  BAD_REQUEST: 400,
  NOT_FOUND: 404,
  FORBIDDEN_PATH: 403,
  WORKER_LIMIT_REACHED: 429,
  PI_NOT_AVAILABLE: 503,
  GIT_NOT_REPO: 400,
  CONFLICT: 409,
  INTERNAL_ERROR: 500,
};

export class ServerApiError extends Error {
  readonly statusCode: number;
  readonly code: ApiErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(code: ApiErrorCode, message: string, statusCode?: number, details?: Record<string, unknown>) {
    super(message);
    this.name = "ServerApiError";
    this.code = code;
    this.statusCode = statusCode ?? DEFAULT_STATUS_CODES[code];
    this.details = details;
  }

  toJSON(): ApiError {
    if (this.details !== undefined) {
      return {
        code: this.code,
        message: this.message,
        details: this.details,
      };
    }
    return {
      code: this.code,
      message: this.message,
    };
  }
}

export function toApiError(err: unknown): { statusCode: number; body: ApiError } {
  if (err instanceof ServerApiError) {
    return {
      statusCode: err.statusCode,
      body: err.toJSON(),
    };
  }

  if (err instanceof Error) {
    const nodeErr = err as NodeJS.ErrnoException;
    if (nodeErr.code === "ENOENT") {
      return {
        statusCode: 404,
        body: { code: "NOT_FOUND", message: err.message || "Path not found" },
      };
    }
    if (nodeErr.code === "EACCES" || nodeErr.code === "EPERM") {
      return {
        statusCode: 403,
        body: { code: "FORBIDDEN_PATH", message: err.message || "Permission denied" },
      };
    }
    return {
      statusCode: 500,
      body: { code: "INTERNAL_ERROR", message: err.message || "Internal server error" },
    };
  }

  return {
    statusCode: 500,
    body: { code: "INTERNAL_ERROR", message: String(err) || "Internal server error" },
  };
}

function normalizeComparisonPath(targetPath: string): string {
  const resolved = path.resolve(targetPath);
  const root = path.parse(resolved).root;
  const trimmed =
    resolved.length > root.length && (resolved.endsWith(path.sep) || resolved.endsWith("/"))
      ? resolved.slice(0, -1)
      : resolved;
  return process.platform === "win32" ? trimmed.toLowerCase() : trimmed;
}

export function isWithinDirectory(rootDir: string, candidatePath: string): boolean {
  const rootKey = normalizeComparisonPath(rootDir);
  const targetKey = normalizeComparisonPath(candidatePath);
  if (rootKey === targetKey) {
    return true;
  }
  const rel = path.relative(rootKey, targetKey);
  return (
    rel === "" ||
    (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !rel.startsWith("../") && !path.isAbsolute(rel))
  );
}

function assertNoNullBytes(rawPath: string): void {
  if (rawPath.includes("\0")) {
    throw new ServerApiError("FORBIDDEN_PATH", "Path contains null bytes", 403);
  }
}

function hasTraversalOrAbsolutePrefix(rel: string): boolean {
  if (path.isAbsolute(rel) || rel.startsWith("/") || rel.startsWith("\\") || /^[A-Za-z]:/.test(rel)) {
    return true;
  }
  const segments = rel.split(/[/\\]+/);
  return segments.some((segment) => segment === "..");
}

async function isExistingDirectory(dirPath: string): Promise<boolean> {
  try {
    const stat = await fs.stat(dirPath);
    return stat.isDirectory();
  } catch {
    return false;
  }
}

export class PathGuard {
  private readonly roots = new Map<string, string>();

  constructor(initialRoots?: string[]) {
    if (!initialRoots) return;
    for (const root of initialRoots) {
      if (typeof root !== "string" || root.trim() === "" || root.includes("\0")) {
        continue;
      }
      try {
        const resolved = path.resolve(root);
        const stat = fsSync.statSync(resolved);
        if (stat.isDirectory()) {
          const real = fsSync.realpathSync(resolved);
          this.roots.set(normalizeComparisonPath(real), real);
        }
      } catch {
        // Ignore unavailable initial roots at construction time
      }
    }
  }

  async allowRoot(dirPath: string): Promise<string> {
    if (typeof dirPath !== "string" || dirPath.trim() === "") {
      throw new ServerApiError("BAD_REQUEST", "Directory path is required", 400);
    }
    assertNoNullBytes(dirPath);

    const resolved = path.resolve(dirPath);
    let stat: fsSync.Stats;
    try {
      stat = await fs.stat(resolved);
    } catch (err) {
      const nodeErr = err as NodeJS.ErrnoException;
      if (nodeErr.code === "ENOENT" || nodeErr.code === "ENOTDIR") {
        throw new ServerApiError("NOT_FOUND", `Directory does not exist: ${dirPath}`, 404);
      }
      throw err;
    }

    if (!stat.isDirectory()) {
      throw new ServerApiError("BAD_REQUEST", `Path is not a directory: ${dirPath}`, 400);
    }

    const real = await fs.realpath(resolved);
    this.roots.set(normalizeComparisonPath(real), real);
    return real;
  }

  removeRoot(root: string) {
    this.roots.delete(normalizeComparisonPath(root));
  }
  listRoots(): string[] {
    return Array.from(this.roots.values());
  }

  private isInsideAnyRoot(realPath: string): boolean {
    for (const rootReal of this.roots.values()) {
      if (isWithinDirectory(rootReal, realPath)) {
        return true;
      }
    }
    return false;
  }

  async assertAllowedWorkspace(cwd: string): Promise<string> {
    if (typeof cwd !== "string" || cwd.trim() === "") {
      throw new ServerApiError("BAD_REQUEST", "Workspace path is required", 400);
    }
    assertNoNullBytes(cwd);

    const resolved = path.resolve(cwd);
    if (!(await isExistingDirectory(resolved))) {
      // Check lexical containment first so non-existent external paths still fail with 403
      if (!this.isInsideAnyRoot(resolved)) {
        throw new ServerApiError("FORBIDDEN_PATH", "Workspace path is outside allowed roots", 403);
      }
      throw new ServerApiError("NOT_FOUND", `Workspace directory not found: ${cwd}`, 404);
    }

    const realCwd = await fs.realpath(resolved);
    if (!this.isInsideAnyRoot(realCwd)) {
      throw new ServerApiError("FORBIDDEN_PATH", "Workspace path is outside allowed roots", 403);
    }
    return realCwd;
  }

  async resolveSafePath(cwd: string, rel: string, options?: { allowMissingLeaf?: boolean }): Promise<string> {
    const rootReal = await this.assertAllowedWorkspace(cwd);

    if (typeof rel !== "string") {
      throw new ServerApiError("BAD_REQUEST", "Relative path must be a string", 400);
    }
    assertNoNullBytes(rel);

    const trimmedRel = rel.trim();
    if (trimmedRel === "" || trimmedRel === ".") {
      return rootReal;
    }

    if (hasTraversalOrAbsolutePrefix(trimmedRel)) {
      throw new ServerApiError("FORBIDDEN_PATH", "Path traversal or absolute path is forbidden", 403);
    }

    const candidate = path.resolve(rootReal, trimmedRel);
    if (!isWithinDirectory(rootReal, candidate)) {
      throw new ServerApiError("FORBIDDEN_PATH", "Path escapes workspace root", 403);
    }

    try {
      const realTarget = await fs.realpath(candidate);
      if (!isWithinDirectory(rootReal, realTarget)) {
        throw new ServerApiError("FORBIDDEN_PATH", "Symlink escapes workspace root", 403);
      }
      return realTarget;
    } catch (err) {
      const nodeErr = err as NodeJS.ErrnoException;
      if (nodeErr.code !== "ENOENT" && nodeErr.code !== "ENOTDIR") {
        throw err;
      }

      // Check if candidate itself is a dangling symlink
      try {
        const lstat = await fs.lstat(candidate);
        if (lstat.isSymbolicLink()) {
          throw new ServerApiError("FORBIDDEN_PATH", "Dangling symlink is forbidden", 403);
        }
      } catch (lstatErr) {
        if (lstatErr instanceof ServerApiError) {
          throw lstatErr;
        }
      }

      // Walk up to the nearest existing ancestor to validate there is no symlink escape above missing leaf
      let probe = path.dirname(candidate);
      const missingSegments: string[] = [path.basename(candidate)];

      while (isWithinDirectory(rootReal, probe)) {
        try {
          const realAncestor = await fs.realpath(probe);
          if (!isWithinDirectory(rootReal, realAncestor)) {
            throw new ServerApiError("FORBIDDEN_PATH", "Parent symlink escapes workspace root", 403);
          }

          if (!options?.allowMissingLeaf) {
            throw new ServerApiError("NOT_FOUND", `Path does not exist: ${trimmedRel}`, 404);
          }

          return path.join(realAncestor, ...missingSegments.reverse());
        } catch (probeErr) {
          if (probeErr instanceof ServerApiError) {
            throw probeErr;
          }
          const probeNodeErr = probeErr as NodeJS.ErrnoException;
          if (probeNodeErr.code !== "ENOENT" && probeNodeErr.code !== "ENOTDIR") {
            throw probeErr;
          }

          // Check if probe is a dangling symlink
          try {
            const probeLstat = await fs.lstat(probe);
            if (probeLstat.isSymbolicLink()) {
              throw new ServerApiError("FORBIDDEN_PATH", "Dangling parent symlink is forbidden", 403);
            }
          } catch (lstatErr) {
            if (lstatErr instanceof ServerApiError) {
              throw lstatErr;
            }
          }

          if (normalizeComparisonPath(probe) === normalizeComparisonPath(rootReal)) {
            break;
          }
          missingSegments.push(path.basename(probe));
          probe = path.dirname(probe);
        }
      }

      if (!options?.allowMissingLeaf) {
        throw new ServerApiError("NOT_FOUND", `Path does not exist: ${trimmedRel}`, 404);
      }
      return candidate;
    }
  }
}

const MIME_TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".avif": "image/avif",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".cjs": "text/javascript; charset=utf-8",
  ".ts": "text/plain; charset=utf-8",
  ".tsx": "text/plain; charset=utf-8",
  ".jsx": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".tsv": "text/tab-separated-values; charset=utf-8",
  ".yaml": "application/yaml",
  ".yml": "application/yaml",
  ".toml": "application/toml",
  ".sql": "application/sql",
  ".zip": "application/zip",
  ".gz": "application/gzip",
  ".tgz": "application/gzip",
  ".tar": "application/x-tar",
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".m4a": "audio/mp4",
  ".ogg": "audio/ogg",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".pdf": "application/pdf",
  ".bin": "application/octet-stream",
};

const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg", ".avif", ".bmp", ".ico"]);

const LANGUAGE_EXTENSIONS: Record<string, string> = {
  ".ts": "typescript",
  ".mts": "typescript",
  ".cts": "typescript",
  ".tsx": "tsx",
  ".js": "javascript",
  ".mjs": "javascript",
  ".cjs": "javascript",
  ".jsx": "jsx",
  ".json": "json",
  ".jsonc": "jsonc",
  ".md": "markdown",
  ".markdown": "markdown",
  ".css": "css",
  ".scss": "scss",
  ".less": "less",
  ".html": "html",
  ".htm": "html",
  ".xml": "xml",
  ".svg": "xml",
  ".yaml": "yaml",
  ".yml": "yaml",
  ".toml": "toml",
  ".ini": "ini",
  ".py": "python",
  ".rs": "rust",
  ".go": "go",
  ".java": "java",
  ".c": "c",
  ".h": "c",
  ".cpp": "cpp",
  ".cc": "cpp",
  ".cxx": "cpp",
  ".hpp": "cpp",
  ".sh": "bash",
  ".bash": "bash",
  ".zsh": "bash",
  ".ps1": "powershell",
  ".sql": "sql",
  ".csv": "csv",
  ".tsv": "tsv",
  ".txt": "text",
  ".log": "text",
};

export function getMimeType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  return MIME_TYPES[ext] ?? "application/octet-stream";
}

export function isImageFile(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  return IMAGE_EXTENSIONS.has(ext);
}

export function isSvgFile(filePath: string): boolean {
  return path.extname(filePath).toLowerCase() === ".svg";
}

export function detectLanguage(filePath: string): string | null {
  const base = path.basename(filePath).toLowerCase();
  if (base === "dockerfile") return "dockerfile";
  if (base === "makefile") return "makefile";
  const ext = path.extname(filePath).toLowerCase();
  return LANGUAGE_EXTENSIONS[ext] ?? null;
}
