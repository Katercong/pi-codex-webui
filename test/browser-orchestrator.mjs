// Self-contained isolated browser E2E for Orchestrator virtual model mode
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createWebUiServer } from "../dist/src/server/server.js";

const staticDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist/web");
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright-core");

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "pw-orch-"));
const agentDir = path.join(tmp, "agent");
const wsDir = path.join(tmp, "ws");
await fs.mkdir(agentDir, { recursive: true });
await fs.mkdir(wsDir, { recursive: true });

await fs.writeFile(
  path.join(agentDir, "models.json"),
  JSON.stringify(
    {
      providers: {
        mock: {
          name: "Mock Provider",
          api: "openai-completions",
          baseUrl: "http://127.0.0.1:9/v1",
          apiKey: "test-key",
          models: [
            { id: "planner-pro", name: "Planner Pro", reasoning: true, contextWindow: 200000, input: ["text", "image"] },
            { id: "worker-fast", name: "Worker Fast", reasoning: true, contextWindow: 128000, input: ["text"] },
          ],
        },
      },
    },
    null,
    2,
  ),
  "utf8",
);

const srv = await createWebUiServer({
  host: "127.0.0.1",
  port: 0,
  agentDir,
  staticDir,
  enableAutoUpdateTimer: false,
});

const browser = await chromium.launch({ channel: "chrome" });
try {
  const created = await (
    await fetch(`${srv.url}/api/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd: wsDir, title: "编排模式测试" }),
    })
  ).json();

  await fs.appendFile(
    created.filePath,
    [
      JSON.stringify({
        type: "model_change",
        id: "mc-1",
        parentId: null,
        timestamp: "2026-12-29T10:00:00.000Z",
        provider: "orchestrator",
        modelId: "orchestrator",
      }),
      JSON.stringify({
        type: "message",
        id: "u-1",
        parentId: "mc-1",
        timestamp: "2026-12-29T10:00:01.000Z",
        message: { role: "user", content: "规划并实现功能", timestamp: 1 },
      }),
      JSON.stringify({
        type: "custom",
        customType: "pi.virtual-model-state",
        id: "vs-1",
        parentId: "u-1",
        timestamp: "2026-12-29T10:00:02.000Z",
        data: {
          provider: "orchestrator",
          modelId: "orchestrator",
          state: { phase: "plan", activeRole: "planner", activeProvider: "mock", activeModelId: "planner-pro", handoffCount: 0 },
        },
      }),
      JSON.stringify({
        type: "message",
        id: "a-1",
        parentId: "vs-1",
        timestamp: "2026-12-29T10:00:03.000Z",
        message: {
          role: "assistant",
          provider: "mock",
          model: "planner-pro",
          content: [{ type: "text", text: "方案已完成，移交底模。" }],
          stopReason: "stop",
          timestamp: 3,
        },
      }),
      JSON.stringify({
        type: "custom",
        customType: "pi.virtual-model-state",
        id: "vs-2",
        parentId: "a-1",
        timestamp: "2026-12-29T10:00:04.000Z",
        data: {
          provider: "orchestrator",
          modelId: "orchestrator",
          state: { phase: "execute", activeRole: "executor", activeProvider: "mock", activeModelId: "worker-fast", handoffCount: 1 },
        },
      }),
      JSON.stringify({
        type: "message",
        id: "a-2",
        parentId: "vs-2",
        timestamp: "2026-12-29T10:00:05.000Z",
        message: {
          role: "assistant",
          provider: "mock",
          model: "worker-fast",
          content: [{ type: "text", text: "底模已落地修改。" }],
          stopReason: "stop",
          timestamp: 5,
        },
      }),
    ].join("\n") + "\n",
    "utf8",
  );

  const page = await browser.newPage({ viewport: { width: 1440, height: 860 } });
  page.setDefaultTimeout(10_000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));

  let socket;
  let seq = 0;
  await page.routeWebSocket("**/ws", (ws) => {
    socket = ws;
    ws.onMessage((raw) => {
      const msg = JSON.parse(raw);
      if (msg.type === "subscribe") {
        ws.send(JSON.stringify({ type: "subscribed", sessionId: msg.sessionId }));
        ws.send(
          JSON.stringify({
            type: "threadSnapshot",
            sessionId: msg.sessionId,
            seq,
            status: "idle",
            isStreaming: false,
            widgets: {},
            statusMap: {},
            queue: { steering: [], followUp: [] },
          }),
        );
      } else if (msg.type === "setModel") {
        ws.send(
          JSON.stringify({
            type: "commandResult",
            requestId: msg.requestId,
            sessionId: msg.sessionId,
            success: true,
            data: { provider: msg.provider, id: msg.modelId },
          }),
        );
      }
    });
  });

  await page.goto(srv.url);
  await page.locator(".thread-title", { hasText: "编排模式测试" }).click();
  await page.locator(".assistant-col", { hasText: "方案已完成，移交底模。" }).waitFor();

  // Verify history keeps virtual model selection AND displays role badges on each physical reply
  await page.locator(".orch-role-badge.is-planner", { hasText: "主模" }).waitFor();
  await page.locator(".orch-role-badge.is-executor", { hasText: "底模" }).waitFor();
  assert.match(await page.locator(".mt-pill").innerText(), /编排/);

  // Zero native <select>
  assert.equal(await page.locator("select").count(), 0);

  // Open popover -> click "调整主模与底模" -> configure planner & executor -> save & enable
  await page.locator(".mt-pill").click();
  await page.locator(".mt-orch-summary").waitFor();
  await page.getByRole("button", { name: "调整主模与底模" }).click();
  await page.locator(".mt-orch-editor").waitFor();
  await page.locator(".mt-orch-select-btn").nth(0).click();
  await page.locator(".mt-model-row", { hasText: "Planner Pro" }).click();
  await page.locator(".mt-orch-select-btn").nth(1).click();
  await page.locator(".mt-model-row", { hasText: "Worker Fast" }).click();
  await page.getByRole("button", { name: "保存并启用" }).click();

  await page.waitForFunction(() =>
    (document.querySelector(".mt-pill")?.textContent || "").includes("Planner Pro → Worker Fast"),
  );

  // Verify config persisted on server
  const savedCfg = await (await fetch(`${srv.url}/api/system/orchestrator`)).json();
  assert.equal(savedCfg.planner?.modelId, "planner-pro");
  assert.equal(savedCfg.executor?.modelId, "worker-fast");

  // Reload preserves Orchestrator selection and paired pill label
  await page.reload();
  await page.locator(".thread-title", { hasText: "编排模式测试" }).click();
  await page.waitForFunction(() =>
    (document.querySelector(".mt-pill")?.textContent || "").includes("Planner Pro → Worker Fast"),
  );

  // Live entry_appended switches status bar label to 底模执行 · worker-fast
  socket.send(
    JSON.stringify({
      type: "rpcEvent",
      sessionId: created.id,
      seq: ++seq,
      event: {
        type: "entry_appended",
        entry: {
          type: "custom",
          customType: "pi.virtual-model-state",
          data: {
            provider: "orchestrator",
            modelId: "orchestrator",
            state: {
              phase: "execute",
              activeRole: "executor",
              activeProvider: "mock",
              activeModelId: "worker-fast",
              handoffCount: 2,
            },
          },
        },
      },
    }),
  );
  socket.send(
    JSON.stringify({
      type: "rpcEvent",
      sessionId: created.id,
      seq: ++seq,
      event: { type: "message_start", message: { role: "assistant", provider: "mock", model: "worker-fast" } },
    }),
  );
  await page.waitForFunction(() =>
    (document.querySelector(".live-activity-bar")?.textContent || "").includes("底模执行 · worker-fast"),
  );
  assert.equal(await page.locator("[role='timer']").count(), 1);

  assert.equal(errors.length, 0, errors.join("\n"));
  console.log("browser-orchestrator passed");
} finally {
  await browser.close();
  await srv.close();
  await fs.rm(tmp, { recursive: true, force: true });
}
