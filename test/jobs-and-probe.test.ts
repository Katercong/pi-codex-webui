import { runCommand, cleanOutput } from "../src/server/managed-command.js";
import { writePermissionConfig } from "../src/server/permission-guard.js";
import { dispatchInternalJob } from "../src/server/jobs-service.js";

import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { DatabaseSync } from "node:sqlite";
import * as fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { JobsService } from "../src/server/jobs-service.js";
import { ComputeProbeService } from "../src/server/compute-probe-service.js";
import { evaluateToolCallPermission } from "../src/server/permission-guard.js";
import { isOrchestratorPlanReadOnlyAllowed } from "../src/server/orchestrator-core.js";
import { WorkerPool } from "../src/server/worker-pool.js";
import { createWebUiServer } from "../src/server/server.js";

function fixture(t: TestContext) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "jobs-test-")));
  const cwd = path.join(dir, "work"),
    agentDir = path.join(dir, "agent");
  fs.mkdirSync(cwd);
  const options = { agentDir, getMemoryTier: () => "low" as const };
  const jobs = new JobsService(options);
  t.after(async () => {
    await jobs.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { jobs, cwd, agentDir, options };
}
const command = (js: string) =>
  '"' +
  process.execPath +
  '" -e "eval(Buffer.from(\'' +
  Buffer.from(js).toString("base64") +
  "','base64').toString())\"";
const waitCommand = command("setInterval(()=>{},1000)");
async function until(check: () => unknown) {
  for (let i = 0; i < 300; i++) {
    if (await check()) return;
    await delay(30);
  }
  assert.fail("操作超时");
}
async function finish(j: JobsService, { id }: { id: string }) {
  await until(() => j.getJob(id).finishedAt);
  return j.getJob(id);
}
test("LF 日志、流式推送、尾部截断、磁盘分页、环境隔离及通知占位", async (t) => {
  const { jobs, cwd, agentDir } = fixture(t);
  const chunks: string[] = [];
  jobs.on("jobLogChunk", (e) => chunks.push(...e.lines));
  const old = process.env;
  process.env = { ...old };
  process.env.PI_WEBUI_INTERNAL_TOKEN = "hidden";
  process.env.PI_WEBUI_INTERNAL_URL = "hidden";
  const start = jobs.startJob({
    cwd,
    command: command(`
console.log(process.env.PI_WEBUI_INTERNAL_TOKEN,process.env.PI_WEBUI_INTERNAL_URL)
console.log("token=private123")
console.log("a\\rb")
setTimeout(()=>{for(let i=0;i<210;i++)console.log(i);console.error("字".repeat(1500))},200)`),
  });
  process.env = old;
  const j = await finish(jobs, start);
  assert.equal(j.status, "succeeded");
  assert.equal(j.logTail.length, 200);
  assert.equal(j.logTotalLines, 214);
  assert.equal(chunks[0], "undefined undefined");
  const logs = jobs.getLogs(j.id, 0, 3);
  assert.equal(logs.lines[2], "ab");
  assert.doesNotMatch(logs.lines.join(""), /private123|hidden/);
  assert.ok(j.logTail.every((x) => Buffer.byteLength(x) <= 2048));
  assert.equal(fs.statSync(path.join(agentDir, "cache/jobs", j.id + ".log")).mode & 511, 384);
  assert.ok(jobs.markNotified(j.id));
  assert.equal(jobs.markNotified(j.id), null);
});
test("stdout 和事件文件、非法行、产物边界、分项断点重试与分叉额度", async (t) => {
  const { jobs, cwd, agentDir } = fixture(t);
  fs.symlinkSync(agentDir, path.join(cwd, "link"), "dir");
  const cmd = command(`
const e=process.env,send=v=>console.log("@@WEBUI_JOB_EVENT@@ "+JSON.stringify(v))
if(e.PI_WEBUI_JOB_FAILED_ONLY==="1"){
console.log(e.PI_WEBUI_JOB_ITEMS,e.PI_WEBUI_JOB_ITEMS_JSON,e.PI_WEBUI_JOB_FAILED_ONLY)
send({type:"item",itemId:"b",status:"done"})
}else{
send({type:"items",items:["a","b","c","d"].map(id=>({id}))})
send({type:"stage",stage:"test"})
send({type:"item",itemId:"a",status:"done",artifact:"ok.txt"})
send({type:"item",itemId:"c",status:"done",artifact:"link"})
send({type:"item",itemId:"d",status:"skipped",artifact:"../bad"})
console.log("@@WEBUI_JOB_EVENT@@ invalid")
require("fs").appendFileSync(e.PI_WEBUI_JOB_EVENT_FILE,'bad\\n'+JSON.stringify({type:"item",itemId:"b",status:"failed",error:"bad"}))
}`);
  const j = await finish(jobs, jobs.startJob({ cwd, command: cmd, maxAutoRetries: 2 }));
  assert.equal(j.status, "partial");
  assert.equal(j.stage, "test");
  assert.equal(j.failedItems, 1);
  assert.deepEqual(j.logTail, ["@@WEBUI_JOB_EVENT@@ invalid", "bad"]);
  assert.deepEqual(
    j.items.map((i) => i.artifactPath),
    [path.join(cwd, "ok.txt"), null, null, null],
  );
  const r = await finish(jobs, jobs.retryJob(j.id, { failedOnly: true }, "agent"));
  assert.deepEqual(r.logTail, ['b ["b"] 1']);
  assert.equal(r.status, "succeeded");
  assert.equal(r.completedItems, 3);
  assert.equal(r.items[0]?.artifactPath, j.items[0]?.artifactPath);
  await finish(jobs, jobs.startJob({ cwd, command: cmd, retryOf: r.id }, "agent"));
  assert.equal(jobs.getJob(j.id).autoRetryCount, 2);
  assert.throws(() => jobs.retryJob(j.id, {}, "agent"), { statusCode: 409 });
  assert.throws(() => jobs.startJob({ cwd, command: cmd, retryOf: r.id }, "agent"), { statusCode: 409 });
  assert.ok(jobs.retryJob(j.id, {}, "user"));
});
test("并发限制、取消子孙进程和超时", async (t) => {
  const { jobs, cwd } = fixture(t);
  const j = jobs.startJob({
    cwd,
    command: command(`
const child=require("child_process").spawn(process.execPath,["-e","setInterval(()=>{},1000)"])
console.log(child.pid)`),
  });
  const other = jobs.startJob({ cwd, command: waitCommand });
  assert.throws(() => jobs.startJob({ cwd, command: waitCommand }), { statusCode: 409 });
  await until(() => jobs.getJob(j.id).logTotalLines);
  const pid = Number(jobs.getJob(j.id).logTail[0]);
  assert.equal((await jobs.cancelJob(j.id)).status, "cancelled");
  if (process.platform !== "win32")
    await until(() => {
      try {
        process.kill(pid, 0);
        return false;
      } catch {
        return true;
      }
    });
  await jobs.cancelJob(other.id);
  assert.equal(
    (await finish(jobs, jobs.startJob({ cwd, command: waitCommand, timeoutSec: 0.2 }))).status,
    "failed",
  );
});
test("SQLite 崩溃恢复与终态裁剪", async (t) => {
  const { jobs, options, cwd, agentDir } = fixture(t);
  await jobs.close();
  const db = new DatabaseSync(path.join(agentDir, "webui-workbench.sqlite"));
  db.prepare(
    "INSERT INTO job_runs(id,root_job_id,cwd,status,created_at,updated_at) VALUES('j','j',?,'running',?,?)",
  ).run(cwd, new Date().toISOString(), new Date().toISOString());
  db.exec(`INSERT INTO job_items(job_id,item_id,ord,status) VALUES('j','a',0,'done'),('j','b',1,'running');
WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<251) INSERT INTO job_runs(id,status,updated_at) SELECT i,'failed','2020' FROM n`);
  db.close();
  const recovered = new JobsService(options);
  try {
    const j = recovered.getJob("j");
    assert.equal(j.status, "failed");
    assert.equal(j.error, "服务重启导致任务中断");
    assert.deepEqual(
      j.items.map((i) => i.status),
      ["done", "failed"],
    );
    assert.equal(recovered.listJobs({ limit: 500 }).jobs.length, 200);
  } finally {
    await recovered.close();
  }
});
test("权限与主模只读计划", () => {
  for (const mode of ["read_only", "workspace_only", "guardrail", "unrestricted"] as const) {
    for (const toolName of ["job_status", "job_logs", "job_start", "job_retry", "job_cancel"]) {
      const read = ["job_status", "job_logs"].includes(toolName);
      const check = (command?: string) =>
        evaluateToolCallPermission({
          mode,
          cwd: process.cwd(),
          toolName,
          args: { command },
          interactive: false,
        }).decision;
      assert.equal(isOrchestratorPlanReadOnlyAllowed(toolName, {}), read);
      assert.equal(check(), read || mode !== "read_only" ? "allow" : "block");
      if (["job_start", "job_retry"].includes(toolName))
        for (const cmd of ["cat .env", "echo hello > /outside.txt", "rm -rf /"])
          assert.equal(check(cmd), mode === "unrestricted" ? "allow" : "block", mode + cmd);
    }
  }
});
test("探针单飞、脱敏、停止、损坏配置保护", async (t) => {
  const { cwd, agentDir } = fixture(t);
  const service = new ComputeProbeService({ agentDir });
  try {
    service.saveConfig(cwd, {
      enabled: true,
      statusCommand: command(
        'console.log("running token=abc123",process.env.PI_WEBUI_INTERNAL_TOKEN,process.env.PI_WEBUI_INTERNAL_URL)',
      ),
      stopCommand: command('console.log("0 sessions")'),
      timeoutSec: 1,
    });
    const old = process.env;
    process.env = { ...old, PI_WEBUI_INTERNAL_TOKEN: "hidden", PI_WEBUI_INTERNAL_URL: "hidden" };
    const check = service.runCheck(cwd);
    process.env = old;
    await assert.rejects(service.runStop(cwd), { statusCode: 409 });
    const { snapshot } = await check;
    assert.equal(snapshot.config.timeoutSec, 5);
    assert.equal(snapshot.status, "active");
    assert.doesNotMatch(snapshot.outputTail!, /abc123|hidden/);
    assert.equal((await service.runStop(cwd)).snapshot.status, "idle");
    const file = path.join(agentDir, "webui-compute-probes.json");
    fs.writeFileSync(file, "{");
    assert.throws(() => service.saveConfig(cwd, {}), { statusCode: 400 });
    assert.equal(fs.readFileSync(file, "utf8"), "{");
  } finally {
    await service.close();
  }
});
test("回环 HTTP 鉴权、确认、日志分页与会话投递", async (t) => {
  const { jobs, agentDir, cwd } = fixture(t);
  await jobs.close();
  const pool = new WorkerPool({ reaperIntervalMs: 0 });
  let busy = false,
    bridge = "",
    token = "";
  const sent: string[] = [];
  pool.ensureWorker = async (_id, _cwd, _file, _title, _args, env) => {
    bridge = env!.PI_WEBUI_INTERNAL_URL!;
    token = env!.PI_WEBUI_INTERNAL_TOKEN!;
  };
  pool.getWorkerStatus = () => (busy ? "running" : "idle");
  pool.sendCommand = async (_id, command) => {
    sent.push(command);
    return { type: "response", command, success: true };
  };
  const server = await createWebUiServer({ host: "127.0.0.1", port: 0, agentDir, workerPool: pool });
  const post = (route: string, body: unknown = {}, confirm = true, base = server.url, key = "") =>
    fetch(base + "/api/" + route, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-webui-action": confirm ? "confirm" : "",
        "x-webui-internal-token": key,
      },
      body: JSON.stringify(body),
    });
  try {
    assert.equal((await post("workspaces", { path: cwd })).status, 201);
    const sessionId = (await (await post("sessions", { cwd, title: "jobs" })).json()).id;
    assert.ok(sessionId);
    for (const route of ["jobs", "compute-probe/config", "compute-probe/stop"])
      assert.equal((await post(route, { cwd }, false)).status, 400);
    assert.equal((await post("internal/jobs")).status, 401);
    const body = {
      cwd,
      sessionId,
      notifyOnComplete: true,
      command: command("for(let i=0;i<300;i++)console.log(i)"),
    };
    const response = await post("jobs", body);
    assert.equal(response.status, 201);
    const id = (await response.json()).id;
    await until(() => sent.length);
    assert.deepEqual(sent, ["prompt"]);
    const logs = await (await fetch(server.url + "/api/jobs/" + id + "/logs?offset=3&limit=2")).json();
    assert.deepEqual(logs.lines, ["3", "4"]);
    for (const base of [server.url, bridge]) {
      const r = await post(
        "internal/jobs",
        { cwd, sessionId, action: "status", params: { jobId: id } },
        false,
        base,
        token,
      );
      assert.equal(r.status, 200);
      assert.ok((await r.json()).notifiedAt);
      writePermissionConfig(agentDir, "read_only");
      for (const action of ["start", "retry", "cancel"]) {
        const denied = await post(
          "internal/jobs",
          { cwd, sessionId, action, params: { jobId: id, command: body.command } },
          false,
          base,
          token,
        );
        assert.equal(denied.status, 403);
      }
      writePermissionConfig(agentDir, "unrestricted");
    }
    busy = true;
    assert.equal((await post("jobs/" + id + "/notify")).status, 200);
    assert.equal((await post("jobs/" + id + "/retry", {})).status, 201);
    await until(() => sent.length === 3);
    const long = await (await post("jobs", { ...body, command: waitCommand })).json();
    assert.equal((await (await post("jobs/" + long.id + "/cancel")).json()).status, "cancelled");
    assert.deepEqual(sent, ["prompt", "follow_up", "follow_up"]);
    assert.equal(
      (
        await post("compute-probe/config", {
          cwd,
          enabled: true,
          statusCommand: command('console.log("running")'),
          stopCommand: command('console.log("idle")'),
        })
      ).status,
      200,
    );
    assert.equal(
      (await (await post("compute-probe/check", { cwd }, false)).json()).snapshot.status,
      "active",
    );
    assert.equal((await (await post("compute-probe/stop", { cwd })).json()).snapshot.status, "idle");
  } finally {
    await server.close();
  }
});

