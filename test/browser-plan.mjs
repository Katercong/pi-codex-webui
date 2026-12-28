// Self-contained isolated browser E2E for v0.12.0:
// - cold-start /plan slash command suggestion
// - live inline TaskPlanCard rendered in chat stream (NOT sticky above composer, zero role="timer")
// - plan_set -> plan_update updates same single card in place, phase auto-collapse & manual toggle
// - JSONL persistence (toolResult.details + custom webui-plan) survives full reload and session switch
// - 1440px and 390px zero horizontal overflow, light & dark themes, zero pageerror
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createWebUiServer } from "../dist/src/server/server.js";

const staticDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist/web");
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright-core");

function makePlanV1() {
  return {
    version: 1,
    planId: "plan-live-1",
    title: "重构消息解析管线",
    summary: "分两阶段完成契约迁移与回归验收",
    phases: [
      {
        id: "phase-1",
        title: "阶段一：核心实现",
        summary: "拆解协议与持久化逻辑",
        steps: [
          { id: "s1", title: "补齐共享类型定义", status: "in_progress" },
          { id: "s2", title: "接入后端增量解析", status: "pending" },
        ],
      },
      {
        id: "phase-2",
        title: "阶段二：验证上线",
        steps: [
          { id: "s3", title: "运行全量回归测试", status: "pending" },
          { id: "s4", title: "跳过冗余基准脚本", status: "pending" },
        ],
      },
    ],
    updatedAt: "2026-12-28T08:00:00.000Z",
    revision: 1,
  };
}

function makePlanV2() {
  return {
    version: 1,
    planId: "plan-live-1",
    title: "重构消息解析管线",
    summary: "分两阶段完成契约迁移与回归验收",
    phases: [
      {
        id: "phase-1",
        title: "阶段一：核心实现",
        summary: "拆解协议与持久化逻辑",
        steps: [
          { id: "s1", title: "补齐共享类型定义", status: "done", note: "类型校验已通过" },
          { id: "s2", title: "接入后端增量解析", status: "done" },
        ],
      },
      {
        id: "phase-2",
        title: "阶段二：验证上线",
        steps: [
          { id: "s3", title: "运行全量回归测试", status: "failed", note: "等待修复边界断言" },
          { id: "s4", title: "跳过冗余基准脚本", status: "skipped" },
        ],
      },
    ],
    updatedAt: "2026-12-28T08:03:00.000Z",
    revision: 2,
  };
}

function encodeCwd(cwd) {
  return `--${cwd.trim().replace(/[:\\/]+/g, "-").replace(/^-+|-+$/g, "") || "root"}--`;
}

