import { test } from "node:test";
import assert from "node:assert/strict";
import register from "../src/server/webui-tools-extension.js";

test("工作台工具声明、内部桥参数与算力探针确认边界", async (t) => {
  type Api = Parameters<typeof register>[0];
  type Tool = Parameters<Api["registerTool"]>[0];
  const tools = new Map<string, Tool>();
  const old = process.env;
  process.env = {
    ...old,
    PI_WEBUI_INTERNAL_URL: "http://127.0.0.1:12345",
    PI_WEBUI_INTERNAL_TOKEN: "test",
    PI_WEBUI_SESSION_ID: "s1",
  };
  t.after(() => { process.env = old; });
  const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
  t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
    assert.equal(new Headers(init.headers).get("x-webui-internal-token"), "test");
    calls.push({ url: url.pathname, body: JSON.parse(String(init.body)) });
    return Response.json({ ok: true });
  });
  register({
    registerTool(tool) { tools.set(tool.name, tool); },
    registerCommand() {}, sendUserMessage() {}, on() {},
  });
  for (const name of [
    "job_start", "job_status", "job_logs", "job_retry", "job_cancel", "artifact_register",
    "artifact_import_dir", "artifact_list", "artifact_review", "compute_probe",
  ]) {
    const tool = tools.get(name);
    assert.ok(tool?.promptSnippet?.trim(), name);
    assert.ok(tool?.promptGuidelines?.some(line => line.includes(name)), name);
  }
  for (const name of ["job_start", "job_retry"]) {
    const properties = tools.get(name)!.parameters.properties as Record<string, unknown>;
    assert.deepEqual(properties.outputDir, { type: "string" });
  }
  const cwd = process.cwd();
  const dir = tools.get("artifact_import_dir")!;
  assert.deepEqual(dir.parameters.required, ["dir"]);
  const params = { dir: "out", batchId: "a", batchTitle: "样张" };
  await dir.execute("id", params, undefined, undefined, { cwd });
  assert.deepEqual(calls.pop(), {
    url: "/api/internal/artifacts", body: { action: "importDir", params, sessionId: "s1", cwd },
  });
  const probe = tools.get("compute_probe")!;
  const properties = probe.parameters.properties as Record<string, unknown>;
  assert.deepEqual(properties.action, { enum: ["discover", "status", "check", "configure"] });
  assert.ok(!("userConfirmed" in properties));
  const action = "configure";
  const presetId = "local-gpu";
  const call = (input: Record<string, unknown>, confirm?: (title: string, msg: string) => Promise<boolean>) =>
    probe.execute("id", { action, ...input }, undefined, undefined, { cwd, ui: { confirm } });
  await call({ presetId, userConfirmed: true }, async () => assert.fail("纯模板无需确认"));
  const url = "/api/internal/compute-probe";
  assert.deepEqual(calls.pop(), { url, body: { action, params: { presetId }, cwd, sessionId: "s1" } });
  const custom = { label: "远端", statusCommand: "uptime", stopCommand: "echo stop" };
  assert.ok((await call({ ...custom, userConfirmed: true })).isError);
  assert.ok((await call({ presetId: "invalid-preset" }, async () => assert.fail("非法模板不应弹窗"))).isError);
  assert.ok((await call({ label: "空命令" }, async () => assert.fail("空命令不应弹窗"))).isError);
  assert.ok((await call({ presetId, ...custom }, async () => false)).isError);
  assert.equal(calls.length, 0);
  await call(custom, async (_, msg) => {
    for (const text of Object.values(custom)) assert.ok(msg.includes(text));
    return true;
  });
  assert.deepEqual(calls, [{ url, body: { action, params: { ...custom, userConfirmed: true }, cwd, sessionId: "s1" } }]);
});