test("磁盘日志封顶，长行截断后仍保留新日志尾部", async (t) => {
  const { jobs, cwd, agentDir } = fixture(t);
  const j = await finish(
    jobs,
    jobs.startJob({
      cwd,
      command: command('for(let i=0;i<300;i++)console.log("a".repeat(2500));console.log("last")'),
    }),
  );
  assert.equal(j.logTail.at(-1), "last");
  assert.equal(jobs.getLogs(j.id).truncated, true);
  assert.ok(fs.statSync(path.join(agentDir, "cache/jobs", j.id + ".log")).size <= 524288);
});
test("CLI 内置工具注册、回退执行与清理", async (t) => {
  const { cwd, agentDir } = fixture(t);
  const { default: register } = await import("../src/server/webui-tools-extension.js");
  type Api = Parameters<typeof register>[0];
  const tools = new Map<string, Parameters<Api["registerTool"]>[0]>();
  let registrations = 0;
  let shutdown: (() => Promise<void>) | undefined;
  const old = process.env;
  process.env = {
    ...old,
    PI_WEBUI_AGENT_DIR: agentDir,
    PI_WEBUI_INTERNAL_URL: "",
    PI_WEBUI_INTERNAL_TOKEN: "",
  };
  try {
    register({
      registerTool(tool) {
        tools.set(tool.name, tool);
      },
      registerCommand() {},
      sendUserMessage() {},
      on(name, fn) {
        if (String(name) === "session_shutdown")
          (registrations++, (shutdown = fn as unknown as () => Promise<void>));
      },
    });
    for (const name of ["start", "status", "logs", "cancel", "retry"]) assert.ok(tools.has("job_" + name));
    async function call(action: string, args: Record<string, unknown>) {
      const response = await tools.get("job_" + action)!.execute("id", args, undefined, undefined, { cwd });
      return JSON.parse(response.content[0]!.text);
    }
    const { id } = await call("start", { command: command('console.log("local")') });
    await until(async () => (await call("status", { jobId: id })).finishedAt);
    assert.deepEqual((await call("logs", { jobId: id })).lines, ["local"]);
    assert.ok(shutdown);
    writePermissionConfig(agentDir, "read_only");
    await assert.rejects(call("retry", { jobId: id }), { statusCode: 403 });
    await shutdown();
    await call("status", {});
    assert.equal(registrations, 1, "P3-01");
  } finally {
    await shutdown?.();
    process.env = old;
  }
});

