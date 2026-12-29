// Self-contained isolated browser E2E for v0.13.1:
// - cold-start /swarm slash command suggestion
// - SystemCapsule -> SwarmSettingsModal guardrails config (blocked models, concurrency, allowWorktree) persisted
// - two-turn conversation isolates swarm cards per turn:
//   * Turn 1 card only contains Turn 1 agents and defaults collapsed (data-open="false")
//   * Turn 2 card only contains Turn 2 agents (zero stale Turn 1 agents) and defaults expanded (data-open="true")
// - right drawer has NO "子代理" tab; clicking agent row expands inline accordion inside .swarm-card (zero <select>, zero role="timer")
// - clicking abort button triggers POST /api/sessions/:id/swarm/agents/:agentId/abort
// - full page reload restores both isolated cards cleanly (Turn 1 collapsed, Turn 2 expanded)
// - sidebar footer .foot-actions holds exactly 2 buttons without clipping overflow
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

function makeAgent(overrides) {
  return {
    id: "ag-default",
    name: "agent",
    role: "助手",
    model: "mock/fast-1",
    provider: "mock",
    modelId: "fast-1",
    thinkingLevel: "low",
    permission: "read_only",
    workspaceMode: "shared",
    status: "done",
    prompt: "执行任务",
    currentActivity: null,
    toolCount: 1,
    errorMessage: null,
    summary: "已完成",
    processAlive: false,
    startedAt: "2026-12-28T10:00:00.000Z",
    updatedAt: "2026-12-28T10:00:05.000Z",
    finishedAt: "2026-12-28T10:00:05.000Z",
    durationMs: 5000,
    ...overrides,
  };
}

function makeTurn1Snapshot(sessionId) {
  return {
    version: 1,
    sessionId,
    agents: [
      makeAgent({
        id: "ag-old-err",
        name: "legacy-fail",
        role: "旧轮失败探针",
        status: "error",
        prompt: "上一轮的旧任务",
        errorMessage: "429: RESOURCE_EXHAUSTED",
        summary: null,
        startedAt: "2026-12-28T09:50:00.000Z",
        updatedAt: "2026-12-28T09:50:02.000Z",
        finishedAt: "2026-12-28T09:50:02.000Z",
        durationMs: 2000,
      }),
      makeAgent({
        id: "ag-old-ok",
        name: "legacy-ok",
        role: "旧轮完成研究",
        status: "done",
        prompt: "上一轮完成的调研任务",
        summary: "旧轮调研结论",
        startedAt: "2026-12-28T09:50:00.000Z",
        updatedAt: "2026-12-28T09:50:05.000Z",
        finishedAt: "2026-12-28T09:50:05.000Z",
        durationMs: 5000,
      }),
    ],
    board: [
      {
        id: "b-old",
        title: "上一轮任务板条目",
        status: "done",
        ownerAgentId: "ag-old-ok",
        updatedAt: "2026-12-28T09:50:05.000Z",
      },
    ],
    activeCount: 0,
    maxConcurrency: 3,
    updatedAt: "2026-12-28T09:50:05.000Z",
    revision: 2,
  };
}

