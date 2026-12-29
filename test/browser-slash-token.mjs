import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createWebUiServer } from "../dist/src/server/server.js";

const staticDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist/web");
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright-core");

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "pi-slash-e2e-"));
const agentDir = path.join(tmp, "agent");
const wsDir = path.join(tmp, "ws");
await fs.mkdir(wsDir, { recursive: true });
await fs.mkdir(agentDir, { recursive: true });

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
      body: JSON.stringify({ cwd: wsDir, title: "斜杠命令令牌测试" }),
    })
  ).json();

  await fs.appendFile(
    created.filePath,
    [
      JSON.stringify({
        type: "message",
        id: "u-cmd",
        parentId: null,
        timestamp: "2026-12-29T00:00:01.000Z",
        message: { role: "user", content: "/plan 重构登录", timestamp: 1 },
      }),
      JSON.stringify({
        type: "message",
        id: "a-cmd",
        parentId: "u-cmd",
        timestamp: "2026-12-29T00:00:02.000Z",
        message: { role: "assistant", content: [{ type: "text", text: "好的" }], stopReason: "stop", timestamp: 2 },
      }),
      JSON.stringify({
        type: "message",
        id: "u-path",
        parentId: "a-cmd",
        timestamp: "2026-12-29T00:00:03.000Z",
        message: { role: "user", content: "/Users/dev/app.ts 查看路径", timestamp: 3 },
      }),
    ].join("\n") + "\n",
    "utf8",
  );

  const page = await browser.newPage({ viewport: { width: 1440, height: 860 } });
  page.setDefaultTimeout(8_000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));

  await page.goto(srv.url);
  await page.locator(".thread-title", { hasText: "斜杠命令令牌测试" }).click();

  // 1. User message bubbles: highlight /plan, ignore /Users/dev/app.ts
  const bubbles = page.locator(".msg-row.is-user");
  await bubbles.first().waitFor();
  assert.equal(await bubbles.nth(0).locator(".slash-cmd-chip").count(), 1);
  assert.equal(await bubbles.nth(0).locator(".slash-cmd-chip").innerText(), "/plan");
  assert.equal(await bubbles.nth(1).locator(".slash-cmd-chip").count(), 0);

  // 2. Select /plan from slash popover -> blue highlighted token
  const input = page.locator(".composer-textarea");
  const wrap = page.locator(".composer-input-wrap");
  await input.click();
  await input.fill("/pl");
  await page.locator(".slash-popover").waitFor();
  await page.locator(".slash-popover .popover-row", { hasText: "/plan" }).first().dispatchEvent("mousedown");
  assert.equal(await input.inputValue(), "/plan ");
  assert.equal(await wrap.getAttribute("data-has-tokens"), "true");
  assert.equal(await page.locator(".composer-slash-token").count(), 1);
  assert.equal(await page.locator(".composer-slash-token").innerText(), "/plan");

  // Light & dark theme horizontal overflow check
  for (const theme of ["light", "dark"]) {
    await page.evaluate((t) => {
      const app = document.getElementById("app");
      if (app) app.dataset.theme = t;
    }, theme);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    assert.equal(overflow, false, `overflow in theme=${theme}`);
  }

  // 3. Typing body text keeps token protected
  await input.type("优化状态流");
  assert.equal(await input.inputValue(), "/plan 优化状态流");
  assert.equal(await page.locator(".composer-slash-token").count(), 1);

  // 4. Editing inside token (/pl|an) degrades highlight immediately to plain text
  await input.evaluate((el) => el.setSelectionRange(3, 3));
  await page.keyboard.press("Backspace");
  assert.equal(await input.inputValue(), "/pan 优化状态流");
  assert.equal(await wrap.getAttribute("data-has-tokens"), "false");
  assert.equal(await page.locator(".composer-slash-token").count(), 0);

  // 5. Select /grill-me -> Backspace trailing space keeps highlight -> Backspace at tail atomically deletes whole token
  await input.fill("/gr");
  await page.locator(".slash-popover").waitFor();
  await page.locator(".slash-popover .popover-row", { hasText: "/grill-me" }).first().dispatchEvent("mousedown");
  assert.equal(await input.inputValue(), "/grill-me ");
  assert.equal(await page.locator(".composer-slash-token").count(), 1);

  await page.keyboard.press("Backspace");
  assert.equal(await input.inputValue(), "/grill-me");
  assert.equal(await page.locator(".composer-slash-token").count(), 1);

  await page.keyboard.press("Backspace");
  assert.equal(await input.inputValue(), "");
  assert.equal(await wrap.getAttribute("data-has-tokens"), "false");
  assert.equal(await page.locator(".composer-slash-token").count(), 0);

  assert.deepEqual(errors, []);
  console.log("browser-slash-token passed");
} finally {
  await browser.close();
  await srv.close();
  await fs.rm(tmp, { recursive: true, force: true });
}