test("P1-01 内部变更逐项检查", async (t) => {
  const { jobs, cwd, agentDir } = fixture(t);
  const cmd = command("process.exit(0)");
  const parent = await finish(jobs, jobs.startJob({ cwd, command: cmd }));
  writePermissionConfig(agentDir, "read_only");
  const jobId = parent.id;
  for (const [action, params] of [
    ["cancel", { jobId }],
    ["retry", { jobId }],
    ["retry", { jobId, command: cmd }],
    ["start", { command: cmd }],
    ["start", { retryOf: jobId, command: cmd }],
  ] as const) {
    await assert.rejects(dispatchInternalJob(jobs, { cwd, action, params }), {
      code: "FORBIDDEN_PATH",
      statusCode: 403,
    });
  }
  for (const mode of ["workspace_only", "guardrail"] as const) {
    writePermissionConfig(agentDir, mode);
    for (const action of ["retry", "start"])
      await assert.rejects(
        dispatchInternalJob(jobs, { cwd, action, params: { jobId, command: cmd + " # cat .env" } }),
        { statusCode: 403 },
      );
  }
});
test("P1-02 正常退出清理进程组和继承管道", { skip: process.platform === "win32" }, async (t) => {
  const { cwd } = fixture(t);
  const proc = runCommand(
    cwd,
    command("setTimeout(()=>{},6000)") + " & " + command("process.exit(0)"),
    0,
    () => {},
  );
  const start = Date.now();
  await proc.done;
  assert.ok(Date.now() - start < 4500);
});
test("P2-03 中断分项收尾", async (t) => {
  const { jobs, cwd } = fixture(t);
  const j = await finish(
    jobs,
    jobs.startJob({
      cwd,
      command: command(`console.log('@@WEBUI_JOB_EVENT@@ {"type":"item","itemId":"a","status":"running"}')`),
    }),
  );
  assert.equal(j.runningItems, 0);
  assert.ok(j.items[0].finishedAt && j.items[0].error);
});
test("P2-04 事件文件限额", async (t) => {
  const { jobs, cwd } = fixture(t);
  const j = await finish(
    jobs,
    jobs.startJob({
      cwd,
      command: command(
        `require('fs').writeFileSync(process.env.PI_WEBUI_JOB_EVENT_FILE,('{"type":"stage","stage":"a"}'+String.fromCharCode(10)).repeat(5100))`,
      ),
    }),
  );
  assert.equal(j.logTail.filter((x) => x.includes("上限")).length, 1);
});
test("P2-05 拒绝覆写损坏条目", (t) => {
  const { agentDir, cwd } = fixture(t),
    p = new ComputeProbeService({ agentDir });
  fs.writeFileSync(
    path.join(agentDir, "webui-compute-probes.json"),
    JSON.stringify({ other: { enabled: 1 } }),
  );
  assert.throws(() => p.saveConfig(cwd, {}), /配置损坏/);
});
for (const [key, msg, status] of [
  ["P2-06", "???", "unknown"],
  ["P3-02", "中".repeat(24000) + " idle", "idle"],
]) {
  test(key + " 探针输出", async (t) => {
    const { agentDir, cwd } = fixture(t),
      p = new ComputeProbeService({ agentDir });
    p.saveConfig(cwd, { enabled: true, statusCommand: command("console.log(" + JSON.stringify(msg) + ")") });
    const s = (await p.runCheck(cwd)).snapshot;
    assert.ok(s.outputTail && msg.endsWith(s.outputTail) && Buffer.byteLength(s.outputTail) <= 32768);
    assert.equal(s.status, status);
  });
}
test("P2-08 终态写入短暂失败", async (t) => {
  const { jobs, cwd } = fixture(t);
  const j = jobs.startJob({ cwd, command: waitCommand });
  const save = jobs["save"].bind(jobs);
  let failures = 0;
  jobs["save"] = (job, insert) => {
    if (job.finishedAt && failures++ < 2) throw Error("mock");
    save(job, insert);
  };
  assert.equal((await jobs.cancelJob(j.id)).status, "cancelled");
});
test("P3-03 UTF8 完整边界", () => {
  assert.equal(cleanOutput("中�", 6), "中�");
  assert.equal(cleanOutput("中", 2), "");
});
test("P3-03 超长行丢弃后缀", async (t) => {
  const { jobs, cwd } = fixture(t);
  const j = await finish(
    jobs,
    jobs.startJob({ cwd, command: command('console.log("\\r".repeat(70000)+"suffix");console.log("next")') }),
  );
  assert.deepEqual(j.logTail, ["", "next"]);
});