function makeFullSnapshot(sessionId, rev = 5, worktreePath = null, revStatus = "running") {
  const isRunning = revStatus === "running";
  return {
    version: 1,
    sessionId,
    agents: [
      ...makeTurn1Snapshot(sessionId).agents,
      makeAgent({
        id: "ag-rev",
        name: "reviewer",
        role: "代码审查",
        model: "mock/fast-1",
        modelId: "fast-1",
        status: revStatus,
        prompt: "只读审查后端变更是否存在边界问题",
        currentActivity: isRunning ? "正在读取 src/server/ws.ts" : null,
        errorMessage: null,
        summary: isRunning ? null : "已按要求中止审查",
        loadedExtensions: ["pi-gemini-purge"],
        skippedExtensions: [{ entry: "missing-ext", reason: "未找到已安装的匹配扩展" }],
        processAlive: isRunning,
        startedAt: "2026-12-28T10:00:00.000Z",
        updatedAt: `2026-12-28T10:00:0${rev}.000Z`,
        finishedAt: isRunning ? null : `2026-12-28T10:00:0${rev}.000Z`,
        durationMs: isRunning ? null : 2000,
      }),
      makeAgent({
        id: "ag-doc",
        name: "writer",
        role: "文档整理",
        model: "mock/heavy-1",
        modelId: "heavy-1",
        thinkingLevel: "medium",
        permission: "workspace_write",
        workspaceMode: "worktree",
        worktreePath,
        status: "done",
        prompt: "整理阶段验收说明",
        summary: "文档整理完成，核心接口已核对。",
        startedAt: "2026-12-28T10:00:00.000Z",
        updatedAt: "2026-12-28T10:00:05.000Z",
        finishedAt: "2026-12-28T10:00:05.000Z",
        durationMs: 5000,
      }),
    ],
    board: [
      ...makeTurn1Snapshot(sessionId).board,
      {
        id: "b1",
        title: "核对协议字段一致性",
        status: "done",
        ownerAgentId: "ag-doc",
        note: "已完成",
        updatedAt: "2026-12-28T10:00:05.000Z",
      },
    ],
    activeCount: isRunning ? 1 : 0,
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
    // Seed 1 enabled global extension and 1 disabled global extension for whitelist UI E2E
    const purgeRoot = path.join(agentDir, "git", "github.com", "acme", "pi-gemini-purge");
    await fs.mkdir(purgeRoot, { recursive: true });
    await fs.writeFile(path.join(purgeRoot, "index.js"), "export default function () {}\n");
    await fs.writeFile(
      path.join(purgeRoot, "package.json"),
      JSON.stringify({ name: "pi-gemini-purge", pi: { extensions: ["./index.js"] } }),
    );
    const offRoot = path.join(agentDir, "git", "github.com", "acme", "off-ext");
    await fs.mkdir(offRoot, { recursive: true });
    await fs.writeFile(path.join(offRoot, "index.js"), "export default function () {}\n");
    await fs.writeFile(
      path.join(offRoot, "package.json"),
      JSON.stringify({ name: "off-ext", pi: { extensions: ["./index.js"] } }),
    );
    await fs.writeFile(
      path.join(agentDir, "settings.json"),
      JSON.stringify({
        packages: [
          "git:github.com/acme/pi-gemini-purge@0123456789abcdef0123456789abcdef01234567",
          { source: "git:github.com/acme/off-ext@abcdef0123456789abcdef0123456789abcdef01", webuiDisabled: true },
        ],
        webuiPackageNames: {
          "git:github.com/acme/pi-gemini-purge@0123456789abcdef0123456789abcdef01234567": "Gemini-Purge",
        },
      }),
    );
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
    const swarmDir = path.join(agentDir, "swarm", sid);
    const swarmAgentsDir = path.join(swarmDir, "agents");
    const docWorktreePath = path.join(swarmDir, "worktrees", "ag-doc");
    await fs.mkdir(swarmAgentsDir, { recursive: true });
    await fs.mkdir(docWorktreePath, { recursive: true });

    const turn1Snap = makeTurn1Snapshot(sid);
    const turn2InitialSnap = makeFullSnapshot(sid, 4, docWorktreePath, "running");

    await fs.writeFile(
      path.join(sessionDir, `2026-12-28T09-50-00-000Z_${sid}.jsonl`),
      [
        { type: "session", version: 3, id: sid, timestamp: "2026-12-28T09:50:00.000Z", cwd: workspaceDir },
        { type: "session_info", id: "si1", parentId: null, timestamp: "2026-12-28T09:50:00.000Z", name: "Swarm 协同会话" },
        // Turn 1
        {
          type: "message",
          id: "u1",
          parentId: "si1",
          timestamp: "2026-12-28T09:50:00.000Z",
          message: { role: "user", content: "/swarm 上一轮调研", timestamp: Date.parse("2026-12-28T09:50:00.000Z") },
        },
        {
          type: "message",
          id: "a1-call",
          parentId: "u1",
          timestamp: "2026-12-28T09:50:01.000Z",
          message: {
            role: "assistant",
            stopReason: "toolUse",
            content: [{ type: "toolCall", id: "sw1", name: "swarm", arguments: { action: "spawn" } }],
            timestamp: Date.parse("2026-12-28T09:50:01.000Z"),
          },
        },
        {
          type: "message",
          id: "a1-res",
          parentId: "a1-call",
          timestamp: "2026-12-28T09:50:05.000Z",
          message: {
            role: "toolResult",
            toolCallId: "sw1",
            toolName: "swarm",
            content: [{ type: "text", text: "上一轮结束" }],
            details: { kind: "swarm", action: "spawn", snapshot: turn1Snap },
          },
        },
        {
          type: "message",
          id: "a1",
          parentId: "a1-res",
          timestamp: "2026-12-28T09:50:06.000Z",
          message: {
            role: "assistant",
            stopReason: "stop",
            content: [{ type: "text", text: "上一轮调研已汇总。" }],
            timestamp: Date.parse("2026-12-28T09:50:06.000Z"),
          },
        },
        // Turn 2
        {
          type: "message",
          id: "u2",
          parentId: "a1",
          timestamp: "2026-12-28T10:00:00.000Z",
          message: { role: "user", content: "/swarm 并行审查与文档整理", timestamp: Date.parse("2026-12-28T10:00:00.000Z") },
        },
        {
          type: "message",
          id: "a2-call",
          parentId: "u2",
          timestamp: "2026-12-28T10:00:01.000Z",
          message: {
            role: "assistant",
            stopReason: "toolUse",
            content: [{ type: "toolCall", id: "sw2", name: "swarm", arguments: { action: "spawn" } }],
            timestamp: Date.parse("2026-12-28T10:00:01.000Z"),
          },
        },
        {
          type: "message",
          id: "a2-res",
          parentId: "a2-call",
          timestamp: "2026-12-28T10:00:02.000Z",
          message: {
            role: "toolResult",
            toolCallId: "sw2",
            toolName: "swarm",
            content: [{ type: "text", text: "已启动新一轮子代理" }],
            details: { kind: "swarm", action: "spawn", snapshot: turn2InitialSnap },
          },
        },
        {
          type: "message",
          id: "a2",
          parentId: "a2-res",
          timestamp: "2026-12-28T10:00:03.000Z",
          message: {
            role: "assistant",
            stopReason: "stop",
            content: [{ type: "text", text: "已启动两个子代理协同处理。" }],
            timestamp: Date.parse("2026-12-28T10:00:03.000Z"),
          },
        },
      ]
        .map((e) => JSON.stringify(e))
        .join("\n") + "\n",
    );

    await fs.writeFile(
      path.join(swarmDir, "state.json"),
      JSON.stringify(turn2InitialSnap, null, 2),
    );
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

      // 1b. Desktop 1440px default-closed right drawer (A3), opens on clicking "变更"
      if (width === 1440) {
        assert.equal(await page.locator("#app").getAttribute("data-drawer-open"), "false", "Right drawer must default closed on desktop");
        await page.locator(".drawer-toggle-btn").click();
        await page.waitForTimeout(220);
        assert.equal(await page.locator("#app").getAttribute("data-drawer-open"), "true");
        await page.locator(".drawer-toggle-btn").click();
        await page.waitForTimeout(220);
      }

      // 2. Sidebar footer .foot-actions holds exactly 2 buttons without clipping overflow
      if (width === 390 && (await btn("展开侧栏").isVisible())) await btn("展开侧栏").click();
      await page.waitForTimeout(220);
      const footerCheck = await page.evaluate(() => {
        const foot = document.querySelector(".foot-actions");
        if (!foot) return { count: -1, clipped: true };
        const footRect = foot.getBoundingClientRect();
        const btns = Array.from(foot.querySelectorAll("button"));
        const clipped = btns.some((b) => {
          const r = b.getBoundingClientRect();
          return r.right > footRect.right + 1 || r.left < footRect.left - 1;
        });
        return { count: btns.length, clipped };
      });
      assert.equal(footerCheck.count, 2, "Sidebar footer should have exactly 2 buttons");
      assert.equal(footerCheck.clipped, false, "Sidebar footer buttons must not clip");

      // 3. SystemCapsule -> WebUiUpdateModal check + SwarmSettingsModal guardrails config (and verify Feedback entry lives inside popover)
      await page.locator(".vps-capsule").click();
      assert.equal(await page.getByRole("button", { name: "反馈", exact: true }).count(), 1);
      await page.getByRole("button", { name: "版本与内核", exact: true }).click();
      const updateDialog = page.getByRole("dialog", { name: "WebUI 与 pi 内核" });
      await updateDialog.waitFor();
      assert.equal(await updateDialog.locator("select").count(), 0);
      await updateDialog.getByRole("tab", { name: "6 小时", exact: true }).click();
      await page.waitForTimeout(200);
      const savedUpdateCfg = await (await fetch(`${server.url}/api/system/webui-update`)).json();
      assert.equal(savedUpdateCfg.intervalHours, 6);
      await updateDialog.getByRole("button", { name: "关闭", exact: true }).click();
      await page.waitForTimeout(180);

      await page.locator(".vps-capsule").click();
      await page.getByRole("button", { name: "护栏配置" }).click();
      const dialog = page.getByRole("dialog", { name: "多代理协同护栏" });
      await dialog.waitFor();
      assert.equal(await dialog.locator("select").count(), 0);
      await dialog.getByRole("button", { name: /mock\/heavy-1/ }).click();
      // Extension whitelist UI: shows enabled Gemini-Purge and disabled off-ext
      await dialog.locator(".swarm-ext-row", { hasText: "Gemini-Purge" }).locator("input[type=checkbox]").check();
      assert.match(await dialog.locator(".swarm-ext-row", { hasText: "off-ext" }).innerText(), /已停用/);
      await dialog.getByLabel("标准并发上限").fill("2");
      await dialog.getByRole("button", { name: "保存" }).click();
      await page.waitForTimeout(300);

      const savedSwarmCfg = await (await fetch(`${server.url}/api/system/swarm`)).json();
      assert.ok(savedSwarmCfg.blockedModels.includes("mock/heavy-1"));
      assert.deepEqual(savedSwarmCfg.allowedExtensions, ["pi-gemini-purge"]);
      assert.equal(savedSwarmCfg.maxConcurrencyByTier.standard, 2);

      // 4. Verify per-turn card isolation: Turn 1 collapsed, Turn 2 expanded with zero old agents
      await closeSidebarIfOpen();
      await page.evaluate(
        ({ sessionId, snapshot }) => {
          const ws = window.__sockets[window.__sockets.length - 1];
          ws.__emitFake({ type: "swarmUpdated", sessionId, snapshot });
        },
        { sessionId: sid, snapshot: makeFullSnapshot(sid, 5, docWorktreePath, "running") },
      );
      await page.waitForTimeout(180);

      const cards = page.locator(".chat-thread .swarm-card");
      assert.equal(await cards.count(), 2, "Each turn should render its own swarm card");
      const turn1Card = cards.nth(0);
      const turn2Card = cards.nth(1);
      assert.equal(await turn1Card.getAttribute("data-open"), "false", "Historical Turn 1 card must default collapsed");
      assert.equal(await turn2Card.getAttribute("data-open"), "true", "Latest Turn 2 card must default expanded");
      assert.equal(await turn2Card.locator('[role="timer"]').count(), 0);
      // DOM order inside Turn 2 .assistant-col: .process-shell -> .swarm-card (-> .md-content if present)
      const swarmOrderOk = await page.evaluate(() => {
        const cards = document.querySelectorAll(".chat-thread .swarm-card");
        const col = cards[1]?.closest(".assistant-col");
        if (!col) return false;
        const proc = col.querySelector(".process-shell");
        const swarm = col.querySelector(".swarm-card");
        const md = col.querySelector(":scope > .md-content");
        if (!proc || !swarm) return false;
        const procBeforeSwarm = Boolean(proc.compareDocumentPosition(swarm) & Node.DOCUMENT_POSITION_FOLLOWING);
        const swarmBeforeMd = !md || Boolean(swarm.compareDocumentPosition(md) & Node.DOCUMENT_POSITION_FOLLOWING);
        return procBeforeSwarm && swarmBeforeMd;
      });
      assert.equal(swarmOrderOk, true, "Assistant column order must be ProcessPanel -> SwarmCard -> Markdown");
      // Running SwarmCard in view hides LiveActivityBar; scrolling out of view reveals it
      await page.evaluate(
        ({ sessionId }) => {
          const ws = window.__sockets[window.__sockets.length - 1];
          ws.__emitFake({ type: "workerStateChanged", sessionId, status: "running" });
        },
        { sessionId: sid },
      );
      await page.waitForTimeout(160);
      assert.equal(await page.locator(".live-activity-bar").count(), 0, "LiveActivityBar must hide when running SwarmCard is visible");
      await page.setViewportSize({ width, height: 260 });
      await page.evaluate(() => {
        const scroller = document.querySelector(".chat-scroll");
        if (scroller) scroller.scrollTop = 0;
      });
      await page.waitForTimeout(160);
      assert.equal(await page.locator(".live-activity-bar").count(), 1, "LiveActivityBar must show when running SwarmCard is scrolled out of view");
      await page.setViewportSize({ width, height: 844 });
      await page.evaluate(
        ({ sessionId }) => {
          const scroller = document.querySelector(".chat-scroll");
          if (scroller) scroller.scrollTop = scroller.scrollHeight;
          const ws = window.__sockets[window.__sockets.length - 1];
          ws.__emitFake({ type: "workerStateChanged", sessionId, status: "idle" });
        },
        { sessionId: sid },
      );
      await page.waitForTimeout(160);
      const turn2Text = await turn2Card.innerText();
      assert.match(turn2Text, /代码审查/);
      assert.match(turn2Text, /文档整理/);
      assert.match(turn2Text, /隔离区/);
      assert.doesNotMatch(turn2Text, /旧轮失败探针/, "Turn 2 card must not leak Turn 1 failed agent");
      assert.doesNotMatch(turn2Text, /旧轮完成研究/, "Turn 2 card must not leak Turn 1 completed agent");

      // Expand Turn 1 card manually to verify its own agents remain intact
      await turn1Card.locator(".swarm-card-head").click();
      assert.equal(await turn1Card.getAttribute("data-open"), "true");
      const turn1Text = await turn1Card.innerText();
      assert.match(turn1Text, /旧轮失败探针/);
      assert.match(turn1Text, /旧轮完成研究/);
      assert.doesNotMatch(turn1Text, /代码审查/);
      // Re-collapse Turn 1
      await turn1Card.locator(".swarm-card-head").click();

      // 5. Right drawer has NO "子代理" tab; clicking agent row opens inline accordion inside Turn 2 card
      assert.equal(await page.getByRole("tab", { name: "子代理", exact: true }).count(), 0);
      const drawerOpenBefore = await page.locator("#app").getAttribute("data-drawer-open");
      await turn2Card.getByRole("button", { name: /查看子代理 代码审查/ }).click();
      const inlineDetail = turn2Card.locator(".swarm-agent-detail");
      await inlineDetail.waitFor();
      assert.equal(await inlineDetail.locator("select").count(), 0);
      assert.equal(await inlineDetail.locator('[role="timer"]').count(), 0);
      assert.equal(await page.locator(".swarm-tab").count(), 0, "Drawer swarm tab must not exist");
      const appDrawerOpen = await page.locator("#app").getAttribute("data-drawer-open");
      assert.equal(appDrawerOpen, drawerOpenBefore, "Clicking agent row must not change right drawer open state");
      await page.waitForTimeout(250);
      assert.match(await inlineDetail.innerText(), /只读审查后端变更是否存在边界问题/);
      assert.match(await inlineDetail.innerText(), /先检查 WebSocket 帧解码边界/);
      assert.match(await inlineDetail.innerText(), /src\/server\/ws\.ts/);
      assert.match(await inlineDetail.innerText(), /扩展：pi-gemini-purge/);
      assert.match(await inlineDetail.innerText(), /跳过 1 项扩展/);

      // Accordion switches cleanly to second agent
      await turn2Card.getByRole("button", { name: /查看子代理 文档整理/ }).click();
      await page.waitForTimeout(250);
      assert.equal(await turn2Card.locator(".swarm-agent-detail").count(), 1);
      assert.match(await turn2Card.locator(".swarm-agent-detail").innerText(), /核心接口/);

      // 6. Click individual abort button -> real POST /api/sessions/:id/swarm/agents/:agentId/abort
      let abortHit = false;
      page.on("request", (req) => {
        if (req.method() === "POST" && req.url().endsWith(`/api/sessions/${sid}/swarm/agents/ag-rev/abort`)) {
          abortHit = true;
        }
      });
      await turn2Card.getByRole("button", { name: /中止子代理 reviewer/ }).click();
      await page.waitForTimeout(300);
      assert.equal(abortHit, true, "Abort button must call /abort endpoint");
      await page.evaluate(
        ({ sessionId, snapshot }) => {
          const ws = window.__sockets[window.__sockets.length - 1];
          ws.__emitFake({ type: "swarmUpdated", sessionId, snapshot });
        },
        { sessionId: sid, snapshot: makeFullSnapshot(sid, 6, docWorktreePath, "aborted") },
      );
      await page.waitForTimeout(150);
      assert.match(await turn2Card.innerText(), /已中止/);

      // 7. Full page reload restores both isolated cards (Turn 1 collapsed, Turn 2 expanded)
      await page.reload();
      await page.locator(".chat-thread .swarm-card").first().waitFor();
      assert.equal(await page.locator(".chat-thread .swarm-card").count(), 2);
      assert.equal(await page.locator(".chat-thread .swarm-card").nth(0).getAttribute("data-open"), "false");
      assert.equal(await page.locator(".chat-thread .swarm-card").nth(1).getAttribute("data-open"), "true");
      assert.match(await page.locator(".chat-thread .swarm-card").nth(1).innerText(), /代码审查/);
      assert.match(await page.locator(".chat-thread .swarm-card").nth(1).innerText(), /已中止/);
      assert.doesNotMatch(await page.locator(".chat-thread .swarm-card").nth(1).innerText(), /旧轮失败探针/);

      // Theme overflow checks (1440px and 390px)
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
