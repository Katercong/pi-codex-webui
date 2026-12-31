import { DatabaseSync, type SQLOutputValue } from "node:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import path from "node:path";
import type {
  ArtifactItem,
  ArtifactDetail,
  ArtifactDiscoverResponse,
  ArtifactDiscoveredDir,
  ArtifactImportDirRequest,
  ArtifactImportDirResponse,
  ArtifactListResponse,
  ArtifactRegisterRequest,
  ArtifactReviewRequest,
  ArtifactReviewRecord,
  ArtifactBatchSummary,
} from "../shared/artifacts.js";
import type { BackgroundJobDetail } from "../shared/jobs.js";
import { isWithinDirectory, ServerApiError, type PathGuard } from "./path-guard.js";
import { evaluateToolCallPermission, readPermissionConfig } from "./permission-guard.js";
import { isImagePath, readImageBytes, sniffImageMetadata } from "./png-metadata.js";

export const MAX_EXPLICIT_PARAMS_JSON_BYTES = 64 * 1024;

type Row = Record<string, SQLOutputValue>;
function decode<T>(row: Row): T {
  return Object.fromEntries(
    Object.entries(row)
      .filter(([key]) => key !== "batch_title")
      .map(([key, value]) => [
        key.replace(/_json$/, "").replace(/_([a-z])/g, (_, c) => c.toUpperCase()),
        key === "pinned"
          ? Boolean(value)
          : key.endsWith("_json") && typeof value === "string"
            ? JSON.parse(value)
            : value,
      ]),
  ) as T;
}
function bad(message = "产物参数无效"): never {
  throw new ServerApiError("BAD_REQUEST", message);
}
function forbidden(): never {
  throw new ServerApiError("FORBIDDEN_PATH", "禁止访问该产物或路径");
}
function missing(): never {
  throw new ServerApiError("NOT_FOUND", "产物或文件不存在");
}
function optional(value: unknown) {
  if (value == null) return null;
  if (typeof value !== "string") bad();
  return value.trim() || null;
}
function required(value: unknown) {
  return optional(value) ?? bad();
}
function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((s) => typeof s === "string" && s.trim());
}
function resolveFile(cwd: string, input: string, dir = false) {
  if (typeof input !== "string" || !input.trim()) bad();
  if (input.includes("\0") || input.split(/[\\/]/).includes("..")) forbidden();
  const target = path.resolve(cwd, input);
  if (!isWithinDirectory(cwd, target)) forbidden();
  let real: string;
  try {
    real = fs.realpathSync(target);
  } catch {
    return missing();
  }
  if (!isWithinDirectory(cwd, real)) forbidden();
  const stat = fs.statSync(real);
  if (dir ? !stat.isDirectory() : !stat.isFile() || !isImagePath(input) || !isImagePath(real))
    bad("需要有效的图片文件或目录");
  return real;
}