for (const defect of ["P2-01", "P2-02"])
  test(defect + " 自动通知", async (t) => {
    const { jobs, agentDir, cwd } = fixture(t);
    await jobs.close();
    const pool = new WorkerPool({ reaperIntervalMs: 0 });
    const sent: string[] = [];
    pool.ensureWorker = async () => {};
    pool.getWorkerStatus = () => "idle";
    const server = await createWebUiServer({ host: "127.0.0.1", port: 0, agentDir, workerPool: pool });
    const post = (route: string, body: unknown) =>
      fetch(server.url + "/api/" + route, {
        method: "POST",
        headers: { "content-type": "application/json", "x-webui-action": "confirm" },
        body: JSON.stringify(body),
      });
    try {
      await post("workspaces", { path: cwd });
      const sessionId = (await (await post("sessions", { cwd, title: "jobs" })).json()).id;
      const body = { cwd, sessionId, notifyOnComplete: true, command: command("process.exit(0)") };
      let completed = false;
      pool.sendCommand = async (_, command) => {
        sent.push(command);
        await delay(150);
        completed = true;
        return { type: "response", command, success: false };
      };
      const { id } = await (await post("jobs", body)).json();
      await until(() => sent.length);
      if (defect === "P2-01") {
        await until(() => completed);
        assert.equal((await (await fetch(server.url + "/api/jobs/" + id)).json()).notifiedAt, null);
      } else {
        await server.close();
        assert.ok(completed);
      }
    } finally {
      await server.close();
    }
  });

