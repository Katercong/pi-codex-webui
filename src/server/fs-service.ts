import * as fsSync from "node:fs";
import * as fs from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import * as path from "node:path";
import type { FsFilePreviewResponse, FsSearchResponse, FsTreeNode, FsTreeResponse } from "../shared/index.js";
import {
  PathGuard,
  ServerApiError,
  detectLanguage,
  getMimeType,
  isImageFile,
  isSvgFile,
  isWithinDirectory,
} from "./path-guard.js";

export const MAX_PREVIEW_BYTES = 512 * 1024;

const MAX_EXISTS_PATHS = 64;

export async function checkFsFilesExist(guard: PathGuard, cwd: string, rels: string[]): Promise<string[]> {
  const workspaceRoot = await guard.assertAllowedWorkspace(cwd);
  const paths = [...new Set(rels.filter((rel) => typeof rel === "string" && rel.trim()))].slice(0, MAX_EXISTS_PATHS);
  const results = await Promise.all(paths.map(async (rel) => {
    try {
      const target = await guard.resolveSafePath(workspaceRoot, rel);
      const stat = await fs.stat(target);
      return stat.isFile() ? rel : null;
    } catch {
      return null;
    }
  }));
  return results.filter((rel) => rel !== null);
}

const MAX_SEARCH_VISITED = 4000;
const BINARY_SNIFF_BYTES = 8192;
const SKIPPED_DIRS = new Set([".git", "node_modules", "dist", ".next", ".turbo", "coverage"]);

function toPosixRel(rootDir: string, targetPath: string): string {
  const rel = path.relative(rootDir, targetPath);
  if (!rel || rel === ".") return "";
  return rel.split(path.sep).join("/");
}

async function resolveChildIfSafe(
  workspaceRoot: string,
  entryPath: string,
  isSymlink: boolean,
): Promise<fsSync.Stats | null> {
  try {
    if (isSymlink) {
      const realChild = await fs.realpath(entryPath);
      if (!isWithinDirectory(workspaceRoot, realChild)) {
        return null;
      }
      return await fs.stat(realChild);
    }
    return await fs.stat(entryPath);
  } catch {
    return null;
  }
}

async function dirHasVisibleChildren(dirPath: string): Promise<boolean> {
  try {
    const dir = await fs.opendir(dirPath);
    try {
      for await (const dirent of dir) {
        if (!SKIPPED_DIRS.has(dirent.name)) {
          return true;
        }
      }
      return false;
    } finally {
      await dir.close().catch(() => {});
    }
  } catch {
    return false;
  }
}

export async function listFsTree(
  guard: PathGuard,
  cwd: string,
  rel = "",
  limit = 200,
  offset = 0,
): Promise<FsTreeResponse> {
  const workspaceRoot = await guard.assertAllowedWorkspace(cwd);
  const targetDir = await guard.resolveSafePath(workspaceRoot, rel);

  const dirStat = await fs.stat(targetDir);
  if (!dirStat.isDirectory()) {
    throw new ServerApiError("BAD_REQUEST", "Target path is not a directory", 400);
  }

  const effectiveLimit = Math.max(1, Math.min(Number.isFinite(limit) ? Math.floor(limit) : 200, 1000));
  const dirents = await fs.readdir(targetDir, { withFileTypes: true });

  const resolvedItems: {
    name: string;
    fullPath: string;
    isDirectory: boolean;
    stat: fsSync.Stats;
  }[] = [];

  for (const dirent of dirents) {
    if (SKIPPED_DIRS.has(dirent.name)) {
      continue;
    }
    const fullPath = path.join(targetDir, dirent.name);
    const stat = await resolveChildIfSafe(workspaceRoot, fullPath, dirent.isSymbolicLink());
    if (!stat) {
      continue;
    }
    resolvedItems.push({
      name: dirent.name,
      fullPath,
      isDirectory: stat.isDirectory(),
      stat,
    });
  }

  resolvedItems.sort((a, b) => {
    if (a.isDirectory !== b.isDirectory) {
      return a.isDirectory ? -1 : 1;
    }
    return a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) || a.name.localeCompare(b.name);
  });

  offset = Math.max(0, offset);
  const truncated = resolvedItems.length > offset + effectiveLimit;
  const sliced = resolvedItems.slice(offset, offset + effectiveLimit);

  const entries: FsTreeNode[] = await Promise.all(
    sliced.map(async (item) => ({
      name: item.name,
      rel: toPosixRel(workspaceRoot, item.fullPath),
      isDirectory: item.isDirectory,
      sizeBytes: item.isDirectory ? null : item.stat.size,
      mtimeMs: Number.isFinite(item.stat.mtimeMs) ? item.stat.mtimeMs : null,
      hasChildren: item.isDirectory ? await dirHasVisibleChildren(item.fullPath) : false,
    })),
  );

  return {
    cwd: workspaceRoot,
    rel: toPosixRel(workspaceRoot, targetDir),
    entries,
    truncated,
  };
}