const browser = await chromium.launch({ channel: "chrome" });
try {
  for (const width of [1440, 390]) {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), `pi-webui-plan-${width}-`));
    const agentDir = path.join(tempRoot, "agent");
    const workspaceDir = path.join(tempRoot, "workspace");
    await fs.mkdir(agentDir, { recursive: true });
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.writeFile(
      path.join(agentDir, "models.json"),
      JSON.stringify({
        providers: {
          mock: {
            baseUrl: "http://127.0.0.1:1/v1",
            apiKey: "test-key",
            models: [{ id: "mock-1", name: "Mock 1", input: ["text"], contextWindow: 128000, maxTokens: 4096, reasoning: false }],
          },
        },
      }),
    );

    // Seed a real persisted JSONL session containing both toolResult.details and custom webui-plan entry
    const persistedSessionId = "plan-persisted-session";
    const sessionDir = path.join(agentDir, "sessions", encodeCwd(workspaceDir));
    await fs.mkdir(sessionDir, { recursive: true });
    const persistedPlan = {
      version: 1,
      planId: "plan-disk-1",
      title: "持久化验收计划",
      phases: [
        {
          id: "phase-1",
          title: "准备",
          steps: [{ id: "s1", title: "建立契约", status: "done" }],
        },
        {
          id: "phase-2",
          title: "验收",
          steps: [{ id: "s2", title: "刷新后自动恢复", status: "in_progress", note: "正在复核" }],
        },
      ],
      updatedAt: "2026-12-28T09:00:00.000Z",
      revision: 3,
    };
    const jsonlEntries = [
      { type: "session", version: 3, id: persistedSessionId, timestamp: "2026-12-28T08:59:00.000Z", cwd: workspaceDir },
      { type: "session_info", id: "si1", parentId: null, timestamp: "2026-12-28T08:59:00.000Z", name: "持久化计划会话" },
      {
        type: "message",
        id: "u1",
        parentId: "si1",
        timestamp: "2026-12-28T08:59:10.000Z",
        message: { role: "user", content: "/plan 验收持久化", timestamp: Date.parse("2026-12-28T08:59:10.000Z") },
      },
      {
        type: "message",
        id: "a1",
        parentId: "u1",
        timestamp: "2026-12-28T08:59:20.000Z",
        message: {
          role: "assistant",
          stopReason: "toolUse",
          content: [{ type: "toolCall", id: "tc-disk", name: "plan_set", arguments: { title: "持久化验收计划" } }],
          timestamp: Date.parse("2026-12-28T08:59:20.000Z"),
        },
      },
      {
        type: "message",
        id: "tr1",
        parentId: "a1",
        timestamp: "2026-12-28T08:59:21.000Z",
        message: {
          role: "toolResult",
          toolCallId: "tc-disk",
          toolName: "plan_set",
          content: [{ type: "text", text: "已创建计划" }],
          details: { kind: "taskPlan", action: "set", plan: { ...persistedPlan, revision: 1, phases: [{ id: "phase-1", title: "准备", steps: [{ id: "s1", title: "建立契约", status: "in_progress" }] }, { id: "phase-2", title: "验收", steps: [{ id: "s2", title: "刷新后自动恢复", status: "pending" }] }] } },
          timestamp: Date.parse("2026-12-28T08:59:21.000Z"),
        },
      },
      {
        type: "custom",
        id: "cp1",
        parentId: "tr1",
        timestamp: "2026-12-28T09:00:00.000Z",
        customType: "webui-plan",
        data: persistedPlan,
      },
      {
        type: "message",
        id: "a2",
        parentId: "cp1",
        timestamp: "2026-12-28T09:00:05.000Z",
        message: {
          role: "assistant",
          stopReason: "stop",
          content: [{ type: "text", text: "已按阶段推进中。" }],
          timestamp: Date.parse("2026-12-28T09:00:05.000Z"),
        },
      },
    ];
    await fs.writeFile(
      path.join(sessionDir, `2026-12-28T08-59-00-000Z_${persistedSessionId}.jsonl`),
      jsonlEntries.map((e) => JSON.stringify(e)).join("\n") + "\n",
    );

    const server = await createWebUiServer({ host: "127.0.0.1", port: 0, agentDir, staticDir });
    const context = await browser.newContext({ viewport: { width, height: 844 } });
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));

    try {
      const wsRes = await fetch(`${server.url}/api/workspaces`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: workspaceDir }),
      });
      assert.equal(wsRes.status, 201);

      await page.addInitScript(() => {
        const OrigWS = window.WebSocket;
        window.__sockets = [];
        class TestWS extends OrigWS {
          constructor(url, protocols) {
            super(url, protocols);
            window.__sockets.push(this);
            this.__onmessageHandler = null;
            Object.defineProperty(this, "onmessage", {
              get: () => this.__onmessageHandler,
              set: (fn) => {
                this.__onmessageHandler = fn;
                super.onmessage = fn;
              },
            });
            this.__emitFake = (obj) => {
              const ev = new MessageEvent("message", { data: JSON.stringify(obj) });
              if (this.__onmessageHandler) this.__onmessageHandler(ev);
              this.dispatchEvent(ev);
            };
          }
        }
        window.WebSocket = TestWS;
      });

      const btn = (name) => page.getByRole("button", { name, exact: true }).first();
      const closeSidebarIfOpen = async () => {
        if (width !== 390) return;
        const canClose = await page.evaluate(() => {
          const el = document.querySelector(".sidebar");
          return Boolean(el && !el.hasAttribute("inert") && !el.closest("[inert]"));
        });
        if (canClose) {
          await btn("收起侧栏").click();
          await page.waitForTimeout(240);
        }
      };

      await page.goto(server.url);
      await page.waitForTimeout(450);

      // 1. Persisted plan session restores custom webui-plan revision 3 right after load
      const persistedCard = page.locator(".plan-card");
      await persistedCard.waitFor();
      assert.equal(await persistedCard.count(), 1);
      assert.match(await persistedCard.innerText(), /持久化验收计划/);
      assert.match(await persistedCard.innerText(), /1\/2/);
      assert.match(await persistedCard.innerText(), /正在复核/);
      // Must be inside .chat-thread (NOT sticky above composer) and zero role="timer" inside card
      assert.equal(await page.locator(".chat-thread .plan-card").count(), 1);
      assert.equal(await persistedCard.locator('[role="timer"]').count(), 0);
      // DOM order inside .assistant-col: .process-shell -> .plan-card-list -> .md-content
      const orderOk = await page.evaluate(() => {
        const col = document.querySelector(".chat-thread .assistant-col");
        if (!col) return false;
        const proc = col.querySelector(".process-shell");
        const plan = col.querySelector(".plan-card-list");
        const md = col.querySelector(":scope > .md-content");
        if (!proc || !plan || !md) return false;
        return Boolean(
          (proc.compareDocumentPosition(plan) & Node.DOCUMENT_POSITION_FOLLOWING) &&
          (plan.compareDocumentPosition(md) & Node.DOCUMENT_POSITION_FOLLOWING),
        );
      });
      assert.equal(orderOk, true, "Assistant column order must be ProcessPanel -> TaskPlanCard -> Markdown");
      // Phase 1 (done) is collapsed; phase 2 (in_progress) is expanded
      assert.equal(await persistedCard.locator(".plan-phase").nth(0).getAttribute("data-open"), "false");
      assert.equal(await persistedCard.locator(".plan-phase").nth(1).getAttribute("data-open"), "true");

      // Manual reload verifies persistence
      await page.reload();
      await page.locator(".plan-card").waitFor();
      assert.match(await page.locator(".plan-card").innerText(), /1\/2/);

      // Switch to a brand new session for live streaming plan_set -> plan_update test
      if (width === 390 && (await btn("展开侧栏").isVisible())) await btn("展开侧栏").click();
      await page.getByRole("button", { name: "在此目录新建会话" }).first().click();
      await page.waitForTimeout(450);
      await closeSidebarIfOpen();

      // 2. Cold-start /plan slash command suggestion
      const textarea = page.locator(".composer-textarea");
      await textarea.click();
      await textarea.fill("/pl");
      await page.waitForSelector(".slash-popover");
      assert.match(await page.locator(".slash-popover").innerText(), /\/plan/);
      await textarea.fill("");

      const allSessions = await (await fetch(`${server.url}/api/sessions`)).json();
      const liveSession = allSessions.find((s) => s.id !== persistedSessionId);
      assert.ok(liveSession);

      // 3. Emit live plan_set event via WS
      await page.evaluate(
        ({ sid, plan }) => {
          const ws = window.__sockets[window.__sockets.length - 1];
          ws.__emitFake({ type: "rpcEvent", sessionId: sid, seq: 1, event: { type: "agent_start" } });
          ws.__emitFake({
            type: "rpcEvent",
            sessionId: sid,
            seq: 2,
            event: { type: "message_start", message: { role: "assistant", model: "mock-1", provider: "mock" } },
          });
          ws.__emitFake({
            type: "rpcEvent",
            sessionId: sid,
            seq: 3,
            event: { type: "tool_execution_start", toolCallId: "tc-set", toolName: "plan_set", args: { title: plan.title } },
          });
          ws.__emitFake({
            type: "rpcEvent",
            sessionId: sid,
            seq: 4,
            event: {
              type: "tool_execution_end",
              toolCallId: "tc-set",
              toolName: "plan_set",
              isError: false,
              durationMs: 20,
              result: {
                content: [{ type: "text", text: "已制定计划" }],
                details: { kind: "taskPlan", action: "set", plan },
              },
            },
          });
        },
        { sid: liveSession.id, plan: makePlanV1() },
      );

      const liveCard = page.locator(".plan-card");
      await liveCard.waitFor();
      assert.equal(await liveCard.count(), 1);
      assert.equal(await liveCard.getAttribute("data-state"), "in_progress");
      assert.match(await liveCard.innerText(), /0\/4/);
      assert.equal(await liveCard.locator(".plan-phase").nth(0).getAttribute("data-open"), "true");
      assert.equal(await liveCard.locator(".plan-phase").nth(1).getAttribute("data-open"), "false");

      // Overflow check on light/dark themes
      const overflowV1 = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
      assert.equal(overflowV1, false, `plan_set card overflowed at width=${width}`);

      // 4. Emit live plan_update (rev 2) -> same single card updates in place; phase 1 collapses, phase 2 expands
      await page.evaluate(
        ({ sid, plan }) => {
          const ws = window.__sockets[window.__sockets.length - 1];
          ws.__emitFake({
            type: "rpcEvent",
            sessionId: sid,
            seq: 5,
            event: { type: "tool_execution_start", toolCallId: "tc-upd", toolName: "plan_update", args: { title: plan.title } },
          });
          ws.__emitFake({
            type: "rpcEvent",
            sessionId: sid,
            seq: 6,
            event: {
              type: "tool_execution_end",
              toolCallId: "tc-upd",
              toolName: "plan_update",
              isError: false,
              durationMs: 18,
              result: {
                content: [{ type: "text", text: "已更新计划" }],
                details: { kind: "taskPlan", action: "update", plan },
              },
            },
          });
        },
        { sid: liveSession.id, plan: makePlanV2() },
      );

      await page.waitForTimeout(200);
      assert.equal(await liveCard.count(), 1, "same planId must render only one card");
      assert.equal(await liveCard.getAttribute("data-state"), "failed");
      const v2Text = await liveCard.innerText();
      assert.match(v2Text, /3\/4/);
      assert.match(v2Text, /含失败项/);
      assert.match(v2Text, /等待修复边界断言/);
      assert.match(v2Text, /已跳过/);
      assert.equal(await liveCard.locator(".plan-phase").nth(0).getAttribute("data-open"), "false");
      assert.equal(await liveCard.locator(".plan-phase").nth(1).getAttribute("data-open"), "true");

      // User manually re-opens phase 1 and verifies it stays open
      await liveCard.locator(".plan-phase-trigger").nth(0).click();
      assert.equal(await liveCard.locator(".plan-phase").nth(0).getAttribute("data-open"), "true");
      assert.match(await liveCard.innerText(), /类型校验已通过/);

      // Terminal plan (done/failed/skipped) stays pinned to its turn; unfinished plan trails to the latest assistant turn
      await page.evaluate(
        ({ sid, plan }) => {
          const ws = window.__sockets[window.__sockets.length - 1];
          ws.__emitFake({ type: "rpcEvent", sessionId: sid, seq: 7, event: { type: "message_end", message: { role: "assistant", stopReason: "stop" } } });
          ws.__emitFake({
            type: "rpcEvent",
            sessionId: sid,
            seq: 8,
            event: { type: "message_start", message: { role: "user", content: "继续下一步" } },
          });
          ws.__emitFake({
            type: "rpcEvent",
            sessionId: sid,
            seq: 9,
            event: { type: "message_start", message: { role: "assistant", model: "mock-1", provider: "mock" } },
          });
          ws.__emitFake({
            type: "rpcEvent",
            sessionId: sid,
            seq: 10,
            event: { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "核对上一轮结果" } },
          });
          ws.__emitFake({
            type: "rpcEvent",
            sessionId: sid,
            seq: 11,
            event: { type: "message_end", message: { role: "assistant", stopReason: "stop" } },
          });
          // Now emit an unfinished rev 3 plan in Turn 2
          const unfinished = {
            ...plan,
            revision: 3,
            phases: plan.phases.map((ph, idx) =>
              idx === 1
                ? { ...ph, steps: ph.steps.map((s) => (s.id === "s3" ? { ...s, status: "in_progress", note: "正在修复" } : s)) }
                : ph,
            ),
          };
          ws.__emitFake({
            type: "rpcEvent",
            sessionId: sid,
            seq: 12,
            event: { type: "message_start", message: { role: "user", content: "开始修复" } },
          });
          ws.__emitFake({
            type: "rpcEvent",
            sessionId: sid,
            seq: 13,
            event: { type: "message_start", message: { role: "assistant", model: "mock-1", provider: "mock" } },
          });
          ws.__emitFake({
            type: "rpcEvent",
            sessionId: sid,
            seq: 14,
            event: { type: "tool_execution_start", toolCallId: "tc-upd-3", toolName: "plan_update", args: { title: plan.title } },
          });
          ws.__emitFake({
            type: "rpcEvent",
            sessionId: sid,
            seq: 15,
            event: {
              type: "tool_execution_end",
              toolCallId: "tc-upd-3",
              toolName: "plan_update",
              isError: false,
              durationMs: 12,
              result: {
                content: [{ type: "text", text: "已恢复进行中" }],
                details: { kind: "taskPlan", action: "update", plan: unfinished },
              },
            },
          });
          ws.__emitFake({ type: "rpcEvent", sessionId: sid, seq: 16, event: { type: "message_end", message: { role: "assistant", stopReason: "stop" } } });
          ws.__emitFake({
            type: "rpcEvent",
            sessionId: sid,
            seq: 17,
            event: { type: "message_start", message: { role: "user", content: "再跟进一轮" } },
          });
          ws.__emitFake({
            type: "rpcEvent",
            sessionId: sid,
            seq: 18,
            event: { type: "message_start", message: { role: "assistant", model: "mock-1", provider: "mock" } },
          });
          ws.__emitFake({
            type: "rpcEvent",
            sessionId: sid,
            seq: 19,
            event: { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "继续跟进中" } },
          });
        },
        { sid: liveSession.id, plan: makePlanV2() },
      );
      await page.waitForTimeout(200);
      const trailedToLatest = await page.evaluate(() => {
        const rows = document.querySelectorAll(".chat-thread > .msg-row.is-assistant");
        const lastRow = rows[rows.length - 1];
        return Boolean(rows.length >= 3 && lastRow && lastRow.querySelector(".plan-card") && document.querySelectorAll(".plan-card").length === 1);
      });
      assert.equal(trailedToLatest, true, "Unfinished plan card must trail to the latest assistant turn");

      // Switch back to persisted session and verify its plan restores cleanly
      if (width === 390 && (await btn("展开侧栏").isVisible())) await btn("展开侧栏").click();
      await page.getByText("持久化计划会话").first().click();
      await page.waitForTimeout(300);
      assert.match(await page.locator(".plan-card").innerText(), /持久化验收计划/);

      // Verify light and dark theme zero overflow
      await page.evaluate(() => {
        const app = document.getElementById("app");
        if (app) app.dataset.theme = "light";
      });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1), false);
      await page.evaluate(() => {
        const app = document.getElementById("app");
        if (app) app.dataset.theme = "dark";
      });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1), false);

      assert.deepEqual(errors, []);
      console.log(`browser-plan passed width=${width}`);
    } finally {
      await context.close();
      await server.close();
      await fs.rm(tempRoot, { recursive: true, force: true });
    }
  }
} finally {
  await browser.close();
}
