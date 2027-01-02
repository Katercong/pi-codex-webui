import { evaluateToolCallPermission, readPermissionConfig } from "./permission-guard.js";
import { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import type {
  BackgroundJobDetail as Job,
  BackgroundJobItem as Item,
  BackgroundJobPreview,
  BackgroundJobStartRequest as Start,
  BackgroundJobRetryRequest as Retry,
  BackgroundJobSummary,
  BackgroundJobListResponse,
  BackgroundJobLogsResponse,
} from "../shared/jobs.js";
import type { MemoryTier } from "../shared/system.js";
import { resolvePresetMemoryTier } from "./memory-policy-config.js";
import { ServerApiError } from "./path-guard.js";
import { runCommand, cleanOutput, utf8Prefix } from "./managed-command.js";
type Source = "user" | "agent";
const now = () => new Date().toISOString();
function bad(): never {
  throw new ServerApiError("BAD_REQUEST", "任务参数无效", 400);
}
function conflict(reason: string): never {
  throw new ServerApiError("CONFLICT", reason, 409);
}
const MAX_PREVIEW_BYTES = 200 * 1024;
const MAX_PREVIEW_DATA_URL_LEN = 280 * 1024;
const MAX_EVENT_LINE_BYTES = 320 * 1024;
const MAX_LOG_LINE_BYTES = 64 * 1024;
const PREVIEW_THROTTLE_MS = 250;
const PREVIEW_DATA_URL_RE = /^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/;

function sniffPreviewMime(buf: Buffer): "image/jpeg" | "image/png" | "image/webp" | null {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return "image/jpeg";
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  )
    return "image/png";
  if (
    buf.length >= 12 &&
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  )
    return "image/webp";
  return null;
}

function parsePreviewEvent(cwd: string, e: Record<string, unknown>): BackgroundJobPreview | null {
  let dataUrl: string | null = null;
  const rawData = typeof e.dataUrl === "string" ? e.dataUrl : typeof e.data === "string" ? e.data : null;
  if (rawData !== null) {
    if (rawData.length > MAX_PREVIEW_DATA_URL_LEN) return null;
    const match = PREVIEW_DATA_URL_RE.exec(rawData.trim());
    if (!match) return null;
    const declaredMime = match[1];
    const b64 = match[2];
    let buf: Buffer;
    try {
      buf = Buffer.from(b64, "base64");
    } catch {
      return null;
    }
    if (!buf.length || buf.length > MAX_PREVIEW_BYTES) return null;
    if (sniffPreviewMime(buf) !== declaredMime) return null;
    dataUrl = `data:${declaredMime};base64,${b64}`;
  } else if (typeof e.path === "string") {
    const file = artifact(cwd, e.path);
    if (!file) return null;
    let fd: number | undefined;
    try {
      fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      const stat = fs.fstatSync(fd);
      if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_PREVIEW_BYTES) return null;
      const buf = Buffer.alloc(stat.size);
      let read = 0;
      while (read < buf.length) {
        const n = fs.readSync(fd, buf, read, buf.length - read, null);
        if (!n) break;
        read += n;
      }
      const actual = read === buf.length ? buf : buf.subarray(0, read);
      const mime = sniffPreviewMime(actual);
      if (!mime) return null;
      dataUrl = `data:${mime};base64,${actual.toString("base64")}`;
    } catch {
      return null;
    } finally {
      if (fd !== undefined) fs.closeSync(fd);
    }
  }
  if (!dataUrl) return null;
  const itemId = typeof e.itemId === "string" && e.itemId.trim() ? cleanOutput(e.itemId.trim(), 128) : null;
  const stage = typeof e.stage === "string" && e.stage.trim() ? cleanOutput(e.stage.trim(), 200) : null;
  const step = typeof e.step === "number" && Number.isFinite(e.step) && e.step >= 0 ? Math.floor(e.step) : null;
  const totalSteps =
    typeof e.totalSteps === "number" && Number.isFinite(e.totalSteps) && e.totalSteps > 0
      ? Math.floor(e.totalSteps)
      : null;
  return {
    dataUrl,
    itemId,
    stage,
    step,
    totalSteps,
    updatedAt: now(),
  };
}

