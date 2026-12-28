import { readSessionHistory } from "../src/server/session-reader.js";
import { WorkerPool } from "../src/server/worker-pool.js";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { execFileSync, spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import fs from "node:fs";
import { SwarmService, type SwarmServiceOptions } from "../src/server/swarm-service.js";
import {
  getSwarmConfigPath,
  readSwarmConfig,
  writeSwarmConfig,
  isModelBlocked,
  listAvailableSwarmModels,
} from "../src/server/swarm-config.js";
import { expandSwarmUserMessages } from "../src/server/webui-tools-extension.js";
import { createWebUiServer } from "../src/server/server.js";
import { PiRpcClient } from "../src/server/rpc-client.js";
function temp(t: TestContext) {
  const dir = fs.mkdtempSync(join(tmpdir(), "swarm-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
class Mock extends EventEmitter {
  alive = false;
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
  async sendCommand(command: string, p?: Record<string, unknown>) {
    if (command === "prompt" && p?.message !== "hold")
      queueMicrotask(() => this.emit("event", { type: "agent_settled" }));
    return { type: "response" as const, command, success: true };
  }
}
function setup(t: TestContext) {
  const dir = temp(t);
  fs.writeFileSync(
    join(dir, "models.json"),
    JSON.stringify({
      providers: {
        mock: { apiKey: "secret", models: ["a", "b", "excluded"].map((id) => ({ id, apiKey: "secret" })) },
      },
    }),
  );
  const clients: Mock[] = [],
    calls: Parameters<NonNullable<SwarmServiceOptions["clientFactory"]>>[0][] = [];
  const opts: SwarmServiceOptions = {
    agentDir: dir,
    getMemoryTier: () => "low",
    reaperIntervalMs: 0,
    clientFactory: (o) => {
      calls.push(o);
      const c = new Mock();
      clients.push(c);
      return c;
    },
  };
  const service = new SwarmService(opts);
  t.after(() => service.disposeAll());
  return { dir, clients, calls, service, opts };
}
test("配置保护与模型过滤", async (t) => {
  const { dir } = setup(t);
  assert.deepEqual(await readSwarmConfig(dir), {
    blockedModels: [],
    roleModelPreferences: {},
    maxConcurrencyByTier: { low: 2, standard: 3, high: 4 },
    idleReapSec: 30,
    allowWorktree: true,
  });
  assert(isModelBlocked("mock/Ab", ["AB"]));
  assert(isModelBlocked("mock/Ab", ["MOCK/ab"]));
  assert(!isModelBlocked("mock/Ab", ["a"]));
  const cfg = await writeSwarmConfig(dir, { blockedModels: ["*XCL*"] });
  const models = await listAvailableSwarmModels(dir, cfg);
  assert.deepEqual(
    models.map((m) => m.id),
    ["a", "b"],
  );
  assert.doesNotMatch(JSON.stringify(models), /apiKey|secret/);
  const file = getSwarmConfigPath(dir);
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  fs.writeFileSync(file, "{");
  await assert.rejects(writeSwarmConfig(dir, {}));
  assert.equal(fs.readFileSync(file, "utf8"), "{");
});
test("并发、回收、恢复、权限和独立中止", async (t) => {
  const { dir, service: s, calls, clients, opts } = setup(t);
  await writeSwarmConfig(dir, { blockedModels: ["excluded"], roleModelPreferences: { review: "b" } });
  await assert.rejects(s.spawnAgents("s", dir, null, { model: "excluded", prompt: "x" }), /禁用.*mock\/a/);
  await assert.rejects(s.getSnapshot("../s"));
  const first = await s.spawnAgents(
    "s",
    dir,
    "mock/a",
    [
      { id: "x", role: "review", prompt: "hold" },
      { id: "y", permission: "workspace_write", prompt: "hold" },
    ],
    { wait: false },
  );
  assert.equal(first.activeCount, 2);
  assert.deepEqual(
    first.agents.map((a) => a.model),
    ["mock/b", "mock/a"],
  );
  assert.equal(calls[0].extraArgs[1], "read,grep,find,ls");
  assert.equal(calls[1].extraArgs[1], "read,edit,write,bash,grep,find,ls");
  for (const c of calls) {
    assert(c.extraArgs.includes("--no-mcp") && c.extraArgs.includes("--no-extensions"));
    assert(!c.extraArgs.join().includes("webui-tools-extension"));
  }
  await assert.rejects(s.spawnAgents("s", dir, null, { prompt: "x" }), /并发/);
  clients[0].emit("event", { type: "agent_settled" });
  await s.spawnAgents("s", dir, null, { id: "z", prompt: "ok" });
  assert(!clients[0].alive);
  await s.sendToAgent("s", dir, "x", "hold", { wait: false });
  assert.equal(calls[0].sessionFile, calls[3].sessionFile);
  const next = await s.abortAgent("s", "x");
  assert.equal(next?.activeCount, 1);
  assert(clients[1].alive);
  // 批量中止不得覆盖已完成代理的 done 终态
  const bulk = await s.abortAgent("s");
  assert.equal(bulk?.agents.find((a) => a.id === "z")?.status, "done");
  const cold = new SwarmService(opts);
  const restored = await cold.getSnapshot("s");
  assert.equal(restored?.agents[1].status, "aborted");
  assert.equal(restored?.agents.find((a) => a.id === "z")?.status, "done");
  assert(!restored?.agents.some((a) => a.processAlive));
  await cold.disposeAll();
});
test("任务板", async (t) => {
  const { service: s } = setup(t);
  await s.updateBoard("s", "add", { id: "t", title: "任务" });
  await assert.rejects(s.updateBoard("s", "add", { id: "t", title: "重复" }));
  assert.equal((await s.updateBoard("s", "update", { id: "t", status: "done" })).board[0].status, "done");
  assert.equal((await s.updateBoard("s", "remove", { id: "t" })).board.length, 0);
});
test("Git 隔离、合并与冲突", async (t) => {
  const { service: s } = setup(t),
    repo = temp(t);
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args]);
  git("init", "-q");
  const file = join(repo, "f");
  fs.writeFileSync(file, "base\n");
  git("add", "f");
  git("-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "-qm", "base");
  const snap = await s.spawnAgents("s", repo, null, {
    id: "a",
    prompt: "ok",
    workspaceMode: "worktree",
    permission: "workspace_write",
  });
  const tree = snap.agents[0].worktreePath!;
  fs.writeFileSync(join(tree, "f"), "new\n");
  fs.writeFileSync(join(tree, "extra"), "data");
  assert.match((await s.diffWorktree("s", "a")).diff, /\+new/);
  assert.equal(fs.readFileSync(file, "utf8"), "base\n");
  fs.writeFileSync(file, "conflict\n");
  await assert.rejects(s.mergeWorktree("s", "a"));
  assert.equal(fs.readFileSync(file, "utf8"), "conflict\n");
  assert(!fs.existsSync(join(repo, "extra")));
  fs.writeFileSync(file, "base\n");
  fs.symlinkSync(file, join(tree, "link"));
  await assert.rejects(s.mergeWorktree("s", "a"));
  fs.unlinkSync(join(tree, "link"));
  assert.deepEqual((await s.mergeWorktree("s", "a")).mergedFiles, ["f", "extra"]);
  assert.equal(fs.readFileSync(file, "utf8"), "new\n");
  assert.equal(fs.readFileSync(join(repo, "extra"), "utf8"), "data");
  await s.cleanupWorktree("s", "a");
  assert(!fs.existsSync(tree));
  // 验证子代理在独立工作树内提交 commit 后，diff 与 merge 仍基于基准提交保留改动
  const snapCommit = await s.spawnAgents("s", repo, null, {
    id: "c",
    prompt: "commit",
    workspaceMode: "worktree",
    permission: "workspace_write",
  });
  const cTree = snapCommit.agents.find((a) => a.id === "c")!.worktreePath!;
  fs.writeFileSync(join(cTree, "f"), "committed\n");
  execFileSync("git", ["-C", cTree, "add", "f"]);
  execFileSync("git", ["-C", cTree, "-c", "user.name=test", "-c", "user.email=test@example.invalid", "commit", "-qm", "subagent"]);
  assert.match((await s.diffWorktree("s", "c")).diff, /\+committed/);
  fs.writeFileSync(file, "base\n");
  assert.deepEqual((await s.mergeWorktree("s", "c")).mergedFiles, ["f"]);
  assert.equal(fs.readFileSync(file, "utf8"), "committed\n");
  await s.cleanupWorktree("s", "c");
});
test("HTTP 配置、快照、详情、中止和内部鉴权", async (t) => {
  const { dir, service } = setup(t);
  await service.spawnAgents("s", dir, null, { id: "a", prompt: "ok" });
  await service.disposeAll();
  const server = await createWebUiServer({ agentDir: dir, port: 0, enableAutoUpdateTimer: false });
  try {
    const request = async (path: string, body?: object) => {
      const res = await fetch(
        server.url + "/api/" + path,
        body ? { method: "POST", body: JSON.stringify(body) } : {},
      );
      assert.equal(res.status, 200);
      return res.json();
    };
    assert.equal((await request("system/swarm")).idleReapSec, 30);
    assert.equal((await request("system/swarm", { idleReapSec: 12 })).idleReapSec, 12);
    const base = "sessions/s/swarm";
    assert.equal((await request(base)).agents.length, 1);
    assert.equal((await request(base + "/agents/a")).agent.id, "a");
    assert.equal((await request(base + "/agents/a/abort", {})).agents[0].status, "done");
    for (const token of ["", "wrong"])
      assert.equal(
        (
          await fetch(server.url + "/api/internal/swarm", {
            method: "POST",
            headers: token ? { "x-webui-internal-token": token } : {},
          })
        ).status,
        401,
      );
  } finally {
    await server.close();
  }
});
test("命令展开不修改原消息", () => {
  for (const content of [
    "/swarm",
    "/swarm task",
    [{ type: "image" }, { type: "text", text: "/swarm\ntask" }],
  ]) {
    const input = [{ role: "user", content }],
      copy = structuredClone(input),
      out = expandSwarmUserMessages(input);
    assert(out.changed);
    assert.deepEqual(copy, input);
    assert(!expandSwarmUserMessages(out.messages).changed);
  }
});
test("真实 pi 命令与只读参数", async (t) => {
  const cwd = temp(t);
  const probe = spawnSync("pi", ["--version"]);
  if ((probe.error as NodeJS.ErrnoException)?.code === "ENOENT") return t.skip("未安装 pi");
  assert.equal(probe.status, 0);
  for (const extraArgs of [
    ["-e", resolve("dist/src/server/webui-tools-extension.js")],
    ["--tools", "read,grep,find,ls", "--no-mcp", "--no-extensions"],
  ]) {
    const client = new PiRpcClient({
      cwd,
      noSession: true,
      extraArgs,
      extraEnv: { PI_CODING_AGENT_DIR: cwd, PI_WEBUI_AGENT_DIR: cwd },
    });
    try {
      client.start();
      const res = await client.sendCommand("get_commands", {}, 15000);
      assert(res.success, client.getStderrTail());
      const names = (res.data as { commands: { name: string }[] }).commands.map((c) => c.name);
      if (extraArgs[0] === "-e")
        for (const name of ["swarm", "plan", "grill-me"])
          assert(names.includes(name), client.getStderrTail());
      assert.doesNotMatch(client.getStderrTail(), /error|failed to load|unknown option/i);
    } finally {
      await client.gracefulClose();
    }
  }
});
test("空闲回收保留会话文件与活动代理", async (t) => {
  const { dir, opts, clients, calls } = setup(t);
  let now = 0;
  const s = new SwarmService({ ...opts, nowMs: () => now, reaperIntervalMs: 5 });
  t.after(() => s.disposeAll());
  await s.spawnAgents(
    "s",
    dir,
    null,
    [
      { id: "a", prompt: "ok" },
      { id: "b", prompt: "hold" },
    ],
    { wait: false },
  );
  fs.writeFileSync(calls[0].sessionFile, "test");
  clients[1].emit("event", {
    type: "message_update",
    assistantMessageEvent: { type: "text_delta", delta: "进度" },
  });
  assert.equal((await s.getAgentDetail("s", "b")).messages.length, 1);
  now = 30000;
  await new Promise((r) => setTimeout(r, 40));
  assert(!clients[0].alive && clients[1].alive);
  assert.equal(fs.readFileSync(calls[0].sessionFile, "utf8"), "test");
  await s.cleanupSession("s");
  assert.equal(await s.getSnapshot("s"), null);
});

test("乱序工具结果保留最新历史和线程快照", async (t) => {
  const { dir, service } = setup(t);
  const first = await service.updateBoard("s", "add", { id: "t", title: "任务" });
  const second = await service.updateBoard("s", "update", { id: "t", status: "done" });
  const worker = {
    activeTools: {},
    latestSwarm: null,
    widgets: {},
    availableThinkingLevels: [],
    queue: { steering: [], followUp: [] },
    pendingUiRequests: [],
  };
  const entries: unknown[] = [{ type: "session", id: "s", cwd: dir, timestamp: first.updatedAt }];
  let parentId: string | null = null;
  for (const snapshot of [second, first]) {
    const call = String(snapshot.revision);
    const result = {
      role: "toolResult",
      toolCallId: call,
      content: [],
      details: { kind: "swarm", action: "board", snapshot },
    };
    entries.push(
      {
        type: "message",
        id: "a" + call,
        parentId,
        message: {
          role: "assistant",
          content: [{ type: "toolCall", id: call, name: "swarm", arguments: {} }],
        },
      },
      { type: "message", id: "b" + call, parentId: "a" + call, message: result },
    );
    parentId = "b" + call;
    WorkerPool.prototype["applyEventToSnapshot"](worker as never, {
      type: "tool_execution_end",
      toolCallId: call,
      result,
    });
  }
  const file = join(dir, "test.jsonl");
  fs.writeFileSync(file, entries.map((e) => JSON.stringify(e) + "\n").join(""));
  const history = await readSessionHistory(file);
  assert.equal(history.swarm?.revision, 2);
  const msg = history.messages[0];
  assert(msg.role === "assistant");
  assert.equal(msg.tools[0].swarmSnapshot?.revision, 2);
  const thread = WorkerPool.prototype["buildSnapshot"](worker as never);
  assert.equal(thread.swarm?.revision, 2);
  assert.notEqual(thread.swarm, worker.latestSwarm);
});