test("P2-08 连续失败向取消与关闭方报告", async (t) => {
  const { cwd, options } = fixture(t);
  const jobs = new JobsService({ ...options, agentDir: path.join(cwd, "isolated") });
  const j = jobs.startJob({ cwd, command: waitCommand });
  let attempts = 0;
  jobs["save"] = () => {
    attempts++;
    throw Error("mock disk failure");
  };
  await assert.rejects(jobs.cancelJob(j.id), /mock disk failure/);
  assert.equal(attempts, 3);
  await assert.rejects(jobs.close(), /mock disk failure/);
});

test("P2-01 sendCommand 明确抛错时释放通知占位", async (t) => {
  const { jobs, agentDir, cwd } = fixture(t);
  await jobs.close();
  const pool = new WorkerPool({ reaperIntervalMs: 0 });
  pool.ensureWorker = async () => {};
  pool.getWorkerStatus = () => "idle";
  let thrown = false;
  pool.sendCommand = async () => {
    thrown = true;
    throw Object.assign(new Error("会话 Worker 不存在"), { code: "NOT_FOUND" });
  };
  const server = await createWebUiServer({ host: "127.0.0.1", port: 0, agentDir, workerPool: pool });
  const post = (route: string, body: unknown) =>
    fetch(server.url + "/api/" + route, {
      method: "POST",
      headers: { "content-type": "application/json", "x-webui-action": "confirm" },
      body: JSON.stringify(body),
    });
  try {
    await post("workspaces", { path: cwd });
    const sessionId = (await (await post("sessions", { cwd, title: "jobs-throw" })).json()).id;
    const { id } = await (
      await post("jobs", { cwd, sessionId, notifyOnComplete: true, command: command("process.exit(0)") })
    ).json();
    await until(() => thrown);
    await delay(80);
    assert.equal((await (await fetch(server.url + "/api/jobs/" + id)).json()).notifiedAt, null);
  } finally {
    await server.close();
  }
});

