// Isolated WebUI with a configured test provider. No inference requests.
import assert from "node:assert/strict";
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright-core");
const base = new URL(process.env.WEBUI_TEST_URL);
assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(base.hostname));
const b = await chromium.launch({ channel: "chrome" });
try {
  await Promise.all(
    [
      ["定时任务", "#sched-name"],
      ["插件与扩展", "#plugin-add-name"],
      ["新建会话", '[aria-label="自定义工作区目录"]'],
      ["模型管理", "#model-name-input"],
    ].map(async ([label, selector]) => {
      const p = await b.newPage();
      p.setDefaultTimeout(5000);
      let ticks = 0;
      p.on("websocket", (w) =>
        w.on("framereceived", ({ payload }) => {
          if (JSON.parse(payload).type === "systemMetrics") ticks++;
        }),
      );
      await p.goto(base.origin);
      const opener = p.getByRole("button", { name: label }).first();
      await opener.click();
      if (label === "新建会话") {
        await p.getByRole("button", { name: "手动输入路径", exact: true }).click();
      }
      if (label === "模型管理") {
        await p.locator('.ov-provider-actions [title="编辑"]').first().click();
        await p.locator('[aria-label^="编辑模型"]').first().click();
      }
      let el = p.locator(selector);
      await el.fill("draft");
      await el.evaluate((e) => e.setSelectionRange(1, 3));
      const start = ticks;
      await p.waitForTimeout(20100);
      assert.ok(ticks - start >= 3);
      assert.deepEqual(
        await el.evaluate((e) => [e === document.activeElement, e.selectionStart, e.selectionEnd]),
        [true, 1, 3],
      );
      await p.keyboard.type("中文");
      assert.equal(await el.inputValue(), "d中文ft");
      for (let i = 0; i < 8; i++) {
        await p.keyboard.press("Shift+Tab");
        assert.ok(await p.evaluate(() => !!document.activeElement.closest(".modal-backdrop.open")));
      }
      console.log(label, "focus pass", ticks - start);
    }),
  );
} finally {
  await b.close();
}
