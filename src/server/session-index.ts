/**
 * SQLite-backed index for workspaces, sessions, directory signatures,
 * extension states, and scheduled tasks using Node 22.5+ built-in `node:sqlite`.
 */

import { randomUUID } from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  CreateSessionRequest,
  ScheduledTask,
  ScheduleFrequency,
  SessionSummary,
  WorkspaceSummary,
} from "../shared/index.js";
import {
  appendSessionRename,
  cloneSessionFile,
  createDraftSessionFile, type DraftExtras,
  encodeCwdDirName,
  forkSessionFile,
  invalidateSessionFileCache,
  readSessionIndexEntry,
  type SessionIndexEntry,
} from "./session-reader.js";

interface WorkspaceRow {
  path: string;
  name: string;
  session_count: number;
  last_updated_at: string | null;
}

interface SessionRow {
  id: string;
  file_path: string;
  cwd: string;
  title: string;
  parent_session: string | null;
  created_at: string;
  updated_at: string;
  mtime_ms: number;
  file_size: number;
  message_count: number;
  last_model: string | null;
  last_thinking_level: string | null;
}

interface DirSignatureRow {
  dir_path: string;
  file_count: number;
  max_mtime_ms: number;
}

interface ScheduleRow {
  writable: number;
  id: string;
  name: string;
  prompt: string;
  workspace_path: string;
  frequency: string;
  time_of_day: string | null;
  weekday: number | null;
  interval_minutes: number | null;
  run_at: string | null;
  enabled: number;
  next_run_at: string | null;
  last_run_at: string | null;
}

function normalizeWorkspacePath(dirPath: string): string {
  const trimmed = dirPath.trim();
  if (!trimmed) {
    throw new Error("工作区路径不能为空");
  }
  return path.resolve(trimmed);
}

function deriveWorkspaceName(dirPath: string): string {
  const base = path.basename(dirPath);
  return base || dirPath;
}

function toSessionSummary(row: SessionRow): SessionSummary {
  return {
    id: row.id,
    cwd: row.cwd,
    title: row.title,
    filePath: row.file_path,
    parentSession: row.parent_session,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    messageCount: row.message_count,
    lastModel: row.last_model,
    lastThinkingLevel: row.last_thinking_level,
    workerStatus: null,
  };
}

function toScheduledTask(row: ScheduleRow): ScheduledTask {
  return {
    id: row.id,
    name: row.name,
    prompt: row.prompt,
    workspacePath: row.workspace_path,
    frequency: row.frequency as ScheduleFrequency,
    timeOfDay: row.time_of_day,
    weekday: row.weekday,
    intervalMinutes: row.interval_minutes,
    runAt: row.run_at,
    enabled: row.enabled !== 0,
    writable: !!row.writable,
    nextRunAt: row.next_run_at,
    lastRunAt: row.last_run_at,
  };
}

export function computeNextRunAt(
  task: Pick<ScheduledTask, "frequency" | "timeOfDay" | "weekday" | "intervalMinutes" | "runAt" | "enabled">,
  now: Date = new Date(),
): string | null {
  if (!task.enabled) {
    return null;
  }

  if (task.frequency === "once") {
    if (!task.runAt) {
      return null;
    }
    const target = new Date(task.runAt);
    return Number.isFinite(target.getTime()) ? target.toISOString() : null;
  }

  if (task.frequency === "interval") {
    const mins =
      typeof task.intervalMinutes === "number" && task.intervalMinutes > 0 ? task.intervalMinutes : 60;
    return new Date(now.getTime() + mins * 60_000).toISOString();
  }

  const [hhRaw, mmRaw] = (task.timeOfDay ?? "09:00").split(":");
  const hour = Math.min(23, Math.max(0, Number.parseInt(hhRaw ?? "9", 10) || 0));
  const minute = Math.min(59, Math.max(0, Number.parseInt(mmRaw ?? "0", 10) || 0));

  const candidate = new Date(now.getTime() + 8 * 3600000);
  candidate.setUTCHours(hour, minute, 0, 0);
  const weekday = candidate.getUTCDay();
  candidate.setTime(candidate.getTime() - 8 * 3600000);

  if (task.frequency === "daily") {
    if (candidate.getTime() <= now.getTime()) {
      candidate.setUTCDate(candidate.getUTCDate() + 1);
    }
    return candidate.toISOString();
  }

  if (task.frequency === "weekly") {
    const targetWeekday =
      typeof task.weekday === "number" && task.weekday >= 0 && task.weekday <= 6 ? task.weekday : 1;
    const currentWeekday = weekday;
    let deltaDays = (targetWeekday - currentWeekday + 7) % 7;
    if (deltaDays === 0 && candidate.getTime() <= now.getTime()) {
      deltaDays = 7;
    }
    candidate.setUTCDate(candidate.getUTCDate() + deltaDays);
    return candidate.toISOString();
  }

  return null;
}

