// Self-contained isolated browser E2E for v0.11.0:
// - inline ask_question card (above composer, no modal backdrop), single/multi/custom/keyboard
// - standard confirm UI still opens ExtensionUiModal
// - cold-start /grill-me slash command suggestion
// - WebSearchSettingsModal from SystemCapsule + 390px zero horizontal overflow
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createWebUiServer } from "../dist/src/server/server.js";

const staticDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist/web");
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright-core");

const browser = await chromium.launch({ channel: "chrome" });
try {
  for (const width of [1440, 390]) {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), `pi-webui-askweb-${width}-`));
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

      // Inject WS interceptor to emit ask_question + confirm events and capture extensionUiResponse
      await page.addInitScript(() => {
        const OrigWS = window.WebSocket;
        window.__uiResponses = [];
        window.__sockets = [];
        class TestWS extends OrigWS {
          constructor(url, protocols) {
            super(url, protocols);
            window.__sockets.push(this);
            const origAdd = this.addEventListener.bind(this);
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
            this.__origAdd = origAdd;
          }
          send(data) {
            try {
              const parsed = JSON.parse(data);
              if (parsed.type === "extensionUiResponse") {
                window.__uiResponses.push(parsed);
                return;
              }
            } catch {}
            return super.send(data);
          }
        }
        window.WebSocket = TestWS;
      });

      const btn = (name) => page.getByRole("button", { name, exact: true }).first();
      await page.goto(server.url);
      if (width === 390 && (await btn("展开侧栏").isVisible())) await btn("展开侧栏").click();
      await page.getByRole("button", { name: "在此目录新建会话" }).first().click();
      await page.waitForTimeout(450);

      // 1. Cold-start /grill-me slash command suggestion
      const closeSidebarIfOpen = async () => {
        if (width !== 390) return;
        const canClose = await page.evaluate(() => {
          const el = document.querySelector(".sidebar");
          return Boolean(el && !el.hasAttribute("inert") && !el.closest("[inert]"));
        });
        if (canClose) {
          await btn("收起侧栏").click();
          await page.waitForTimeout(260);
        }
      };
      await closeSidebarIfOpen();
      const textarea = page.locator(".composer-textarea");
      await textarea.click();
      await textarea.fill("/grill");
      await page.waitForSelector(".slash-popover");
      const slashText = await page.locator(".slash-popover").innerText();
      assert.match(slashText, /\/grill-me/);
      await textarea.fill("");

      // 2. WebSearchSettingsModal from SystemCapsule + persistence + zero overflow
      if (width === 390 && (await btn("展开侧栏").isVisible())) await btn("展开侧栏").click();
      await page.locator(".vps-capsule").click();
      await page.getByRole("button", { name: /· 配置/ }).click();
      await page.getByRole("dialog", { name: "联网搜索设置" }).waitFor();
      await page.getByRole("tab", { name: "Tavily" }).click();
      await page.locator("#ws-tavily-key").fill("tvly-browser-secret-9988");
      await page.getByRole("dialog", { name: "联网搜索设置" }).getByRole("button", { name: "保存" }).click();
      await page.waitForTimeout(300);

      const savedCfg = await (await fetch(`${server.url}/api/system/web-search`)).json();
      assert.equal(savedCfg.provider, "tavily");
      assert.equal(savedCfg.hasTavilyKey, true);
      assert.match(savedCfg.maskedTavilyKey, /\*\*\*\*9988/);
      assert.ok(!JSON.stringify(savedCfg).includes("browser-secret"));

      const wsOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
      assert.equal(wsOverflow, false, `WebSearchSettingsModal overflowed at width=${width}`);
      await page.getByRole("dialog", { name: "联网搜索设置" }).getByRole("button", { name: "关闭", exact: true }).click();
      await closeSidebarIfOpen();

      // 3. Inline AskQuestionCard (2 questions: single + multi with custom text)
      const sessions = await (await fetch(`${server.url}/api/sessions`)).json();
      const sessionId = sessions[0].id;
      await page.evaluate((sid) => {
        const ws = window.__sockets[window.__sockets.length - 1];
        ws.__emitFake({
          type: "rpcEvent",
          sessionId: sid,
          seq: 1,
          runId: "test-run-1",
          event: {
            type: "extension_ui_request",
            id: "ask-1",
            method: "input",
            title: "方案访谈",
            placeholder: null,
            kind: "askQuestion",
            askQuestion: {
              version: 1,
              title: "方案访谈",
              mode: "grill",
              questions: [
                {
                  id: "q1",
                  question: "优先选择哪种方式？",
                  options: [
                    { label: "方案 A", description: "更轻量", recommended: true },
                    { label: "方案 B", description: "更灵活" },
                  ],
                  multiSelect: false,
                  allowCustom: true,
                },
                {
                  id: "q2",
                  question: "还需要哪些能力？",
                  options: [
                    { label: "缓存" },
                    { label: "重试" },
                  ],
                  multiSelect: true,
                  allowCustom: true,
                },
              ],
            },
          },
        });
      }, sessionId);

      const askCard = page.locator(".ask-card");
      await askCard.waitFor();
      // Must NOT open ExtensionUiModal backdrop
      assert.equal(await page.locator(".modal-backdrop.open").count(), 0);
      // Must have zero role="timer" added
      assert.equal(await askCard.locator('[role="timer"]').count(), 0);
      // Recommended badge visible
      assert.match(await askCard.innerText(), /推荐/);
      // Zero horizontal overflow with ask card visible
      const cardOverflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
      assert.equal(cardOverflow, false, `AskQuestionCard overflowed at width=${width}`);

      // Pick recommended option via click (or keyboard on desktop)
      if (width === 1440) {
        await page.keyboard.press("1");
      } else {
        await askCard.getByRole("radio", { name: /方案 A/ }).click();
      }
      await askCard.getByRole("button", { name: "下一题" }).click();
      await askCard.getByRole("checkbox", { name: /缓存/ }).click();
      await askCard.getByRole("checkbox", { name: /其他/ }).click();
      await askCard.locator(".ask-custom-textarea").fill("加上超时提示");
      await askCard.getByRole("button", { name: "提交回答" }).click();
      await askCard.waitFor({ state: "detached" });

      const responses = await page.evaluate(() => window.__uiResponses);
      assert.equal(responses.length, 1);
      assert.equal(responses[0].id, "ask-1");
      const parsedAnswer = JSON.parse(responses[0].value);
      assert.deepEqual(parsedAnswer.answers[0], { id: "q1", question: "优先选择哪种方式？", selected: ["方案 A"] });
      assert.deepEqual(parsedAnswer.answers[1], {
        id: "q2",
        question: "还需要哪些能力？",
        selected: ["缓存"],
        customText: "加上超时提示",
      });

      // 4. extension_ui_resolved dismisses pending ask card; prototype-key id "constructor" renders safely
      await page.evaluate((sid) => {
        const ws = window.__sockets[window.__sockets.length - 1];
        ws.__emitFake({
          type: "rpcEvent",
          sessionId: sid,
          seq: 2,
          runId: "test-run-1",
          event: {
            type: "extension_ui_request",
            id: "ask-proto",
            method: "input",
            title: "原型键测试",
            placeholder: null,
            kind: "askQuestion",
            askQuestion: {
              version: 1,
              title: "原型键测试",
              mode: "ask",
              questions: [
                {
                  id: "constructor",
                  question: "是否通过原型键校验？",
                  options: [{ label: "通过" }, { label: "失败" }],
                  multiSelect: false,
                  allowCustom: false,
                },
              ],
            },
          },
        });
      }, sessionId);
      await askCard.waitFor();
      await page.evaluate((sid) => {
        const ws = window.__sockets[window.__sockets.length - 1];
        ws.__emitFake({
          type: "rpcEvent",
          sessionId: sid,
          seq: 3,
          runId: "test-run-1",
          event: {
            type: "extension_ui_resolved",
            id: "ask-proto",
          },
        });
      }, sessionId);
      await askCard.waitFor({ state: "detached" });

      // 5. Standard confirm UI still opens ExtensionUiModal
      await page.evaluate((sid) => {
        const ws = window.__sockets[window.__sockets.length - 1];
        ws.__emitFake({
          type: "rpcEvent",
          sessionId: sid,
          seq: 4,
          runId: "test-run-1",
          event: {
            type: "extension_ui_request",
            id: "confirm-1",
            method: "confirm",
            title: "常规确认",
            message: "是否继续操作？",
            kind: "standard",
          },
        });
      }, sessionId);
      await page.getByRole("dialog", { name: "常规确认" }).waitFor();
      await page.getByRole("dialog", { name: "常规确认" }).getByRole("button", { name: "确认" }).click();
      await page.waitForTimeout(150);
      const allResp = await page.evaluate(() => window.__uiResponses);
      assert.equal(allResp[1]?.id, "confirm-1");
      assert.equal(allResp[1]?.confirmed, true);

      assert.deepEqual(errors, []);
      console.log(`browser-ask-web passed width=${width}`);
    } finally {
      await context.close();
      await server.close();
      await fs.rm(tempRoot, { recursive: true, force: true });
    }
  }
} finally {
  await browser.close();
}