function isPreviewEventCandidate(raw: string): boolean {
  if (raw.length > MAX_EVENT_LINE_BYTES + 4096) return false;
  return /^\s*\{\s*"type"\s*:\s*"preview"/.test(raw) || /"type"\s*:\s*"preview"/.test(raw.slice(0, 128));
}

function summary({ items, selectedItemIds, logTail, preview: _preview, ...rest }: Job): BackgroundJobSummary {
  return rest;
}
function artifact(cwd: string, value: unknown) {
  if (typeof value !== "string" || !value || value.split(/[\\/]/).includes("..")) return null;
  const target = path.resolve(cwd, value);
  function inside(root: string, file: string) {
    const rel = path.relative(root, file);
    return !path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + path.sep);
  }
  if (!inside(cwd, target)) return null;
  try {
    let file = target;
    while (!fs.lstatSync(file, { throwIfNoEntry: false })) {
      if (file === cwd) return null;
      file = path.dirname(file);
    }
    return inside(fs.realpathSync(cwd), fs.realpathSync(file)) ? target : null;
  } catch {
    return null;
  }
}
function normalizeOutputDir(cwd: string, value: unknown): string | null {
  if (value == null) return null;
  if (typeof value !== "string" || value.includes("\0")) bad();
  const dir = value.trim().replaceAll("\\", "/");
  if (!dir) return null;
  if (process.platform !== "win32" && /^[a-z]:/i.test(dir)) bad();
  // 任务可能尚未创建目录，沿用分项产物对最近已存在祖先的真实路径校验。
  const target = artifact(path.resolve(cwd), dir);
  if (!target) throw new ServerApiError("FORBIDDEN_PATH", "产出目录必须位于工作区内");
  return path.relative(cwd, target).split(path.sep).join("/") || ".";
}
function decode<T>(row: Record<string, unknown>): T {
  return Object.fromEntries(
    Object.entries(row)
      .filter(([k]) => k !== "job_id")
      .map(([k, v]) => [
        k.replace(/_json$/, "").replace(/_(.)/g, (_, c) => c.toUpperCase()),
        k.endsWith("_json") && typeof v === "string"
          ? JSON.parse(v)
          : k === "notify_on_complete"
            ? Boolean(v)
            : v,
      ]),
  ) as T;
}
function newItem(entry: NonNullable<Start["items"]>[number], ord: number): Item {
  const itemId = entry?.id ?? entry?.itemId;
  if (
    typeof itemId !== "string" ||
    !itemId.trim() ||
    itemId.includes("\0") ||
    (entry.label !== undefined && typeof entry.label !== "string") ||
    (entry.meta !== undefined && (!entry.meta || typeof entry.meta !== "object" || Array.isArray(entry.meta)))
  )
    bad();
  return {
    itemId,
    ord,
    label: entry.label ?? itemId,
    status: "pending",
    stage: null,
    progress: null,
    artifactPath: null,
    error: null,
    attempts: 0,
    durationMs: null,
    startedAt: null,
    finishedAt: null,
    meta: entry.meta ?? null,
  };
}
export class JobsService extends EventEmitter {
  private db: DatabaseSync;
  private dir: string;
  private active = new Map<string, { cancel: () => void; done: Promise<void> }>();
  private previews = new Map<string, BackgroundJobPreview>();
  private previewTimers = new Map<string, { timer: NodeJS.Timeout | null; lastEmitAt: number }>();
  private closing?: Promise<void>;
  get permissionDir() {
    return this.options.permissionDir ?? this.options.agentDir;
  }
  constructor(
    private options: { agentDir: string; permissionDir?: string; getMemoryTier: () => MemoryTier },
  ) {
    super();
    this.dir = path.join(options.agentDir, "cache", "jobs");
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const file = path.join(options.agentDir, "webui-workbench.sqlite");
    fs.closeSync(fs.openSync(file, "a", 0o600));
    fs.chmodSync(file, 0o600);
    const isNew = fs.statSync(file).size === 0;
    this.db = new DatabaseSync(file);
    this.db
      .exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL; PRAGMA foreign_keys=ON;
CREATE TABLE IF NOT EXISTS job_runs(id TEXT PRIMARY KEY,session_id TEXT,cwd TEXT,title TEXT,command TEXT,output_dir TEXT,status TEXT,stage TEXT,total_items INTEGER DEFAULT 0,completed_items INTEGER DEFAULT 0,failed_items INTEGER DEFAULT 0,running_items INTEGER DEFAULT 0,retry_of TEXT,root_job_id TEXT,attempt_number INTEGER DEFAULT 1,notify_on_complete INTEGER DEFAULT 0,max_auto_retries INTEGER DEFAULT 2,auto_retry_count INTEGER DEFAULT 0,selected_item_ids_json TEXT,exit_code INTEGER,signal TEXT,error TEXT,log_tail_json TEXT DEFAULT '[]',log_total_lines INTEGER DEFAULT 0,notified_at TEXT,created_at TEXT,started_at TEXT,finished_at TEXT,updated_at TEXT,duration_ms INTEGER,revision INTEGER DEFAULT 0);
CREATE TABLE IF NOT EXISTS job_items(job_id TEXT REFERENCES job_runs(id) ON DELETE CASCADE,item_id TEXT,ord INTEGER,label TEXT,status TEXT,stage TEXT,progress REAL,artifact_path TEXT,error TEXT,attempts INTEGER DEFAULT 0,duration_ms INTEGER,started_at TEXT,finished_at TEXT,meta_json TEXT,PRIMARY KEY(job_id,item_id));`);
    this.transaction(() => {
      const columns = this.db.prepare("PRAGMA table_info(job_runs)").all();
      if (!columns.some((column) => column.name === "output_dir"))
        this.db.exec("ALTER TABLE job_runs ADD COLUMN output_dir TEXT");
      if (isNew && Number(this.db.prepare("PRAGMA user_version").get()?.user_version) < 1)
        this.db.exec("PRAGMA user_version=1;");
      const time = now();
      this.db
        .prepare(
          "UPDATE job_items SET status='failed',finished_at=? WHERE status='running' AND job_id IN (SELECT id FROM job_runs WHERE status IN ('queued','running'))",
        )
        .run(time);
      this.db
        .prepare(
          `UPDATE job_runs SET status='failed',error='服务重启导致任务中断',finished_at=?,updated_at=?,duration_ms=max(0,cast((julianday(?)-julianday(coalesce(started_at,created_at,?)))*86400000 as integer)),revision=revision+1,running_items=0,failed_items=(SELECT count(*) FROM job_items WHERE job_id=job_runs.id AND status='failed'),completed_items=(SELECT count(*) FROM job_items WHERE job_id=job_runs.id AND status='done') WHERE status IN ('queued','running')`,
        )
        .run(time, time, time, time);
    });
    this.prune();
  }
  private transaction(fn: () => void) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      fn();
      this.db.exec("COMMIT");
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  private prune() {
    if (Number(this.db.prepare("SELECT count(*) n FROM job_runs").get()?.n) <= 250) return;
    const rows = this.db
      .prepare(
        "SELECT id FROM job_runs WHERE status NOT IN ('queued','running') ORDER BY updated_at DESC,rowid DESC LIMIT -1 OFFSET 200",
      )
      .all();
    for (const { id } of rows) {
      this.db.prepare("DELETE FROM job_runs WHERE id=?").run(String(id));
      if (typeof id === "string" && /^[\w-]+$/.test(id))
        fs.rmSync(path.join(this.dir, id + ".log"), { force: true });
    }
  }
  private get max() {
    return { low: 2, standard: 4, high: 6 }[resolvePresetMemoryTier(this.options.getMemoryTier())];
  }
  getJob(id: string): Job {
    if (typeof id !== "string" || !/^[\w-]+$/.test(id)) bad();
    const row = this.db.prepare("SELECT * FROM job_runs WHERE id=?").get(id);
    if (!row) throw new ServerApiError("NOT_FOUND", "任务不存在", 404);
    return {
      ...decode<Job>(row),
      items: this.db
        .prepare("SELECT * FROM job_items WHERE job_id=? ORDER BY ord")
        .all(id)
        .map((r) => decode<Item>(r)),
      preview: this.previews.get(id) ?? null,
    };
  }
  listJobs(
    q: { cwd?: string; sessionId?: string | null; status?: string; limit?: number } = {},
  ): BackgroundJobListResponse {
    const jobs = this.db
      .prepare("SELECT * FROM job_runs ORDER BY updated_at DESC,rowid DESC")
      .all()
      .map((r) => summary(decode<Job>(r)))
      .filter(
        (j) =>
          (!q.cwd || j.cwd === path.resolve(q.cwd)) &&
          (q.sessionId === undefined || j.sessionId === q.sessionId) &&
          (!q.status || j.status === q.status),
      )
      .slice(0, Math.max(1, q.limit || 200));
    return { jobs, runningCount: this.active.size, maxConcurrent: this.max };
  }
  getLogs(id: string, offset = 0, limit = 200): BackgroundJobLogsResponse {
    const job = this.getJob(id),
      file = path.join(this.dir, id + ".log");
    let lines: string[] = [];
    if (fs.existsSync(file)) {
      const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      try {
        if (fs.fstatSync(fd).isFile()) {
          const data = Buffer.alloc(524288);
          const size = fs.readSync(fd, data);
          lines = data.toString("utf8", 0, size).split("\n").slice(0, -1);
        }
      } finally {
        fs.closeSync(fd);
      }
    }
    offset = Math.max(0, Math.floor(offset) || 0);
    return {
      jobId: id,
      offset,
      totalLines: job.logTotalLines,
      lines: lines.slice(offset, offset + Math.min(2000, Math.max(1, limit || 200))),
      truncated: lines.length < job.logTotalLines,
    };
  }
  markNotified(id: string) {
    const t = now();
    return this.db.prepare("UPDATE job_runs SET notified_at=? WHERE id=? AND notified_at IS NULL").run(t, id)
      .changes
      ? t
      : null;
  }
  clearNotified(id: string, t: string) {
    this.db.prepare("UPDATE job_runs SET notified_at=NULL WHERE id=? AND notified_at=?").run(id, t);
  }
  private save(j: Job, insert = false) {
    j.updatedAt = now();
    const prevRevision = j.revision;
    if (insert) j.revision = 1;
    else j.revision = prevRevision + 1;
    j.totalItems = j.items.length;
    j.completedItems = j.items.filter((i) => i.status === "done").length;
    j.failedItems = j.items.filter((i) => i.status === "failed").length;
    j.runningItems = j.items.filter((i) => i.status === "running").length;
    const { items, preview: _preview, ...fields } = j;
    // Only internal model keys become column names.
    const entries = Object.entries(fields).filter(
      ([key]) => insert || !["autoRetryCount", "notifiedAt", "revision"].includes(key),
    );
    const keys = entries.map(
      ([key]) =>
        key.replace(/[A-Z]/g, (c) => "_" + c.toLowerCase()) +
        (["selectedItemIds", "logTail"].includes(key) ? "_json" : ""),
    );
    const values = entries.map(([, v]) =>
      typeof v === "boolean" ? Number(v) : Array.isArray(v) ? JSON.stringify(v) : v,
    );
    if (insert)
      this.db.prepare(`INSERT INTO job_runs (${keys}) VALUES (${keys.map(() => "?")})`).run(...values);
    else {
      const row = this.db
        .prepare(
          `UPDATE job_runs SET ${keys.map((k) => k + "=?")}, revision=MAX(revision, ?)+1 WHERE id=? RETURNING revision`,
        )
        .get(...values, prevRevision, j.id) as { revision: number } | undefined;
      if (row) j.revision = Number(row.revision);
    }
    const stmt = this.db.prepare("INSERT OR REPLACE INTO job_items VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)");
    for (const i of items)
      stmt.run(
        j.id,
        i.itemId,
        i.ord,
        i.label,
        i.status,
        i.stage,
        i.progress,
        i.artifactPath,
        i.error,
        i.attempts,
        i.durationMs,
        i.startedAt,
        i.finishedAt,
        i.meta ? JSON.stringify(i.meta) : null,
      );
  }
  retryJob(id: string, opts: Retry = {}, source: Source = "user") {
    const p = this.getJob(id);
    return this.startJob({ ...opts, retryOf: id, cwd: p.cwd, command: opts.command ?? p.command }, source);
  }
  startJob(input: Start & { itemIds?: string[] }, source: Source = "user"): Job {
    if (this.closing || this.active.size >= this.max) conflict("后台任务并发已达上限或服务已关闭");
    const p = input.retryOf ? this.getJob(input.retryOf) : null;
    if (p && ["running", "queued"].includes(p.status)) conflict("任务尚未结束");
    const cwd = p?.cwd ?? input.cwd,
      command = input.command,
      timeout = input.timeoutSec ?? 0;
    if (
      typeof cwd !== "string" ||
      !cwd.trim() ||
      typeof command !== "string" ||
      !command.trim() ||
      command.includes("\0") ||
      !Number.isFinite(timeout) ||
      timeout < 0 ||
      timeout > 2147483 ||
      (input.failedOnly !== undefined && typeof input.failedOnly !== "boolean") ||
      (input.title !== undefined && typeof input.title !== "string") ||
      (input.sessionId != null && typeof input.sessionId !== "string") ||
      (input.notifyOnComplete !== undefined && typeof input.notifyOnComplete !== "boolean") ||
      !Number.isFinite(input.maxAutoRetries ?? 2) ||
      !Array.isArray(input.items ?? []) ||
      (input.itemIds && (!Array.isArray(input.itemIds) || !input.itemIds.every((x) => typeof x === "string")))
    )
      bad();
    const items = p?.items ?? (input.items ?? []).map(newItem);
    if (new Set(items.map((i) => i.itemId)).size !== items.length) bad();
    const selected = items.filter(
      (i) =>
        (!input.failedOnly || !["done", "skipped"].includes(i.status)) &&
        (!input.itemIds || input.itemIds.includes(i.itemId)),
    );
    if ((input.itemIds || input.failedOnly) && !selected.length) bad();
    for (const i of selected)
      Object.assign(i, newItem({ id: i.itemId, label: i.label, meta: i.meta ?? undefined }, i.ord), {
        attempts: i.attempts,
      });
    const id = randomUUID(),
      time = now(),
      ids = selected.map((i) => i.itemId);
    const j: Job = {
      id,
      cwd: path.resolve(cwd),
      command,
      outputDir: normalizeOutputDir(cwd, input.outputDir === undefined ? p?.outputDir : input.outputDir),
      title: input.title ?? p?.title ?? cleanOutput(command, 100),
      sessionId: p ? p.sessionId : (input.sessionId ?? null),
      status: "running",
      stage: null,
      totalItems: 0,
      completedItems: 0,
      failedItems: 0,
      runningItems: 0,
      retryOf: p?.id ?? null,
      rootJobId: p?.rootJobId ?? id,
      attemptNumber: (p?.attemptNumber ?? 0) + 1,
      notifyOnComplete: input.notifyOnComplete ?? p?.notifyOnComplete ?? false,
      maxAutoRetries: p?.maxAutoRetries ?? Math.min(5, Math.max(0, Math.floor(input.maxAutoRetries ?? 2))),
      autoRetryCount: 0,
      selectedItemIds: items.length ? ids : null,
      exitCode: null,
      signal: null,
      error: null,
      logTail: [],
      logTotalLines: 0,
      notifiedAt: null,
      createdAt: time,
      startedAt: time,
      updatedAt: time,
      finishedAt: null,
      durationMs: null,
      revision: 0,
      items,
    };
    this.transaction(() => {
      if (p) {
        // Mirror the quota on every branch so retention can safely remove the original root.
        const root = this.db
          .prepare(
            "SELECT max(auto_retry_count) n,min(max_auto_retries) cap FROM job_runs WHERE root_job_id=?",
          )
          .get(j.rootJobId)!;
        j.autoRetryCount = Number(root.n);
        j.maxAutoRetries = Number(root.cap);
        if (source === "agent") {
          if (j.autoRetryCount >= j.maxAutoRetries) conflict("自动重试已达上限");
          j.autoRetryCount++;
          this.db
            .prepare("UPDATE job_runs SET auto_retry_count=?,revision=revision+1 WHERE root_job_id=?")
            .run(j.autoRetryCount, j.rootJobId);
        }
      }
      this.save(j, true);
    });
    this.manage(j, timeout, !!input.failedOnly);
    this.prune();
    this.emit("jobUpdated", summary(j));
    return this.getJob(id);
  }
  private manage(j: Job, timeout: number, failedOnly: boolean) {
    const { id, cwd, sessionId } = j,
      base = path.join(this.dir, id),
      file = base + ".events.jsonl";
    const ids = j.selectedItemIds ?? [];
    let cancelled = false,
      dirty = false,
      bytes = 0,
      offset = 0;
    const pending: string[] = [];
    function log(raw: string) {
      const line = cleanOutput(raw);
      j.logTotalLines++;
      j.logTail.push(line);
      pending.push(line);
      if (j.logTail.length > 200) j.logTail.shift();
      if (pending.length > 200) pending.shift();
      dirty = true;
      bytes += Buffer.byteLength(line) + 1;
      if (bytes <= 524288)
        try {
          fs.writeSync(logFd, line + "\n");
        } catch {
          bytes = Infinity;
        }
    }
    const emitPreview = (preview: BackgroundJobPreview) => {
      this.previews.set(id, preview);
      let state = this.previewTimers.get(id);
      if (!state) {
        state = { timer: null, lastEmitAt: 0 };
        this.previewTimers.set(id, state);
      }
      const elapsed = Date.now() - state.lastEmitAt;
      if (elapsed >= PREVIEW_THROTTLE_MS && !state.timer) {
        state.lastEmitAt = Date.now();
        this.emit("jobPreview", { jobId: id, sessionId, cwd, preview });
      } else if (!state.timer) {
        const wait = Math.max(0, PREVIEW_THROTTLE_MS - elapsed);
        state.timer = setTimeout(() => {
          const cur = this.previewTimers.get(id);
          if (!cur) return;
          cur.timer = null;
          const latest = this.previews.get(id);
          if (!latest) return;
          cur.lastEmitAt = Date.now();
          this.emit("jobPreview", { jobId: id, sessionId, cwd, preview: latest });
        }, wait);
      }
    };
    const clearPreview = () => {
      const state = this.previewTimers.get(id);
      if (state?.timer) clearTimeout(state.timer);
      this.previewTimers.delete(id);
      if (this.previews.delete(id)) {
        this.emit("jobPreview", { jobId: id, sessionId, cwd, preview: null });
      }
    };
    const event = (raw: string): boolean => {
      try {
        const e = JSON.parse(raw);
        if (e && e.type === "preview") {
          const parsed = parsePreviewEvent(cwd, e as Record<string, unknown>);
          if (parsed) emitPreview(parsed);
          return true;
        }
        if (e.type === "items" && Array.isArray(e.items)) {
          const additions: Item[] = e.items.map(newItem);
          for (const i of additions)
            if (!j.items.some((x) => x.itemId === i.itemId)) {
              i.ord = j.items.length;
              j.items.push(i);
            }
        } else if (e.type === "stage" && typeof e.stage === "string") j.stage = cleanOutput(e.stage);
        else if (
          e.type === "item" &&
          ["pending", "running", "done", "failed", "skipped"].includes(e.status) &&
          typeof e.itemId === "string"
        ) {
          let i = j.items.find((x) => x.itemId === e.itemId);
          if (!i) {
            i = newItem({ id: e.itemId }, j.items.length);
            j.items.push(i);
          }
          if (i.status === "pending" && e.status !== "pending") {
            i.startedAt = now();
            i.attempts++;
          }
          i.status = e.status;
          i.finishedAt = ["done", "failed", "skipped"].includes(i.status) ? now() : null;
          if (typeof e.stage === "string") i.stage = cleanOutput(e.stage);
          if (typeof e.error === "string") i.error = cleanOutput(e.error);
          if (Number.isFinite(e.progress)) i.progress = e.progress;
          if (Number.isFinite(e.durationMs)) i.durationMs = e.durationMs;
          if ("artifact" in e) i.artifactPath = artifact(cwd, e.artifact);
          if (e.meta && typeof e.meta === "object" && !Array.isArray(e.meta)) i.meta = e.meta;
        } else return false;
        dirty = true;
        return true;
      } catch {
        return isPreviewEventCandidate(raw);
      }
    };
    const buffers = ["", "", ""],
      prefix = "@@WEBUI_JOB_EVENT@@ ";
    const dropping = [false, false, false];
    let events = 0,
      limited = false;
    function limitEvents() {
      if (!limited) log("任务事件已达上限，停止读取");
      limited = true;
    }
    function feed(chunk: string, index: number, end = false) {
      const parts = chunk.split("\n");
      for (const [n, part] of parts.entries()) {
        if (index === 2 && limited) break;
        const last = n === parts.length - 1;
        if (!dropping[index]) {
          const combined = buffers[index] + part;
          const allowLarge =
            index === 2 || (index === 0 && (combined.startsWith(prefix) || prefix.startsWith(combined)));
          const lineLimit = allowLarge ? MAX_EVENT_LINE_BYTES : MAX_LOG_LINE_BYTES;
          dropping[index] = Buffer.byteLength(combined) > lineLimit;
          buffers[index] = dropping[index] ? utf8Prefix(combined, lineLimit) : combined;
        }
        if (last && (!end || !buffers[index])) break;
        const wasDropped = dropping[index];
        const s = buffers[index].replace(/\r/g, "");
        buffers[index] = "";
        dropping[index] = false;
        if (index === 2 || (index === 0 && s.startsWith(prefix))) {
          if (++events > 5000 || limited) {
            limitEvents();
            continue;
          }
          const payload = index === 2 ? s : s.slice(prefix.length);
          if (wasDropped && isPreviewEventCandidate(payload)) continue;
          if (event(payload)) continue;
        }
        log(s);
      }
    }
    const decoder = new StringDecoder("utf8");
    function poll() {
      if (limited) return;
      let fd: number | undefined;
      try {
        fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
        const stat = fs.fstatSync(fd);
        if (!stat.isFile()) return;
        const buf = Buffer.alloc(65536);
        const end = Math.min(stat.size, offset + 262144, 4194304);
        while (!limited && offset < end) {
          const n = fs.readSync(fd, buf, 0, Math.min(buf.length, end - offset), offset);
          if (!n) return;
          offset += n;
          feed(decoder.write(buf.subarray(0, n)), 2);
        }
        if (offset >= 4194304 && stat.size > offset) limitEvents();
        return !limited && offset < stat.size;
      } catch {
      } finally {
        if (fd !== undefined) fs.closeSync(fd);
      }
    }
    const flush = () => {
      if (!dirty) return;
      this.transaction(() => this.save(j));
      dirty = false;
      if (pending.length)
        this.emit("jobLogChunk", {
          jobId: id,
          sessionId,
          cwd,
          lines: pending.splice(0),
          totalLines: j.logTotalLines,
        });
      this.emit("jobUpdated", summary(j));
    };
    let logFd = -1;
    let proc: ReturnType<typeof runCommand>;
    try {
      logFd = fs.openSync(base + ".log", "wx", 0o600);
      fs.writeFileSync(file, "", { mode: 0o600, flag: "wx" });
      proc = runCommand(cwd, j.command, timeout, (s, err) => feed(s, Number(err)), {
        PI_WEBUI_JOB_ID: id,
        PI_WEBUI_JOB_CWD: cwd,
        PI_WEBUI_JOB_ATTEMPT: String(j.attemptNumber),
        PI_WEBUI_JOB_RETRY_OF: j.retryOf ?? "",
        PI_WEBUI_JOB_ITEMS: ids.join(","),
        PI_WEBUI_JOB_ITEMS_JSON: JSON.stringify(ids),
        PI_WEBUI_JOB_FAILED_ONLY: failedOnly ? "1" : "0",
        PI_WEBUI_JOB_EVENT_FILE: file,
      });
    } catch (e) {
      proc = {
        stop() {},
        done: Promise.resolve({ code: null, signal: null, error: cleanOutput(String(e)) }),
      };
    }
    const timer = setInterval(() => {
      try {
        poll();
        flush();
      } catch (err) {
        console.warn("任务进度保存失败", id, err);
      }
    }, 120);
    const done = proc.done.then(async ({ code, signal, error }) => {
      clearInterval(timer);
      while (poll()) await new Promise<void>((resolve) => setImmediate(resolve));
      feed("", 0, true);
      feed("", 1, true);
      feed(decoder.end(), 2, true);
      if (logFd >= 0) fs.closeSync(logFd);
      try {
        fs.unlinkSync(file);
      } catch {}
      j.exitCode = code;
      j.signal = signal;
      j.error = error;
      j.finishedAt = now();
      j.durationMs = Date.now() - Date.parse(j.createdAt);
      const incomplete = j.items.some((i) => !["done", "skipped"].includes(i.status));
      j.status = cancelled
        ? "cancelled"
        : !error && code === 0 && !incomplete
          ? "succeeded"
          : j.items.some((i) => i.status === "done")
            ? "partial"
            : "failed";
      for (const item of j.items) {
        if (item.status !== "running") continue;
        item.status = "failed";
        item.finishedAt = j.finishedAt;
        item.error = error || (cancelled ? "任务已取消" : "任务中断");
      }
      dirty = true;
      clearPreview();
      for (let attempt = 1; ; attempt++) {
        try {
          flush();
          break;
        } catch (err) {
          if (attempt >= 3) throw err;
          await new Promise((resolve) => setTimeout(resolve, attempt * 50));
        }
      }
      this.active.delete(id);
      if (!cancelled) this.emit("jobTerminal", this.getJob(id));
    });
    void done.catch((err) => console.error("任务收尾失败", id, err));
    this.active.set(id, {
      cancel() {
        cancelled = true;
        proc.stop();
      },
      done,
    });
  }
  async cancelJob(id: string) {
    const task = this.active.get(id);
    if (task) {
      task.cancel();
      await task.done;
    }
    return this.getJob(id);
  }
  close() {
    return (this.closing ??= Promise.allSettled(
      [...this.active.values()].map((t) => {
        t.cancel();
        return t.done;
      }),
    ).then((results) => {
      for (const state of this.previewTimers.values()) {
        if (state.timer) clearTimeout(state.timer);
      }
      this.previewTimers.clear();
      this.previews.clear();
      this.db.close();
      for (const result of results) if (result.status === "rejected") throw result.reason;
    }));
  }
}
export interface JobsInternalRequest {
  action: string;
  cwd: string;
  sessionId?: string | null;
  params?: Partial<Start> & Retry & { jobId?: string; offset?: number; limit?: number; status?: string };
}
export async function dispatchInternalJob(service: JobsService, body: JobsInternalRequest) {
  const { action, cwd, sessionId } = body,
    p = body.params ?? {},
    id = p.jobId;
  if (!cwd || typeof cwd !== "string" || (sessionId != null && typeof sessionId !== "string")) bad();
  const target = action === "start" ? p.retryOf : id;
  let command = p.command;
  if (target) {
    const job = service.getJob(target);
    if (job.cwd !== path.resolve(cwd) || job.sessionId !== (sessionId ?? null)) bad();
    if (action === "retry") command ??= job.command;
  }
  if (["start", "retry", "cancel"].includes(action)) {
    const agentDir = service.permissionDir;
    const decision = evaluateToolCallPermission({
      mode: readPermissionConfig(agentDir).mode,
      agentDir,
      cwd,
      toolName: "job_" + action,
      args: { command },
      interactive: false,
    });
    if (decision.decision !== "allow")
      throw new ServerApiError("FORBIDDEN_PATH", "当前权限禁止此后台任务操作", 403);
  }
  switch (action) {
    case "start":
      return service.startJob(
        {
          ...p,
          ...(p.retryOf ? {} : { notifyOnComplete: p.notifyOnComplete ?? true }),
          cwd,
          sessionId,
          command: p.command ?? bad(),
        },
        "agent",
      );
    case "status":
      return id
        ? service.getJob(id)
        : service.listJobs({ cwd, sessionId: sessionId ?? null, status: p.status, limit: p.limit });
    case "logs":
      return service.getLogs(id || bad(), p.offset, p.limit);
    case "cancel":
      return service.cancelJob(id || bad());
    case "retry":
      return service.retryJob(id || bad(), p, "agent");
    default:
      bad();
  }
}