function scoreMatch(queryLower: string, rel: string, name: string): number | null {
  const nameLower = name.toLowerCase();
  const relLower = rel.toLowerCase();

  if (nameLower === queryLower) {
    return 1000;
  }
  if (nameLower.startsWith(queryLower)) {
    return 850 - Math.min(nameLower.length, 200);
  }
  const nameIdx = nameLower.indexOf(queryLower);
  if (nameIdx !== -1) {
    return 700 - Math.min(nameIdx * 4 + nameLower.length, 200);
  }
  const relIdx = relLower.indexOf(queryLower);
  if (relIdx !== -1) {
    return 500 - Math.min(relIdx * 2 + relLower.length, 200);
  }

  // Fuzzy subsequence matching against rel
  let qi = 0;
  let score = 0;
  let consecutive = 0;
  for (let ri = 0; ri < relLower.length && qi < queryLower.length; ri++) {
    if (relLower[ri] === queryLower[qi]) {
      consecutive += 1;
      score += 10 + consecutive * 6;
      if (ri === 0 || "/\\-_.".includes(relLower[ri - 1] ?? "")) {
        score += 12;
      }
      qi += 1;
    } else {
      consecutive = 0;
    }
  }

  if (qi < queryLower.length) {
    return null;
  }
  return Math.max(1, score - Math.floor(relLower.length / 4));
}

export async function searchFs(
  guard: PathGuard,
  cwd: string,
  q: string,
  limit = 40,
): Promise<FsSearchResponse> {
  const workspaceRoot = await guard.assertAllowedWorkspace(cwd);
  const query = q.trim();
  const effectiveLimit = Math.max(1, Math.min(Number.isFinite(limit) ? Math.floor(limit) : 40, 200));

  if (query === "") {
    return {
      cwd: workspaceRoot,
      query: q,
      hits: [],
      truncated: false,
    };
  }

  const queryLower = query.toLowerCase();
  const queue: string[] = [workspaceRoot];
  const hits: { rel: string; name: string; isDirectory: boolean; score: number }[] = [];
  let visited = 0;
  let truncated = false;

  while (queue.length > 0) {
    const currentDir = queue.shift()!;
    let dirents: fsSync.Dirent[];
    try {
      dirents = await fs.readdir(currentDir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const dirent of dirents) {
      if (SKIPPED_DIRS.has(dirent.name)) {
        continue;
      }
      visited += 1;
      if (visited > MAX_SEARCH_VISITED) {
        truncated = true;
        break;
      }

      const fullPath = path.join(currentDir, dirent.name);
      let isDirectory = dirent.isDirectory();

      if (dirent.isSymbolicLink()) {
        const stat = await resolveChildIfSafe(workspaceRoot, fullPath, true);
        if (!stat) {
          continue;
        }
        isDirectory = stat.isDirectory();
      }

      const rel = toPosixRel(workspaceRoot, fullPath);
      const score = scoreMatch(queryLower, rel, dirent.name);
      if (score !== null) {
        hits.push({
          rel,
          name: dirent.name,
          isDirectory,
          score,
        });
      }

      if (isDirectory) {
        queue.push(fullPath);
      }
    }

    if (truncated) {
      break;
    }
  }

  hits.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.isDirectory !== b.isDirectory) return a.isDirectory ? 1 : -1;
    if (a.rel.length !== b.rel.length) return a.rel.length - b.rel.length;
    return a.rel.localeCompare(b.rel);
  });

  if (hits.length > effectiveLimit) {
    truncated = true;
  }

  return {
    cwd: workspaceRoot,
    query: q,
    hits: hits.slice(0, effectiveLimit),
    truncated,
  };
}