type Filters = {
  cwd: string;
  batchId?: string;
  groupKey?: string;
  verdict?: string;
  pinned?: boolean | string;
  q?: string;
  limit?: number | string;
};
const verdicts = ["pending", "pass", "revise", "reject"];
export class ArtifactsService extends EventEmitter {
  private db: DatabaseSync;
  private closed = false;
  constructor(private options: { agentDir: string; pathGuard?: Pick<PathGuard, "assertAllowedWorkspace"> }) {
    super();
    fs.mkdirSync(options.agentDir, { recursive: true, mode: 0o700 });
    const file = path.join(options.agentDir, "webui-workbench.sqlite");
    fs.closeSync(fs.openSync(file, "a", 0o600));
    fs.chmodSync(file, 0o600);
    this.db = new DatabaseSync(file);
    this.db.exec("PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;");
    this.transaction(() => {
      if (Number(this.db.prepare("PRAGMA user_version").get()?.user_version) >= 2) return;
      this.db.exec(`
 CREATE TABLE IF NOT EXISTS artifacts(
 id TEXT PRIMARY KEY,batch_id TEXT NOT NULL,batch_title TEXT,group_key TEXT NOT NULL,version INTEGER NOT NULL,
 parent_artifact_id TEXT,media_kind TEXT DEFAULT 'image',cwd TEXT NOT NULL,session_id TEXT,job_id TEXT,job_item_id TEXT,
 path TEXT NOT NULL,title TEXT,mime_type TEXT,size_bytes INTEGER,width INTEGER,height INTEGER,sha256 TEXT,pinned INTEGER DEFAULT 0,
 params_json TEXT,latest_verdict TEXT DEFAULT 'pending',latest_human_verdict TEXT,latest_vlm_verdict TEXT,latest_vlm_score REAL,
 latest_vlm_note TEXT,latest_note TEXT,review_count INTEGER DEFAULT 0,created_at TEXT,updated_at TEXT,revision INTEGER DEFAULT 1);
 CREATE UNIQUE INDEX IF NOT EXISTS artifact_versions ON artifacts(cwd,batch_id,group_key,version);
 CREATE INDEX IF NOT EXISTS artifact_paths ON artifacts(cwd,path,batch_id);
 CREATE INDEX IF NOT EXISTS artifact_updated ON artifacts(cwd,updated_at DESC);
 CREATE TABLE IF NOT EXISTS artifact_reviews(
 id TEXT PRIMARY KEY,artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE CASCADE,
 reviewer_kind TEXT,reviewer_name TEXT,verdict TEXT,score REAL,note TEXT,tags_json TEXT,created_at TEXT);
 CREATE INDEX IF NOT EXISTS artifact_history ON artifact_reviews(artifact_id,created_at DESC);
 PRAGMA user_version=2;`);
    });
  }
  private transaction<T>(fn: () => T) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const value = fn();
      this.db.exec("COMMIT");
      return value;
    } catch (e) {
      this.db.exec("ROLLBACK");
      throw e;
    }
  }
  async workspace(cwd: string) {
    if (typeof cwd !== "string" || !cwd.trim()) bad("缺少工作区");
    if (this.options.pathGuard) return this.options.pathGuard.assertAllowedWorkspace(cwd);
    try {
      const real = fs.realpathSync(cwd);
      if (fs.statSync(real).isDirectory()) return real;
    } catch {
      return missing();
    }
    return bad();
  }
  private lookup(id: string) {
    const row = this.db.prepare("SELECT * FROM artifacts WHERE id=?").get(required(id));
    return row ? decode<ArtifactItem>(row) : null;
  }
  async checkedItem(id: string, cwd?: string) {
    const item = this.lookup(id) ?? missing();
    if ((cwd && cwd !== item.cwd) || (await this.workspace(item.cwd)) !== item.cwd) forbidden();
    return item;
  }
  async resolveVerifiedArtifactFile(id: string) {
    const item = await this.checkedItem(id);
    const file = resolveFile(item.cwd, item.path);
    if (file !== path.resolve(item.cwd, item.path)) forbidden();
    try {
      // 校验与响应共用同一份快照，避免校验后重新打开被覆盖的路径。
      const buffer = readImageBytes(file);
      if (createHash("sha256").update(buffer).digest("hex") !== item.sha256) return null;
      return { item, buffer };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ENOTDIR") missing();
      if (code === "ELOOP" || code === "EACCES") forbidden();
      throw error;
    }
  }
  private detail(id: string): ArtifactDetail {
    const item = this.lookup(id) ?? missing();
    const reviews = this.db
      .prepare("SELECT * FROM artifact_reviews WHERE artifact_id=? ORDER BY created_at DESC,rowid DESC")
      .all(id)
      .map(decode<ArtifactReviewRecord>);
    const versions = this.db
      .prepare("SELECT * FROM artifacts WHERE cwd=? AND batch_id=? AND group_key=? ORDER BY version DESC")
      .all(item.cwd, item.batchId, item.groupKey)
      .map(decode<ArtifactItem>);
    return { ...item, reviews, versions };
  }
  async getArtifact(id: string): Promise<ArtifactDetail | null> {
    if (!this.lookup(id)) return null;
    await this.checkedItem(id);
    return this.detail(id);
  }
  private register(req: ArtifactRegisterRequest, scan = false, registered?: Map<string, ArtifactItem>) {
    const { cwd } = req;
    const file = resolveFile(cwd, req.path),
      relative = path.relative(cwd, file);
    const batchId = optional(req.batchId) ?? "default",
      parent = optional(req.parentArtifactId);
    const meta = sniffImageMetadata(file);
    const input = req.params;
    if (input != null) {
      if (typeof input !== "object" || Array.isArray(input)) bad();
      for (const v of [input.prompt, input.negativePrompt, input.model, input.sampler, input.scheduler])
        if (v !== undefined && typeof v !== "string") bad();
      for (const v of [input.cfg, input.steps]) if (v !== undefined && !Number.isFinite(v)) bad();
      if (input.seed !== undefined && typeof input.seed !== "string" && !Number.isFinite(input.seed)) bad();
      if (input.lora !== undefined && !strings(input.lora)) bad();
      if (
        input.extra !== undefined &&
        (!input.extra || typeof input.extra !== "object" || Array.isArray(input.extra))
      )
        bad();
    }
    let paramsJson = input || meta.params ? JSON.stringify(input ? { ...meta.params, ...input } : meta.params) : null;
    if (input && paramsJson && Buffer.byteLength(paramsJson) > MAX_EXPLICIT_PARAMS_JSON_BYTES) {
      paramsJson = JSON.stringify(input);
      if (Buffer.byteLength(paramsJson) > MAX_EXPLICIT_PARAMS_JSON_BYTES) bad("产物参数超过 64 KiB 限制");
    }
    const result = this.transaction(() => {
      // 终态补登按整批历史去重，保留显式任务条目的分组和关联。
      if (registered) {
        const existing = registered.get(relative);
        if (existing?.sha256 === meta.sha256) return { item: existing, change: "skip" };
        const match = this.db
          .prepare("SELECT * FROM artifacts WHERE cwd=? AND path=? AND batch_id=? AND sha256=? LIMIT 1")
          .get(cwd, relative, batchId, meta.sha256);
        if (match) return { item: decode<ArtifactItem>(match), change: "skip" };
      }
      const previous = scan
        ? this.db
            .prepare(
              "SELECT * FROM artifacts WHERE cwd=? AND path=? AND batch_id=? ORDER BY rowid DESC LIMIT 1",
            )
            .get(cwd, relative, batchId)
        : undefined;
      const groupKey = optional(req.groupKey) ?? String(previous?.group_key ?? relative);
      const last = this.db
        .prepare(
          "SELECT * FROM artifacts WHERE cwd=? AND batch_id=? AND group_key=? ORDER BY version DESC LIMIT 1",
        )
        .get(cwd, batchId, groupKey);
      // 重放旧任务时，该组可能已经登记了另一条路径。按路径比较最近一次内容。
      const candidate =
        previous ??
        (last?.path === relative
          ? last
          : this.db
              .prepare(
                "SELECT * FROM artifacts WHERE cwd=? AND path=? AND batch_id=? AND group_key=? ORDER BY version DESC LIMIT 1",
              )
              .get(cwd, relative, batchId, groupKey));
      if (!parent && candidate?.path === relative && candidate.sha256 === meta.sha256)
        return { item: decode<ArtifactItem>(candidate), change: "skip" };
      if (parent) {
        const base = this.lookup(parent) ?? missing();
        if (base.cwd !== cwd || base.batchId !== batchId || base.groupKey !== groupKey)
          bad("父版本不属于当前分组");
      }
      const id = randomUUID(),
        now = new Date().toISOString();
      this.db
        .prepare(
          `INSERT INTO artifacts(id,batch_id,batch_title,group_key,version,parent_artifact_id,cwd,session_id,job_id,job_item_id,path,title,mime_type,size_bytes,width,height,sha256,params_json,created_at,updated_at)
 VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
        )
        .run(
          id,
          batchId,
          optional(req.batchTitle),
          groupKey,
          Number(last?.version ?? 0) + 1,
          parent ?? last?.id ?? null,
          cwd,
          optional(req.sessionId),
          optional(req.jobId),
          optional(req.jobItemId),
          relative,
          optional(req.title) ?? path.basename(relative),
          meta.mimeType,
          meta.sizeBytes,
          meta.width,
          meta.height,
          meta.sha256,
          paramsJson,
          now,
          now,
        );
      return { item: this.lookup(id)!, change: previous ? "updated" : "new" };
    });
    if (!scan && result.change !== "skip") this.emit("updated", result.item);
    return result;
  }
  async registerArtifact(req: ArtifactRegisterRequest) {
    const cwd = await this.workspace(req.cwd);
    return this.detail(this.register({ ...req, cwd }).item.id);
  }
  async discoverDirectories(cwdInput: string): Promise<ArtifactDiscoverResponse> {
    const cwd = await this.workspace(cwdInput);
    // 只查询本次扫描命中的路径，借助 artifact_paths 索引避免加载整个工作区历史。
    const history = this.db.prepare(
      "SELECT size_bytes,sha256 FROM artifacts WHERE cwd=? AND path=? ORDER BY rowid DESC",
    );
    const groups = new Map<string, ArtifactDiscoveredDir>();
    let visited = 0, images = 0, totalUnregistered = 0, totalUpdated = 0;
    let truncated = false, exhausted = false;
    const inspect = (file: string, name: string) => {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.size > 16 * 1024 * 1024 || fs.realpathSync(file) !== file) return;
      const relative = path.relative(cwd, file);
      const rows = history.all(cwd, relative);
      let updated = rows.length > 0;
      if (rows.some(row => row.size_bytes === stat.size)) {
        const hash = createHash("sha256").update(readImageBytes(file)).digest("hex");
        updated = !rows.some(row => row.sha256 === hash);
      }
      const dir = path.dirname(relative).split(path.sep).join("/");
      let group = groups.get(dir);
      if (!group) {
        group = {
          dir, totalImages: 0, unregisteredCount: 0, updatedCount: 0,
          latestMtimeMs: stat.mtimeMs, sampleFiles: [],
        };
        groups.set(dir, group);
      }
      group.totalImages++;
      group.latestMtimeMs = Math.max(group.latestMtimeMs, stat.mtimeMs);
      if (!rows.length) {
        totalUnregistered++;
        group.unregisteredCount++;
      } else if (updated) {
        totalUpdated++;
        group.updatedCount++;
      } else return;
      if (group.sampleFiles.length < 4) group.sampleFiles.push(name);
    };
    const walk = async (folder: string, depth: number): Promise<void> => {
      if (fs.realpathSync(folder) !== folder) return;
      for await (const entry of await fs.promises.opendir(folder)) {
        if (++visited > 1500) {
          exhausted = true;
          return;
        }
        if (entry.isSymbolicLink()) continue;
        const file = path.join(folder, entry.name);
        try {
          if (entry.isDirectory()) {
            if (entry.name.startsWith(".") || ["node_modules", "dist", "coverage"].includes(entry.name)) continue;
            if (depth === 4) truncated = true;
            else await walk(file, depth + 1);
            if (exhausted) return;
          } else if (entry.isFile() && isImagePath(file)) {
            if (++images > 200) {
              exhausted = true;
              return;
            }
            inspect(file, entry.name);
          }
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (!(error instanceof ServerApiError) && !["ENOENT", "ENOTDIR", "EACCES", "ELOOP", "EPERM"].includes(code ?? ""))
            throw error;
          truncated = true;
        }
      }
    };
    try {
      await walk(cwd, 0);
    } catch {
      bad("无法扫描工作区图片");
    }
    const dirs = [...groups.values()]
      .filter(group => group.unregisteredCount || group.updatedCount)
      .sort((a, b) => b.latestMtimeMs - a.latestMtimeMs);
    return {
      cwd, dirs: dirs.slice(0, 30), totalUnregistered, totalUpdated,
      truncated: exhausted || truncated || dirs.length > 30,
      discoveredAt: new Date().toISOString(),
    };
  }
  async importDirectory(
    req: ArtifactImportDirRequest,
    job?: { id: string; registered: Map<string, ArtifactItem> },
  ): Promise<ArtifactImportDirResponse> {
    const cwd = await this.workspace(req.cwd),
      root = resolveFile(cwd, req.dir, true);
    const dir = path.relative(cwd, root) || ".",
      batchId = optional(req.batchId) ?? dir;
    const out: ArtifactImportDirResponse = {
      batchId,
      dir,
      scannedCount: 0,
      importedCount: 0,
      updatedCount: 0,
      skippedCount: 0,
      items: [],
      truncated: false,
    };
    let limitReached = false;
    const walk = (folder: string, depth: number) => {
      for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
        if (entry.isSymbolicLink() || [".git", "node_modules"].includes(entry.name)) continue;
        const file = path.join(folder, entry.name);
        if (entry.isDirectory()) {
          if (depth < 3) {
            walk(file, depth + 1);
            if (limitReached) return;
          } else out.truncated = true;
        } else if (entry.isFile() && isImagePath(file)) {
          if (out.scannedCount >= 100) {
            limitReached = true;
            out.truncated = true;
            return;
          }
          out.scannedCount++;
          try {
            const { item, change } = this.register(
              { cwd, path: file, batchId, batchTitle: req.batchTitle, sessionId: req.sessionId, jobId: job?.id },
              true,
              job?.registered,
            );
            if (change === "skip") out.skippedCount++;
            else {
              out.items.push(item);
              if (change === "new") out.importedCount++;
              else out.updatedCount++;
            }
          } catch (e) {
            if (
              !(e instanceof ServerApiError) &&
              !["ENOENT", "EACCES", "ELOOP", "EPERM"].includes((e as NodeJS.ErrnoException).code ?? "")
            )
              throw e;
            out.skippedCount++;
          }
        }
      }
    };
    walk(root, 0);
    const { importedCount, updatedCount, skippedCount } = out;
    if (!job || importedCount || updatedCount)
      this.emit("batchImported", { cwd, batchId, importedCount, updatedCount, skippedCount });
    return out;
  }
  async listArtifacts(filters: Filters): Promise<ArtifactListResponse> {
    const cwd = await this.workspace(filters.cwd);
    const where = ["cwd=?"],
      args: (string | number)[] = [cwd];
    for (const [key, value] of [
      ["batch_id", filters.batchId],
      ["group_key", filters.groupKey],
      ["latest_verdict", filters.verdict],
    ] as const) {
      if (value) {
        where.push(key + "=?");
        args.push(required(value));
      }
    }
    if (filters.pinned != null) {
      if (!["true", "false", "1", "0"].includes(String(filters.pinned))) bad();
      where.push("pinned=?");
      args.push(Number(["true", "1"].includes(String(filters.pinned))));
    }
    if (filters.q) {
      where.push("instr(lower(title||' '||path||' '||group_key||' '||coalesce(latest_note,'')),lower(?))>0");
      args.push(required(filters.q));
    }
    const clause = " FROM artifacts WHERE " + where.join(" AND ");
    const total = Number(this.db.prepare("SELECT count(*) n" + clause).get(...args)?.n);
    const items = this.db
      .prepare("SELECT *" + clause + " ORDER BY updated_at DESC,rowid DESC LIMIT ?")
      .all(...args, Math.max(1, Math.min(500, Math.trunc(Number(filters.limit ?? (filters.batchId ? 500 : 100))) || 100)))
      .map(decode<ArtifactItem>);
    const batches = this.db
      .prepare(
        `WITH ranked AS (
 SELECT *,row_number() OVER(PARTITION BY batch_id,group_key ORDER BY version DESC) AS rank
 FROM artifacts WHERE cwd=?)
 SELECT batch_id,cwd,coalesce((SELECT batch_title FROM artifacts a WHERE a.cwd=r.cwd AND a.batch_id=r.batch_id AND batch_title IS NOT NULL ORDER BY rowid DESC LIMIT 1),batch_id) title,
 count(*) total_count,sum(rank=1) group_count,sum(rank=1 AND latest_verdict='pass') passed_count,
 sum(rank=1 AND latest_verdict='revise') revise_count,sum(rank=1 AND latest_verdict='reject') reject_count,
 sum(rank=1 AND latest_verdict='pending') pending_count,sum(rank=1 AND pinned) pinned_count,
 (SELECT job_id FROM artifacts a WHERE a.cwd=r.cwd AND a.batch_id=r.batch_id AND job_id IS NOT NULL ORDER BY rowid DESC LIMIT 1) latest_job_id,
 min(created_at) created_at,max(updated_at) updated_at FROM ranked r GROUP BY cwd,batch_id ORDER BY updated_at DESC`,
      )
      .all(cwd)
      .map(decode<ArtifactBatchSummary>);
    return { items, batches, total };
  }
  private updated(id: string) {
    const detail = this.detail(id);
    this.emit("updated", this.lookup(id));
    return detail;
  }
  async reviewArtifact(id: string, req: ArtifactReviewRequest) {
    await this.checkedItem(id);
    const { reviewerKind: kind = "human", verdict, score = null, tags = [] } = req;
    if (
      !verdicts.includes(verdict) ||
      !["human", "vlm"].includes(kind) ||
      !strings(tags) ||
      (score !== null && (!Number.isFinite(score) || score < 0 || score > 100))
    )
      bad();
    const note = optional(req.note) ?? "",
      now = new Date().toISOString();
    this.transaction(() => {
      this.db
        .prepare(
          "INSERT INTO artifact_reviews(id,artifact_id,reviewer_kind,reviewer_name,verdict,score,note,tags_json,created_at) VALUES(?,?,?,?,?,?,?,?,?)",
        )
        .run(
          randomUUID(),
          id,
          kind,
          optional(req.reviewerName) ?? kind,
          verdict,
          score,
          note,
          JSON.stringify(tags),
          now,
        );
      const summary =
        kind === "human"
          ? "latest_human_verdict=?, latest_verdict=?"
          : "latest_vlm_verdict=?, latest_vlm_score=?, latest_vlm_note=?, latest_verdict=coalesce(latest_human_verdict,?)";
      const values = kind === "human" ? [verdict, verdict] : [verdict, score, note || null, verdict];
      this.db
        .prepare(
          `UPDATE artifacts SET ${summary}, latest_note=coalesce(?,latest_note),
        review_count=review_count+1, revision=revision+1, updated_at=? WHERE id=?`,
        )
        .run(...values, note || null, now, id);
    });
    return this.updated(id);
  }
  async pinArtifact(id: string, pinned: boolean) {
    if (typeof pinned !== "boolean") bad();
    await this.checkedItem(id);
    this.db
      .prepare("UPDATE artifacts SET pinned=?,updated_at=?,revision=revision+1 WHERE id=?")
      .run(+pinned, new Date().toISOString(), id);
    return this.updated(id);
  }
  async deleteArtifact(id: string) {
    if (!this.lookup(id)) return false;
    const { cwd, batchId } = await this.checkedItem(id);
    if (!this.db.prepare("DELETE FROM artifacts WHERE id=?").run(id).changes) return false;
    this.emit("deleted", { id, cwd, batchId });
    return true;
  }
  async handleInternalAction(payload: Record<string, unknown>, opts: { agentDir?: string } = {}) {
    const cwd = await this.workspace(required(payload.cwd)),
      action = payload.action;
    const p = (payload.params ?? payload) as Record<string, unknown>;
    if (action === "list") return this.listArtifacts({ ...p, cwd });
    if (action === "discover") return this.discoverDirectories(cwd);
    if (action !== "review" && action !== "register" && action !== "importDir") bad();
    const agentDir = opts.agentDir ?? this.options.agentDir;
    if (
      evaluateToolCallPermission({
        agentDir,
        cwd,
        mode: readPermissionConfig(agentDir).mode,
        toolName: action === "importDir" ? "artifact_import_dir" : "artifact_" + action,
        args: p,
        interactive: false,
      }).decision !== "allow"
    )
      forbidden();
    if (action === "importDir")
      return this.importDirectory({
        cwd,
        dir: required(p.dir),
        batchId: optional(p.batchId) ?? undefined,
        batchTitle: optional(p.batchTitle) ?? undefined,
        sessionId: optional(payload.sessionId),
      });
    if (action === "register")
      return this.registerArtifact({
        ...p,
        cwd,
        path: required(p.path),
        sessionId: optional(payload.sessionId),
      });
    if (p.reviewerKind !== undefined && p.reviewerKind !== "vlm")
      throw new ServerApiError("FORBIDDEN_PATH", "Agent 仅可提交自动质检评审");
    const id = required(p.artifactId ?? p.id);
    await this.checkedItem(id, cwd);
    return this.reviewArtifact(id, { ...p, reviewerKind: "vlm" } as ArtifactReviewRequest);
  }
  async registerFromTerminalJob(job: BackgroundJobDetail) {
    const items: ArtifactItem[] = [];
    if (!["succeeded", "partial", "failed"].includes(job.status)) return items;
    for (const item of job.items) {
      if (item.status !== "done" || !item.artifactPath || !isImagePath(item.artifactPath)) continue;
      try {
        const cwd = await this.workspace(job.cwd);
        items.push(
          this.register({
            cwd,
            path: item.artifactPath,
            batchId: job.rootJobId || job.id,
            batchTitle: job.title,
            title: job.title,
            groupKey: item.itemId,
            sessionId: job.sessionId,
            jobId: job.id,
            jobItemId: item.itemId,
          }).item,
        );
      } catch {
        console.warn("任务产物登记失败");
      }
    }
    if (job.outputDir) {
      try {
        const result = await this.importDirectory({
          cwd: job.cwd,
          dir: job.outputDir,
          batchId: job.rootJobId || job.id,
          batchTitle: job.title,
          sessionId: job.sessionId,
        }, { id: job.id, registered: new Map(items.map(item => [item.path, item])) });
        items.push(...result.items);
      } catch {
        console.warn("任务产出目录补登失败");
      }
    }
    return items;
  }
  close() {
    if (!this.closed) {
      this.db.close();
      this.closed = true;
    }
  }
}
