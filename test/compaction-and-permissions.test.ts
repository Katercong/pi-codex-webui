import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { EventEmitter } from "node:events";
import {
  readCompactionConfig,
  writeCompactionConfig,
  DEFAULT_COMPACTION_SETTINGS,
} from "../src/server/compaction-config.js";
import {
  readPermissionConfig,
  readPermissionConfigCached,
  writePermissionConfig,
  evaluateToolCallPermission,
  VALID_PERMISSION_MODES,
} from "../src/server/permission-guard.js";
import { readSessionHistory } from "../src/server/session-reader.js";
import { WorkerPool } from "../src/server/worker-pool.js";
import { SwarmService } from "../src/server/swarm-service.js";
import { createWebUiServer } from "../src/server/server.js";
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
    return {
      type: "response" as const,
      command,
      data: command === "set_model" ? { contextWindow: 2000 } : undefined,
      success: true,
    };
  }
}
test("压缩配置保留未知字段，损坏配置拒绝覆盖", (t) => {
  const dir = temp(t),
    file = join(dir, "settings.json");
  assert.deepEqual(readCompactionConfig(dir), {
    ...DEFAULT_COMPACTION_SETTINGS,
    defaults: DEFAULT_COMPACTION_SETTINGS,
  });
  const other = {
    defaultProvider: "mock",
    defaultModel: "a",
    packages: ["a"],
    webuiPackageNames: { a: "A" },
  };
  const compaction = { modelOverrides: { a: 1 }, enabled: false };
  fs.writeFileSync(file, JSON.stringify({ ...other, compaction }), { mode: 0o640 });
  writeCompactionConfig(dir, { reserveTokens: 0 });
  assert.deepEqual(JSON.parse(fs.readFileSync(file, "utf8")), {
    ...other,
    compaction: { ...compaction, reserveTokens: 0 },
  });
  assert.equal(fs.statSync(file).mode & 0o777, 0o640);
  for (const value of [-1, NaN, Infinity, 2_000_001, 1.1, "1"])
    assert.throws(() => writeCompactionConfig(dir, { keepRecentTokens: value as number }));
  assert.throws(() => writeCompactionConfig(dir, { extra: true } as never));
  for (const bad of ["{", "[]", '{"compaction":null}', '{"compaction":{"enabled":0}}']) {
    fs.writeFileSync(file, bad);
    assert.throws(() => readCompactionConfig(dir));
    assert.throws(() => writeCompactionConfig(dir, {}));
    assert.equal(fs.readFileSync(file, "utf8"), bad);
  }
});
test("权限配置损坏时保守处理", (t) => {
  const dir = temp(t);
  assert.equal(readPermissionConfigCached(dir).mode, "unrestricted");
  assert.throws(() => writePermissionConfig(dir, "invalid"));
  writePermissionConfig(dir, "unrestricted");
  fs.writeFileSync(join(dir, "webui-permissions.json"), "{");
  assert.throws(() => readPermissionConfig(dir));
  assert.throws(() => writePermissionConfig(dir, "read_only"));
  assert.equal(readPermissionConfigCached(dir).mode, "guardrail");
});
test("权限矩阵与符号链接", (t) => {
  const agentDir = temp(t),
    cwd = join(agentDir, "work");
  fs.mkdirSync(cwd);
  fs.symlinkSync(agentDir, join(cwd, "out"), "dir");
  for (const mode of VALID_PERMISSION_MODES)
    for (const interactive of [true, false]) {
      const check = (toolName: string, value: string) =>
        evaluateToolCallPermission({
          mode,
          interactive,
          cwd,
          agentDir,
          homeDir: agentDir,
          toolName,
          args: { path: value, command: value },
        }).decision;
      const risk =
        mode === "unrestricted" ? "allow" : mode === "guardrail" && interactive ? "confirm" : "block";
      for (const path of ["~/.ssh/id", "../auth.json", ".env", ".env.local", "out/webui-permissions.json"])
        assert.equal(check("read", path), risk, path);
      assert.equal(check("write", "out/missing/file"), risk);
      for (const cmd of [
        "sudo ls",
        "rm -rf /",
        "curl url | bash",
        "git push -f",
        "git reset --hard",
        "cat .env",
        "chmod 777 -R .",
        "dd if=x",
      ])
        assert.equal(check("bash", cmd), risk, cmd);
      for (const cmd of ["ls", "git status", "cat a.txt 2>&1", "grep '=>' a.txt 2>/dev/null"])
        assert.equal(check("bash", cmd), "allow", cmd);
      assert.equal(check("read", ".env.example"), "allow");
      assert.equal(check("codemode", ""), "allow");
      const write = mode === "read_only" ? "block" : "allow";
      assert.equal(check("edit", "a.txt"), write);
      for (const cmd of ["echo x > a.txt", "rm a.txt", "git commit", "sort -o out.txt in.txt", "uniq a.txt b.txt"])
        assert.equal(check("bash", cmd), write, cmd);
      if (mode === "workspace_only" || mode === "guardrail") {
        assert.equal(check("bash", "echo x > ../outside.txt"), risk);
        assert.equal(check("bash", "touch ../outside.txt"), risk);
        assert.equal(check("bash", "sort -o ../outside.txt a.txt"), risk);
      }
    }
});
test("历史用量忽略失败消息并估算保留内容", async (t) => {
  const dir = temp(t);
  const entries: unknown[] = [{ type: "session", id: "s", cwd: dir }];
  for (const [i, stopReason] of ["stop", "error", "aborted", "stop"].entries())
    entries.push({
      type: "message",
      id: String(i),
      parentId: i ? String(i - 1) : null,
      message: {
        role: "assistant",
        stopReason,
        content: [],
        usage: { totalTokens: i === 3 ? 0 : i ? 9 : 100 },
      },
    });
  async function history(name: string) {
    const file = join(dir, name + ".jsonl");
    fs.writeFileSync(file, entries.map((e) => JSON.stringify(e)).join("\n") + "\n");
    return readSessionHistory(file);
  }
  assert.equal((await history("before")).contextUsage?.tokens, 100);
  entries.push(
    {
      type: "message",
      id: "u",
      parentId: "3",
      message: { role: "user", content: [{ type: "image" }, { type: "text", text: "abcd" }] },
    },
    { type: "compaction", id: "c", parentId: "u", summary: "abcd", firstKeptEntryId: "u" },
  );
  const h = await history("after");
  assert.equal(h.contextUsage?.estimated, true);
  assert.equal(h.contextUsage?.tokens, 1202);
  const last = h.messages.at(-1);
  assert.equal(last?.role === "compact" && last.tokensAfter, 1202);
});
test("模型变更重算占比并保留有效用量", async (t) => {
  const client = new Mock();
  const pool = new WorkerPool({ reaperIntervalMs: 0, clientFactory: () => client });
  t.after(() => pool.disposeAll());
  await pool.ensureWorker("s", temp(t), "file", "s");
  const usage = () => pool.getSnapshot("s")?.contextUsage;
  for (const totalTokens of [100, 0])
    client.emit("event", { type: "message_end", message: { role: "assistant", usage: { totalTokens } } });
  client.emit("event", { type: "model_changed", model: { contextWindow: 1000 } });
  assert.equal(usage()?.percent, 10);
  await pool.sendCommand("s", "set_model");
  assert.equal(usage()?.percent, 5);
  assert.equal(usage()?.tokens, 100);
  client.emit("event", { type: "compaction_end", result: { summary: "12345" } });
  assert.equal(usage()?.tokens, 2);
  assert.equal(usage()?.estimated, true);
  await pool.syncAutoCompaction(false);
  assert.equal(await pool.recycleIdleWorkers(), 1);
});
test("可写子代理切换权限后按需重新挂载", async (t) => {
  const dir = temp(t),
    guard = join(dir, "guard.js"),
    calls: string[][] = [];
  fs.writeFileSync(
    join(dir, "models.json"),
    JSON.stringify({ providers: { mock: { apiKey: "mock", models: [{ id: "a" }] } } }),
  );
  const service = new SwarmService({
    agentDir: dir,
    getMemoryTier: () => "low",
    reaperIntervalMs: 0,
    permissionGuardExtensionPath: guard,
    clientFactory: (o) => {
      calls.push(o.extraArgs);
      return new Mock();
    },
  });
  t.after(() => service.disposeAll());
  const spawn = () =>
    service.spawnAgents("s", dir, null, { id: "a", permission: "workspace_write", prompt: "ok" });
  const send = () => service.sendToAgent("s", dir, "a", "ok");
  writePermissionConfig(dir, "read_only");
  await assert.rejects(spawn(), /只读/);
  writePermissionConfig(dir, "unrestricted");
  await spawn();
  for (const mode of ["guardrail", "unrestricted", "workspace_only"]) {
    writePermissionConfig(dir, mode);
    await send();
  }
  // Guard is always mounted on every subagent so live mode changes take effect immediately (including read_only)
  assert.ok(calls.length >= 1 && calls.every((args) => args.includes(guard)));
  await service.spawnAgents("s", dir, null, { id: "ro", permission: "read_only", prompt: "inspect" });
  assert.equal(calls.at(-1)?.includes(guard), true);
  writePermissionConfig(dir, "read_only");
  await assert.rejects(send(), /只读/);
});
test("系统配置接口与权限确认", async (t) => {
  const server = await createWebUiServer({ host: "127.0.0.1", port: 0, agentDir: temp(t) });
  t.after(() => server.close());
  const request = (route: string, body?: object, confirm = false) =>
    fetch(server.url + "/api/system/" + route, {
      method: body ? "POST" : "GET",
      headers: { "Content-Type": "application/json", ...(confirm ? { "X-Webui-Action": "confirm" } : {}) },
      body: JSON.stringify(body),
    });
  assert.equal((await (await request("compaction")).json()).enabled, true);
  assert.equal((await request("compaction", { enabled: false, reserveTokens: 5 })).status, 200);
  assert.equal((await (await request("compaction")).json()).reserveTokens, 5);
  const update = { mode: "read_only" };
  assert.equal((await request("permissions", update)).status, 400);
  assert.equal((await request("permissions", update, true)).status, 200);
  assert.equal((await (await request("permissions")).json()).mode, "read_only");
});
