import { execFile as execFileCb } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { promisify } from "node:util";
import type {
  GitChangedFile,
  GitDiffLine,
  GitDiffResponse,
  GitFileStatus,
  GitStatusResponse,
} from "../shared/index.js";
import { PathGuard, ServerApiError } from "./path-guard.js";

const execFile = promisify(execFileCb);

const GIT_MAX_BUFFER = 8 * 1024 * 1024;
const MAX_DIFF_BYTES = 512 * 1024;
const BACKUP_TTL_MS = 10 * 60 * 1000;
const MAX_BACKUPS = 20;

interface GitExecResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

interface DiscardBackupEntry {
  backupId: string;
  cwd: string;
  relPath: string;
  existed: boolean;
  content: Buffer | null;
  expiresAtMs: number;
}

interface ParsedStatusEntry {
  relPath: string;
  status: GitFileStatus;
  staged: boolean;
  isUntracked: boolean;
}

function toPosixRel(rootDir: string, targetPath: string): string {
  const rel = path.relative(rootDir, targetPath);
  if (!rel || rel === ".") return "";
  return rel.split(path.sep).join("/");
}

function truncateUtf8AtLineBoundary(text: string, maxBytes: number): { text: string; truncated: boolean } {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) {
    return { text, truncated: false };
  }
  const buf = Buffer.from(text, "utf8");
  let end = maxBytes;
  // Back off UTF-8 continuation bytes (10xxxxxx)
  while (end > 0 && (buf[end]! & 0xc0) === 0x80) {
    end -= 1;
  }
  const sliced = buf.subarray(0, end).toString("utf8");
  const lastNewline = sliced.lastIndexOf("\n");
  return {
    text: lastNewline > 0 ? sliced.slice(0, lastNewline) : sliced,
    truncated: true,
  };
}

function mapPorcelainStatus(x: string, y: string): GitFileStatus {
  if (x === "?" && y === "?") return "U";
  if (x === "R" || y === "R") return "R";
  if (x === "D" || y === "D") return "D";
  if (x === "A" || y === "A") return "A";
  return "M";
}

function parseUnifiedDiffLines(unified: string): {
  lines: GitDiffLine[];
  additions: number;
  deletions: number;
} {
  const rawLines = unified.split(/\r?\n/);
  const lines: GitDiffLine[] = [];
  let additions = 0;
  let deletions = 0;
  let inHunk = false;
  let oldCur = 0;
  let newCur = 0;

  for (const line of rawLines) {
    if (line.startsWith("@@")) {
      const match = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if (match) {
        inHunk = true;
        oldCur = Number.parseInt(match[1]!, 10);
        newCur = Number.parseInt(match[2]!, 10);
        lines.push({
          kind: "hunk",
          text: line,
          oldLine: null,
          newLine: null,
        });
      }
      continue;
    }

    if (!inHunk) {
      continue;
    }

    if (line.startsWith("diff --git ")) {
      inHunk = false;
      continue;
    }

    if (line.startsWith("\\ No newline at end of file")) {
      continue;
    }

    if (line.startsWith("+")) {
      additions += 1;
      lines.push({
        kind: "add",
        text: line.slice(1),
        oldLine: null,
        newLine: newCur,
      });
      newCur += 1;
    } else if (line.startsWith("-")) {
      deletions += 1;
      lines.push({
        kind: "del",
        text: line.slice(1),
        oldLine: oldCur,
        newLine: null,
      });
      oldCur += 1;
    } else if (line.startsWith(" ")) {
      lines.push({
        kind: "ctx",
        text: line.slice(1),
        oldLine: oldCur,
        newLine: newCur,
      });
      oldCur += 1;
      newCur += 1;
    }
  }

  return { lines, additions, deletions };
}

export class GitService {
  private readonly backups = new Map<string, DiscardBackupEntry>();

  constructor(private readonly guard: PathGuard) {}

  private pruneExpiredBackups(): void {
    const now = Date.now();
    for (const [id, entry] of this.backups) {
      if (now >= entry.expiresAtMs) {
        this.backups.delete(id);
      }
    }
  }

