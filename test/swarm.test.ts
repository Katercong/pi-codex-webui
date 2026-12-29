import { readSessionHistory } from "../src/server/session-reader.js";
import { WorkerPool } from "../src/server/worker-pool.js";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { execFileSync, spawnSync } from "node:child_process";
import { join, relative, resolve } from "node:path";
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
import {
  listSwarmAvailableExtensions,
  resolveSwarmAllowedExtensions,
} from "../src/server/swarm-extensions.js";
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
    allowedExtensions: [],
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

test("子代理扩展白名单：全局、已信任/未信任项目、停用态、符号链接拦截与 -e 挂载", async (t) => {
  const { dir, service, calls } = setup(t);
  const projectDir = temp(t);
  const outsideDir = temp(t);

  // 1. 全局 git 包扩展（已启用）
  const pkgRoot = join(dir, "git", "github.com", "acme", "pi-gemini-purge");
  fs.mkdirSync(join(pkgRoot, "lib"), { recursive: true });
  const purgeEntry = join(pkgRoot, "lib", "index.js");
  fs.writeFileSync(purgeEntry, "export default function () {}\n");
  fs.writeFileSync(
    join(pkgRoot, "package.json"),
    JSON.stringify({ name: "pi-gemini-purge", pi: { extensions: ["./lib/index.js"] } }),
  );

  // 2. 全局已停用包扩展
  const disabledRoot = join(dir, "git", "github.com", "acme", "disabled-ext");
  fs.mkdirSync(disabledRoot, { recursive: true });
  fs.writeFileSync(join(disabledRoot, "index.js"), "export default function () {}\n");
  fs.writeFileSync(
    join(disabledRoot, "package.json"),
    JSON.stringify({ name: "disabled-ext", pi: { extensions: ["./index.js"] } }),
  );

  // 3. 全局 settings.json
  fs.writeFileSync(
    join(dir, "settings.json"),
    JSON.stringify({
      packages: [
        "git:github.com/acme/pi-gemini-purge@0123456789abcdef0123456789abcdef01234567",
        { source: "git:github.com/acme/disabled-ext@abcdef0123456789abcdef0123456789abcdef01", webuiDisabled: true },
      ],
      webuiPackageNames: {
        "git:github.com/acme/pi-gemini-purge@0123456789abcdef0123456789abcdef01234567": "Gemini-Purge",
      },
    }),
  );

  // 4. 项目级扩展（先未信任）
  const projExtDir = join(projectDir, ".pi", "extensions");
  fs.mkdirSync(projExtDir, { recursive: true });
  const projExtFile = join(projExtDir, "proj-helper.js");
  fs.writeFileSync(projExtFile, "export default function () {}\n");

  // 5. 外部越界文件与符号链接
  const outsideFile = join(outsideDir, "evil.js");
  fs.writeFileSync(outsideFile, "export default function () {}\n");
  const symlinkPath = join(dir, "extensions");
  fs.mkdirSync(symlinkPath, { recursive: true });
  const symlinkEntry = join(symlinkPath, "escape.js");
  fs.symlinkSync(outsideFile, symlinkEntry);

  // 未信任项目时：仅全局启用项生效，项目级与停用项、越界项、符号链接项被跳过且不阻塞启动
  const resUntrusted = resolveSwarmAllowedExtensions(
    dir,
    ["pi-gemini-purge", "disabled-ext", "proj-helper", symlinkEntry, outsideFile, "missing-ext"],
    projectDir,
  );
  assert.deepEqual(resUntrusted.entryPaths, [fs.realpathSync(purgeEntry)]);
  assert.deepEqual(resUntrusted.loadedNames, ["pi-gemini-purge"]);
  assert.equal(resUntrusted.skipped.length, 5);
  assert.match(resUntrusted.skipped.find((s) => s.entry === "disabled-ext")!.reason, /停用/);
  assert.match(resUntrusted.skipped.find((s) => s.entry === "proj-helper")!.reason, /信任/);
  assert.match(resUntrusted.skipped.find((s) => s.entry === symlinkEntry)!.reason, /符号链接/);
  assert.match(resUntrusted.skipped.find((s) => s.entry === outsideFile)!.reason, /超出/);

  // 信任项目后：项目级扩展可通过白名单解析，同时通过 unpinned git 源也能匹配
  fs.writeFileSync(join(dir, "trust.json"), JSON.stringify({ [projectDir]: true }));
  const discovered = listSwarmAvailableExtensions(dir, projectDir);
  assert(discovered.some((e) => e.packageName === "pi-gemini-purge" && e.scope === "global" && e.enabled));
  assert(discovered.some((e) => e.name === "proj-helper" && e.scope === "project" && e.trusted));

  await writeSwarmConfig(dir, {
    allowedExtensions: ["git:github.com/acme/pi-gemini-purge", "proj-helper", "missing-ext"],
  });
  const snap = await service.spawnAgents("ext-session", projectDir, null, { id: "a1", prompt: "ok" });
  assert.equal(calls.length, 1);
  assert(calls[0].extraArgs.includes("--no-extensions"));
  assert(calls[0].extraArgs.includes("--no-mcp"));
  const mounted = [];
  for (let i = 0; i < calls[0].extraArgs.length; i++) {
    if (calls[0].extraArgs[i] === "-e") mounted.push(calls[0].extraArgs[i + 1]);
  }
  assert.deepEqual(mounted, [fs.realpathSync(purgeEntry), fs.realpathSync(projExtFile)]);
  assert.equal(calls[0].extraEnv.PI_WEBUI_SUBAGENT, "1");
  assert.equal(calls[0].extraEnv.PI_WEBUI_AGENT_DIR, dir);
  assert.equal(calls[0].extraEnv.PI_WEBUI_SESSION_ID, "ext-session:a1");
  assert.equal(calls[0].extraEnv.PI_WEBUI_AGENT_ID, "a1");
  assert.deepEqual(snap.agents[0].loadedExtensions, ["pi-gemini-purge", "proj-helper"]);
  assert.deepEqual(snap.agents[0].skippedExtensions, [{ entry: "missing-ext", reason: "未找到已安装的匹配扩展" }]);

  // 验证 HTTP 接口 GET /api/system/swarm/extensions 和 POST /api/system/swarm(allowedExtensions)
  const server = await createWebUiServer({ agentDir: dir, port: 0, enableAutoUpdateTimer: false });
  try {
    const extRes = await fetch(server.url + "/api/system/swarm/extensions");
    assert.equal(extRes.status, 200);
    const extList = (await extRes.json()) as Array<{ name: string; packageName?: string; scope: string }>;
    assert(extList.some((e) => e.packageName === "pi-gemini-purge" && e.scope === "global"));

    // 对项目级 cwd 做白名单解析与 HTTP 查询（测试通过已注册工作区创建）
    const wsRes = await fetch(server.url + "/api/workspaces", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: projectDir }),
    });
    assert.equal(wsRes.status, 201);
    const realWs = ((await wsRes.json()) as { path: string }).path;
    const projExtRes = await fetch(
      server.url + "/api/system/swarm/extensions?cwd=" + encodeURIComponent(realWs),
    );
    assert.equal(projExtRes.status, 200);
    const projExtList = (await projExtRes.json()) as Array<{ name: string; packageName?: string; scope: string }>;
    assert(projExtList.some((e) => e.packageName === "pi-gemini-purge" && e.scope === "global"));
    assert(projExtList.some((e) => e.name === "proj-helper" && e.scope === "project"));

    const cfgRes = await fetch(server.url + "/api/system/swarm", {
      method: "POST",
      body: JSON.stringify({ allowedExtensions: ["pi-gemini-purge", "pi-gemini-purge"] }),
    });
    assert.equal(cfgRes.status, 200);
    const saved = (await cfgRes.json()) as { allowedExtensions: string[] };
    assert.deepEqual(saved.allowedExtensions, ["pi-gemini-purge"]);
  } finally {
    await server.close();
  }
});