export class SessionIndex {
  private readonly db: DatabaseSync;

  constructor(private readonly agentDir: string) {
    fsSync.mkdirSync(this.agentDir, { recursive: true });
    const dbPath = path.join(this.agentDir, "pi-codex-webui.sqlite");
    this.db = new DatabaseSync(dbPath);
    if (process.platform !== "win32") fsSync.chmodSync(dbPath, 0o600);
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;");
    this.initSchema();
    if (!this.db.prepare("SELECT 1 FROM pragma_table_info('sessions') WHERE name='search_text'").get()) {
      this.db.exec(
        "BEGIN; ALTER TABLE sessions ADD COLUMN search_text TEXT NOT NULL DEFAULT ''; DELETE FROM dir_signatures; UPDATE sessions SET mtime_ms=-1; PRAGMA user_version=1; COMMIT",
      );
    }
    if (!this.db.prepare("SELECT 1 FROM pragma_table_info('schedules') WHERE name='writable'").get()) {
      this.db.exec(`BEGIN;
        ALTER TABLE schedules ADD COLUMN writable INTEGER NOT NULL DEFAULT 0;
        DELETE FROM schedules WHERE id='sched-daily-check' AND workspace_path='' AND name='每日变更巡检' AND prompt='汇总当前工作区未提交的 Git 变更并给出整理建议' AND frequency='daily' AND time_of_day='09:30' AND enabled=0 AND last_run_at IS NULL;
        UPDATE schedules SET enabled=0,next_run_at=NULL;
        CREATE TABLE runs (task TEXT, slot TEXT, started TEXT, status TEXT, sessionId TEXT, PRIMARY KEY(task,slot));
        PRAGMA user_version=2; COMMIT`);
    }
    if (this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='extensions_state'").get()) {
      this.db.exec(`DELETE FROM extensions_state WHERE enabled=1 AND (id,group_name,name,description) IN (
        ('ext-git-guard','ext','Git 变更追踪','自动记录工作区改动与 Diff 状态'),
        ('mcp-workspace-fs','mcp','工作区文件服务','提供目录浏览与快速检索能力'),
        ('skill-code-review','skill','代码质量审查','辅助核查接口契约与边界条件')
      )`);
    }
    this.db.exec("UPDATE runs SET status='已中断' WHERE status='执行中'");
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS hidden_workspaces(path TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS workspaces (
        path TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        last_updated_at TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sessions (
        id TEXT PRIMARY KEY,
        file_path TEXT NOT NULL UNIQUE,
        cwd TEXT NOT NULL,
        title TEXT NOT NULL,
        parent_session TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        mtime_ms REAL NOT NULL,
        file_size INTEGER NOT NULL,
        message_count INTEGER NOT NULL,
        last_model TEXT,
        last_thinking_level TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_sessions_cwd ON sessions(cwd);
      CREATE INDEX IF NOT EXISTS idx_sessions_updated ON sessions(updated_at DESC);

      CREATE TABLE IF NOT EXISTS dir_signatures (
        dir_path TEXT PRIMARY KEY,
        file_count INTEGER NOT NULL,
        max_mtime_ms REAL NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS schedules (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        prompt TEXT NOT NULL,
        workspace_path TEXT NOT NULL,
        frequency TEXT NOT NULL,
        time_of_day TEXT,
        weekday INTEGER,
        interval_minutes INTEGER,
        run_at TEXT,
        enabled INTEGER NOT NULL,
        next_run_at TEXT,
        last_run_at TEXT,
        created_at TEXT NOT NULL
      );
    `);
  }

  private upsertSessionEntry(entry: SessionIndexEntry): void {
    if (entry.cwd.trim()) {
      const normalizedCwd = path.resolve(entry.cwd);
      this.db
        .prepare(
          `
          INSERT INTO workspaces (path, name, last_updated_at, created_at)
          VALUES (?, ?, ?, ?)
          ON CONFLICT(path) DO UPDATE SET
            last_updated_at = CASE
              WHEN workspaces.last_updated_at IS NULL OR excluded.last_updated_at > workspaces.last_updated_at
              THEN excluded.last_updated_at
              ELSE workspaces.last_updated_at
            END
        `,
        )
        .run(normalizedCwd, deriveWorkspaceName(normalizedCwd), entry.updatedAt, entry.createdAt);
    }

    const storedCwd = entry.cwd.trim() ? path.resolve(entry.cwd) : "";
    this.db
      .prepare(
        `
        INSERT INTO sessions (
          id, file_path, cwd, title, parent_session, created_at, updated_at,
          mtime_ms, file_size, message_count, last_model, last_thinking_level, search_text
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          file_path = excluded.file_path,
          cwd = excluded.cwd,
          title = excluded.title,
          parent_session = excluded.parent_session,
          created_at = excluded.created_at,
          updated_at = excluded.updated_at,
          mtime_ms = excluded.mtime_ms,
          file_size = excluded.file_size,
          message_count = excluded.message_count,
          last_model = excluded.last_model,
          last_thinking_level = excluded.last_thinking_level, search_text = excluded.search_text
      `,
      )
      .run(
        entry.id,
        entry.filePath,
        storedCwd,
        entry.title,
        entry.parentSession,
        entry.createdAt,
        entry.updatedAt,
        entry.mtimeMs,
        entry.fileSize,
        entry.messageCount,
        entry.lastModel,
        entry.lastThinkingLevel,
        entry.searchText,
      );
  }

  /**
   * Incrementally synchronizes sessions from `<agentDir>/sessions` using directory `(fileCount, maxMtimeMs)` signatures.
   */
  async syncFromDisk(): Promise<void> {
    const sessionsRoot = path.join(this.agentDir, "sessions");
    let rootEntries;
    try {
      rootEntries = await fs.readdir(sessionsRoot, { withFileTypes: true });
    } catch {
      this.db.exec("DELETE FROM sessions; DELETE FROM dir_signatures;");
      return;
    }

    const candidateDirs: string[] = [sessionsRoot];
    for (const dirent of rootEntries) {
      if (dirent.isDirectory()) {
        candidateDirs.push(path.join(sessionsRoot, dirent.name));
      }
    }

    const activeDirSet = new Set(candidateDirs);
    const existingSigs = new Map<string, DirSignatureRow>();
    const sigRows = this.db
      .prepare("SELECT dir_path, file_count, max_mtime_ms FROM dir_signatures")
      .all() as unknown as DirSignatureRow[];
    for (const row of sigRows) {
      existingSigs.set(row.dir_path, row);
    }

    // Remove directory signatures & sessions for deleted directories.
    for (const oldDir of existingSigs.keys()) {
      if (!activeDirSet.has(oldDir)) {
        this.db.prepare("DELETE FROM dir_signatures WHERE dir_path = ?").run(oldDir);
      }
    }

    const existingSessionsByPath = new Map<string, { id: string; mtime_ms: number; file_size: number }>();
    const allExistingRows = this.db
      .prepare("SELECT id, file_path, mtime_ms, file_size FROM sessions")
      .all() as unknown as { id: string; file_path: string; mtime_ms: number; file_size: number }[];
    for (const row of allExistingRows) {
      existingSessionsByPath.set(row.file_path, row);
    }

    const seenFilePaths = new Set<string>();
    const dirtyDirs: { dirPath: string; fileCount: number; maxMtimeMs: number }[] = [];

    for (const dirPath of candidateDirs) {
      let dirEntries;
      try {
        dirEntries = await fs.readdir(dirPath, { withFileTypes: true });
      } catch {
        continue;
      }

      const jsonlFiles: { filePath: string; mtimeMs: number; fileSize: number }[] = [];
      let maxMtimeMs = 0;

      for (const item of dirEntries) {
        if (!item.isFile() || !item.name.endsWith(".jsonl")) {
          continue;
        }
        const filePath = path.join(dirPath, item.name);
        seenFilePaths.add(filePath);
        try {
          const stat = await fs.stat(filePath);
          if (stat.mtimeMs > maxMtimeMs) {
            maxMtimeMs = stat.mtimeMs;
          }
          jsonlFiles.push({
            filePath,
            mtimeMs: stat.mtimeMs,
            fileSize: stat.size,
          });
        } catch {
          // File disappeared mid-scan; ignore.
        }
      }

      const fileCount = jsonlFiles.length;
      const prevSig = existingSigs.get(dirPath);
      if (prevSig && prevSig.file_count === fileCount && prevSig.max_mtime_ms === maxMtimeMs) {
        continue;
      }

      dirtyDirs.push({ dirPath, fileCount, maxMtimeMs });

      for (const fileInfo of jsonlFiles) {
        const cached = existingSessionsByPath.get(fileInfo.filePath);
        if (cached && cached.mtime_ms === fileInfo.mtimeMs && cached.file_size === fileInfo.fileSize) {
          continue;
        }
        const entry = await readSessionIndexEntry(fileInfo.filePath);
        if (entry) {
          this.upsertSessionEntry(entry);
        }
      }
    }

    // Delete any indexed session whose file no longer exists on disk.
    const deleteStmt = this.db.prepare("DELETE FROM sessions WHERE file_path = ?");
    for (const filePath of existingSessionsByPath.keys()) {
      if (!seenFilePaths.has(filePath)) {
        deleteStmt.run(filePath);
        invalidateSessionFileCache(filePath);
      }
    }

    // Update changed directory signatures after session rows are synced.
    const upsertSig = this.db.prepare(`
      INSERT INTO dir_signatures (dir_path, file_count, max_mtime_ms, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(dir_path) DO UPDATE SET
        file_count = excluded.file_count,
        max_mtime_ms = excluded.max_mtime_ms,
        updated_at = excluded.updated_at
    `);
    const nowIso = new Date().toISOString();
    for (const dir of dirtyDirs) {
      upsertSig.run(dir.dirPath, dir.fileCount, dir.maxMtimeMs, nowIso);
    }
  }

  listWorkspaces(q?: string): WorkspaceSummary[] {
    const query = q?.trim().toLowerCase() ?? "";
    const rows = this.db
      .prepare(
        `
        SELECT
          w.path AS path,
          w.name AS name,
          COUNT(s.id) AS session_count,
          COALESCE(MAX(s.updated_at), w.last_updated_at) AS last_updated_at
        FROM workspaces w
        LEFT JOIN sessions s ON s.cwd = w.path
        WHERE w.path NOT IN (SELECT path FROM hidden_workspaces)
        GROUP BY w.path
        ORDER BY COALESCE(MAX(s.updated_at), w.last_updated_at, w.created_at) DESC
      `,
      )
      .all() as unknown as WorkspaceRow[];

    const result: WorkspaceSummary[] = [];
    for (const row of rows) {
      if (query && !row.path.toLowerCase().includes(query) && !row.name.toLowerCase().includes(query)) {
        continue;
      }
      result.push({
        path: row.path,
        name: row.name,
        sessionCount: row.session_count,
        lastUpdatedAt: row.last_updated_at,
      });
    }
    return result;
  }

  hideWorkspace(root: string) {
    this.db.prepare("INSERT OR IGNORE INTO hidden_workspaces VALUES(?)").run(root);
  }

  registerWorkspace(dirPath: string): WorkspaceSummary {
    const normalized = normalizeWorkspacePath(dirPath);
    this.db.prepare("DELETE FROM hidden_workspaces WHERE path=?").run(normalized);
    const name = deriveWorkspaceName(normalized);
    const nowIso = new Date().toISOString();

    this.db
      .prepare(
        `
        INSERT OR IGNORE INTO workspaces (path, name, last_updated_at, created_at)
        VALUES (?, ?, NULL, ?)
      `,
      )
      .run(normalized, name, nowIso);
    return this.workspaceSummary(normalized, name);
  }

  renameWorkspace(dirPath: string, name: string): WorkspaceSummary | null {
    const normalized = normalizeWorkspacePath(dirPath);
    const alias = Array.from(name.replace(/[\x00-\x1f\x7f]/g, "").trim()).slice(0, 80).join("") ||
      deriveWorkspaceName(normalized);
    const result = this.db.prepare(
      "UPDATE workspaces SET name = ? WHERE path = ? AND path NOT IN (SELECT path FROM hidden_workspaces)",
    ).run(alias, normalized);
    return result.changes ? this.workspaceSummary(normalized, alias) : null;
  }

  private workspaceSummary(normalized: string, name: string): WorkspaceSummary {
    const row = this.db
      .prepare(
        `
        SELECT
          w.path AS path,
          w.name AS name,
          COUNT(s.id) AS session_count,
          COALESCE(MAX(s.updated_at), w.last_updated_at) AS last_updated_at
        FROM workspaces w
        LEFT JOIN sessions s ON s.cwd = w.path
        WHERE w.path = ?
        GROUP BY w.path
      `,
      )
      .get(normalized) as WorkspaceRow | undefined;

    return {
      path: row?.path ?? normalized,
      name: row?.name ?? name,
      sessionCount: row?.session_count ?? 0,
      lastUpdatedAt: row?.last_updated_at ?? null,
    };
  }

  listSessions(params?: {
    id?: string;
    cwd?: string;
    q?: string;
    limit?: number;
    offset?: number;
  }): SessionSummary[] {
    const conditions: string[] = ["cwd NOT IN (SELECT path FROM hidden_workspaces)"];
    const bindings: (string | number)[] = [];

    if (params?.id) {
      conditions.push("id = ?");
      bindings.push(params.id);
    }
    if (params?.cwd?.trim()) {
      conditions.push("cwd = ?");
      bindings.push(path.resolve(params.cwd.trim()));
    }

    if (params?.q?.trim()) {
      const pattern = `%${params.q.trim().toLowerCase()}%`;
      conditions.push(
        "(LOWER(title) LIKE ? OR LOWER(cwd) LIKE ? OR LOWER(id) LIKE ? OR instr(search_text, ?) > 0)",
      );
      bindings.push(pattern, pattern, pattern, params.q.trim().toLowerCase());
    }

    const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
    const limit = typeof params?.limit === "number" && params.limit > 0 ? Math.floor(params.limit) : 200;
    const offset = typeof params?.offset === "number" && params.offset >= 0 ? Math.floor(params.offset) : 0;

    const rows = this.db
      .prepare(
        `
        SELECT
          id, file_path, cwd, title, parent_session, created_at, updated_at,
          mtime_ms, file_size, message_count, last_model, last_thinking_level
        FROM sessions
        ${whereClause}
        ORDER BY updated_at DESC, mtime_ms DESC, id ASC
        LIMIT ? OFFSET ?
      `,
      )
      .all(...bindings, limit, offset) as unknown as SessionRow[];

    return rows.map(toSessionSummary);
  }

  getSession(id: string): SessionSummary | null {
    const row = this.db
      .prepare(
        `
        SELECT
          id, file_path, cwd, title, parent_session, created_at, updated_at,
          mtime_ms, file_size, message_count, last_model, last_thinking_level
        FROM sessions
        WHERE id = ?
      `,
      )
      .get(id) as SessionRow | undefined;

    return row ? toSessionSummary(row) : null;
  }

  async createSessionDraft(body: Omit<CreateSessionRequest, "thinkingLevel"> & { thinkingLevel?: string } & DraftExtras): Promise<SessionSummary> {
    const normalizedCwd = normalizeWorkspacePath(body.cwd);
    this.registerWorkspace(normalizedCwd);
    const entry = await createDraftSessionFile(this.agentDir, normalizedCwd, {
      title: body.title,
      model: body.model,
      thinkingLevel: body.thinkingLevel,
      parentSession: body.parentSession, initialPlan: body.initialPlan, incomingHandoff: body.incomingHandoff,
    });
    this.upsertSessionEntry(entry);
    await this.refreshDirSignature(normalizedCwd);
    return this.getSession(entry.id)!;
  }

  async refreshSession(id: string) {
    const row = this.db.prepare("SELECT id, file_path, mtime_ms, file_size FROM sessions WHERE id = ?").get(id) as
      | { id: string; file_path: string; mtime_ms: number; file_size: number }
      | undefined;
    if (!row) return null;
    const entry = await readSessionIndexEntry(row.file_path);
    if (!entry) return null;
    if (entry.mtimeMs === row.mtime_ms && entry.fileSize === row.file_size) return this.getSession(id);
    if (!this.getSession(id)) return null;
    this.upsertSessionEntry(entry);
    return this.getSession(id);
  }

  async renameSession(id: string, title: string): Promise<SessionSummary | null> {
    const existing = this.getSession(id);
    if (!existing) {
      return null;
    }
    const cleanTitle = title.trim() || "新会话";
    await appendSessionRename(existing.filePath, cleanTitle);
    const refreshed = await readSessionIndexEntry(existing.filePath);
    if (refreshed) {
      this.upsertSessionEntry(refreshed);
      if (refreshed.cwd) {
        await this.refreshDirSignature(refreshed.cwd);
      }
      return this.getSession(refreshed.id);
    }
    return this.getSession(id);
  }

  async forkSession(id: string, entryId: string): Promise<SessionSummary | null> {
    const existing = this.getSession(id);
    if (!existing) {
      return null;
    }
    const cwd = existing.cwd || this.agentDir;
    const forked = await forkSessionFile(existing.filePath, entryId, this.agentDir, cwd);
    this.upsertSessionEntry(forked);
    await this.refreshDirSignature(cwd);
    return this.getSession(forked.id);
  }

  async cloneSession(id: string): Promise<SessionSummary | null> {
    const existing = this.getSession(id);
    if (!existing) {
      return null;
    }
    const cwd = existing.cwd || this.agentDir;
    const cloned = await cloneSessionFile(existing.filePath, this.agentDir, cwd);
    this.upsertSessionEntry(cloned);
    await this.refreshDirSignature(cwd);
    return this.getSession(cloned.id);
  }

  async deleteSession(id: string): Promise<boolean> {
    const existing = this.getSession(id);
    if (!existing) {
      return false;
    }
    await fs.rm(existing.filePath, { force: true });
    invalidateSessionFileCache(existing.filePath);
    this.db.prepare("DELETE FROM sessions WHERE id = ?").run(id);
    const dirPath = path.dirname(existing.filePath);
    await this.refreshDirSignatureForPath(dirPath);
    return true;
  }

  private async refreshDirSignature(cwd: string): Promise<void> {
    const dirPath = path.join(this.agentDir, "sessions", encodeCwdDirName(cwd));
    await this.refreshDirSignatureForPath(dirPath);
  }

  private async refreshDirSignatureForPath(dirPath: string): Promise<void> {
    let entries;
    try {
      entries = await fs.readdir(dirPath, { withFileTypes: true });
    } catch {
      this.db.prepare("DELETE FROM dir_signatures WHERE dir_path = ?").run(dirPath);
      return;
    }
    let fileCount = 0;
    let maxMtimeMs = 0;
    for (const item of entries) {
      if (!item.isFile() || !item.name.endsWith(".jsonl")) {
        continue;
      }
      fileCount += 1;
      try {
        const stat = await fs.stat(path.join(dirPath, item.name));
        if (stat.mtimeMs > maxMtimeMs) {
          maxMtimeMs = stat.mtimeMs;
        }
      } catch {
        // Ignore transient file errors.
      }
    }
    this.db
      .prepare(
        `
        INSERT INTO dir_signatures (dir_path, file_count, max_mtime_ms, updated_at)
        VALUES (?, ?, ?, ?)
        ON CONFLICT(dir_path) DO UPDATE SET
          file_count = excluded.file_count,
          max_mtime_ms = excluded.max_mtime_ms,
          updated_at = excluded.updated_at
      `,
      )
      .run(dirPath, fileCount, maxMtimeMs, new Date().toISOString());
  }

  dueSchedules(): ScheduledTask[] {
    return (
      this.db
        .prepare("SELECT * FROM schedules WHERE enabled=1 AND next_run_at<=? ORDER BY next_run_at")
        .all(new Date().toISOString()) as unknown as ScheduleRow[]
    ).map(toScheduledTask);
  }

  listSchedules(): ScheduledTask[] {
    const rows = this.db
      .prepare(
        `
        SELECT
          id, name, prompt, workspace_path, frequency, time_of_day,
          weekday, interval_minutes, run_at, enabled, next_run_at, last_run_at,writable
        FROM schedules
        ORDER BY created_at DESC
      `,
      )
      .all() as unknown as ScheduleRow[];
    const history = this.db.prepare(
      "SELECT started,status,sessionId FROM runs WHERE task=? ORDER BY started DESC LIMIT 20",
    );
    return rows.map((r) => ({
      ...toScheduledTask(r),
      runs: history.all(r.id) as unknown as ScheduledTask["runs"],
    }));
  }

  claim(task: ScheduledTask, manual = false) {
    const now = new Date(),
      started = now.toISOString(),
      slot = manual ? randomUUID() : task.nextRunAt;
    if (!slot || (!manual && slot > started)) return null;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (
        this.db.prepare("SELECT 1 FROM runs WHERE task=? AND (slot=? OR status='执行中')").get(task.id, slot)
      ) {
        this.db.exec("ROLLBACK");
        return null;
      }
      const missed = !manual && task.frequency === "once" && now.getTime() - Date.parse(slot) > 30000;
      const next = manual ? task.nextRunAt : task.frequency === "once" ? null : computeNextRunAt(task, now);
      const info = this.db
        .prepare("UPDATE schedules SET last_run_at=?,next_run_at=?,enabled=? WHERE id=? AND next_run_at IS ?")
        .run(started, next, manual ? Number(task.enabled) : Number(!!next), task.id, task.nextRunAt);
      if (!info.changes) {
        this.db.exec("ROLLBACK");
        return null;
      }
      this.db
        .prepare("INSERT INTO runs VALUES(?,?,?,?,NULL)")
        .run(task.id, slot, started, missed ? "已错过" : "执行中");
      this.db.exec("COMMIT");
      return missed ? null : slot;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }

  recordRun(task: string, slot: string, status: string, sessionId?: string) {
    this.db
      .prepare("UPDATE runs SET status=?,sessionId=COALESCE(?,sessionId) WHERE task=? AND slot=?")
      .run(status, sessionId ?? null, task, slot);
  }

  createSchedule(task: Omit<ScheduledTask, "id" | "nextRunAt" | "lastRunAt">): ScheduledTask[] {
    const id = (task as Partial<ScheduledTask>).id || randomUUID();
    const nextRunAt = computeNextRunAt(task);
    this.db
      .prepare(
        `
        INSERT INTO schedules (
          id, name, prompt, workspace_path, frequency, time_of_day,
          weekday, interval_minutes, run_at, enabled, next_run_at, last_run_at, created_at,writable
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?,?)
        ON CONFLICT(id) DO UPDATE SET name=excluded.name,prompt=excluded.prompt,workspace_path=excluded.workspace_path,
        frequency=excluded.frequency,time_of_day=excluded.time_of_day,weekday=excluded.weekday,interval_minutes=excluded.interval_minutes,
        run_at=excluded.run_at,enabled=excluded.enabled,next_run_at=excluded.next_run_at,writable=excluded.writable
      `,
      )
      .run(
        id,
        task.name.trim(),
        task.prompt,
        task.workspacePath.trim(),
        task.frequency,
        task.timeOfDay,
        task.weekday,
        task.intervalMinutes,
        task.runAt,
        task.enabled ? 1 : 0,
        nextRunAt,
        new Date().toISOString(),
        task.writable === true ? 1 : 0,
      );
    return this.listSchedules();
  }

  setScheduleEnabled(id: string, enabled: boolean): ScheduledTask[] {
    const existing = this.db
      .prepare(
        `
        SELECT
          id, name, prompt, workspace_path, frequency, time_of_day,
          weekday, interval_minutes, run_at, enabled, next_run_at, last_run_at,writable
        FROM schedules
        WHERE id = ?
      `,
      )
      .get(id) as ScheduleRow | undefined;

    if (existing) {
      const nextRunAt = enabled
        ? computeNextRunAt({
            frequency: existing.frequency as ScheduleFrequency,
            timeOfDay: existing.time_of_day,
            weekday: existing.weekday,
            intervalMinutes: existing.interval_minutes,
            runAt: existing.run_at,
            enabled: true,
          })
        : null;
      this.db
        .prepare("UPDATE schedules SET enabled = ?, next_run_at = ? WHERE id = ?")
        .run(enabled ? 1 : 0, nextRunAt, id);
    }
    return this.listSchedules();
  }

  deleteSchedule(id: string): ScheduledTask[] {
    this.db.prepare("DELETE FROM schedules WHERE id = ?").run(id);
    return this.listSchedules();
  }

  close(): void {
    this.db.close();
  }
}