test("NEW-01 并发兄弟重试后 revision 单调递增不回退", async (t) => {
  const { jobs, cwd } = fixture(t);
  const root = await finish(jobs, jobs.startJob({ cwd, command: command("process.exit(1)"), maxAutoRetries: 3 }));
  const sibling = jobs.retryJob(root.id, { command: waitCommand }, "agent");
  const revBefore = jobs.getJob(sibling.id).revision;
  const retry = jobs.retryJob(root.id, { command: command("process.exit(0)") }, "agent");
  await finish(jobs, retry);
  const revAfterRetry = jobs.getJob(sibling.id).revision;
  assert.ok(revAfterRetry > revBefore);
  const cancelled = await jobs.cancelJob(sibling.id);
  assert.ok(cancelled.revision > revAfterRetry);
});

test("任务产出目录拒绝越界、符号链接逃逸与非法参数", (t) => {
  const { jobs, cwd, agentDir } = fixture(t);
  fs.symlinkSync(agentDir, path.join(cwd, "link"), "dir");
  fs.symlinkSync(path.join(agentDir, "missing"), path.join(cwd, "broken"), "dir");
  for (const outputDir of [123, "bad\0name", "a/../b", "..\\bad", agentDir, "link/new", "broken/new"]) {
    assert.throws(
      () => jobs.startJob({ cwd, outputDir: outputDir as string, command: command("") }),
      (e: any) => [400, 403].includes(e.statusCode) && !e.message.includes(agentDir),
    );
  }
  assert.equal(jobs.listJobs().jobs.length, 0);
});

test("内部任务产出目录规范化、重试继承、覆盖与清除", async (t) => {
  const { jobs, cwd, agentDir } = fixture(t);
  writePermissionConfig(agentDir, "workspace_only");
  const parent = await dispatchInternalJob(jobs, {
    action: "start", cwd, params: { command: "echo ok", outputDir: path.join(cwd, "out", "images") },
  });
  assert.ok("id" in parent);
  assert.equal(parent.notifyOnComplete, true);
  await finish(jobs, parent);
  assert.equal(jobs.listJobs().jobs[0].outputDir, "out/images");
  const quiet = await dispatchInternalJob(jobs, {
    action: "start", cwd, params: { command: "echo quiet", notifyOnComplete: false },
  });
  assert.ok("id" in quiet);
  assert.equal(quiet.notifyOnComplete, false);
  await finish(jobs, quiet);
  const inherited = await finish(jobs, jobs.retryJob(parent.id));
  assert.equal(inherited.outputDir, "out/images");
  const retry = await dispatchInternalJob(jobs, {
    action: "retry", cwd, params: { jobId: parent.id, outputDir: cwd },
  });
  assert.ok("id" in retry);
  assert.equal((await finish(jobs, retry)).outputDir, ".");
  for (const outputDir of [null, ""]) {
    assert.equal((await finish(jobs, jobs.retryJob(parent.id, { outputDir }))).outputDir, null);
  }
});

test("旧任务库幂等添加产出目录并保留原记录及共享版本号", async (t) => {
  const { jobs, cwd, options, agentDir } = fixture(t);
  const parent = await finish(jobs, jobs.startJob({ cwd, command: "echo ok" }));
  await jobs.close();
  const file = path.join(agentDir, "webui-workbench.sqlite");
  const db = new DatabaseSync(file);
  db.exec("ALTER TABLE job_runs DROP COLUMN output_dir; PRAGMA user_version=77");
  db.close();
  for (let i = 0; i < 2; i++) {
    const service = new JobsService(options);
    try {
      assert.deepEqual(service.getJob(parent.id), { ...parent, outputDir: null });
    } finally {
      await service.close();
    }
  }
  const verify = new DatabaseSync(file, { readOnly: true });
  try {
    assert.equal(verify.prepare("PRAGMA user_version").get()?.user_version, 77);
    assert.equal(verify.prepare("PRAGMA table_info(job_runs)").all().filter(c => c.name === "output_dir").length, 1);
  } finally {
    verify.close();
  }
});

