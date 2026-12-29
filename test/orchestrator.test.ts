import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import fs from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import {
  readOrchestratorConfig as read,
  readOrchestratorConfigCached as cached,
  writeOrchestratorConfig as write,
} from "../src/server/orchestrator-config.js";
import {
  deriveOrchestratorPhaseFromMessages as phase,
  deriveOrchestratorPhaseFromBranch as branch,
  injectOrchestratorContext as inject,
  isOrchestratorModel,
} from "../src/server/orchestrator-core.js";
import {
  readSessionHistory,
  readSessionIndexEntry,
} from "../src/server/session-reader.js";
import register from "../src/server/webui-tools-extension.js";
import { createWebUiServer } from "../src/server/server.js";
import { PiRpcClient, resolvePiLaunch } from "../src/server/rpc-client.js";
function temp(t: TestContext) {
  const dir = fs.mkdtempSync(join(tmpdir(), "orch-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
const planner = {
    provider: "local",
    modelId: "a",
    thinkingLevel: "high",
  } as const,
  executor = { ...planner, modelId: "b", thinkingLevel: "low" } as const,
  config = { planner, executor };
const virtual = { provider: "orchestrator", modelId: "orchestrator" };
const user = { role: "user", content: "test" },
  exit = { role: "toolResult", toolName: "exit_plan_mode" },
  back = { ...exit, toolName: "hand_back_to_planner" };
const message = (message: unknown) => ({ type: "message", message });
test("orchestrator config atomic updates and fail-safe cache", (t) => {
  const d = temp(t),
    p = join(d, "webui-orchestrator.json"),
    empty = { planner: null, executor: null };
  assert.deepEqual(read(d), empty);
  write(d, config);
  assert.equal(fs.statSync(p).mode & 0o777, 0o600);
  assert.deepEqual(cached(d), config);
  const ino = fs.statSync(p).ino;
  write(d, { planner: null });
  assert.notEqual(fs.statSync(p).ino, ino);
  assert.deepEqual(cached(d), { planner: null, executor });
  for (const patch of [
    { provider: "orchestrator" },
    { modelId: "orchestrator" },
    { provider: " " },
    { thinkingLevel: "max" },
  ])
    assert.throws(() => write(d, { executor: { ...executor, ...patch } }));
  fs.writeFileSync(p, "{");
  assert.throws(() => read(d));
  assert.throws(() => write(d, config));
  assert.deepEqual(cached(d), empty);
  assert.equal(fs.readFileSync(p, "utf8"), "{");
});
test("phase boundaries and memory-only prompt", () => {
  const messages = [user, exit, { ...back, isError: true }, back, user];
  for (const [i, expected] of [
    "plan",
    "execute",
    "execute",
    "review",
    "plan",
  ].entries()) {
    const slice = messages.slice(0, i + 1);
    assert.equal(phase(slice), expected);
    assert.equal(branch(slice.map(message)), expected);
  }
  const source = structuredClone(messages),
    once = inject(messages, "plan", config);
  assert.deepEqual(messages, source);
  assert.notDeepEqual(once, source);
  assert.deepEqual(inject(once, "plan", config), once);
});
test("virtual routing, tool lifecycle, guard and swarm parent", async (t) => {
  const d = temp(t);
  write(d, config);
  const env = {
    PI_WEBUI_AGENT_DIR: d,
    PI_WEBUI_INTERNAL_URL: "http://127.0.0.1",
    PI_WEBUI_INTERNAL_TOKEN: "test",
  };
  for (const [k, v] of Object.entries(env)) {
    const old = process.env[k];
    process.env[k] = v;
    t.after(() => {
      if (old === undefined) delete process.env[k];
      else process.env[k] = old;
    });
  }
  const hooks: Record<string, any> = {},
    tools: Record<string, any> = {};
  let route: any,
    active = ["read"];
  register({
    on: (k: string, h: unknown) => (hooks[k] = h),
    registerVirtualModel: (m: any) => (route = m.route),
    registerCommand() {},
    sendUserMessage() {},
    registerTool: (t: any) => (tools[t.name] = t),
    getActiveTools: () => active,
    setActiveTools: (a: string[]) => (active = a),
  } as any);
  let messages = [user] as unknown[];
  const ctx = {
    model: virtual,
    sessionManager: { getBranch: () => messages.map(message) },
    modelRegistry: { find: (_: string, id: string) => id },
  };
  hooks.session_start({}, ctx);
  assert.equal(active.length, 3);
  hooks.model_select({}, { model: executor });
  assert.deepEqual(active, ["read"]);
  const call = (toolName: string, input = {}) =>
    hooks.tool_call({ toolName, input }, ctx);
  const first = route({ messages, reason: "user" }, ctx);
  assert.equal(first.model, "a");
  assert.equal(route({ messages, state: first.state }, ctx).state, first.state);
  assert.equal(route({ messages, reason: "direct" }, ctx).model, "b");
  assert.equal(
    route({ messages, reason: "retry", failed: { model: "b" } }, ctx).model,
    "b",
  );
  for (const seq of [[user], [user, exit, back]]) {
    messages = seq;
    for (const name of [
      "write",
      "edit",
      "bash",
      "swarm",
      "hand_back_to_planner",
    ])
      assert.equal(
        (
          await call(name, {
            command: "echo x > file",
            action: "spawn",
            permission: "workspace_write",
          })
        ).block,
        true,
      );
    assert.equal(
      await call("swarm", {
        action: "spawn",
        agents: [{ permission: "read_only" }],
      }),
      undefined,
    );
  }
  messages = [user, exit];
  const next = route(
    { messages, reason: "continuation", state: first.state },
    ctx,
  );
  assert.equal(next.model, "b");
  assert.equal(next.state.handoffCount, 1);
  assert.equal((await call("exit_plan_mode")).block, true);
  let parent: string | undefined;
  t.mock.method(globalThis, "fetch", async (_: unknown, init: RequestInit) => {
    parent = JSON.parse(String(init.body)).parentModel;
    return Response.json({ text: "ok" });
  });
  await tools.swarm.execute("", { action: "models" }, undefined, null, ctx);
  assert.equal(parent, "local/b");
});
test("history keeps selection and physical assistant identity", async (t) => {
  const file = join(temp(t), "s.jsonl"),
    state = {
      phase: "execute",
      activeRole: "executor",
      activeProvider: "local",
      activeModelId: "b",
      handoffCount: 1,
    };
  const entries = [
    { type: "model_change", ...virtual },
    message(user),
    {
      type: "custom",
      customType: "pi.virtual-model-state",
      data: { ...virtual, state },
    },
    message({
      role: "assistant",
      provider: "local",
      model: "b",
      content: "ok",
    }),
  ];
  fs.writeFileSync(
    file,
    [
      { type: "session", id: "s", cwd: "/" },
      ...entries.map((e, i) => ({
        ...e,
        id: String(i),
        parentId: i ? String(i - 1) : null,
      })),
    ]
      .map((x) => JSON.stringify(x))
      .join("\n"),
  );
  const h = await readSessionHistory(file);
  assert.equal(h.model, "orchestrator");
  assert.equal(h.provider, "orchestrator");
  assert.equal((await readSessionIndexEntry(file))?.lastModel, "orchestrator");
  assert.deepEqual(h.orchestratorState, state);
  const a = h.messages.find((m) => m.role === "assistant");
  assert.equal(a?.model, "b");
  assert.equal(a?.provider, "local");
  assert.equal(a?.orchestratorRole, "executor");
});
test("HTTP orchestrator settings", async (t) => {
  const server = await createWebUiServer({
    host: "127.0.0.1",
    port: 0,
    agentDir: temp(t),
  });
  t.after(() => server.close());
  const url = server.url + "/api/system/orchestrator";
  const post = (body: unknown) =>
    fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  assert.equal((await post({ planner: virtual })).status, 400);
  assert.deepEqual(await (await post(config)).json(), config);
  assert.deepEqual(await (await fetch(url)).json(), config);
});
test("offline pi RPC virtual selection", async (t) => {
  if (!resolvePiLaunch()) return t.skip("pi unavailable");
  const dir = temp(t);
  const client = new PiRpcClient({
    cwd: dir,
    noSession: true,
    extraEnv: { PI_CODING_AGENT_DIR: dir, PI_WEBUI_AGENT_DIR: dir },
    extraArgs: [
      "--no-extensions",
      "-e",
      resolve("dist-test/src/server/webui-tools-extension.js"),
    ],
  });
  client.start();
  try {
    const list = await client.sendCommand(
      "get_available_models",
      undefined,
      15000,
    );
    assert.ok(
      (list.data as { models: unknown[] }).models.some(isOrchestratorModel),
    );
    const selected = await client.sendCommand("set_model", virtual);
    assert.ok(selected.success && isOrchestratorModel(selected.data));
    const state = await client.sendCommand("get_state");
    assert.equal(
      typeof (state.data as { thinkingLevel: string }).thinkingLevel,
      "string",
    );
  } finally {
    await client.gracefulClose();
  }
});
