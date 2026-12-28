// Self-contained isolated browser E2E for v0.13.0:
// - cold-start /swarm slash command suggestion
// - SystemCapsule -> SwarmSettingsModal guardrails config (blocked models, concurrency, allowWorktree) persisted
// - live swarmUpdated WS event renders single inline .swarm-card (NOT sticky above composer, zero role="timer")
// - clicking abort button triggers POST /api/sessions/:id/swarm/agents/:agentId/abort
// - clicking agent row opens ReviewDrawer "子代理" tab with thinking, tool flow, report & custom switcher (zero <select>)
// - full page reload restores persisted swarm state cleanly
// - 1440px and 390px zero horizontal overflow, light & dark themes, zero pageerror
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createWebUiServer } from "../dist/src/server/server.js";

const staticDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist/web");
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright-core");

function encodeCwd(cwd) {
  return `--${cwd.trim().replace(/[:\\/]+/g, "-").replace(/^-+|-+$/g, "") || "root"}--`;
}

function makeSwarmSnapshot(sessionId, rev = 2, worktreePath = null) {
  return {
    version: 1,
    sessionId,
    agents: [
      {
        id: "ag-rev",
        name: "reviewer",
        role: "代码审查",
        model: "mock/fast-1",
        provider: "mock",
        modelId: "fast-1",
        thinkingLevel: "low",
        permission: "read_only",
        workspaceMode: "shared",
        status: rev <= 5 && rev !== 3 ? "running" : "aborted",
        prompt: "只读审查后端变更是否存在边界问题",
        currentActivity: rev <= 5 && rev !== 3 ? "正在读取 src/server/ws.ts" : null,
        toolCount: 1,
        errorMessage: null,
        summary: rev <= 5 && rev !== 3 ? null : "已按要求中止审查",
        processAlive: rev <= 5 && rev !== 3,
        startedAt: "2026-12-28T10:00:00.000Z",
        updatedAt: `2026-12-28T10:00:0${rev}.000Z`,
        finishedAt: rev <= 5 && rev !== 3 ? null : `2026-12-28T10:00:0${rev}.000Z`,
        durationMs: rev <= 5 && rev !== 3 ? null : 2000,
      },
      {
        id: "ag-doc",
        name: "writer",
        role: "文档整理",
        model: "mock/heavy-1",
        provider: "mock",
        modelId: "heavy-1",
        thinkingLevel: "medium",
        permission: "workspace_write",
        workspaceMode: "worktree",
        worktreePath,
        status: "done",
        prompt: "整理阶段验收说明",
        currentActivity: null,
        toolCount: 1,
        errorMessage: null,
        summary: "文档整理完成，核心接口已核对。",
        processAlive: false,
        startedAt: "2026-12-28T10:00:00.000Z",
        updatedAt: "2026-12-28T10:00:05.000Z",
        finishedAt: "2026-12-28T10:00:05.000Z",
        durationMs: 5000,
      },
    ],
    board: [
      {
        id: "b1",
        title: "核对协议字段一致性",
        status: "done",
        ownerAgentId: "ag-doc",
        note: "已完成",
        updatedAt: "2026-12-28T10:00:05.000Z",
      },
    ],
    activeCount: rev <= 5 && rev !== 3 ? 1 : 0,
    maxConcurrency: 3,
    updatedAt: `2026-12-28T10:00:0${rev}.000Z`,
    revision: rev,
  };
}