test("探针输出识别、模板强制覆盖和快照事件", async t => {
  const { cwd, agentDir } = fixture(t);
  const service = new ComputeProbeService({ agentDir });
  t.after(() => service.close());
  let updates = 0;
  service.on("updated", () => updates++);
  const saved = service.saveConfig(cwd, { presetId: "local-gpu", label: "实验室 GPU", statusCommand: "false", stopCommand: "false" });
  assert.equal(saved.config.label, "实验室 GPU");
  assert.match(saved.config.statusCommand, /^nvidia-smi /);
  assert.equal(saved.config.stopCommand, "");
  assert.equal(saved.config.timeoutSec, 15);
  assert.ok(!fs.readFileSync(path.join(agentDir, "webui-compute-probes.json"), "utf8").includes("presetId"));
  assert.throws(() => service.saveConfig(cwd, { presetId: "constructor" }), { statusCode: 400 });
  for (const [output, status, count] of [
    ['{"system":{},"devices":[]}', "idle", 0],
    ['{"queue_running":[1,2],"queue_pending":[3]}', "active", 2],
    ['{"queue_running":[],"queue_pending":[]}', "idle", 0],
    ["GPU A, 9%, 2 MiB, 20 MiB", "idle", 1],
    ["GPU A, 9%, 2 MiB, 20 MiB\nGPU B, 10%, 1 MiB, 20 MiB", "active", 2],
    ["up 15 days, load average: 1.2", "idle", null],
  ] as const) {
    service.saveConfig(cwd, { statusCommand: command("console.log(" + JSON.stringify(output) + ")"), stopCommand: "echo idle" });
    const { snapshot } = await service.runCheck(cwd);
    assert.equal(snapshot.status, status);
    assert.equal(snapshot.activeCount, count);
  }
  await service.runStop(cwd);
  assert.equal(updates, 14);
});

test("算力发现、回环桥权限、首检与实时广播", async t => {
  const { cwd, agentDir, jobs } = fixture(t);
  await jobs.close();
  const sshConfigPath = path.join(agentDir, "config");
  fs.writeFileSync(sshConfigPath, "Host * x? !skip github.com GitLab.com bitbucket.org -o bad;cmd render\n IdentityFile secret\nHost render train");
  fs.writeFileSync(path.join(agentDir, "nvidia-smi"), "#!/bin/sh\necho 'GPU, 50%, 1 MiB, 20 MiB'", { mode: 0o700 });
  fs.writeFileSync(path.join(agentDir, "colabctl"), "#!/bin/sh\nexit 1", { mode: 0o700 });
  fs.writeFileSync(path.join(cwd, "gpu-status.sh"), "exit 1");
  fs.symlinkSync(agentDir, path.join(cwd, "scripts"));
  fs.writeFileSync(path.join(agentDir, "check-gpu.sh"), "");
  fs.symlinkSync(sshConfigPath, path.join(cwd, "probe-compute.sh"));
  const pool = new WorkerPool({ reaperIntervalMs: 0 });
  let bridge = "", token = "";
  pool.ensureWorker = async (_id, _cwd, _file, _title, _args, env) => {
    bridge = env!.PI_WEBUI_INTERNAL_URL!;
    token = env!.PI_WEBUI_INTERNAL_TOKEN!;
  };
  pool.sendCommand = async (_id, command) => ({ type: "response", command, success: true });
  const server = await createWebUiServer({
    host: "127.0.0.1", port: 0, workerPool: pool, agentDir,
    computeProbeOptions: { env: { PATH: agentDir }, sshConfigPath, probeGpu: async () => "GPU, 25%, 2 MiB, 20 MiB", probeComfyUI: async () => true },
  });
  const socket = new WebSocket(server.url.replace(/^http/, "ws") + "/ws");
  t.after(async () => { socket.close(); await server.close(); });
  const states: string[] = [];
  socket.onmessage = e => {
    const event = JSON.parse(String(e.data));
    if (event.type === "computeProbeUpdated") states.push(event.probe.status);
  };
  await new Promise<void>((resolve, reject) => { socket.onopen = () => resolve(); socket.onerror = reject; });
  const post = (route: string, data: object, base = server.url, key = "") =>
    fetch(base + "/api/" + route, {
      method: "POST", body: JSON.stringify(data),
      headers: { "content-type": "application/json", "x-webui-action": "confirm", "x-webui-internal-token": key },
    });
  await post("workspaces", { path: cwd });
  const sessionId = (await (await post("sessions", { cwd, title: "探针" })).json()).id;
  await post("jobs", { cwd, sessionId, notifyOnComplete: true, command: "echo ok" });
  await until(() => token);
  const res = await fetch(server.url + "/api/compute-probe/discover?cwd=" + encodeURIComponent(cwd));
  const { candidates } = await res.json();
  assert.deepEqual(candidates.map((c: { id: string }) => c.id),
    ["local-gpu", "colabctl", "local-comfyui", "ssh:render", "ssh:train", "script:gpu-status.sh"]);
  assert.ok(!JSON.stringify(candidates).includes("secret"));
  assert.equal((await post("internal/compute-probe", { cwd })).status, 401);
  const presetId = "local-gpu";
  for (const base of [server.url, bridge]) {
    const call = (action: string, params = {}) => post("internal/compute-probe", { action, cwd, params }, base, token);
    assert.equal((await call("stop")).status, 403);
    assert.equal((await call("configure", { statusCommand: "echo ok" })).status, 403);
    assert.equal((await call("configure", { userConfirmed: true, statusCommand: "cat .env" })).status, 403);
    assert.equal((await (await call("configure", { presetId })).json()).status, "active");
    writePermissionConfig(agentDir, "read_only");
    assert.equal((await call("configure", { presetId })).status, 403);
    for (const action of ["discover", "check", "status"]) assert.equal((await call(action)).status, 200);
    writePermissionConfig(agentDir, "workspace_only");
    assert.equal((await (await call("configure", { presetId: "colabctl" })).json()).status, "error");
    assert.equal((await (await call("configure", { statusCommand: "echo idle", userConfirmed: true })).json()).status, "idle");
  }
  await until(() => states.includes("active"));
  assert.deepEqual(states.slice(0, 2), ["unknown", "active"]);
});

