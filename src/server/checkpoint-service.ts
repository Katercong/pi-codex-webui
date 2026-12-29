/**
 * 非破坏性 Git 工作区检查点服务（借鉴 dsh-checkpoint-rewind / pi-rewind）。
 * 使用独立临时 GIT_INDEX_FILE 构建 tree/commit 对象并写入 refs/pi-webui-checkpoints/<sessionId>/<id>，
 * 绝不修改用户 .git/index、HEAD、分支或 git stash list。
 */

import { execFile as execFileCb } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import type { RewindDiffFile } from "../shared/index.js";

const execFile = promisify(execFileCb);

const GIT_TIMEOUT_MS = 8_000;
const GIT_MAX_BUFFER = 32 * 1024 * 1024;
const MAX_CHECKPOINTS_PER_SESSION = 50;
const MAX_PREVIEW_FILES = 120;
const MAX_UNDO_RECORDS = 10;

export interface CheckpointRecord {
  id: string;
  entryId: string | null;
  preLeafEntryId: string | null;
  cwd: string;
  repoRoot: string;
  treeSha: string;
  commitSha: string;
  refName: string;
  createdAt: string;
}

export interface PendingCheckpoint {
  id: string;
  preLeafEntryId: string | null;
  cwd: string;
  repoRoot: string;
  treeSha: string;
  commitSha: string;
  refName: string;
  createdAt: string;
}

export interface UndoRecord {
  token: string;
  sessionId: string;
  postRewindLeafId: string | null;
  postRewindTreeSha: string | null;
  previousLeafId: string | null;
  preserveTitle: string | null;
  restoredCode: boolean;
  cwd: string;
  repoRoot: string | null;
  backupTreeSha: string | null;
  backupRefName: string | null;
  createdAt: string;
}

interface SessionCheckpointFile {
  version: 1;
  records: CheckpointRecord[];
}

function safeId(value: string): string {
  const cleaned = value.trim().replace(/[^a-zA-Z0-9._-]/g, "_");
  if (!cleaned || cleaned === "." || cleaned === ".." || cleaned.includes("..")) {
    throw new Error("无效的检查点标识符");
  }
  return cleaned;
}

