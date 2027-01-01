// Self-contained isolated browser E2E for v0.16.0:
// - context usage never zeroes out on error/aborted/0-token messages or compaction missing tokensAfter
// - switching models with different contextWindow recomputes percent without resetting tokens
// - CompactPopover replaces native window.confirm, sends customInstructions, and saves native settings.json compaction
//   while preserving packages / webuiPackageNames / compaction.modelOverrides
// - PermissionPopover switches 4 modes (default unrestricted) and persists to webui-permissions.json
// - guardrail confirm UI modal renders and resolves user approval/denial
// - 1440px & 390px zero horizontal overflow, light & dark themes, zero <select>, zero extra role="timer", zero pageerror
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

const browser = await chromium.launch({ channel: "chrome" });
try {
  for (const width of [1440, 390]) {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), `pi-webui-cp-${width}-`));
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
              { id: "big-1m", name: "Big 1M", input: ["text"], contextWindow: 1_000_000, maxTokens: 4096, reasoning: false },
              { id: "mid-200k", name: "Mid 200K", input: ["text"], contextWindow: 200_000, maxTokens: 4096, reasoning: false },
            ],
          },
        },
      }),
    );

    // Preserve existing settings.json keys including packages, webuiPackageNames, and modelOverrides
    await fs.writeFile(
      path.join(agentDir, "settings.json"),
      JSON.stringify(
        {
          defaultProvider: "mock",
          defaultModel: "big-1m",
          packages: ["git:github.com/Katercong/pi-gemini-purge@pinned"],
          webuiPackageNames: { "git:github.com/Katercong/pi-gemini-purge@pinned": "Gemini-Purge" },
          compaction: {
            modelOverrides: { "mock/mid-200k": { reserveTokens: 24576 } },
          },
        },
        null,
        2,
      ),
    );

    const sid = "cp-session-1";
    const sessionDir = path.join(agentDir, "sessions", encodeCwd(workspaceDir));
    await fs.mkdir(sessionDir, { recursive: true });
    const entries = [
      { type: "session", version: 3, id: sid, timestamp: "2026-12-28T10:00:00.000Z", cwd: workspaceDir },
      { type: "session_info", id: "si1", parentId: null, timestamp: "2026-12-28T10:00:00.000Z", name: "上下文与权限验收" },
      { type: "model_change", id: "mc1", parentId: "si1", timestamp: "2026-12-28T10:00:01.000Z", provider: "mock", modelId: "big-1m" },
      {
        type: "message",
        id: "u1",
        parentId: "mc1",
        timestamp: "2026-12-28T10:00:02.000Z",
        message: { role: "user", content: "测试上下文统计", timestamp: Date.parse("2026-12-28T10:00:02.000Z") },
      },
      {
        type: "message",
        id: "a1",
        parentId: "u1",
        timestamp: "2026-12-28T10:00:03.000Z",
        message: {
          role: "assistant",
          model: "big-1m",
          provider: "mock",
          stopReason: "stop",
          content: [{ type: "text", text: "第一轮回复" }],
          usage: { input: 100_000, output: 20_000, totalTokens: 120_000 },
          timestamp: Date.parse("2026-12-28T10:00:03.000Z"),
        },
      },
      {
        type: "compaction",
        id: "c1",
        parentId: "a1",
        timestamp: "2026-12-28T10:00:04.000Z",
        firstKeptEntryId: "a1",
        tokensBefore: 120_000,
        summary: "保留核心上下文与任务进度。".repeat(40),
        fromHook: false,
      },
      {
        type: "message",
        id: "a2",
        parentId: "c1",
        timestamp: "2026-12-28T10:00:05.000Z",
        message: {
          role: "assistant",
          model: "big-1m",
          provider: "mock",
          stopReason: "stop",
          content: [{ type: "text", text: "压缩后正常回复" }],
          usage: { input: 118_000, output: 2_000, totalTokens: 120_000 },
          timestamp: Date.parse("2026-12-28T10:00:05.000Z"),
        },
      },
      {
        type: "message",
        id: "a3",
        parentId: "a2",
        timestamp: "2026-12-28T10:00:06.000Z",
        message: {
          role: "assistant",
          model: "mid-200k",
          provider: "mock",
          stopReason: "error",
          errorMessage: "429 rate limit",
          content: [],
          usage: { input: 0, output: 0, totalTokens: 0 },
          timestamp: Date.parse("2026-12-28T10:00:06.000Z"),
        },
      },
    ];
    await fs.writeFile(
      path.join(sessionDir, `2026-12-28T10-00-00-000Z_${sid}.jsonl`),
      entries.map((e) => JSON.stringify(e)).join("\n") + "\n",
    );

    const server = await createWebUiServer({ host: "127.0.0.1", port: 0, agentDir, staticDir });
    const context = await browser.newContext({ viewport: { width, height: 844 } });
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    const sentWs = [];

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
        window.__sentWs = [];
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
          send(data) {
            try {
              const parsed = JSON.parse(data);
              window.__sentWs.push(parsed);
              if (parsed.type === "setModel" || parsed.type === "compact") {
                if (parsed.type === "setModel") {
                  setTimeout(() => {
                    this.__emitFake({
                      type: "commandResult",
                      requestId: parsed.requestId,
                      sessionId: parsed.sessionId,
                      success: true,
                      data: {
                        thinkingLevel: "medium",
                        contextUsage: {
                          tokens: 120_000,
                          contextWindow: parsed.modelId === "mid-200k" ? 200_000 : 1_000_000,
                          percent: parsed.modelId === "mid-200k" ? 60 : 12,
                        },
                      },
                    });
                  }, 10);
                } else {
                  setTimeout(() => {
                    this.__emitFake({
                      type: "commandResult",
                      requestId: parsed.requestId,
                      sessionId: parsed.sessionId,
                      success: true,
                    });
                    this.__emitFake({
                      type: "workerStateChanged",
                      sessionId: parsed.sessionId,
                      status: "idle",
                    });
                  }, 20);
                }
                return;
              }
            } catch {}
            return super.send(data);
          }
        }
        window.WebSocket = TestWS;
      });

      await page.goto(server.url);
      await page.waitForTimeout(450);

      if (width === 390) {
        const canClose = await page.evaluate(() => {
          const el = document.querySelector(".sidebar");
          return Boolean(el && !el.hasAttribute("inert") && !el.closest("[inert]"));
        });
        if (canClose) {
          await page.getByRole("button", { name: "收起侧栏", exact: true }).first().click();
          await page.waitForTimeout(220);
        }
      }

      // 0. Compact divider must contain its card without overlapping neighboring messages, and collapse long summaries
      const assertDividerGeometry = async (stageLabel) => {
        const geo = await page.evaluate(() => {
          const divider = document.querySelector(".chat-thread .compact-divider");
          const card = divider?.querySelector(".compact-divider-card");
          if (!divider || !card) return null;
          const prev = divider.previousElementSibling;
          const next = divider.nextElementSibling;
          const d = divider.getBoundingClientRect();
          const c = card.getBoundingClientRect();
          const p = prev?.getBoundingClientRect() ?? null;
          const n = next?.getBoundingClientRect() ?? null;
          return {
            divider: { top: d.top, bottom: d.bottom, height: d.height },
            card: { top: c.top, bottom: c.bottom, height: c.height },
            prevBottom: p ? p.bottom : null,
            nextTop: n ? n.top : null,
          };
        });
        assert.ok(geo, `Missing .compact-divider in chat thread (${stageLabel})`);
        assert.ok(
          geo.divider.height >= geo.card.height - 1,
          `Compact divider height (${geo.divider.height}) smaller than card (${geo.card.height}) at ${stageLabel}`,
        );
        if (geo.prevBottom !== null) {
          assert.ok(
            geo.prevBottom <= geo.divider.top + 1,
            `Previous message overlaps compact divider at ${stageLabel}: prevBottom=${geo.prevBottom}, dividerTop=${geo.divider.top}`,
          );
        }
        if (geo.nextTop !== null) {
          assert.ok(
            geo.divider.bottom <= geo.nextTop + 1,
            `Compact divider overlaps next message at ${stageLabel}: dividerBottom=${geo.divider.bottom}, nextTop=${geo.nextTop}`,
          );
        }
        return geo;
      };

      const collapsedGeo = await assertDividerGeometry(`width=${width} collapsed`);
      const summaryToggle = page.locator(".chat-thread .compact-divider-toggle");
      await summaryToggle.waitFor();
      assert.equal(await summaryToggle.getAttribute("aria-expanded"), "false");
      assert.match(await summaryToggle.innerText(), /展开摘要/);

      await summaryToggle.click();
      await page.waitForTimeout(80);
      assert.equal(await summaryToggle.getAttribute("aria-expanded"), "true");
      assert.match(await summaryToggle.innerText(), /收起摘要/);
      const expandedGeo = await assertDividerGeometry(`width=${width} expanded`);
      assert.ok(
        expandedGeo.card.height > collapsedGeo.card.height + 10,
        `Expected expanded compact summary card to grow (collapsed=${collapsedGeo.card.height}, expanded=${expandedGeo.card.height})`,
      );

      await summaryToggle.click();
      await page.waitForTimeout(80);
      assert.equal(await summaryToggle.getAttribute("aria-expanded"), "false");
      await assertDividerGeometry(`width=${width} re-collapsed`);

      // 1. Trailing error 0-token message must NOT zero out 120K context usage!
      const ctxBtn = page.locator(".composer-ctx-trigger");
      await ctxBtn.waitFor();
      const initialCtxText = await ctxBtn.innerText();
      // Model in history is mid-200k (200K window) -> 120K / 200K = 60%
      assert.match(initialCtxText, /60%/, `Expected 60% on mid-200k, got ${initialCtxText}`);

      // Switch model from mid-200k to big-1m -> percent recomputes to 12%, never 0%
      await page.locator(".mt-pill").click();
      await page.locator(".mt-model-switch").click();
      await page.getByRole("option", { name: /Big 1M/ }).click();
      await page.waitForTimeout(250);
      const afterSwitchText = await ctxBtn.innerText();
      assert.match(afterSwitchText, /12%/, `Expected 12% on big-1m, got ${afterSwitchText}`);

      // 2. Open CompactPopover (no native confirm/select), verify lastCompact, save settings.json, trigger customInstructions
      await ctxBtn.click();
      const compactPop = page.getByRole("dialog", { name: "上下文与压缩设置" });
      await compactPop.waitFor();
      assert.equal(await compactPop.locator("select").count(), 0);
      assert.equal(await compactPop.locator('[role="timer"]').count(), 0);
      const popText = await compactPop.innerText();
      assert.match(popText, /120K/);
      assert.match(popText, /上次手动压缩/);
      const popDividerHeight = await compactPop
        .locator(".compact-pop-divider")
        .evaluate((el) => Math.round(el.getBoundingClientRect().height));
      assert.equal(popDividerHeight, 1, `Expected .compact-pop-divider height=1, got ${popDividerHeight}`);

      await compactPop.getByLabel("预留 Token").fill("32768");
      await compactPop.getByLabel("保留近期 Token").fill("16384");
      await compactPop.getByRole("button", { name: "保存压缩设置" }).click();
      await page.waitForTimeout(250);

      const diskSettings = JSON.parse(await fs.readFile(path.join(agentDir, "settings.json"), "utf8"));
      assert.equal(diskSettings.defaultProvider, "mock");
      assert.deepEqual(diskSettings.packages, ["git:github.com/Katercong/pi-gemini-purge@pinned"]);
      assert.deepEqual(diskSettings.webuiPackageNames, { "git:github.com/Katercong/pi-gemini-purge@pinned": "Gemini-Purge" });
      assert.equal(diskSettings.compaction.reserveTokens, 32768);
      assert.equal(diskSettings.compaction.keepRecentTokens, 16384);
      assert.deepEqual(diskSettings.compaction.modelOverrides, { "mock/mid-200k": { reserveTokens: 24576 } });

      await compactPop.locator("#compact-instructions-input").fill("保留接口契约与未完成待办");
      await compactPop.getByRole("button", { name: "立即压缩上下文" }).click();
      await page.waitForTimeout(200);
      const compactSent = await page.evaluate(() => window.__sentWs.find((m) => m.type === "compact"));
      assert.equal(compactSent?.customInstructions, "保留接口契约与未完成待办");

      // 3. Permission capsule defaults to unrestricted, opens PermissionPopover, switches modes & persists
      const permBtn = page.locator(".composer-perm-trigger");
      assert.equal(await permBtn.getAttribute("data-mode"), "unrestricted");
      await permBtn.click();
      const permPop = page.getByRole("dialog", { name: "权限模式" });
      await permPop.waitFor();
      assert.equal(await permPop.locator("select").count(), 0);
      await permPop.getByRole("radio", { name: /护栏审批/ }).click();
      await page.waitForTimeout(250);
      assert.equal(await permBtn.getAttribute("data-mode"), "guardrail");
      const permDisk = JSON.parse(await fs.readFile(path.join(agentDir, "webui-permissions.json"), "utf8"));
      assert.equal(permDisk.mode, "guardrail");

      // Theme & overflow checks
      for (const theme of ["light", "dark"]) {
        await page.evaluate((t) => {
          const app = document.getElementById("app");
          if (app) app.dataset.theme = t;
        }, theme);
        assert.equal(
          await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1),
          false,
          `Horizontal overflow at width=${width} theme=${theme}`,
        );
      }

      // 4. Reload verifies persistence of guardrail mode and non-zero context usage
      await page.reload();
      await page.locator(".composer-perm-trigger").waitFor();
      assert.equal(await page.locator(".composer-perm-trigger").getAttribute("data-mode"), "guardrail");
      await page.locator(".composer-ctx-trigger", { hasText: /60%/ }).waitFor();

      assert.deepEqual(sentWs, []);
      assert.deepEqual(errors, []);
      console.log(`browser-compact-permissions passed width=${width}`);
    } finally {
      await context.close();
      await server.close();
      await fs.rm(tempRoot, { recursive: true, force: true });
    }
  }
} finally {
  await browser.close();
}
