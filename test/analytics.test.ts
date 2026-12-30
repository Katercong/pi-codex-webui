import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { AnalyticsService } from "../src/server/analytics-service.js";
import { ServerApiError } from "../src/server/path-guard.js";
import { createWebUiServer } from "../src/server/server.js";

function fixture(t: TestContext) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "analytics-test-")));
  const agentDir = path.join(root, "agent"), allowed = path.join(root, "allowed"), outside = path.join(root, "outside");
  fs.mkdirSync(agentDir); fs.mkdirSync(allowed); fs.mkdirSync(outside);
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, agentDir, allowed, outside };
}

function atDaysAgo(days: number) { return new Date(Date.now() - days * 86_400_000).toISOString(); }

function createDatabase(file: string) {
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE job_runs(id TEXT PRIMARY KEY,cwd TEXT,status TEXT,created_at TEXT,updated_at TEXT,duration_ms INTEGER,error TEXT);
    CREATE TABLE job_items(job_id TEXT,item_id TEXT,status TEXT,duration_ms INTEGER,error TEXT);
    CREATE TABLE artifacts(id TEXT PRIMARY KEY,cwd TEXT,batch_id TEXT,batch_title TEXT,group_key TEXT,version INTEGER,
      latest_verdict TEXT,latest_human_verdict TEXT,latest_vlm_verdict TEXT,latest_vlm_score REAL,pinned INTEGER,created_at TEXT,updated_at TEXT);
    CREATE TABLE artifact_reviews(id TEXT,artifact_id TEXT,created_at TEXT);
  `);
  return db;
}

test("missing database and tables return zero values without creating or changing the database", async t => {
  const { agentDir } = fixture(t);
  const missing = new AnalyticsService({ agentDir });
  const zero = await missing.getAnalytics();
  assert.equal(fs.existsSync(path.join(agentDir, "webui-workbench.sqlite")), false);
  assert.equal(zero.jobs.total, 0);
  assert.equal(zero.jobs.successRate, null);
  assert.equal(zero.jobDuration.avgMs, null);
  assert.equal(zero.artifacts.reworkRate, null);
  assert.equal(zero.vlmAgreement.exactAgreementRate, null);
  missing.close(); missing.close();

  const file = path.join(agentDir, "webui-workbench.sqlite");
  const db = new DatabaseSync(file);
  db.exec("PRAGMA user_version=77; CREATE TABLE job_runs(id TEXT,cwd TEXT,status TEXT,created_at TEXT,updated_at TEXT,duration_ms INTEGER,error TEXT);");
  db.prepare("INSERT INTO job_runs VALUES(?,?,?,?,?,?,?)").run("one", "/workspace", "failed", atDaysAgo(1), atDaysAgo(1), 0, "oops");
  db.close();
  const service = new AnalyticsService({ agentDir });
  const partial = await service.getAnalytics({ days: "30" });
  assert.equal(partial.jobs.total, 1);
  assert.equal(partial.jobs.failed, 1);
  assert.deepEqual(partial.artifacts, { totalVersions: 0, groupCount: 0, reworkedGroupCount: 0, reworkRate: null,
    avgVersionsPerGroup: null, passedCount: 0, reviseCount: 0, rejectCount: 0, pendingCount: 0, pinnedCount: 0 });
  service.close();
  const verify = new DatabaseSync(file, { readOnly: true });
  assert.equal(verify.prepare("PRAGMA user_version").get()?.user_version, 77);
  assert.equal(verify.prepare("SELECT count(*) n FROM sqlite_master WHERE type='table'").get()?.n, 1);
  verify.close();
});

test("workspace scope, days validation, duration percentiles and status accounting", async t => {
  const { agentDir, allowed, outside } = fixture(t);
  const db = createDatabase(path.join(agentDir, "webui-workbench.sqlite"));
  const now = atDaysAgo(1);
  const jobs = [
    ["j1", allowed, "succeeded", 10, null], ["j2", allowed, "succeeded", 20, null],
    ["j3", allowed, "partial", 30, null], ["j4", allowed, "failed", 40, "failure"],
    ["j5", allowed, "cancelled", null, null], ["j6", allowed, "running", 999, null],
    ["outside", outside, "failed", 500, "outside failure"],
  ] as const;
  for (const [id, cwd, status, duration, error] of jobs)
    db.prepare("INSERT INTO job_runs VALUES(?,?,?,?,?,?,?)").run(id, cwd, status, now, now, duration, error);
  const items = [
    ["j1", "a", "done", 5, null], ["j1", "b", "done", 15, null],
    ["j3", "c", "failed", 25, "token=verysecret /home/alice/private/file"],
    ["j4", "d", "failed", 35, "Bearer abcdefghijklmnop"],
    ["j1", "e", "skipped", null, "common reason"], ["j1", "f", "skipped", null, "common reason"],
    ["j1", "g", "skipped", null, "common reason"], ["j1", "h", "skipped", null, "skipped A"],
    ["j1", "i", "skipped", null, "skipped B"], ["j1", "j", "skipped", null, "skipped C"],
  ] as const;
  for (const item of items) db.prepare("INSERT INTO job_items VALUES(?,?,?,?,?)").run(...item);
  db.close();

  const guard = { assertAllowedWorkspace: async (cwd: string) => {
    if (path.resolve(cwd) !== allowed) throw new ServerApiError("FORBIDDEN_PATH", "blocked", 403);
    return allowed;
  } };
  const service = new AnalyticsService({ agentDir, pathGuard: guard, listAllowedWorkspaces: () => [allowed] });
  const result = await service.getAnalytics();
  assert.equal(result.cwd, null);
  assert.equal(result.jobs.total, 6);
  assert.equal(result.jobs.queued, 0);
  assert.equal(result.jobs.running, 1);
  assert.equal(result.jobs.succeeded, 2);
  assert.equal(result.jobs.partial, 1);
  assert.equal(result.jobs.failed, 1);
  assert.equal(result.jobs.cancelled, 1);
  assert.equal(result.jobs.successRate, 50);
  assert.equal(result.jobs.totalItems, 10);
  assert.equal(result.jobs.doneItems, 2);
  assert.equal(result.jobs.failedItems, 2);
  assert.deepEqual(result.jobDuration, { count: 4, avgMs: 25, p50Ms: 25, p95Ms: 38.5, maxMs: 40 });
  assert.deepEqual(result.itemDuration, { count: 4, avgMs: 20, p50Ms: 20, p95Ms: 33.5, maxMs: 35 });
  await assert.rejects(service.getAnalytics({ days: "365" }), { statusCode: 400 });
  await assert.rejects(service.getAnalytics({ cwd: outside }), { statusCode: 403 });
  const scoped = await service.getAnalytics({ cwd: allowed, days: "all" });
  assert.equal(scoped.cwd, allowed);
  assert.equal(scoped.jobs.total, 6);
  service.close();
});

test("top failures redact credentials and paths and retain six highest counts", async t => {
  const { agentDir, allowed } = fixture(t);
  const db = createDatabase(path.join(agentDir, "webui-workbench.sqlite"));
  const now = atDaysAgo(0);
  db.prepare("INSERT INTO job_runs VALUES(?,?,?,?,?,?,?)").run("j", allowed, "failed", now, now, 1,
    "token=hush /Users/alice/project/output\nsecond line should be dropped");
  const rows = [
    ["common", "common", 3], ["bearer", "Bearer TOPSECRET123456789", 2],
    ["path", "C:\\Users\\alice\\secret\\result", 2], ["sk", "sk-abcdefghijklmno", 2],
    ["long", "界🙂".repeat(80), 3],
    ["secret", "token=hush /Users/alice/project/output", 3],
    ["a", "failure a", 1], ["b", "failure b", 1], ["c", "failure c", 1], ["d", "failure d", 1],
  ] as const;
  let count = 0;
  for (const [prefix, reason, repeat] of rows) for (let i = 0; i < repeat; i++)
    db.prepare("INSERT INTO job_items VALUES(?,?,?,?,?)").run("j", prefix + count++, "failed", null, reason);
  db.close();
  const service = new AnalyticsService({ agentDir, listAllowedWorkspaces: () => [allowed] });
  const failures = (await service.getAnalytics()).topFailures;
  assert.equal(failures.length, 6);
  assert.equal(failures[0].reason, "common");
  assert.equal(failures[0].count, 3);
  assert.ok(failures.some(item => item.reason === "token=[REDACTED] <path>"));
  assert.ok(failures.some(item => item.reason === "Bearer [REDACTED]"));
  assert.ok(failures.some(item => item.reason === "<path>"));
  assert.ok(failures.some(item => item.reason === "[REDACTED]"));
  assert.ok(failures.every(item => Array.from(item.reason).length <= 120));
  assert.ok(failures.some(item => item.reason.endsWith("…") && Array.from(item.reason).length === 120));
  service.close();
});

test("artifact groups, confusion matrix, batches and daily trend use the documented aggregation rules", async t => {
  const { agentDir, allowed, outside } = fixture(t);
  const db = createDatabase(path.join(agentDir, "webui-workbench.sqlite"));
  const now = atDaysAgo(0), yesterday = atDaysAgo(1), old = atDaysAgo(100);
  const statuses: Array<"pass" | "revise" | "reject"> = ["pass", "revise", "reject"];
  let index = 0;
  for (const human of statuses) for (const vlm of statuses) {
    db.prepare("INSERT INTO artifacts VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)").run(`a${index}`, allowed, "batch-a", "Batch A",
      `matrix-${index}`, 1, human, human, vlm, 60 + index * 10, index === 0 ? 1 : 0, yesterday, now);
    index++;
  }
  db.prepare("INSERT INTO artifacts VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)").run("redo-v1", allowed, "batch-a", "Batch A", "redo", 1,
    "pending", null, null, null, 0, yesterday, yesterday);
  db.prepare("INSERT INTO artifacts VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)").run("redo-v3", allowed, "batch-a", "Batch A", "redo", 3,
    "pass", null, null, null, 1, now, now);
  db.prepare("INSERT INTO artifacts VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)").run("old", allowed, "old-batch", "Old", "old", 1,
    "pass", "pass", "pass", 100, 0, old, old);
  db.prepare("INSERT INTO artifacts VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)").run("outside-art", outside, "hidden", "Hidden", "hidden", 1,
    "pass", "pass", "pass", 100, 1, now, now);
  db.prepare("INSERT INTO artifact_reviews VALUES(?,?,?)").run("r1", "a0", now);
  db.prepare("INSERT INTO artifact_reviews VALUES(?,?,?)").run("r2", "old", now);
  db.prepare("INSERT INTO artifact_reviews VALUES(?,?,?)").run("r3", "old", old);
  db.close();
  const service = new AnalyticsService({ agentDir, listAllowedWorkspaces: () => [allowed] });
  const result = await service.getAnalytics({ days: 30 });
  assert.deepEqual(result.artifacts, { totalVersions: 12, groupCount: 11, reworkedGroupCount: 1, reworkRate: 1 / 11 * 100,
    avgVersionsPerGroup: 12 / 11, passedCount: 5, reviseCount: 3, rejectCount: 3, pendingCount: 0, pinnedCount: 2 });
  assert.equal(result.vlmAgreement.pairedCount, 10);
  assert.equal(result.vlmAgreement.exactMatchCount, 4);
  assert.equal(result.vlmAgreement.exactAgreementRate, 40);
  assert.equal(result.vlmAgreement.passMatchCount, 6);
  assert.equal(result.vlmAgreement.passAgreementRate, 60);
  assert.equal(result.vlmAgreement.falsePositiveCount, 2);
  assert.equal(result.vlmAgreement.falseNegativeCount, 2);
  assert.equal(result.vlmAgreement.matrix.pass.pass, 2);
  assert.equal(result.vlmAgreement.matrix.pass.revise, 1);
  assert.equal(result.vlmAgreement.matrix.pass.reject, 1);
  assert.equal(result.vlmAgreement.matrix.revise.pass, 1);
  assert.equal(result.vlmAgreement.matrix.reject.reject, 1);
  assert.equal(result.vlmAgreement.avgVlmScore, 100);
  assert.equal(result.vlmAgreement.avgVlmScoreWhenHumanPass, 77.5);
  assert.equal(result.vlmAgreement.avgVlmScoreWhenHumanRevise, 115);
  assert.equal(result.batches.length, 2);
  assert.ok(result.batches.some(batch => batch.batchId === "old-batch"));
  const batchA = result.batches.find(batch => batch.batchId === "batch-a")!;
  assert.equal(batchA.groupCount, 10);
  assert.equal(batchA.reworkedGroupCount, 1);
  assert.equal(batchA.pairedCount, 9);
  assert.equal(result.dailyTrend.find(point => point.date === yesterday.slice(0, 10))?.artifactVersions, 10);
  assert.equal(result.dailyTrend.find(point => point.date === now.slice(0, 10))?.reviewsCount, 2);
  assert.equal(result.dailyTrend.find(point => point.date === old.slice(0, 10)), undefined);
  service.close();
});

test("batch list is capped at the twelve most recently updated batches", async t => {
  const { agentDir, allowed } = fixture(t);
  const db = createDatabase(path.join(agentDir, "webui-workbench.sqlite"));
  for (let i = 0; i < 13; i++) {
    const update = atDaysAgo(13 - i);
    db.prepare("INSERT INTO artifacts VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)").run(`a${i}`, allowed, `batch-${i}`, `Batch ${i}`,
      "group", 1, "pending", null, null, null, 0, update, update);
  }
  db.close();
  const service = new AnalyticsService({ agentDir, listAllowedWorkspaces: () => [allowed] });
  const batches = (await service.getAnalytics({ days: "all" })).batches;
  assert.equal(batches.length, 12);
  assert.equal(batches[0].batchId, "batch-12");
  assert.equal(batches.at(-1)?.batchId, "batch-1");
  service.close();
});

test("GET /api/analytics is available through the real loopback HTTP server", async t => {
  const { agentDir } = fixture(t);
  const server = await createWebUiServer({ agentDir, host: "127.0.0.1", port: 0 });
  t.after(() => server.close());
  const response = await fetch(new URL("/api/analytics?days=7", server.url));
  assert.equal(response.status, 200);
  const body = await response.json() as { days: number; jobs: { total: number }; vlmAgreement: { matrix: Record<string, Record<string, number>> } };
  assert.equal(body.days, 7);
  assert.equal(body.jobs.total, 0);
  assert.equal(body.vlmAgreement.matrix.pass.pass, 0);
});

function analyticsFixture(t: TestContext) {
  const { agentDir, allowed } = fixture(t);
  const db = createDatabase(path.join(agentDir, "webui-workbench.sqlite"));
  const service = new AnalyticsService({ agentDir });
  t.after(() => { service.close(); db.close(); });
  return { db, service, allowed };
}

test("AN-01 masks credentials and absolute paths before grouping", async t => {
  const { db, service, allowed } = analyticsFixture(t);
  const now = atDaysAgo(1);
  const errors = ["API_KEY=privateValue", "ghp_privateToken", "AIzaPrivateKey", "/srv/private/file",
    "D:\\project\\private", "Authorization: Bearer privateBearer"];
  for (const [i, reason] of errors.entries())
    db.prepare("INSERT INTO job_runs VALUES(?,?,?,?,?,?,?)").run(String(i), allowed, "failed", now, now, 1, reason);
  const { topFailures } = await service.getAnalytics();
  assert.deepEqual(topFailures.map(f => f.reason).sort(),
    ["API_KEY=[REDACTED]", "Authorization: [REDACTED]", "[REDACTED]", "<path>"].sort());
  assert.equal(topFailures.reduce((sum, f) => sum + f.count, 0), errors.length);
});

test("AN-02 counts only failed items and failed or partial jobs", async t => {
  const { db, service, allowed } = analyticsFixture(t);
  const now = atDaysAgo(1);
  for (const status of ["cancelled", "failed", "partial"])
    db.prepare("INSERT INTO job_runs VALUES(?,?,?,?,?,?,?)").run(status, allowed, status, now, now, 1, status);
  for (const status of ["skipped", "failed"])
    db.prepare("INSERT INTO job_items VALUES(?,?,?,?,?)").run("partial", status, status, 1, "item " + status);
  assert.deepEqual((await service.getAnalytics()).topFailures.map(f => f.reason).sort(), ["failed", "item failed", "partial"]);
});

test("AN-03 includes re-evaluations without counting old versions as new", async t => {
  const { db, service, allowed } = analyticsFixture(t);
  const old = atDaysAgo(100), recent = atDaysAgo(1);
  for (const id of ["both", "review", "update"]) {
    db.prepare("INSERT INTO artifacts VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)").run(id, allowed, id, id, id, 1,
      "pass", "pass", "pass", 90, 0, old, id === "review" ? old : recent);
    if (id !== "update") db.prepare("INSERT INTO artifact_reviews VALUES(?,?,?)").run(id, id, recent);
  }
  const result = await service.getAnalytics({ days: 7 });
  assert.equal(result.vlmAgreement.pairedCount, 3);
  assert.equal(result.artifacts.passedCount, 3);
  assert.deepEqual(result.batches.map(b => b.batchId).sort(), ["both", "review", "update"]);
  assert.ok(result.batches.every(batch => batch.updatedAt === recent));
  assert.deepEqual(result.dailyTrend, [{ date: recent.slice(0, 10), jobsTotal: 0, jobsFailed: 0, artifactVersions: 0, reviewsCount: 2 }]);
});

test("AN-07 excludes future timestamps only in finite windows", async t => {
  const { db, service, allowed } = analyticsFixture(t);
  const future = atDaysAgo(-2);
  db.prepare("INSERT INTO job_runs VALUES(?,?,?,?,?,?,?)").run("j", allowed, "failed", future, future, 1, "future");
  db.prepare("INSERT INTO artifacts VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)").run("a", allowed, "b", "b", "g", 1,
    "pass", "pass", "pass", 90, 0, future, future);
  db.prepare("INSERT INTO artifact_reviews VALUES(?,?,?)").run("r", "a", future);
  for (const days of [7, 30, "all"]) {
    const result = await service.getAnalytics({ days });
    const count = days === "all" ? 1 : 0;
    assert.equal(result.jobs.total, count);
    assert.equal(result.artifacts.totalVersions, count);
    assert.equal(result.dailyTrend.length, count);
    assert.equal(result.dailyTrend[0]?.reviewsCount ?? 0, count);
  }
});