export async function readFsFile(guard: PathGuard, cwd: string, rel: string): Promise<FsFilePreviewResponse> {
  const workspaceRoot = await guard.assertAllowedWorkspace(cwd);
  const targetFile = await guard.resolveSafePath(workspaceRoot, rel);

  const stat = await fs.stat(targetFile);
  if (stat.isDirectory()) {
    throw new ServerApiError("BAD_REQUEST", "Target path is a directory", 400);
  }

  const normalizedRel = toPosixRel(workspaceRoot, targetFile);
  const name = path.basename(targetFile);
  const mimeType = getMimeType(targetFile);
  const mtimeMs = Number.isFinite(stat.mtimeMs) ? stat.mtimeMs : null;

  if (isImageFile(targetFile)) {
    return {
      cwd: workspaceRoot,
      rel: normalizedRel,
      name,
      kind: "image",
      mimeType,
      sizeBytes: stat.size,
      truncated: false,
      language: null,
      content: null,
      mtimeMs,
    };
  }

  const bytesToRead = Math.min(stat.size, MAX_PREVIEW_BYTES);
  const buffer = Buffer.allocUnsafe(bytesToRead);
  let bytesRead = 0;

  const handle = await fs.open(targetFile, "r");
  try {
    while (bytesRead < bytesToRead) {
      const result = await handle.read(buffer, bytesRead, bytesToRead - bytesRead, bytesRead);
      if (result.bytesRead === 0) break;
      bytesRead += result.bytesRead;
    }
  } finally {
    await handle.close();
  }

  const slice = buffer.subarray(0, bytesRead);
  const sniffLen = Math.min(bytesRead, BINARY_SNIFF_BYTES);
  if (slice.subarray(0, sniffLen).includes(0)) {
    return {
      cwd: workspaceRoot,
      rel: normalizedRel,
      name,
      kind: "binary",
      mimeType,
      sizeBytes: stat.size,
      truncated: false,
      language: null,
      content: null,
      mtimeMs,
    };
  }

  return {
    cwd: workspaceRoot,
    rel: normalizedRel,
    name,
    kind: "text",
    mimeType,
    sizeBytes: stat.size,
    truncated: stat.size > MAX_PREVIEW_BYTES,
    language: detectLanguage(targetFile),
    content: slice.toString("utf8"),
    mtimeMs,
  };
}

export async function writeRawFileResponse(
  guard: PathGuard,
  cwd: string,
  rel: string,
  res: ServerResponse,
  req?: IncomingMessage,
): Promise<void> {
  const workspaceRoot = await guard.assertAllowedWorkspace(cwd);
  const targetFile = await guard.resolveSafePath(workspaceRoot, rel);

  const stat = await fs.stat(targetFile);
  if (stat.isDirectory()) {
    throw new ServerApiError("BAD_REQUEST", "Target path is a directory", 400);
  }

  res.statusCode = 200;
  res.setHeader("Content-Type", getMimeType(targetFile));
  res.setHeader("Content-Length", String(stat.size));
  res.setHeader("X-Content-Type-Options", "nosniff");
  if (isSvgFile(targetFile)) {
    res.setHeader("Content-Security-Policy", "sandbox");
  }

  const etag = `"f-${stat.ino}-${Math.trunc(stat.mtimeMs)}-${stat.size}"`;
  res.setHeader("ETag", etag);
  res.setHeader("Cache-Control", "private, max-age=300, must-revalidate");
  if (req?.headers["if-none-match"] === etag) res.statusCode = 304;
  if (res.statusCode === 304 || req?.method === "HEAD") {
    res.end();
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const stream = fsSync.createReadStream(targetFile);
    let settled = false;

    const onClose = () => {
      stream.destroy();
      if (!settled) {
        settled = true;
        resolve();
      }
    };

    res.once("close", onClose);
    stream.once("error", (err) => {
      res.removeListener("close", onClose);
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
    res.once("finish", () => {
      res.removeListener("close", onClose);
      if (!settled) {
        settled = true;
        resolve();
      }
    });

    stream.pipe(res);
  });
}