test("算力和目录导入的权限与编排只读边界", () => {
  for (const mode of ["unrestricted", "workspace_only", "guardrail", "read_only"] as const) {
    const check = (toolName: string, args: Record<string, unknown>, allowed: boolean, plan = false) => {
      assert.equal(evaluateToolCallPermission({ mode, cwd: process.cwd(), toolName, args, interactive: true }).decision, allowed ? "allow" : "block");
      assert.equal(isOrchestratorPlanReadOnlyAllowed(toolName, args), plan);
    };
    check("artifact_import_dir", {}, mode !== "read_only");
    for (const action of ["discover", "status", "check"]) check("compute_probe", { action }, true, true);
    for (const action of ["stop", "invalid"]) check("compute_probe", { action }, false);
    const action = "configure";
    check("compute_probe", { action, presetId: "local-gpu" }, mode !== "read_only");
    check("compute_probe", { action, statusCommand: "uptime" }, mode !== "read_only");
    for (const stopCommand of ["cat .env", "rm -rf /", "echo hi > /outside.txt"])
      check("compute_probe", { action, presetId: "colabctl", stopCommand }, false);
  }
});

test("独立模拟算力源与内部操作，不依赖真实设备", async t => {
  const { PathGuard } = await import("../src/server/path-guard.js");
  const { cwd, agentDir } = fixture(t);
  const opts = { pathGuard: new PathGuard([cwd]), agentDir };
  const sshConfigPath = path.join(agentDir, "config");
  fs.writeFileSync(sshConfigPath, "Host * test? !bad -o github.com gitlab.com bitbucket.org a;b gpu1 gpu2\nHost gpu1");
  fs.writeFileSync(path.join(agentDir, "colabctl"), "#!/bin/sh\nexit 1", { mode: 0o700 });
  fs.writeFileSync(path.join(agentDir, "nvidia-smi"), "#!/bin/sh\necho 'GPU, 25%, 2 MiB, 20 MiB'", { mode: 0o700 });
  fs.mkdirSync(path.join(cwd, "scripts"));
  fs.writeFileSync(path.join(cwd, "scripts", "check-gpu.sh"), "");
  fs.symlinkSync(sshConfigPath, path.join(cwd, "compute-status.sh"));
  const service = new ComputeProbeService({ agentDir, env: { PATH: agentDir }, sshConfigPath, probeGpu: async () => "GPU, 25%, 2 MiB, 20 MiB", probeComfyUI: async () => true });
  const { candidates } = await service.discover(cwd);
  assert.deepEqual(candidates.map(c => c.id), ["local-gpu", "colabctl", "local-comfyui", "ssh:gpu1", "ssh:gpu2", "script:scripts/check-gpu.sh"]);
  for (const c of candidates) assert.equal(c.requiresConfirmation, c.presetId === null);
  const call = (params: object) => service.handleInternalAction({ cwd, action: "configure", params }, opts);
  await assert.rejects(call({ statusCommand: "echo ok" }), { statusCode: 403 });
  await assert.rejects(call({ userConfirmed: true, statusCommand: "cat .env" }), { statusCode: 403 });
  await assert.rejects(service.handleInternalAction({ cwd, action: "stop" }, opts), { statusCode: 403 });
  await assert.rejects(service.handleInternalAction({ cwd: agentDir, action: "discover" }, opts), { statusCode: 403 });
  await call({ presetId: "local-gpu" });
  assert.equal(service.getSnapshot(cwd).status, "active");
  await call({ presetId: "colabctl" });
  assert.equal(service.getSnapshot(cwd).status, "error");
  await call({ statusCommand: "echo idle", userConfirmed: true });
  assert.equal(service.getSnapshot(cwd).status, "idle");
  writePermissionConfig(agentDir, "read_only");
  await assert.rejects(call({ presetId: "local-gpu" }), { statusCode: 403 });
  await service.close();
});