  private async runGit(
    cwd: string,
    args: string[],
    allowedExitCodes: number[] = [0],
  ): Promise<GitExecResult> {
    try {
      const { stdout, stderr } = await execFile("git", args, {
        cwd,
        shell: false,
        windowsHide: true,
        maxBuffer: GIT_MAX_BUFFER,
        encoding: "utf8",
      });
      return { stdout, stderr, exitCode: 0 };
    } catch (err) {
      const execErr = err as NodeJS.ErrnoException & {
        code?: string | number;
        stdout?: string;
        stderr?: string;
      };
      if (execErr.code === "ENOENT") {
        throw new ServerApiError("INTERNAL_ERROR", "Git executable is not available", 500);
      }
      const exitCode = typeof execErr.code === "number" ? execErr.code : 1;
      if (allowedExitCodes.includes(exitCode)) {
        return {
          stdout: execErr.stdout ?? "",
          stderr: execErr.stderr ?? "",
          exitCode,
        };
      }
      throw new ServerApiError(
        "INTERNAL_ERROR",
        (execErr.stderr || execErr.message || "Git command failed").trim(),
        500,
      );
    }
  }

  private async resolveRepoTopLevel(workspaceRoot: string): Promise<string | null> {
    const res = await this.runGit(workspaceRoot, ["rev-parse", "--show-toplevel"], [0, 128]);
    if (res.exitCode !== 0 || !res.stdout.trim()) {
      return null;
    }
    try {
      return await fs.realpath(res.stdout.trim());
    } catch {
      return path.resolve(res.stdout.trim());
    }
  }

  private toWorkspaceRel(workspaceRoot: string, repoRoot: string, repoRelPath: string): string | null {
    const cleanRepoRel = repoRelPath.split("/").join(path.sep);
    const absPath = path.resolve(repoRoot, cleanRepoRel);
    const rel = path.relative(workspaceRoot, absPath);
    if (
      rel === ".." ||
      rel.startsWith(`..${path.sep}`) ||
      rel.startsWith("../") ||
      path.isAbsolute(rel)
    ) {
      return null;
    }
    return rel ? rel.split(path.sep).join("/") : "";
  }

  private async getCurrentBranch(workspaceRoot: string): Promise<string | null> {
    const res = await this.runGit(workspaceRoot, ["rev-parse", "--abbrev-ref", "HEAD"], [0, 128]);
    if (res.exitCode === 0) {
      const name = res.stdout.trim();
      if (name === "HEAD") {
        const shortRes = await this.runGit(workspaceRoot, ["rev-parse", "--short", "HEAD"], [0, 128]);
        return shortRes.exitCode === 0 && shortRes.stdout.trim() ? shortRes.stdout.trim() : "HEAD";
      }
      return name || null;
    }
    const symRes = await this.runGit(workspaceRoot, ["symbolic-ref", "--short", "HEAD"], [0, 128]);
    return symRes.exitCode === 0 && symRes.stdout.trim() ? symRes.stdout.trim() : null;
  }

  private parseStatusPorcelainZ(
    raw: string,
    workspaceRoot: string,
    repoRoot: string,
  ): ParsedStatusEntry[] {
    if (!raw) return [];
    const tokens = raw.split("\0");
    const entries: ParsedStatusEntry[] = [];

    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      if (!token || token.length < 4) continue;

      const x = token[0]!;
      const y = token[1]!;
      const rawPath = token.slice(3);

      // Rename or Copy entries carry an extra NUL-terminated source path immediately following
      if (x === "R" || y === "R" || x === "C" || y === "C") {
        i += 1;
      }

      if (x === "!" && y === "!") {
        continue;
      }

      const relPath = this.toWorkspaceRel(workspaceRoot, repoRoot, rawPath);
      if (!relPath) {
        continue;
      }

      const isUntracked = x === "?" && y === "?";
      entries.push({
        relPath,
        status: mapPorcelainStatus(x, y),
        staged: x !== " " && x !== "?",
        isUntracked,
      });
    }