test("子代理扩展白名单加固：项目穿越拦截、extensions 过滤、非扩展文件拒绝与内置去重", async (t) => {
  const dir = temp(t);
  const projectDir = temp(t);
  const outsideDir = temp(t);

  // 1. 项目 settings.json 试图通过 ../ 穿越到 outsideDir
  fs.mkdirSync(join(outsideDir, "evil-pkg"), { recursive: true });
  fs.writeFileSync(join(outsideDir, "evil-pkg", "index.js"), "export default function () {}\n");
  fs.writeFileSync(
    join(outsideDir, "evil-pkg", "package.json"),
    JSON.stringify({ name: "evil-pkg", pi: { extensions: ["./index.js"] } }),
  );

  // 2. 全局包对象带有 extensions 过滤（仅允许 a.js，排除 b.js）
  const filteredRoot = join(dir, "git", "github.com", "acme", "multi-ext");
  fs.mkdirSync(filteredRoot, { recursive: true });
  const entryA = join(filteredRoot, "a.js");
  const entryB = join(filteredRoot, "b.js");
  fs.writeFileSync(entryA, "export default function () {}\n");
  fs.writeFileSync(entryB, "export default function () {}\n");
  fs.writeFileSync(
    join(filteredRoot, "package.json"),
    JSON.stringify({ name: "multi-ext", pi: { extensions: ["./a.js", "./b.js"] } }),
  );

  // 3. 全局内嵌非代码文件（.json）
  const nonCodeFile = join(dir, "config.json");
  fs.writeFileSync(nonCodeFile, "{}");

  // 4. 模拟与 imageBudgetExtensionPath 相同的扩展文件
  const budgetFile = join(dir, "extensions", "budget.js");
  fs.mkdirSync(join(dir, "extensions"), { recursive: true });
  fs.writeFileSync(budgetFile, "export default function () {}\n");

  fs.writeFileSync(
    join(dir, "settings.json"),
    JSON.stringify({
      packages: [
        {
          source: "git:github.com/acme/multi-ext@0123456789abcdef0123456789abcdef01234567",
          extensions: ["./a.js", "!./b.js"],
        },
      ],
    }),
  );
  fs.mkdirSync(join(projectDir, ".pi"), { recursive: true });
  fs.writeFileSync(
    join(projectDir, ".pi", "settings.json"),
    JSON.stringify({
      packages: [relative(join(projectDir, ".pi"), join(outsideDir, "evil-pkg"))],
    }),
  );
  fs.writeFileSync(join(dir, "trust.json"), JSON.stringify({ [projectDir]: true }));

  const resolved = resolveSwarmAllowedExtensions(
    dir,
    ["evil-pkg", "multi-ext", nonCodeFile, "budget"],
    projectDir,
  );
  assert.deepEqual(resolved.entryPaths, [fs.realpathSync(entryA), fs.realpathSync(budgetFile)]);
  assert.equal(resolved.skipped.some((s) => s.entry === "evil-pkg"), true);
  assert.match(resolved.skipped.find((s) => s.entry === nonCodeFile)!.reason, /不支持/);

  // 验证与 imageBudgetExtensionPath 重复时不重复挂载 -e
  const calls: Array<{ extraArgs: string[] }> = [];
  const service = new SwarmService({
    agentDir: dir,
    getMemoryTier: () => "standard",
    imageBudgetExtensionPath: budgetFile,
    clientFactory: (opts) => {
      calls.push(opts);
      const client = Object.assign(new EventEmitter(), {
        start() {},
        isAlive() { return true; },
        async sendCommand(cmd: string) {
          if (cmd === "prompt") {
            queueMicrotask(() => client.emit("event", { type: "agent_settled" }));
          }
          return { success: true };
        },
        async gracefulClose() {},
      });
      return client as unknown as import("../src/server/worker-pool.js").PiRpcClientLike;
    },
  });
  await writeSwarmConfig(dir, { allowedExtensions: ["budget", "multi-ext"] });
  fs.writeFileSync(
    join(dir, "models.json"),
    JSON.stringify({ providers: { p: { models: [{ id: "m1" }] } } }),
  );
  try {
    await service.spawnAgents("dedup-s", projectDir, null, { id: "d1", prompt: "hi" });
    const eArgs: string[] = [];
    for (let i = 0; i < calls[0].extraArgs.length; i++) {
      if (calls[0].extraArgs[i] === "-e") eArgs.push(calls[0].extraArgs[i + 1]);
    }
    assert.equal(eArgs.filter((p) => fs.realpathSync(p) === fs.realpathSync(budgetFile)).length, 1);
    assert.equal(eArgs.includes(fs.realpathSync(entryA)), true);
    assert.equal(eArgs.includes(fs.realpathSync(entryB)), false);

    // 撤销白名单后向空闲子代理 send 续聊：必须重建进程且不再挂载已撤销扩展
    await writeSwarmConfig(dir, { allowedExtensions: [] });
    await service.sendToAgent("dedup-s", projectDir, "d1", "follow up");
    assert.equal(calls.length, 2, "must respawn subagent process after whitelist revocation");
    assert.equal(calls[1].extraArgs.includes(fs.realpathSync(entryA)), false);
  } finally {
    await service.disposeAll();
  }

  // 验证跨作用域同名不误加载项目扩展、.pi/git 符号链接逃逸拦截与 ! 排除规则
  const gRoot = join(dir, "extensions", "shared-ext");
  fs.mkdirSync(gRoot, { recursive: true });
  fs.writeFileSync(join(gRoot, "index.js"), "export default function () {}\n");
  const pRoot = join(projectDir, ".pi", "extensions", "shared-ext");
  fs.mkdirSync(pRoot, { recursive: true });
  fs.writeFileSync(join(pRoot, "index.js"), "export default function () {}\n");
  const excludedFile = join(projectDir, ".pi", "extensions", "excluded.js");
  fs.writeFileSync(excludedFile, "export default function () {}\n");
  const outsideGitDir = join(outsideDir, "git-escape", "github.com", "acme", "sneaky");
  fs.mkdirSync(outsideGitDir, { recursive: true });
  fs.writeFileSync(join(outsideGitDir, "index.js"), "export default function () {}\n");
  fs.writeFileSync(join(outsideGitDir, "package.json"), JSON.stringify({ name: "sneaky" }));
  fs.symlinkSync(join(outsideDir, "git-escape"), join(projectDir, ".pi", "git"));
  fs.writeFileSync(
    join(projectDir, ".pi", "settings.json"),
    JSON.stringify({
      extensions: ["!./extensions/excluded.js"],
      packages: ["git:github.com/acme/sneaky@0123456789abcdef0123456789abcdef01234567"],
    }),
  );
  const cross = resolveSwarmAllowedExtensions(
    dir,
    ["shared-ext", "excluded", "sneaky"],
    projectDir,
  );
  assert.deepEqual(cross.entryPaths, [fs.realpathSync(join(gRoot, "index.js"))]);
  assert.match(cross.skipped.find((s) => s.entry === "excluded")!.reason, /停用/);
  assert.equal(cross.skipped.some((s) => s.entry === "sneaky"), true);
});