function isInside(root: string, target: string): boolean {
  const rel = path.relative(root, target);
  return !path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${path.sep}`);
}

function toPosixRel(root: string, target: string): string {
  const rel = path.relative(root, target);
  return rel.split(path.sep).join("/");
}

function isSafeRepoRelPath(rel: string): boolean {
  if (!rel || path.isAbsolute(rel) || rel.includes("\\") || rel.includes("\0")) return false;
  const parts = rel.split("/");
  return parts.every((part) => part !== "" && part !== "." && part !== ".." && part.toLowerCase() !== ".git");
}

async function statIfPresent(file: string) {
  return fs.lstat(file).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT" || err.code === "ENOTDIR") return null;
    throw err;
  });
}

async function assertNoSymlinkEscape(rootReal: string, relPosix: string, allowedFileAncestors?: Set<string>) {
  if (!isSafeRepoRelPath(relPosix)) throw new Error(`拒绝访问不安全路径：${relPosix}`);
  const target = path.join(rootReal, relPosix);
  let current = rootReal;
  for (const part of relPosix.split("/")) {
    current = path.join(current, part);
    const stat = await statIfPresent(current);
    if (!stat) break;
    if (stat.isSymbolicLink()) throw new Error(`拒绝通过符号链接覆盖或删除：${relPosix}`);
    if (current !== target && !stat.isDirectory()) {
      if (stat.isFile() && allowedFileAncestors?.has(toPosixRel(rootReal, current))) break;
      throw new Error(`存在文件与目录冲突：${relPosix}`);
    }
  }
  return target;
}

async function runGit(
  cwd: string,
  args: string[],
  opts?: { env?: NodeJS.ProcessEnv; encoding?: "utf8" | "buffer"; timeoutMs?: number },
): Promise<{ stdout: string | Buffer; stderr: string }> {
  const encoding = opts?.encoding ?? "utf8";
  const result = await execFile("git", args, {
    cwd,
    env: opts?.env ?? process.env,
    shell: false,
    windowsHide: true,
    timeout: opts?.timeoutMs ?? GIT_TIMEOUT_MS,
    maxBuffer: GIT_MAX_BUFFER,
    encoding: encoding === "buffer" ? "buffer" : "utf8",
  });
  return {
    stdout: result.stdout as string | Buffer,
    stderr: Buffer.isBuffer(result.stderr) ? result.stderr.toString("utf8") : String(result.stderr ?? ""),
  };
}

async function runGitText(cwd: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
  const res = await runGit(cwd, args, { env, encoding: "utf8" });
  return typeof res.stdout === "string" ? res.stdout : res.stdout.toString("utf8");
}

async function atomicWriteJson(filePath: string, data: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    await fs.writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    await fs.rename(tmp, filePath);
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
}

export class CheckpointService {
  private readonly baseDir: string;
  private readonly tmpDir: string;
  private readonly pendingBySession = new Map<string, PendingCheckpoint[]>();
  private readonly bindingTails = new Map<string, Promise<void>>();
  private readonly undoByToken = new Map<string, UndoRecord>();

  constructor(private readonly agentDir: string) {
    this.baseDir = path.join(path.resolve(agentDir), "checkpoints");
    this.tmpDir = path.join(this.baseDir, "tmp");
  }

  private sessionMetaPath(sessionId: string): string {
    return path.join(this.baseDir, `${safeId(sessionId)}.json`);
  }

  private async resolveRepoRoot(cwd: string): Promise<string | null> {
    try {
      const out = (await runGitText(cwd, ["rev-parse", "--show-toplevel"])).trim();
      if (!out) return null;
      return await fs.realpath(out).catch(() => path.resolve(out));
    } catch {
      return null;
    }
  }

  async isGitRepo(cwd: string): Promise<boolean> {
    return (await this.resolveRepoRoot(cwd)) !== null;
  }

  private async readSessionRecords(sessionId: string): Promise<CheckpointRecord[]> {
    const file = this.sessionMetaPath(sessionId);
    try {
      const raw = JSON.parse(await fs.readFile(file, "utf8")) as Partial<SessionCheckpointFile>;
      if (!Array.isArray(raw.records)) return [];
      return raw.records.filter(
        (item): item is CheckpointRecord =>
          Boolean(item) &&
          typeof item.id === "string" &&
          typeof item.treeSha === "string" &&
          typeof item.commitSha === "string" &&
          typeof item.refName === "string" &&
          typeof item.repoRoot === "string" &&
          typeof item.cwd === "string",
      );
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
      return [];
    }
  }

  private async writeSessionRecords(sessionId: string, records: CheckpointRecord[]): Promise<void> {
    await atomicWriteJson(this.sessionMetaPath(sessionId), {
      version: 1,
      records,
    } satisfies SessionCheckpointFile);
  }

  private async captureEphemeralTree(repoRoot: string, workspaceRoot: string): Promise<string> {
    await fs.mkdir(this.tmpDir, { recursive: true, mode: 0o700 });
    const tempIndex = path.join(this.tmpDir, `index-${process.pid}-${randomUUID()}`);
    const env: NodeJS.ProcessEnv = { ...process.env, GIT_INDEX_FILE: tempIndex };
    try {
      const wsReal = await fs.realpath(workspaceRoot).catch(() => path.resolve(workspaceRoot));
      if (!isInside(repoRoot, wsReal)) throw new Error("工作区不在当前仓库内");
      const wsPrefix = toPosixRel(repoRoot, wsReal);
      if (wsPrefix) {
        await assertNoSymlinkEscape(repoRoot, wsPrefix);
        await runGitText(repoRoot, ["read-tree", "--empty"], env);
        const tree = `HEAD:${wsPrefix}`;
        const type = await runGitText(repoRoot, ["cat-file", "-t", tree], env).catch(() => "");
        if (type.trim() === "tree") {
          await runGitText(repoRoot, ["read-tree", `--prefix=${wsPrefix}/`, tree], env);
        }
        if (type.trim() === "tree" || (await fs.readdir(wsReal)).length) {
          await runGitText(repoRoot, ["--literal-pathspecs", "add", "-A", "--", wsPrefix], env);
        }
      } else {
        const head = await runGitText(repoRoot, ["rev-parse", "--verify", "HEAD"], env).catch(() => "");
        await runGitText(repoRoot, ["read-tree", head ? "HEAD" : "--empty"], env);
        await runGitText(repoRoot, ["add", "-A", "--", "."], env);
      }
      const treeSha = (await runGitText(repoRoot, ["write-tree"], env)).trim();
      if (!/^[0-9a-f]{40,64}$/i.test(treeSha)) {
        throw new Error("无效的 Git tree 哈希");
      }
      return treeSha;
    } finally {
      await fs.rm(tempIndex, { force: true }).catch(() => undefined);
    }
  }

  async captureWorkspaceTreeSha(cwd: string): Promise<string | null> {
    const root = await this.resolveRepoRoot(cwd);
    return root ? this.captureEphemeralTree(root, cwd).catch(() => null) : null;
  }

  private async createPinnedSnapshot(
    sessionId: string,
    cwd: string,
    id: string,
    label: string,
  ): Promise<{ repoRoot: string; treeSha: string; commitSha: string; refName: string } | null> {
    const repoRoot = await this.resolveRepoRoot(cwd);
    if (!repoRoot) return null;
    const treeSha = await this.captureEphemeralTree(repoRoot, cwd);
    const commitEnv: NodeJS.ProcessEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: "pi-webui",
      GIT_AUTHOR_EMAIL: "checkpoint@local",
      GIT_COMMITTER_NAME: "pi-webui",
      GIT_COMMITTER_EMAIL: "checkpoint@local",
    };
    const commitSha = (
      await runGitText(repoRoot, ["commit-tree", treeSha, "-m", label], commitEnv)
    ).trim();
    if (!/^[0-9a-f]{40,64}$/i.test(commitSha)) {
      throw new Error("创建检查点提交对象失败");
    }
    const refName = `refs/pi-webui-checkpoints/${safeId(sessionId)}/${safeId(id)}`;
    await runGitText(repoRoot, ["update-ref", refName, commitSha]);
    return { repoRoot, treeSha, commitSha, refName };
  }

  async captureBeforePrompt(
    sessionId: string,
    cwd: string,
    preLeafEntryId: string | null,
  ): Promise<PendingCheckpoint | null> {
    const queue = this.pendingBySession.get(sessionId) ?? [];
    if (queue.length >= 5) {
      return null;
    }
    const id = `cp-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
    try {
      const snap = await this.createPinnedSnapshot(sessionId, cwd, id, "pi-webui-checkpoint");
      if (!snap) {
        return null;
      }
      const resolvedCwd = await fs.realpath(cwd).catch(() => path.resolve(cwd));
      const pending: PendingCheckpoint = {
        id,
        preLeafEntryId,
        cwd: resolvedCwd,
        repoRoot: snap.repoRoot,
        treeSha: snap.treeSha,
        commitSha: snap.commitSha,
        refName: snap.refName,
        createdAt: new Date().toISOString(),
      };
      const latestQueue = this.pendingBySession.get(sessionId) ?? [];
      if (latestQueue.length >= 5) {
        await this.deleteBackupRef(pending.repoRoot, pending.refName);
        return null;
      }
      latestQueue.push(pending);
      this.pendingBySession.set(sessionId, latestQueue);
      return pending;
    } catch {
      return null;
    }
  }

  getPending(sessionId: string): PendingCheckpoint | null {
    return this.pendingBySession.get(sessionId)?.[0] ?? null;
  }

  async bindPendingToEntry(sessionId: string, entryId: string): Promise<CheckpointRecord | null> {
    const queue = this.pendingBySession.get(sessionId);
    const pending = queue?.shift();
    if (!pending) return null;
    if (!queue?.length) this.pendingBySession.delete(sessionId);

    const record: CheckpointRecord = { ...pending, entryId };
    // 同一会话的并发绑定必须依次读写元数据，避免后一条覆盖前一条。
    const previous = this.bindingTails.get(sessionId) ?? Promise.resolve();
    const write = previous.then(() => this.saveCheckpoint(sessionId, record));
    const tail = write.catch(() => undefined);
    this.bindingTails.set(sessionId, tail);
    try {
      await write;
      return record;
    } finally {
      if (this.bindingTails.get(sessionId) === tail) this.bindingTails.delete(sessionId);
    }
  }

  private async saveCheckpoint(sessionId: string, record: CheckpointRecord): Promise<void> {
    const records = await this.readSessionRecords(sessionId);
    const deduped = records.filter((item) => item.entryId !== record.entryId && item.id !== record.id);
    deduped.push(record);

    while (deduped.length > MAX_CHECKPOINTS_PER_SESSION) {
      const evicted = deduped.shift()!;
      await runGitText(evicted.repoRoot, ["update-ref", "-d", evicted.refName]).catch(() => undefined);
    }

    await this.writeSessionRecords(sessionId, deduped);
  }

  async discardPendingById(sessionId: string, id: string): Promise<void> {
    const queue = this.pendingBySession.get(sessionId);
    if (!queue) return;
    const index = queue.findIndex(item => item.id === id);
    if (index < 0) return;
    const pending = queue.splice(index, 1)[0]!;
    if (!queue.length) this.pendingBySession.delete(sessionId);
    await this.deleteBackupRef(pending.repoRoot, pending.refName);
  }

  async discardPending(sessionId: string): Promise<void> {
    const queue = this.pendingBySession.get(sessionId) ?? [];
    this.pendingBySession.delete(sessionId);
    for (const item of queue) await this.deleteBackupRef(item.repoRoot, item.refName);
  }

  async listCheckpointEntryIds(sessionId: string): Promise<string[]> {
    await this.bindingTails.get(sessionId);
    const records = await this.readSessionRecords(sessionId);
    return records
      .map((item) => item.entryId)
      .filter((entryId): entryId is string => typeof entryId === "string" && entryId.length > 0);
  }

  async getCheckpointByEntry(sessionId: string, entryId: string): Promise<CheckpointRecord | null> {
    await this.bindingTails.get(sessionId);
    const records = await this.readSessionRecords(sessionId);
    return records.find((item) => item.entryId === entryId) ?? null;
  }

  private async computeWorkspaceDiff(
    repoRoot: string,
    workspaceRoot: string,
    targetTreeSha: string,
    currentTreeSha: string,
    limit?: number,
  ): Promise<{ files: RewindDiffFile[]; truncated: boolean }> {
    const wsReal = await fs.realpath(workspaceRoot).catch(() => path.resolve(workspaceRoot));
    const wsPrefix = toPosixRel(repoRoot, wsReal);
    const pathSpec = wsPrefix ? ["--", wsPrefix] : [];

    // 从当前工作区对比目标快照：目标有而当前无=将被恢复(A)，目标无而当前有=将被删除(D)，不同=将被还原(M)
    const out = await runGitText(repoRoot, [
      "--literal-pathspecs", "diff-tree",
      "-r",
      "--no-renames",
      "--name-status",
      "-z",
      currentTreeSha,
      targetTreeSha,
      ...pathSpec,
    ]);

    const tokens = out.split("\0").filter(Boolean);
    const all: RewindDiffFile[] = [];
    for (let i = 0; i + 1 < tokens.length; i += 2) {
      const code = tokens[i]!;
      const repoRel = tokens[i + 1]!;
      if (!isSafeRepoRelPath(repoRel)) continue;
      const absTarget = path.resolve(repoRoot, repoRel.split("/").join(path.sep));
      if (!isInside(wsReal, absTarget)) continue;
      const wsRel = toPosixRel(wsReal, absTarget);
      if (!wsRel) continue;
      const status: "M" | "A" | "D" =
        code.startsWith("A") ? "A" : code.startsWith("D") ? "D" : "M";
      all.push({ path: wsRel, status });
    }

    if (limit !== undefined && all.length > limit) {
      return { files: all.slice(0, limit), truncated: true };
    }
    return { files: all, truncated: false };
  }

  async previewDiff(
    sessionId: string,
    cwd: string,
    entryId: string,
  ): Promise<{ hasCodeCheckpoint: boolean; isGitRepo: boolean; files: RewindDiffFile[]; truncated: boolean }> {
    const record = await this.getCheckpointByEntry(sessionId, entryId);
    const repoRoot = record?.repoRoot ?? (await this.resolveRepoRoot(cwd));
    if (!repoRoot) {
      return { hasCodeCheckpoint: false, isGitRepo: false, files: [], truncated: false };
    }
    if (!record) {
      return { hasCodeCheckpoint: false, isGitRepo: true, files: [], truncated: false };
    }
    try {
      const currentTree = await this.captureEphemeralTree(repoRoot, cwd);
      const { files, truncated } = await this.computeWorkspaceDiff(
        repoRoot,
        cwd,
        record.treeSha,
        currentTree,
        MAX_PREVIEW_FILES,
      );
      return { hasCodeCheckpoint: true, isGitRepo: true, files, truncated };
    } catch {
      return { hasCodeCheckpoint: false, isGitRepo: true, files: [], truncated: false };
    }
  }

  private async restoreTreeToWorkspace(
    repoRoot: string,
    workspaceRoot: string,
    targetTreeSha: string,
  ): Promise<void> {
    const wsReal = await fs.realpath(workspaceRoot).catch(() => path.resolve(workspaceRoot));
    const currentTreeSha = await this.captureEphemeralTree(repoRoot, wsReal);
    const { files } = await this.computeWorkspaceDiff(repoRoot, wsReal, targetTreeSha, currentTreeSha);

    if (files.length === 0) return;

    const readEntries = async (tree: string) => {
      const entries = new Map<string, { mode: string; type: string; sha: string }>();
      const raw = await runGitText(repoRoot, ["ls-tree", "-r", "-z", tree]);
      for (const line of raw.split("\0")) {
        const tab = line.indexOf("\t");
        if (tab < 0) continue;
        const [mode, type, sha] = line.slice(0, tab).split(" ");
        if (mode && type && sha) entries.set(line.slice(tab + 1), { mode, type, sha });
      }
      return entries;
    };
    const [targetEntries, currentEntries] = await Promise.all([readEntries(targetTreeSha), readEntries(currentTreeSha)]);
    const toDelete: string[] = [];
    const toCheckout: string[] = [];
    for (const item of files) {
      const repoRel = toPosixRel(repoRoot, path.join(wsReal, item.path));
      const entry = (item.status === "D" ? currentEntries : targetEntries).get(repoRel);
      if (!entry) continue;
      if (entry.type !== "blob" || !["100644", "100755"].includes(entry.mode)) {
        throw new Error(`拒绝恢复非普通文件条目（符号链接或子模块）：${item.path}`);
      }
      (item.status === "D" ? toDelete : toCheckout).push(item.path);
    }

    const deleteRelSet = new Set(toDelete);
    const dirs = new Set<string>();
    const checkDirectory = async (dir: string): Promise<void> => {
      await fs.access(dir, constants.W_OK);
      for (const child of await fs.readdir(dir, { withFileTypes: true })) {
        const abs = path.join(dir, child.name);
        const rel = toPosixRel(wsReal, abs);
        if (child.isDirectory() && isSafeRepoRelPath(rel)) await checkDirectory(abs);
        else if (!child.isFile() || !deleteRelSet.has(rel)) throw new Error(`存在文件与目录冲突：${rel}`);
      }
      dirs.add(dir);
    };
    const checkDelete = async (rel: string) => {
      const abs = await assertNoSymlinkEscape(wsReal, rel);
      const stat = await statIfPresent(abs);
      if (stat && !stat.isFile()) throw new Error(`拒绝删除非普通文件：${rel}`);
      return abs;
    };
    for (const rel of toDelete) {
      const parent = path.dirname(await checkDelete(rel));
      await fs.access(parent, constants.W_OK);
      for (let dir = parent; dir !== wsReal && isInside(wsReal, dir); dir = path.dirname(dir)) dirs.add(dir);
    }
    for (const rel of toCheckout) {
      const abs = await assertNoSymlinkEscape(wsReal, rel, deleteRelSet);
      const repoRel = toPosixRel(repoRoot, abs);
      const stat = await statIfPresent(abs);
      if (stat?.isDirectory()) await checkDirectory(abs);
      else if (stat?.isFile()) {
        if (!currentEntries.has(repoRel)) {
          throw new Error(`存在未追踪或被忽略文件冲突：${rel}`);
        }
        await fs.access(abs, constants.W_OK);
      } else if (stat) throw new Error(`拒绝覆盖非普通文件：${rel}`);
      let parent = path.dirname(abs);
      while (parent !== wsReal && !(await statIfPresent(parent))?.isDirectory()) parent = path.dirname(parent);
      await fs.access(parent, constants.W_OK);
    }

    for (const rel of toDelete) await fs.rm(await checkDelete(rel), { force: true });
    for (const dir of [...dirs].sort((a, b) => b.length - a.length)) {
      if (!(await fs.readdir(dir)).length) await fs.rmdir(dir);
    }
    if (!toCheckout.length) return;
    const tempIndex = path.join(this.tmpDir, `checkout-${randomUUID()}`);
    const env = { ...process.env, GIT_INDEX_FILE: tempIndex };
    try {
      await runGitText(repoRoot, ["read-tree", targetTreeSha], env);
      for (let i = 0; i < toCheckout.length; i += 100) {
        const chunk = toCheckout.slice(i, i + 100).map(rel => toPosixRel(repoRoot, path.join(wsReal, rel)));
        await runGitText(repoRoot, ["checkout-index", "-f", "--", ...chunk], env);
      }
    } finally {
      await fs.rm(tempIndex, { force: true }).catch(() => undefined);
    }
  }

  async restoreCodeForEntry(
    sessionId: string,
    cwd: string,
    entryId: string,
  ): Promise<{ checkpointId: string; repoRoot: string; backupTreeSha: string; backupRefName: string; postRewindTreeSha: string }> {
    const record = await this.getCheckpointByEntry(sessionId, entryId);
    if (!record) {
      throw new Error("该消息没有对应的代码快照");
    }
    const [resolvedRepoRoot, recordCwdReal, currentCwdReal] = await Promise.all([
      this.resolveRepoRoot(cwd),
      fs.realpath(record.cwd).catch(() => path.resolve(record.cwd)),
      fs.realpath(cwd).catch(() => path.resolve(cwd)),
    ]);
    if (record.repoRoot !== resolvedRepoRoot || recordCwdReal !== currentCwdReal) {
      throw new Error("代码快照与当前工作区不匹配");
    }
    // 1. 先抓取回滚前安全备份，确保可撤销
    const backupId = `undo-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
    const backup = await this.createPinnedSnapshot(sessionId, cwd, backupId, "pi-webui-rewind-undo");
    if (!backup) {
      throw new Error("当前目录不是 Git 仓库，无法执行代码回滚");
    }
    let postRewindTreeSha: string;
    try {
      await this.restoreTreeToWorkspace(record.repoRoot, cwd, record.treeSha);
      postRewindTreeSha = await this.captureEphemeralTree(backup.repoRoot, cwd);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      try {
        await this.restoreTreeToWorkspace(backup.repoRoot, cwd, backup.treeSha);
      } catch {
        throw new Error(`代码快照恢复失败且自动回退未完成（备份已保留在 ${backup.refName}）：${msg}`);
      }
      await this.deleteBackupRef(backup.repoRoot, backup.refName);
      throw new Error(`代码快照恢复失败，已自动回退工作区变更：${msg}`);
    }
    return {
      postRewindTreeSha,
      checkpointId: record.id,
      repoRoot: backup.repoRoot,
      backupTreeSha: backup.treeSha,
      backupRefName: backup.refName,
    };
  }

  async restoreBackupTree(repoRoot: string, cwd: string, treeSha: string): Promise<void> {
    if (repoRoot !== await this.resolveRepoRoot(cwd)) throw new Error("备份与当前仓库不匹配");
    const safety = await this.captureEphemeralTree(repoRoot, cwd);
    try {
      await this.restoreTreeToWorkspace(repoRoot, cwd, treeSha);
    } catch (err) {
      await this.restoreTreeToWorkspace(repoRoot, cwd, safety);
      throw err;
    }
  }

  registerUndoRecord(record: UndoRecord): void {
    this.undoByToken.set(record.token, record);
    while (this.undoByToken.size > MAX_UNDO_RECORDS) {
      const oldestKey = this.undoByToken.keys().next().value;
      if (!oldestKey) break;
      const oldest = this.undoByToken.get(oldestKey);
      this.undoByToken.delete(oldestKey);
      if (oldest?.repoRoot && oldest.backupRefName) {
        void runGitText(oldest.repoRoot, ["update-ref", "-d", oldest.backupRefName]).catch(() => undefined);
      }
    }
  }

  getUndoRecord(sessionId: string, token: string): UndoRecord | null {
    const record = this.undoByToken.get(token);
    return record?.sessionId === sessionId ? record : null;
  }

  consumeUndoRecord(sessionId: string, token: string): UndoRecord | null {
    const rec = this.undoByToken.get(token);
    if (!rec || rec.sessionId !== sessionId) return null;
    this.undoByToken.delete(token);
    return rec;
  }

  async deleteBackupRef(repoRoot: string | null, refName: string | null): Promise<void> {
    if (!repoRoot || !refName) return;
    await runGitText(repoRoot, ["update-ref", "-d", refName]).catch(() => undefined);
  }

  async cleanupSession(sessionId: string): Promise<void> {
    await this.discardPending(sessionId);
    await this.bindingTails.get(sessionId);
    const records = await this.readSessionRecords(sessionId);
    for (const rec of records) {
      await runGitText(rec.repoRoot, ["update-ref", "-d", rec.refName]).catch(() => undefined);
    }
    await this.invalidateUndoForSession(sessionId);
    await fs.rm(this.sessionMetaPath(sessionId), { force: true }).catch(() => undefined);
  }

  async invalidateUndoForSession(sessionId: string): Promise<void> {
    for (const [token, undo] of this.undoByToken) {
      if (undo.sessionId === sessionId) {
        this.undoByToken.delete(token);
        await this.deleteBackupRef(undo.repoRoot, undo.backupRefName);
      }
    }
  }
}
