import assert from "node:assert/strict";
import io, { constants } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import * as core from "../src/server/handoff-core.js";
import { CheckpointService } from "../src/server/checkpoint-service.js";
import { getSessionLeafEntryId } from "../src/server/session-reader.js";
import test, { type TestContext } from "node:test";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { EventEmitter, once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { DEFAULT_AUTO_HANDOFF_CONFIG, type TaskPlanSnapshot } from "../src/shared/index.js";
import {
  readHandoffConfig,
  readHandoffConfigSafe,
  writeHandoffConfig,
} from "../src/server/handoff-config.js";
import {
  checkAutoHandoffGates,
  detectCompletedPlanPhase,
  validateWorkspaceSyncTarget,
  deriveRolloverTitle,
} from "../src/server/handoff-core.js";
import register, { expandHandoffUserMessages } from "../src/server/webui-tools-extension.js";
import { PiRpcClient, type RpcResponse } from "../src/server/rpc-client.js";
import { WorkerPool } from "../src/server/worker-pool.js";
import { createWebUiServer } from "../src/server/server.js";
import { SessionIndex } from "../src/server/session-index.js";
import { UploadsService } from "../src/server/uploads-service.js";
import { HandoffService } from "../src/server/handoff-service.js";
import { readSessionHistory, appendSessionCustomEntry } from "../src/server/session-reader.js";

const temp = () => fs.mkdtemp(join(tmpdir(), "handoff-"));
const nextPlan: TaskPlanSnapshot = {
  version: 1,
  revision: 2,
  updatedAt: new Date().toISOString(),
  planId: "p",
  title: "计划",
  phases: [
    {
      id: "a",
      title: "开发",
      steps: [
        { id: "x", title: "实现", status: "done" },
        { id: "z", title: "可选", status: "skipped" },
      ],
    },
    { id: "b", title: "测试", steps: [{ id: "y", title: "验证", status: "pending" }] },
  ],
};
const prevPlan = structuredClone(nextPlan);
prevPlan.phases[0].steps[0].status = "in_progress";
prevPlan.revision = 1;
const payload = {
  summary: "目标",
  completedWork: "文件",
  decisionsAndPitfalls: "决策",
  verificationStatus: "未验证",
  nextInstructions: "运行测试",
};

test("配置严格校验、私有原子写、损坏拒写和运行时回退", async (t) => {
  const dir = await temp(),
    file = join(dir, "webui-handoff.json");
  t.after(() => fs.rm(dir, { recursive: true }));
  assert.deepEqual((await readHandoffConfig(dir)).defaults, DEFAULT_AUTO_HANDOFF_CONFIG);
  for (const [key, values] of Object.entries({
    enabled: [1],
    foo: [1],
    thresholdPercent: [29, 96, 32.5],
    minTokens: [-1, 500001],
    maxAutoHandoffs: [0, 11],
    countdownSec: [-1, 31],
    syncWorkspaceFile: ["true"],
    workspaceFilePath: [
      1,
      " ",
      "a".repeat(161),
      "/a",
      "~",
      "C:a",
      "a\n",
      "a/../b",
      "\\a",
      "a\\..\\x",
      ".gitignore",
      "a/.Git/config",
    ],
  }))
    for (const value of values) await assert.rejects(writeHandoffConfig(dir, { [key]: value }));
  await writeHandoffConfig(dir, { enabled: true });
  assert.equal((await writeHandoffConfig(dir, { countdownSec: 0 })).enabled, true);
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  assert.deepEqual(await fs.readdir(dir), ["webui-handoff.json"]);
  await fs.writeFile(file, "{");
  await assert.rejects(readHandoffConfig(dir), /损坏/);
  await assert.rejects(writeHandoffConfig(dir, {}), /拒绝覆盖/);
  assert.equal(await fs.readFile(file, "utf8"), "{");
  assert.equal((await readHandoffConfigSafe(dir)).enabled, false);
});
test("阶段边界与五重门禁", () => {
  const config = { ...DEFAULT_AUTO_HANDOFF_CONFIG, enabled: true };
  const contextUsage = { tokens: 65000, percent: 65, contextWindow: 100000 };
  const input = {
    config,
    prevPlan,
    nextPlan,
    contextUsage,
    currentDepth: 0,
    handledPhaseKeys: [],
    baselineDoneStepIds: [],
    pendingUiCount: 0,
    runningSwarmCount: 0,
    currentStatus: null,
  };
  assert.equal(checkAutoHandoffGates(input).trigger?.phaseKey, "p:a");
  for (const patch of [
    { config: { ...config, enabled: false } },
    { prevPlan: nextPlan },
    { contextUsage: null },
    ...[{ tokens: null }, { percent: null }, { tokens: 29999 }, { percent: 64 }, { contextWindow: 0 }].map(
      (p) => ({ contextUsage: { ...contextUsage, ...p } }),
    ),
    { currentDepth: 3 },
    { handledPhaseKeys: ["p:a"] },
    { baselineDoneStepIds: ["x"] },
    { pendingUiCount: 1 },
    { runningSwarmCount: 1 },
    ...(["awaiting_commit", "committed", "countdown", "rolling_over"] as const).map((currentStatus) => ({
      currentStatus,
    })),
  ])
    assert.equal(checkAutoHandoffGates({ ...input, ...patch }).shouldHandoff, false, JSON.stringify(patch));
  for (const status of ["failed", "in_progress", "done", "skipped"] as const) {
    const bad = structuredClone(nextPlan);
    bad.phases[status === "skipped" ? 0 : 1].steps[0].status = status;
    assert.equal(detectCompletedPlanPhase(prevPlan, bad), null);
  }
  assert.equal(deriveRolloverTitle("任务（接力 2）", 2), "任务（接力 3）");
});
test("同步目标拒绝越界和目录", async (t) => {
  const dir = await temp();
  t.after(() => fs.rm(dir, { recursive: true }));
  await fs.symlink(tmpdir(), join(dir, "out"));
  await fs.mkdir(join(dir, "docs"));
  for (const rel of ["out/a", "out", "../a", "/a", ".git/x", "docs"])
    await assert.rejects(validateWorkspaceSyncTarget(dir, rel));
  assert.equal(
    await validateWorkspaceSyncTarget(dir, "docs/new/x"),
    join(await fs.realpath(dir), "docs/new/x"),
  );
});
test("交接展开和用户轮次写锁", async (t) => {
  const msg = { role: "user", content: "/handoff 重点" };
  assert.match(String(expandHandoffUserMessages([msg]).messages[0].content), /handoff_commit/);
  assert.equal(msg.content, "/handoff 重点");
  const branch = [{ id: "u", message: msg, type: "message" }];
  const ctx = { sessionManager: { getBranch: () => branch, getSessionId: () => "s" } };
  const tools = new Map<string, any>();
  let hook: any;
  register({
    on(name, fn) {
      if (String(name) === "tool_call") hook = fn;
    },
    registerTool(tool) {
      tools.set(tool.name, tool);
    },
    registerCommand() {},
    sendUserMessage() {},
  });
  const old = process.env;
  process.env = { ...old, PI_WEBUI_INTERNAL_URL: "http://127.0.0.1", PI_WEBUI_INTERNAL_TOKEN: "test" };
  t.after(() => {
    process.env = old;
  });
  t.mock.method(globalThis, "fetch", async () => Response.json({ ok: true }));
  await tools.get("handoff_commit").execute("", payload, undefined, undefined, ctx);
  for (const toolName of ["write", "edit", "bash", "powershell", "plan_update", "swarm"])
    assert.match((await hook({ toolName, input: { action: "spawn" } }, ctx)).reason, /本轮已提交/);
  assert.equal(await hook({ toolName: "swarm", input: { action: "board" } }, ctx), undefined);
  branch.push({ ...branch[0], id: "u2" });
  assert.equal(await hook({ toolName: "plan_update" }, ctx), undefined);
});

class Client extends EventEmitter {
  alive = false;
  prompts: string[] = [];
  start() {
    this.alive = true;
  }
  isAlive() {
    return this.alive;
  }
  getPid() {
    return null;
  }
  getStderrTail() {
    return "";
  }
  async sendRaw() {}
  async gracefulClose() {
    this.alive = false;
  }
  async sendCommand(command: string, args?: Record<string, unknown>): Promise<RpcResponse> {
    if (command === "prompt") this.prompts.push(String(args?.message));
    return {
      type: "response",
      command,
      success: true,
      data:
        command === "get_state"
          ? {
              model: { provider: "mock", id: "local", contextWindow: 100000 },
              thinkingLevel: "high",
              contextUsage: { tokens: 70000 },
            }
          : {},
    };
  }
}
for (const action of ["cancel", "proceed", "expire", "abort", "manual", "steer", "followUp", "cancelWrite", "rewind", "undo", "sendFailure"])
  test("HTTP/WS 自动接力 " + action, async (t) => {
    const dir = await temp(),
      cwd = join(dir, "work");
    await fs.mkdir(cwd);
    await fs.writeFile(join(dir, "webui-permissions.json"), JSON.stringify({ mode: "read_only" }));
    const captures = t.mock.method(CheckpointService.prototype, "captureBeforePrompt", async () => ({
      id: "pending",
    }));
    const discards = t.mock.method(CheckpointService.prototype, "discardPendingById", async () => {});
    const clients = new Map<string, Client>();
    let token = "";
    const pool = new WorkerPool({
      reaperIntervalMs: 0,
      initialStateHandshake: true,
      clientFactory: ({ sessionId }) => {
        const c = new Client();
        clients.set(sessionId, c);
        return c;
      },
    });
    const ensure = pool.ensureWorker.bind(pool);
    t.mock.method(pool, "ensureWorker", (...args: Parameters<typeof ensure>) => {
      token = args[5]?.PI_WEBUI_INTERNAL_TOKEN ?? "";
      return ensure(...args);
    });
    let server = await createWebUiServer({ host: "127.0.0.1", port: 0, agentDir: dir, workerPool: pool });
    const ws = new WebSocket(server.url.replace("http", "ws") + "/ws");
    t.after(async () => {
      ws.close();
      await server.close();
      await fs.rm(dir, { recursive: true, force: true });
    });
    const events: any[] = [];
    ws.onmessage = (e) => events.push(JSON.parse(e.data));
    await once(ws, "open");
    async function api(route: string, data?: object): Promise<any> {
      const r = await fetch(server.url + "/api/" + route, {
        method: data ? "POST" : "GET",
        headers: { "content-type": "application/json", "x-webui-internal-token": token },
        body: JSON.stringify(data),
      });
      const json = await r.json();
      assert.ok(r.ok, JSON.stringify(json));
      return json;
    }
    async function until(f: () => boolean) {
      for (let i = 0; i < 250 && !f(); i++) await delay(20);
      assert.ok(f(), JSON.stringify(events).slice(-700));
    }
    await api("system/handoff", {
      enabled: true,
      countdownSec: action === "expire" ? 1 : 10,
      syncWorkspaceFile: true,
    });
    const { id: sessionId, filePath } = await api("sessions", { cwd, title: "任务" });
    const route = "sessions/" + sessionId + "/handoff";
    ws.send(JSON.stringify({ type: "subscribe", sessionId }));
    ws.send(JSON.stringify({ type: "prompt", requestId: "r", sessionId, message: "开始" }));
    await until(() => !!clients.get(sessionId)?.prompts.length);
    let client = clients.get(sessionId)!;
    if (action === "steer" || action === "followUp") {
      client.emit("event", { type: "agent_start" });
      const commands = t.mock.method(client, "sendCommand");
      ws.send(JSON.stringify({ type: action, requestId: "manual", sessionId, message: "/handoff 继续" }));
      await until(() => commands.mock.calls.some(c => c.arguments[0] === (action === "steer" ? "steer" : "follow_up")));
      const result = await api("internal/handoff/commit", { sessionId, ...payload, mode: "manual" });
      assert.equal(result.state.mode, "manual");
      return;
    }
    if (action === "manual") {
      const send = async (message: string) => {
        const count = client.prompts.length;
        ws.send(JSON.stringify({ type: "prompt", requestId: String(count), sessionId, message }));
        await until(() => client.prompts.length > count);
      };
      const manual = () => api("internal/handoff/commit", { sessionId, ...payload, mode: "manual" });
      await send("/handoffExtra");
      await assert.rejects(manual(), /CONFLICT/);
      await send("/handoff 继续");
      assert.equal((await manual()).state.mode, "manual");
      await api(route + "/cancel", {});
      await assert.rejects(manual(), /CONFLICT/);
      return;
    }
    let undoToken: string | undefined;
    if (action === "undo" || action === "rewind") {
      await fs.appendFile(
        filePath,
        JSON.stringify({
          type: "message",
          id: "u",
          parentId: await getSessionLeafEntryId(filePath),
          timestamp: new Date().toISOString(),
          message: { role: "user", content: "开始", timestamp: 1 },
        }) + "\n",
      );
      if (action === "undo")
        undoToken = (
          await api("sessions/" + sessionId + "/rewind", { entryId: "u", mode: "conversation_only" })
        ).undoToken;
      if (undoToken) {
        ws.send(JSON.stringify({ type: "prompt", requestId: "again", sessionId, message: "继续" }));
        await until(() => clients.get(sessionId) !== client && !!clients.get(sessionId)?.prompts.length);
        client = clients.get(sessionId)!;
      }
    }
    client.emit("event", { type: "agent_start" });
    if (!undoToken) await appendSessionCustomEntry(filePath, "webui-plan", nextPlan);
    const denied = await fetch(server.url + "/api/internal/handoff/commit", { method: "POST", body: "{}" });
    assert.equal(denied.status, 401);
    const result = await api("internal/handoff/evaluate", { sessionId, prevPlan, nextPlan });
    assert.match(result.instruction, /handoff_commit/);
    assert.equal(
      (await api("internal/handoff/evaluate", { sessionId, prevPlan, nextPlan })).shouldHandoff,
      false,
    );
    if (action === "cancelWrite") {
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const rename = io.rename;
      let writing = false;
      t.mock.method(io, "rename", async (...args: Parameters<typeof rename>) => {
        if (String(args[1]).endsWith(".md")) {
          writing = true;
          await gate;
        }
        await rename(...args);
      });
      syncBuiltinESMExports();
      t.after(() => {
        t.mock.restoreAll();
        syncBuiltinESMExports();
      });
      const rejected = assert.rejects(api("internal/handoff/commit", { sessionId, ...payload }), /CONFLICT/);
      try {
        await until(() => writing);
        const cancelled = api(route + "/cancel", {});
        await until(() => events.some(e => e.type === "handoffUpdated" && e.handoff.status === "cancelled"));
        const early = await Promise.race([cancelled.then(() => true), delay(50, false)]);
        release();
        await Promise.all([cancelled, rejected]);
        assert.equal(early, false, "取消响应早于提交写入结算");
      } finally {
        release();
      }
      return;
    }
    const commit = await api("internal/handoff/commit", { sessionId, ...payload });
    assert.ok(commit.workspaceSyncSkippedReason);
    assert.equal((await api("sessions/" + sessionId + "/history")).handoffState.status, "committed");
    ws.send(JSON.stringify({ type: "subscribe", sessionId }));
    await until(() => events.some((e) => e.type === "threadSnapshot" && e.handoff?.status === "committed"));
    await assert.rejects(fs.stat(join(cwd, "HANDOFF.md")));
    if (action === "abort")
      client.emit("event", { type: "message_end", message: { role: "assistant", stopReason: "aborted" } });
    client.emit("event", { type: "agent_settled" });
    const status = (s: string) => events.some((e) => e.type === "handoffUpdated" && e.handoff.status === s);
    await until(() => status(action === "abort" ? "cancelled" : "countdown"));
    if (action === "cancel" || action === "abort") {
      await api(route + "/cancel", {});
      assert.equal((await api(route)).handoffState.status, "cancelled");
      return;
    }
    if (action === "rewind" || action === "undo") {
      await api(
        "sessions/" + sessionId + "/rewind" + (undoToken ? "/undo" : ""),
        undoToken ? { undoToken } : { entryId: "u", mode: "conversation_only" },
      );
      assert.equal((await api(route)).handoffState.status, "cancelled");
      return;
    }
    if (action === "sendFailure") {
      const send = Client.prototype.sendCommand;
      t.mock.method(
        Client.prototype,
        "sendCommand",
        async function (this: Client, command: string, args?: Record<string, unknown>) {
          return command === "prompt"
            ? { type: "response", command, success: false }
            : send.call(this, command, args);
        },
      );
      await api(route + "/proceed", {});
      const result = await api(route);
      assert.equal(result.handoffState.status, "failed");
      assert.deepEqual(discards.mock.calls.at(-1)?.arguments, [
        result.handoffState.targetSessionId,
        "pending",
      ]);
      assert.equal(result.handoffOutgoing, null);
      return;
    }
    if (action === "proceed") await api(route + "/proceed", {});
    await until(() => status("completed"));
    const { handoffState, handoffOutgoing } = await api(route);
    const id = handoffState.targetSessionId;
    assert.equal(handoffOutgoing.sessionId, id);
    const capture = captures.mock.calls.find((c) => c.arguments[0] === id);
    assert.ok(capture, "续跑未捕获检查点");
    assert.ok(capture.arguments[2]);
    assert.equal(client.alive, false);
    assert.equal(clients.size, 2);
    assert.equal(clients.get(id)!.prompts.length, 1);
    assert.match(clients.get(id)!.prompts[0], /plan_update/);
    assert.equal((await fs.stat(handoffState.handoffFilePath)).mode & 0o777, 0o600);
    ws.close();
    await server.close();
    server = await createWebUiServer({ host: "127.0.0.1", port: 0, agentDir: dir });
    assert.equal((await api(route)).handoffOutgoing.sessionId, id);
    const history = await api("sessions/" + id + "/history");
    assert.equal(history.handoffIncoming.sessionId, sessionId);
    assert.deepEqual(history.handoffIncoming.handledPhaseKeys, ["p:a"]);
    assert.deepEqual(history.latestPlan, nextPlan);
    assert.equal(history.thinkingLevel, "high");
    assert.equal(history.model, "local");
    assert.equal(history.cwd, await fs.realpath(cwd));
  });
test("真实 pi RPC 注册交接命令与工具", async () => {
  const cwd = await temp(),
    probe = join(cwd, "probe.mjs"),
    file = join(cwd, "tools");
  await fs.writeFile(
    probe,
    'import fs from "node:fs";export default pi=>{pi.on("session_start",()=>{fs.writeFileSync(' +
      JSON.stringify(file) +
      ",JSON.stringify(pi.getAllTools().map(t=>t.name)))})}",
  );
  const client = new PiRpcClient({
    cwd,
    sessionFile: join(cwd, "session.jsonl"),
    extraArgs: ["-e", resolve("dist/src/server/webui-tools-extension.js"), "-e", probe],
    extraEnv: { PI_CODING_AGENT_DIR: cwd, PI_WEBUI_AGENT_DIR: cwd },
  });
  try {
    client.start();
    const r = await client.sendCommand("get_commands", undefined, 15000);
    assert.ok(
      (r.data as any).commands.some((c: any) => c.name === "handoff"),
      client.getStderrTail(),
    );
    assert.ok(JSON.parse(await fs.readFile(file, "utf8")).includes("handoff_commit"));
  } finally {
    await client.gracefulClose();
    await fs.rm(cwd, { recursive: true, force: true });
  }
});

async function fixture(t: TestContext) {
  const agentDir = await temp(),
    cwd = join(agentDir, "work");
  await fs.mkdir(cwd);
  const sessionIndex = new SessionIndex(agentDir);
  const clients = new Map<string, Client>();
  const workerPool = new WorkerPool({
    reaperIntervalMs: 0,
    initialStateHandshake: true,
    clientFactory: ({ sessionId }) => {
      const c = new Client();
      clients.set(sessionId, c);
      return c;
    },
  });
  const source = await sessionIndex.createSessionDraft({ cwd, title: "任务", initialPlan: nextPlan });
  const sessionId = source.id;
  await workerPool.ensureWorker(sessionId, cwd, source.filePath, source.title);
  const old = clients.get(sessionId)!;
  const opts = {
    sessionIndex,
    agentDir,
    workerPool,
    uploadsService: new UploadsService(agentDir),
    swarmService: { getSnapshot: async () => null },
    sendContinuation: async (id: string, message: string) => {
      const response = await workerPool.sendCommand(id, "prompt", { message });
      if (!response.success) throw Error(response.error);
    },
    ensureWorkerForSession: async (id: string) => {
      const s = sessionIndex.getSession(id)!;
      await workerPool.ensureWorker(id, cwd, s.filePath, s.title);
    },
  };
  const service = new HandoffService(opts);
  t.after(async () => {
    service.dispose();
    await workerPool.disposeAll();
    sessionIndex.close();
    await fs.rm(agentDir, { recursive: true, force: true });
  });
  await writeHandoffConfig(agentDir, { enabled: true, countdownSec: 2, syncWorkspaceFile: true });
  await fs.writeFile(join(agentDir, "webui-permissions.json"), JSON.stringify({ mode: "read_only" }));
  const commit = () => service.commitHandoff({ sessionId, ...payload, mode: "manual" });
  const evaluate = () => service.evaluateFromPlanUpdate({ sessionId, prevPlan, nextPlan });
  return { service, sessionId, agentDir, cwd, old, opts, clients, sessionIndex, commit, evaluate };
}

test("本地服务接力、取消、失败重试与重启谱系", async (t) => {
  const { service, sessionId, agentDir, cwd, old, opts, clients, sessionIndex } = await fixture(t);
  for (const aborted of [true, false]) {
    old.emit("event", { type: "agent_start" });
    const gate = await service.evaluateFromPlanUpdate({ sessionId, prevPlan, nextPlan });
    assert.equal(gate.shouldHandoff, true, JSON.stringify(gate));
    const commit = await service.commitHandoff({ sessionId, ...payload });
    assert.ok(commit.workspaceSyncSkippedReason);
    await assert.rejects(fs.stat(join(cwd, "HANDOFF.md")));
    if (aborted)
      old.emit("event", { type: "message_end", message: { role: "assistant", stopReason: "aborted" } });
    old.emit("event", { type: "agent_settled" });
    assert.equal(opts.workerPool.getLastTurnAborted(sessionId), aborted);
    await service.onAgentSettled(sessionId, { aborted });
    assert.equal(service.getState(sessionId)?.status, aborted ? "cancelled" : "countdown");
    service.onUserInterrupt(sessionId);
    assert.equal(service.getState(sessionId)?.status, "cancelled");
  }
  await service.evaluateFromPlanUpdate({ sessionId, prevPlan, nextPlan });
  service.cancel(sessionId);
  await assert.rejects(service.commitHandoff({ sessionId, ...payload }));
  await fs.writeFile(join(agentDir, "webui-permissions.json"), JSON.stringify({ mode: "workspace_only" }));
  await service.evaluateFromPlanUpdate({ sessionId, prevPlan, nextPlan });
  const { handoffFilePath } = await service.commitHandoff({ sessionId, ...payload });
  assert.equal(
    await fs.readFile(join(cwd, "HANDOFF.md"), "utf8"),
    await fs.readFile(handoffFilePath, "utf8"),
  );
  await service.onAgentSettled(sessionId, { aborted: false });
  const start = opts.ensureWorkerForSession;
  opts.ensureWorkerForSession = async () => {
    throw Error("模拟启动失败");
  };
  const failed = await service.proceedNow(sessionId);
  assert.equal(failed?.status, "failed");
  assert.ok(failed.targetSessionId, failed.errorMessage ?? "");
  assert.equal(old.alive, false);
  opts.ensureWorkerForSession = start;
  const retry = service.proceedNow(sessionId);
  await assert.rejects(service.proceedNow(sessionId), conflict);
  await retry;
  const state = service.getState(sessionId)!;
  assert.equal(state.status, "completed", state.errorMessage ?? "");
  assert.equal(state.targetSessionId, failed.targetSessionId);
  const target = sessionIndex.getSession(failed.targetSessionId)!;
  assert.equal(clients.get(target.id)?.prompts.length, 1);
  assert.equal(target.parentSession, sessionId);
  assert.equal(target.cwd, cwd);
  const h = await readSessionHistory(target.filePath, target.id);
  assert.deepEqual(h.latestPlan, nextPlan);
  assert.equal(h.model, "local");
  assert.equal(h.thinkingLevel, "high");
  service.dispose();
  const restarted = new HandoffService(opts);
  assert.equal((await restarted.getSessionHandoff(sessionId)).handoffOutgoing?.sessionId, target.id);
  assert.deepEqual((await restarted.getSessionHandoff(target.id)).handoffIncoming?.handledPhaseKeys, ["p:a"]);
  await writeHandoffConfig(agentDir, { countdownSec: 1 });
  restarted.authorizeManualHandoff(target.id);
  await restarted.commitHandoff({ sessionId: target.id, ...payload, mode: "manual" });
  await restarted.onAgentSettled(target.id, { aborted: false });
  for (let i = 0; i < 100 && restarted.getState(target.id)?.status !== "completed"; i++) await delay(30);
  assert.equal(
    restarted.getState(target.id)?.status,
    "completed",
    JSON.stringify(restarted.getState(target.id)),
  );
  assert.equal(restarted.getState(target.id)?.targetTitle, "任务（接力 3）");
  restarted.dispose();
});

test("plan_update 仅落盘变化后评估，子代理不调用桥接", async (t) => {
  const old = process.env;
  process.env = {
    ...old,
    PI_WEBUI_INTERNAL_URL: "http://127.0.0.1",
    PI_WEBUI_INTERNAL_TOKEN: "token",
    PI_WEBUI_SESSION_ID: "source",
    PI_WEBUI_SUBAGENT: "0",
  };
  t.after(() => {
    process.env = old;
  });
  const branch: unknown[] = [{ type: "custom", customType: "webui-plan", data: prevPlan }];
  const tools = new Map<string, Parameters<Parameters<typeof register>[0]["registerTool"]>[0]>();
  register({
    on() {},
    registerTool(tool) {
      tools.set(tool.name, tool);
    },
    registerCommand() {},
    sendUserMessage() {},
    appendEntry(customType, data) {
      branch.push({ type: "custom", customType, data });
    },
  });
  const fetchMock = t.mock.method(globalThis, "fetch", async (url: URL, options: RequestInit) => {
    assert.equal(branch.length, 2);
    assert.equal(url.pathname, "/api/internal/handoff/evaluate");
    assert.equal(new Headers(options.headers).get("x-webui-internal-token"), "token");
    const body = JSON.parse(String(options.body));
    assert.equal(body.sessionId, "source");
    assert.deepEqual(body.prevPlan, prevPlan);
    assert.equal(body.nextPlan.phases[0].steps[0].status, "done");
    return Response.json({ shouldHandoff: true, instruction: "调用 handoff_commit" });
  });
  const run = (params: Record<string, unknown>) =>
    tools
      .get("plan_update")!
      .execute("", params, undefined, undefined, { sessionManager: { getBranch: () => branch } });
  assert.match((await run({ stepId: "x", status: "done" })).content[0].text, /调用 handoff_commit$/);
  await run({});
  process.env.PI_WEBUI_SUBAGENT = "1";
  await run({ stepId: "y", status: "done" });
  assert.equal(fetchMock.mock.callCount(), 1);
});

test("JSONL 无换行追加、最近记录和分支隔离", async (t) => {
  const dir = await temp();
  const index = new SessionIndex(dir);
  t.after(async () => {
    index.close();
    await fs.rm(dir, { recursive: true });
  });
  const s = await index.createSessionDraft({ cwd: dir, title: "任务" });
  const text = (await fs.readFile(s.filePath, "utf8")).trimEnd();
  await fs.writeFile(s.filePath, text);
  const parentId = JSON.parse(text.split("\n").at(-1)!).id;
  const data = {
    direction: "outgoing",
    chainId: "chain",
    depth: 1,
    title: "接力",
    handoffFilePath: "file",
    createdAt: new Date().toISOString(),
  };
  for (const sessionId of ["first", "last"])
    await appendSessionCustomEntry(s.filePath, "webui-handoff", { ...data, sessionId });
  assert.equal((await readSessionHistory(s.filePath, s.id)).handoffOutgoing?.sessionId, "last");
  await fs.appendFile(
    s.filePath,
    JSON.stringify({ type: "session_info", id: "fork", parentId, name: "分支", timestamp: data.createdAt }) +
      "\n",
  );
  assert.equal((await readSessionHistory(s.filePath, s.id)).handoffOutgoing, null);
});

const conflict = { code: "CONFLICT", statusCode: 409 };

test("#1 未授权不能手动或隐式提交", async (t) => {
  const { commit, service, sessionId } = await fixture(t);
  await assert.rejects(commit(), conflict);
  await assert.rejects(service.commitHandoff({ sessionId, ...payload }), conflict);
});

test("#2 工作区独占写入、拒绝链接并清理临时文件", async (t) => {
  const dir = await temp();
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const write = () => core.atomicWriteWorkspaceFile(dir, "docs/note", "ok");
  const target = join(dir, "docs", "note");
  const open = io.open;
  let flags = 0,
    race = false;
  t.mock.method(io, "open", async (...args: Parameters<typeof open>) => {
    flags = Number(args[1]);
    const handle = await open(...args);
    if (race) await fs.symlink(join(dir, "outside"), target);
    return handle;
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  await write();
  assert.equal(flags, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW);
  assert.equal((await fs.stat(target)).mode & 0o777, 0o600);
  await fs.unlink(target);
  race = true;
  await assert.rejects(write());
  assert.deepEqual(await fs.readdir(join(dir, "docs")), ["note"]);
  await fs.symlink(dir, join(dir, "link"));
  await assert.rejects(core.atomicWriteWorkspaceFile(dir, "link/file", "x"));
  await assert.rejects(core.atomicWriteWorkspaceFile(dir, ".git/file", "x"));
});

test("#3 中断使进行中的门禁评估失效", async (t) => {
  const { service, sessionId, evaluate } = await fixture(t);
  const pending = evaluate();
  service.onUserInterrupt(sessionId);
  assert.equal((await pending).shouldHandoff, false);
  assert.equal(service.getState(sessionId), null);
});

for (const action of ["#4 cancel", "#5 proceed"])
  test(action + " 不得抢占提交锁", async (t) => {
    const { service, sessionId, commit, evaluate } = await fixture(t);
    assert.ok((await evaluate()).shouldHandoff);
    const first = commit();
    if (action.includes("cancel")) {
      service.cancel(sessionId);
      const stopped = assert.rejects(first, conflict);
      service.authorizeManualHandoff(sessionId);
      await Promise.all([stopped, assert.rejects(commit(), conflict)]);
      assert.equal((await commit()).state.mode, "manual");
    } else {
      const second = service.proceedNow(sessionId);
      await Promise.all([first, assert.rejects(second, conflict)]);
    }
  });

for (const action of ["#4 epoch", "#7 permission"])
  test(action + " 私有写入后复核", async (t) => {
    const { service, sessionId, commit, evaluate, agentDir, cwd } = await fixture(t);
    const permissions = join(agentDir, "webui-permissions.json");
    await fs.writeFile(permissions, '{"mode":"workspace_only"}');
    assert.ok((await evaluate()).shouldHandoff);
    const rename = io.rename;
    let writes = 0;
    t.mock.method(io, "rename", async (...args: Parameters<typeof rename>) => {
      await rename(...args);
      if (++writes === 1) {
        if (action.includes("epoch")) service.cancel(sessionId);
        else await fs.writeFile(permissions, '{"mode":"read_only"}');
      }
    });
    syncBuiltinESMExports();
    t.after(() => {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    });
    if (action.includes("epoch")) {
      await assert.rejects(commit(), conflict);
      assert.equal(writes, 1);
    } else {
      const result = await commit();
      assert.match(result.workspaceSyncSkippedReason ?? "", /只读/);
      assert.equal(result.workspaceSyncPath, null);
    }
    await assert.rejects(fs.stat(join(cwd, "HANDOFF.md")), { code: "ENOENT" });
  });

for (const action of ["#6 cancel", "#9 fail", "#9 blocked"])
  test(action + " 发送前停止不产生谱系", async (t) => {
    const { service, sessionId, commit, evaluate, opts, clients } = await fixture(t);
    assert.ok((await evaluate()).shouldHandoff);
    await commit();
    const start = opts.ensureWorkerForSession;
    const drafts = t.mock.method(opts.sessionIndex, "createSessionDraft");
    if (action.includes("blocked"))
      t.mock.method(opts.workerPool, "stopWorker", async () => {
        throw Error("blocked");
      });
    opts.ensureWorkerForSession = async (id) => {
      if (action.includes("fail")) throw Error("failed");
      await start(id);
      service.cancel(sessionId);
    };
    const state = await service.proceedNow(sessionId);
    if (action.includes("blocked")) assert.equal(drafts.mock.callCount(), 0);
    assert.equal(state?.status, action.includes("cancel") ? "cancelled" : "failed");
    assert.equal(clients.get(state?.targetSessionId ?? "")?.prompts.length ?? 0, 0);
    assert.equal((await service.getSessionHandoff(sessionId)).handoffOutgoing, null);
  });

test("#2 父目录被替换后拒绝写入且不遗留临时文件", async (t) => {
  const dir = await temp();
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const open = io.open;
  t.mock.method(io, "open", async (...args: Parameters<typeof open>) => {
    const handle = await open(...args);
    await fs.rename(join(dir, "docs"), join(dir, "old"));
    await fs.mkdir(join(dir, "docs"));
    return handle;
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  await assert.rejects(core.atomicWriteWorkspaceFile(dir, "docs/file", "x"), { code: "BAD_REQUEST" });
  assert.deepEqual((await fs.readdir(dir, { recursive: true })).sort(), ["docs", "old"]);
});

for (const stage of ["draft", "worker"])
  test("取消清理接力草稿 " + stage, async (t) => {
    const { service, sessionId, commit, evaluate, opts, sessionIndex, clients } = await fixture(t);
    await evaluate();
    await commit();
    const create = sessionIndex.createSessionDraft.bind(sessionIndex);
    let id = "", path = "";
    t.mock.method(sessionIndex, "createSessionDraft", async (...args: Parameters<typeof create>) => {
      const draft = await create(...args);
      id = draft.id;
      path = draft.filePath;
      if (stage === "draft") service.cancel(sessionId);
      return draft;
    });
    const start = opts.ensureWorkerForSession;
    opts.ensureWorkerForSession = async target => {
      await start(target);
      service.cancel(sessionId);
    };
    const state = await service.proceedNow(sessionId);
    assert.equal(state?.status, "cancelled");
    assert.ok(id);
    assert.equal(clients.has(id), stage === "worker");
    assert.equal(clients.get(id)?.prompts.length ?? 0, 0);
    assert.equal(opts.workerPool.hasWorker(id), false);
    assert.ok(!sessionIndex.getSession(id));
    await assert.rejects(fs.stat(path), { code: "ENOENT" });
    assert.ok(!state.targetSessionId && !state.targetTitle);
  });

for (const signal of ["agent_start", "compaction_start", "history"])
  test("续跑超时重试去重 " + signal, async (t) => {
    const { service, sessionId, commit, evaluate, opts, sessionIndex, clients } = await fixture(t);
    await evaluate();
    await commit();
    const send = opts.sendContinuation;
    let calls = 0;
    opts.sendContinuation = async (id, message) => {
      await send(id, message);
      if (++calls === 1) throw Error("RPC timeout");
    };
    const failed = await service.proceedNow(sessionId);
    assert.equal(failed?.status, "failed");
    const id = failed.targetSessionId!;
    if (signal === "history") {
      const path = sessionIndex.getSession(id)!.filePath;
      await fs.appendFile(path, JSON.stringify({
        type: "message", id: "u", parentId: await getSessionLeafEntryId(path),
        timestamp: new Date().toISOString(),
        message: { role: "user", content: clients.get(id)!.prompts[0], timestamp: 1 },
      }) + "\n");
    } else clients.get(id)!.emit("event", { type: signal });
    const state = await service.proceedNow(sessionId);
    assert.equal(calls, 1);
    assert.equal(state?.status, "completed");
    assert.equal((await service.getSessionHandoff(sessionId)).handoffOutgoing?.sessionId, id);
  });