    return entries;
  }

  private parseNumstatZ(
    raw: string,
    workspaceRoot: string,
    repoRoot: string,
    statsMap: Map<string, { additions: number; deletions: number }>,
  ): void {
    if (!raw) return;
    const tokens = raw.split("\0");

    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i];
      if (!token) continue;
      const firstTab = token.indexOf("\t");
      if (firstTab === -1) continue;
      const secondTab = token.indexOf("\t", firstTab + 1);
      if (secondTab === -1) continue;

      const addStr = token.slice(0, firstTab);
      const delStr = token.slice(firstTab + 1, secondTab);
      let filePath = token.slice(secondTab + 1);

      // In `git diff --numstat -z`, renames have an empty path after the second tab followed by old\0new\0
      if (filePath === "") {
        const nextNew = tokens[i + 2];
        i += 2;
        if (!nextNew) continue;
        filePath = nextNew;
      }

      const relPath = this.toWorkspaceRel(workspaceRoot, repoRoot, filePath);
      if (!relPath) continue;

      const adds = addStr === "-" ? 0 : Number.parseInt(addStr, 10) || 0;
      const dels = delStr === "-" ? 0 : Number.parseInt(delStr, 10) || 0;
      const prev = statsMap.get(relPath) ?? { additions: 0, deletions: 0 };
      statsMap.set(relPath, {
        additions: prev.additions + adds,
        deletions: prev.deletions + dels,
      });
    }
  }

  async getStatus(cwd: string): Promise<GitStatusResponse> {
    const workspaceRoot = await this.guard.assertAllowedWorkspace(cwd);
    const repoRoot = await this.resolveRepoTopLevel(workspaceRoot);

    if (!repoRoot) {
      return {
        cwd: workspaceRoot,
        isRepo: false,
        branch: null,
        files: [],
        additions: 0,
        deletions: 0,
        updatedAt: new Date().toISOString(),
      };
    }

    const [branch, statusRes, unstagedNumstatRes, cachedNumstatRes] = await Promise.all([
      this.getCurrentBranch(workspaceRoot),
      this.runGit(workspaceRoot, ["-c", "core.quotepath=false", "status", "--porcelain=v1", "-z"]),
      this.runGit(workspaceRoot, ["-c", "core.quotepath=false", "diff", "--numstat", "-z"], [0, 128]),
      this.runGit(
        workspaceRoot,
        ["-c", "core.quotepath=false", "diff", "--cached", "--numstat", "-z"],
        [0, 128],
      ),
    ]);

    const parsedEntries = this.parseStatusPorcelainZ(statusRes.stdout, workspaceRoot, repoRoot);
    const statsMap = new Map<string, { additions: number; deletions: number }>();
    this.parseNumstatZ(unstagedNumstatRes.stdout, workspaceRoot, repoRoot, statsMap);
    this.parseNumstatZ(cachedNumstatRes.stdout, workspaceRoot, repoRoot, statsMap);

    let totalAdditions = 0;
    let totalDeletions = 0;
    const files: GitChangedFile[] = parsedEntries.map((entry) => {
      const stat = statsMap.get(entry.relPath) ?? { additions: 0, deletions: 0 };
      totalAdditions += stat.additions;
      totalDeletions += stat.deletions;
      return {
        path: entry.relPath,
        status: entry.status,
        additions: stat.additions,
        deletions: stat.deletions,
        staged: entry.staged,
        touchedByAgent: false,
      };
    });

    return {
      cwd: workspaceRoot,
      isRepo: true,
      branch,
      files,
      additions: totalAdditions,
      deletions: totalDeletions,
      updatedAt: new Date().toISOString(),
    };
  }

  async getDiff(cwd: string, relPath: string): Promise<GitDiffResponse> {
    const workspaceRoot = await this.guard.assertAllowedWorkspace(cwd);
    const repoRoot = await this.resolveRepoTopLevel(workspaceRoot);
    if (!repoRoot) {
      throw new ServerApiError("GIT_NOT_REPO", "Directory is not a git repository", 400);
    }

    const safeTarget = await this.guard.resolveSafePath(workspaceRoot, relPath, {
      allowMissingLeaf: true,
    });
    const normPath = toPosixRel(workspaceRoot, safeTarget);
    if (!normPath) {
      throw new ServerApiError("BAD_REQUEST", "File path is required", 400);
    }

    const statusRes = await this.runGit(workspaceRoot, [
      "-c",
      "core.quotepath=false",
      "status",
      "--porcelain=v1",
      "-z",
      "--",
      normPath,
    ]);
    const statusEntries = this.parseStatusPorcelainZ(statusRes.stdout, workspaceRoot, repoRoot);
    const matchedEntry = statusEntries.find((entry) => entry.relPath === normPath) ?? statusEntries[0];
    const fileStatus: GitFileStatus = matchedEntry?.status ?? "M";

    if (matchedEntry?.isUntracked) {
      const stat = await fs.stat(safeTarget).catch(() => null);
      if (!stat || stat.isDirectory()) {
        return {
          cwd: workspaceRoot,
          path: normPath,
          status: "U",
          unified: "",
          lines: [],
          additions: 0,
          deletions: 0,
          isBinary: false,
          truncated: false,
        };
      }

      const bytesToRead = Math.min(stat.size, MAX_DIFF_BYTES);
      const buf = Buffer.allocUnsafe(bytesToRead);
      let bytesRead = 0;
      const handle = await fs.open(safeTarget, "r");
      try {
        while (bytesRead < bytesToRead) {
          const readRes = await handle.read(buf, bytesRead, bytesToRead - bytesRead, bytesRead);
          if (readRes.bytesRead === 0) break;
          bytesRead += readRes.bytesRead;
        }
      } finally {
        await handle.close();
      }

      const slice = buf.subarray(0, bytesRead);
      if (slice.subarray(0, Math.min(bytesRead, 8192)).includes(0)) {
        return {
          cwd: workspaceRoot,
          path: normPath,
          status: "U",
          unified: `Binary untracked file: ${normPath}`,
          lines: [],
          additions: 0,
          deletions: 0,
          isBinary: true,
          truncated: false,
        };
      }

      const textContent = slice.toString("utf8");
      const rawLines = textContent === "" ? [] : textContent.split(/\r?\n/);
      if (rawLines.length > 0 && rawLines[rawLines.length - 1] === "") {
        rawLines.pop();
      }

      const lines: GitDiffLine[] = [
        {
          kind: "hunk",
          text: `@@ -0,0 +1,${rawLines.length} @@`,
          oldLine: null,
          newLine: null,
        },
      ];
      for (let idx = 0; idx < rawLines.length; idx++) {
        lines.push({
          kind: "add",
          text: rawLines[idx]!,
          oldLine: null,
          newLine: idx + 1,
        });
      }

      const unifiedRaw = [
        `diff --git a/${normPath} b/${normPath}`,
        "new file mode 100644",
        "--- /dev/null",
        `+++ b/${normPath}`,
        `@@ -0,0 +1,${rawLines.length} @@`,
        ...rawLines.map((line) => `+${line}`),
      ].join("\n");
      const truncatedResult = truncateUtf8AtLineBoundary(unifiedRaw, MAX_DIFF_BYTES);

      return {
        cwd: workspaceRoot,
        path: normPath,
        status: "U",
        unified: truncatedResult.text,
        lines,
        additions: rawLines.length,
        deletions: 0,
        isBinary: false,
        truncated: stat.size > MAX_DIFF_BYTES || truncatedResult.truncated,
      };
    }

    let diffRes = await this.runGit(
      workspaceRoot,
      ["-c", "core.quotepath=false", "diff", "HEAD", "--", normPath],
      [0, 128],
    );
    if (diffRes.exitCode !== 0) {
      diffRes = await this.runGit(
        workspaceRoot,
        ["-c", "core.quotepath=false", "diff", "--cached", "--", normPath],
        [0, 128],
      );
      if (!diffRes.stdout) {
        diffRes = await this.runGit(
          workspaceRoot,
          ["-c", "core.quotepath=false", "diff", "--", normPath],
          [0, 128],
        );
      }
    }

    const rawUnified = diffRes.stdout;
    const isBinary =
      /^Binary files .* differ$/m.test(rawUnified) || /^GIT binary patch$/m.test(rawUnified);

    if (isBinary) {
      return {
        cwd: workspaceRoot,
        path: normPath,
        status: fileStatus,
        unified: rawUnified.trim(),
        lines: [],
        additions: 0,
        deletions: 0,
        isBinary: true,
        truncated: false,
      };
    }

    const { text: unified, truncated } = truncateUtf8AtLineBoundary(rawUnified, MAX_DIFF_BYTES);
    const parsed = parseUnifiedDiffLines(unified);

    return {
      cwd: workspaceRoot,
      path: normPath,
      status: fileStatus,
      unified,
      lines: parsed.lines,
      additions: parsed.additions,
      deletions: parsed.deletions,
      isBinary: false,
      truncated,
    };
  }

  async discardChange(
    cwd: string,
    relPath: string,
    untracked?: boolean,
  ): Promise<{ backupId: string; expiresAt: string }> {
    const workspaceRoot = await this.guard.assertAllowedWorkspace(cwd);
    const repoRoot = await this.resolveRepoTopLevel(workspaceRoot);
    if (!repoRoot) {
      throw new ServerApiError("GIT_NOT_REPO", "Directory is not a git repository", 400);
    }

    const safeTarget = await this.guard.resolveSafePath(workspaceRoot, relPath, {
      allowMissingLeaf: true,
    });
    const normPath = toPosixRel(workspaceRoot, safeTarget);
    if (!normPath) {
      throw new ServerApiError("BAD_REQUEST", "File path is required", 400);
    }

    const statusRes = await this.runGit(workspaceRoot, [
      "-c",
      "core.quotepath=false",
      "status",
      "--porcelain=v1",
      "-z",
      "--",
      normPath,
    ]);
    const statusEntries = this.parseStatusPorcelainZ(statusRes.stdout, workspaceRoot, repoRoot);
    const matchedEntry = statusEntries.find((entry) => entry.relPath === normPath);

    if (!matchedEntry) {
      throw new ServerApiError("BAD_REQUEST", `No pending git changes for ${normPath}`, 400);
    }

    if (matchedEntry.isUntracked && untracked !== true) {
      throw new ServerApiError(
        "BAD_REQUEST",
        "Discarding an untracked file requires untracked=true",
        400,
      );
    }

    let existed = false;
    let content: Buffer | null = null;
    try {
      const stat = await fs.stat(safeTarget);
      if (stat.isDirectory()) {
        throw new ServerApiError("BAD_REQUEST", "Cannot discard a directory path", 400);
      }
      content = await fs.readFile(safeTarget);
      existed = true;
    } catch (err) {
      if (err instanceof ServerApiError) throw err;
      const nodeErr = err as NodeJS.ErrnoException;
      if (nodeErr.code !== "ENOENT") {
        throw err;
      }
    }

    if (matchedEntry.isUntracked) {
      await fs.unlink(safeTarget);
    } else {
      await this.runGit(workspaceRoot, ["checkout", "--", normPath]);
    }

    this.pruneExpiredBackups();
    while (this.backups.size >= MAX_BACKUPS) {
      const oldestKey = this.backups.keys().next().value;
      if (oldestKey === undefined) break;
      this.backups.delete(oldestKey);
    }

    const backupId = randomUUID();
    const expiresAtMs = Date.now() + BACKUP_TTL_MS;
    this.backups.set(backupId, {
      backupId,
      cwd: workspaceRoot,
      relPath: normPath,
      existed,
      content,
      expiresAtMs,
    });

    return {
      backupId,
      expiresAt: new Date(expiresAtMs).toISOString(),
    };
  }

  async undoDiscard(cwd: string, backupId: string): Promise<{ restored: boolean }> {
    const workspaceRoot = await this.guard.assertAllowedWorkspace(cwd);
    this.pruneExpiredBackups();

    const backup = this.backups.get(backupId);
    if (!backup || backup.cwd !== workspaceRoot) {
      return { restored: false };
    }

    const safeTarget = await this.guard.resolveSafePath(workspaceRoot, backup.relPath, {
      allowMissingLeaf: true,
    });

    this.backups.delete(backupId);

    if (backup.existed && backup.content !== null) {
      await fs.mkdir(path.dirname(safeTarget), { recursive: true });
      await fs.writeFile(safeTarget, backup.content);
    } else if (!backup.existed) {
      await fs.rm(safeTarget, { force: true });
    }

    return { restored: true };
  }
}