const browser = await chromium.launch({ channel: "chrome" });
try {
  for (const width of [1440, 390]) {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), `pi-webui-swarm-${width}-`));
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
            models: [
              { id: "fast-1", name: "Fast 1", input: ["text"], contextWindow: 128000, maxTokens: 4096, reasoning: false },
              { id: "heavy-1", name: "Heavy 1", input: ["text"], contextWindow: 256000, maxTokens: 8192, reasoning: true },
            ],
          },
        },
      }),
    );

    const sid = "swarm-e2e-session";
    const sessionDir = path.join(agentDir, "sessions", encodeCwd(workspaceDir));
    await fs.mkdir(sessionDir, { recursive: true });
    await fs.writeFile(
      path.join(sessionDir, `2026-12-28T10-00-00-000Z_${sid}.jsonl`),
      [
        { type: "session", version: 3, id: sid, timestamp: "2026-12-28T10:00:00.000Z", cwd: workspaceDir },
        { type: "session_info", id: "si1", parentId: null, timestamp: "2026-12-28T10:00:00.000Z", name: "Swarm 协同会话" },
        {
          type: "message",
          id: "u1",
          parentId: "si1",
          timestamp: "2026-12-28T10:00:01.000Z",
          message: { role: "user", content: "/swarm 并行审查与文档整理", timestamp: Date.parse("2026-12-28T10:00:01.000Z") },
        },
        {
          type: "message",
          id: "a1",
          parentId: "u1",
          timestamp: "2026-12-28T10:00:02.000Z",
          message: {
            role: "assistant",
            stopReason: "stop",
            content: [{ type: "text", text: "已启动两个子代理协同处理。" }],
            timestamp: Date.parse("2026-12-28T10:00:02.000Z"),
          },
        },
      ]
        .map((e) => JSON.stringify(e))
        .join("\n") + "\n",
    );

    // Seed persisted swarm state & agent JSONLs directly on disk
    const swarmDir = path.join(agentDir, "swarm", sid);
    const swarmAgentsDir = path.join(swarmDir, "agents");
    const docWorktreePath = path.join(swarmDir, "worktrees", "ag-doc");
    await fs.mkdir(swarmAgentsDir, { recursive: true });
    await fs.mkdir(docWorktreePath, { recursive: true });
    await fs.writeFile(path.join(swarmDir, "state.json"), JSON.stringify(makeSwarmSnapshot(sid, 2, docWorktreePath), null, 2));
    await fs.writeFile(
      path.join(swarmAgentsDir, "ag-rev.jsonl"),
      [
        { type: "session", version: 3, id: "ag-rev", timestamp: "2026-12-28T10:00:00.000Z", cwd: workspaceDir },
        {
          type: "message",
          id: "ra1",
          parentId: null,
          timestamp: "2026-12-28T10:00:01.000Z",
          message: {
            role: "assistant",
            stopReason: "toolUse",
            content: [
              { type: "thinking", thinking: "先检查 WebSocket 帧解码边界" },
              { type: "toolCall", id: "rt1", name: "read", arguments: { path: "src/server/ws.ts" } },
            ],
          },
        },
        {
          type: "message",
          id: "rr1",
          parentId: "ra1",
          timestamp: "2026-12-28T10:00:02.000Z",
          message: {
            role: "toolResult",
            toolCallId: "rt1",
            toolName: "read",
            content: [{ type: "text", text: "export class WsConnection {}" }],
          },
        },
      ]
        .map((e) => JSON.stringify(e))
        .join("\n") + "\n",
    );
    await fs.writeFile(
      path.join(swarmAgentsDir, "ag-doc.jsonl"),
      [
        { type: "session", version: 3, id: "ag-doc", timestamp: "2026-12-28T10:00:00.000Z", cwd: workspaceDir },
        {
          type: "message",
          id: "da1",
          parentId: null,
          timestamp: "2026-12-28T10:00:04.000Z",
          message: {
            role: "assistant",
            stopReason: "stop",
            content: [{ type: "text", text: "文档整理完成，**核心接口**已核对。" }],
          },
        },
      ]
        .map((e) => JSON.stringify(e))
        .join("\n") + "\n",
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

      // 1. Cold-start /swarm slash command suggestion
      await closeSidebarIfOpen();
      const textarea = page.locator(".composer-textarea");
      await textarea.click();
      await textarea.fill("/sw");
      await page.waitForSelector(".slash-popover");
      assert.match(await page.locator(".slash-popover").innerText(), /\/swarm/);
      await textarea.fill("");

      // 2. SystemCapsule -> SwarmSettingsModal guardrails config
      if (width === 390 && (await btn("展开侧栏").isVisible())) await btn("展开侧栏").click();
      await page.locator(".vps-capsule").click();
      await page.getByRole("button", { name: "护栏配置" }).click();
      const dialog = page.getByRole("dialog", { name: "多代理协同护栏" });
      await dialog.waitFor();
      assert.equal(await dialog.locator("select").count(), 0);
      await dialog.getByRole("button", { name: /mock\/heavy-1/ }).click();
      await dialog.getByLabel("标准并发上限").fill("2");
      await dialog.getByRole("button", { name: "保存" }).click();
      await page.waitForTimeout(300);

      const savedSwarmCfg = await (await fetch(`${server.url}/api/system/swarm`)).json();
      assert.ok(savedSwarmCfg.blockedModels.includes("mock/heavy-1"));
      assert.equal(savedSwarmCfg.maxConcurrencyByTier.standard, 2);

      // 3. Emit live swarmUpdated event -> inline .swarm-card renders inside .chat-thread
      await closeSidebarIfOpen();
      await page.evaluate(
        ({ sessionId, snapshot }) => {
          const ws = window.__sockets[window.__sockets.length - 1];
          ws.__emitFake({ type: "swarmUpdated", sessionId, snapshot });
        },
        { sessionId: sid, snapshot: makeSwarmSnapshot(sid, 5, docWorktreePath) },
      );

      const card = page.locator(".swarm-card");
      await card.waitFor();
      assert.equal(await page.locator(".chat-thread .swarm-card").count(), 1);
      assert.equal(await card.locator('[role="timer"]').count(), 0);
      assert.match(await card.innerText(), /代码审查/);
      assert.match(await card.innerText(), /文档整理/);
      assert.match(await card.innerText(), /隔离区/);

      // Check light/dark zero horizontal overflow
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1), false);

      // 4. Open ReviewDrawer "子代理" tab by clicking first agent row
      await card.getByRole("button", { name: /查看子代理 代码审查/ }).click();
      await page.locator(".swarm-tab").waitFor();
      assert.equal(await page.locator(".swarm-tab select").count(), 0);
      await page.waitForTimeout(250);
      assert.match(await page.locator(".swarm-tab").innerText(), /先检查 WebSocket 帧解码边界/);
      assert.match(await page.locator(".swarm-tab").innerText(), /src\/server\/ws\.ts/);

      // Switch agent via custom switcher popover
      await page.locator(".swarm-tab .panel-switcher-btn").click();
      await page.locator(".swarm-tab .panel-switcher-opt").nth(1).click();
      await page.waitForTimeout(250);
      assert.match(await page.locator(".swarm-tab").innerText(), /核心接口/);

      // Close drawer on mobile before clicking abort on card
      if (width === 390) {
        await btn("关闭审查面板").click();
        await page.waitForTimeout(220);
      }

      // 5. Click individual abort button -> real POST /api/sessions/:id/swarm/agents/:agentId/abort
      let abortHit = false;
      page.on("request", (req) => {
        if (req.method() === "POST" && req.url().endsWith(`/api/sessions/${sid}/swarm/agents/ag-rev/abort`)) {
          abortHit = true;
        }
      });
      await card.getByRole("button", { name: /中止子代理 reviewer/ }).click();
      await page.waitForTimeout(300);
      assert.equal(abortHit, true, "Abort button must call /abort endpoint");
      await page.evaluate(
        ({ sessionId, snapshot }) => {
          const ws = window.__sockets[window.__sockets.length - 1];
          ws.__emitFake({ type: "swarmUpdated", sessionId, snapshot });
        },
        { sessionId: sid, snapshot: makeSwarmSnapshot(sid, 6, docWorktreePath) },
      );
      await page.waitForTimeout(150);
      assert.match(await card.innerText(), /已中止/);

      // 6. Full page reload restores persisted swarm card cleanly
      await page.reload();
      await page.locator(".swarm-card").waitFor();
      assert.match(await page.locator(".swarm-card").innerText(), /代码审查/);
      assert.match(await page.locator(".swarm-card").innerText(), /已中止/);

      // Theme overflow checks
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
      console.log(`browser-swarm passed width=${width}`);
    } finally {
      await context.close();
      await server.close();
      await fs.rm(tempRoot, { recursive: true, force: true });
    }
  }
} finally {
  await browser.close();
}
