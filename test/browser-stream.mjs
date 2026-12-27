// Disposable loopback WebUI with a workspace. Replay inbound events without sending any prompt.
import assert from "node:assert/strict";
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright-core");
const base = new URL(process.env.WEBUI_TEST_URL);
assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(base.hostname));
const b = await chromium.launch({ channel: "chrome" });
try {
  const p = await b.newPage({ viewport: { width: 1400, height: 800 } });
  p.setDefaultTimeout(8000);
  const histories = [];
  p.on("request", (req) => {
    if (req.url().endsWith("/history")) histories.push(req.url());
  });
  let socket,
    id,
    seq = 0;
  await p.routeWebSocket("**/ws", (ws) => {
    socket = ws;
    ws.onMessage((data) => {
      const msg = JSON.parse(data);
      if (msg.type === "subscribe") {
        id = msg.sessionId;
        ws.send(JSON.stringify({ type: "subscribed", sessionId: id }));
        ws.send(JSON.stringify({
          type: "threadSnapshot", sessionId: id, seq, status: "idle", isStreaming: false,
          widgets: {}, statusMap: {}, queue: { steering: [], followUp: [] },
        }));
      }
    });
  });
  await p.goto(base.origin);
  const created = p.waitForResponse(
    (r) => r.request().method() === "POST" && r.url().endsWith("/api/sessions"),
  );
  await p.getByLabel("在此目录新建会话").first().click();
  const session = await (await created).json();
  await p.waitForTimeout(750);
  assert.equal(id, session.id);
  const historyCount = () => histories.filter((url) => url.endsWith("/" + id + "/history")).length;
  assert.equal(historyCount(), 1);
  const synced = p.waitForResponse((r) => r.url().endsWith("/" + id + "/history"));
  await socket.close();
  await synced;
  await p.waitForTimeout(300);
  assert.equal(historyCount(), 2);
  const input = p.locator(".composer-textarea");
  await input.fill("等待首字测试");
  await input.press("Enter");
  const clock = p.getByRole("timer");
  await clock.waitFor();
  await p.setViewportSize({ width: 320, height: 560 });
  await p.waitForFunction(() => document.querySelector('[role="timer"]')?.textContent.includes("0:01"));
  assert.ok(await clock.isVisible());
  const box = p.locator(".composer-box");
  assert.ok(await box.evaluate((el) => {
    const beam = getComputedStyle(el, "::before");
    return parseFloat(beam.height) >= el.clientHeight && parseFloat(beam.width) >= el.clientWidth;
  }));
  await p.emulateMedia({ reducedMotion: "reduce" });
  assert.equal(await box.evaluate((el) => getComputedStyle(el, "::before").animationName), "none");
  await p.emulateMedia({ reducedMotion: "no-preference" });
  await p.setViewportSize({ width: 1400, height: 800 });
  const reloaded = p.waitForResponse((r) => r.url().endsWith("/" + id + "/history"));
  await p.reload();
  await reloaded;
  await clock.waitFor({ state: "detached" });
  const emit = (type, fields = {}) =>
    socket.send(JSON.stringify({ type: "rpcEvent", sessionId: id, seq: ++seq, event: { type, ...fields } }));
  const start = () => emit("message_start", { message: { role: "assistant" } });
  const delta = (text) =>
    emit("message_update", { assistantMessageEvent: { type: "text_delta", delta: text } });
  const panel = p.locator(".process-trigger");
  for (let i = 0; i < 8; i++) {
    start();
    delta("准备检查文件");
    emit("message_end", { message: { role: "assistant", stopReason: "toolUse" } });
    const toolCallId = "tool" + i;
    emit("tool_execution_start", { toolName: "read", toolCallId, args: { path: "sample.txt" } });
    if (i === 0) {
      await panel.waitFor();
      assert.equal(await panel.getAttribute("aria-expanded"), "false");
      await panel.click();
      await p.locator(".tool-head").waitFor();
    }
    emit("tool_execution_end", { toolCallId, isError: i === 1, result: "sample ".repeat(5000) });
  }
  await p.locator(".tool-head").nth(7).waitFor();
  assert.equal(await panel.count(), 1);
  assert.equal(await p.locator(".tool-pre").count(), 0);
  await p.locator(".tool-head").first().click();
  await p.locator(".tool-pre").waitFor();
  await panel.click();
  await p.locator(".tool-pre").waitFor({ state: "detached" });
  start();
  const burst = "连续文本和表情🎉".repeat(40);
  await p.evaluate(() => {
    window.sizes = [];
    const sample = () => {
      const n = document.querySelector(".assistant-col>.md-content")?.textContent.length || 0;
      if (n !== window.sizes.at(-1)) window.sizes.push(n);
      if (n < 320) requestAnimationFrame(sample);
    };
    sample();
  });
  delta(burst);
  await p.getByText(burst, { exact: true }).first().waitFor();
  const sizes = await p.evaluate(() => window.sizes);
  assert.ok(sizes.length >= 4, JSON.stringify(sizes));
  const url = "https://example.invalid/login?state=" + "a".repeat(360) + "&next=%2Ftest&v=(2)";
  delta("\n\n👉 **[点击示例](" + url);
  await p.waitForTimeout(500);
  assert.equal(await p.locator(".md-link").count(), 0);
  delta(
    ")**\n\n[**第二条**](https://example.invalid/two)\n\n`[示例](https://example.invalid/code)` [无效](javascript:alert(1))",
  );
  emit("message_end", { message: { role: "assistant", stopReason: "stop" } });
  const link = p.getByRole("link", { name: "点击示例" });
  await link.waitFor();
  await p.getByRole("link", { name: "第二条" }).waitFor();
  assert.equal(await p.locator(".md-link").count(), 2);
  assert.equal(await link.getAttribute("href"), url);
  assert.equal(await link.getAttribute("target"), "_blank");
  assert.match(await link.getAttribute("rel"), /noopener/);
  assert.equal(await panel.getAttribute("aria-expanded"), "false");
  assert.match(await panel.innerText(), /8 次工具/);
  assert.match(await panel.innerText(), /1 项失败/);
  await p.context().route("https://example.invalid/**", (r) => r.fulfill({ body: "offline fixture" }));
  const popup = p.waitForEvent("popup");
  await link.click();
  const tab = await popup;
  await tab.waitForLoadState();
  assert.equal(tab.url(), url);
  await tab.close();
  await p.setViewportSize({ width: 320, height: 560 });
  await p.waitForTimeout(400);
  assert.ok(await p.locator(".chat-scroll").evaluate((e) => e.scrollWidth <= e.clientWidth + 1));
  await panel.press("Enter");
  await p.waitForTimeout(400);
  assert.ok((await p.locator(".process-stream").boundingBox()).height <= 240);
  console.log("stream frames", sizes.length, "tool chain and link replay passed");
} finally {
  await b.close();
}
