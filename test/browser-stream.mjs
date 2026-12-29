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
  const emit = (type, fields = {}) =>
    socket.send(JSON.stringify({ type: "rpcEvent", sessionId: id, seq: ++seq, event: { type, ...fields } }));
  const start = () => emit("message_start", { message: { role: "assistant" } });
  const delta = (text) =>
    emit("message_update", { assistantMessageEvent: { type: "text_delta", delta: text } });
  const thinkingDelta = (text) =>
    emit("message_update", { assistantMessageEvent: { type: "thinking_delta", delta: text } });
  const input = p.locator(".composer-textarea");
  await p.setViewportSize({ width: 320, height: 560 });
  const pillWidthIdle = await p.locator(".ssh-pill").evaluate((el) => el.getBoundingClientRect().width);
  await input.fill("等待首字测试");
  await p.getByRole("button", { name: "发送消息" }).click();
  const statusRow = p.locator(".live-activity-bar");
  await statusRow.waitFor();
  assert.match(await statusRow.innerText(), /连接中/);
  const clock = p.locator(".chat-pane [role='timer']");
  await clock.waitFor();
  assert.equal(await p.locator(".chat-header [role='timer']").count(), 0);
  const pillWidthBusy = await p.locator(".ssh-pill").evaluate((el) => el.getBoundingClientRect().width);
  assert.ok(Math.abs(pillWidthBusy - pillWidthIdle) < 2, `ssh-pill jumped: ${pillWidthIdle} -> ${pillWidthBusy}`);
  await p.waitForFunction(() => /^\d+s$/.test(document.querySelector(".chat-pane [role='timer']")?.textContent?.trim() || ""));
  await p.waitForFunction(() => {
    const t = document.querySelector(".chat-pane [role='timer']")?.textContent?.trim() || "";
    return parseInt(t, 10) >= 1;
  });
  assert.ok(await clock.isVisible());
  const box = p.locator(".composer-box");
  assert.ok(await box.evaluate((el) => {
    const beam = getComputedStyle(el, "::before");
    return parseFloat(beam.height) >= el.clientHeight && parseFloat(beam.width) >= el.clientWidth;
  }));
  await p.emulateMedia({ reducedMotion: "reduce" });
  assert.equal(await box.evaluate((el) => getComputedStyle(el, "::before").animationName), "none");
  await p.waitForFunction(() => {
    const el = document.querySelector(".run-status-label");
    return el && getComputedStyle(el).color !== "rgba(0, 0, 0, 0)";
  });
  await p.emulateMedia({ reducedMotion: "no-preference" });
  socket.send(JSON.stringify({ type: "workerStateChanged", sessionId: id, status: "starting" }));
  await p.waitForFunction(() => document.querySelector(".live-activity-bar")?.textContent?.includes("启动会话中"));
  assert.ok(await p.getByRole("button", { name: "停止生成" }).isVisible());
  start();
  await p.waitForFunction(() => document.querySelector(".live-activity-bar")?.textContent?.includes("已连接模型，等待首包"));
  assert.equal(await p.locator(".process-trigger").count(), 0);
  // Test auto_retry_start -> amber warn banner with attempt & reason -> auto_retry_end
  emit("auto_retry_start", { attempt: 2, maxAttempts: 3, delayMs: 4000, errorMessage: "502 Bad Gateway" });
  await p.waitForFunction(() => document.querySelector(".live-activity-bar")?.textContent?.includes("接口重试 2/3"));
  assert.equal(await statusRow.getAttribute("data-tone"), "warn");
  assert.match(await statusRow.innerText(), /网关 502/);
  emit("auto_retry_end", { success: true, attempt: 2 });
  thinkingDelta("分析需求");
  await p.waitForFunction(() => document.querySelector(".process-trigger")?.textContent?.includes("思考中"));
  // Inline thinking indicator is visible at bottom -> bottom LiveActivityBar auto-hides, single role="timer" moves to ProcessPanel
  await p.waitForFunction(() => !document.querySelector(".live-activity-bar"));
  assert.equal(await p.locator("[role='timer']").count(), 1);
  emit("message_end", { message: { role: "assistant", stopReason: "stop" } });
  socket.send(JSON.stringify({ type: "workerStateChanged", sessionId: id, status: "idle" }));
  await p.waitForFunction(() => !document.querySelector(".live-activity-bar"));
  socket.send(JSON.stringify({
    type: "threadSnapshot", sessionId: id, seq, status: "running", isStreaming: true,
    partialAssistant: null, activeTools: {}, widgets: {}, statusMap: {}, queue: { steering: [], followUp: [] },
  }));
  await statusRow.waitFor();
  assert.match(await statusRow.innerText(), /等待模型响应/);
  socket.send(JSON.stringify({
    type: "error", error: { code: "INTERNAL_ERROR", message: "模拟错误" },
  }));
  await p.waitForFunction(() => !document.querySelector(".live-activity-bar"));
  await p.setViewportSize({ width: 1400, height: 800 });
  const reloaded = p.waitForResponse((r) => r.url().endsWith("/" + id + "/history"));
  await p.reload();
  await reloaded;
  await clock.waitFor({ state: "detached" });
  const panel = p.locator(".process-trigger");
  for (let i = 0; i < 8; i++) {
    start();
    if (i === 1) {
      await p.waitForFunction(() => document.querySelector(".process-trigger")?.textContent?.includes("已连接模型"));
      emit("message_update", { assistantMessageEvent: { type: "thinking_start", contentIndex: 0 } });
      await p.waitForFunction(() => document.querySelector(".process-trigger")?.textContent?.includes("深度思考中"));
      emit("message_update", {
        assistantMessageEvent: {
          type: "toolcall_start",
          contentIndex: 1,
          partial: { content: [{ type: "thinking", thinking: "" }, { type: "toolCall", id: "prep-1", name: "write", arguments: {} }] },
        },
      });
      await p.waitForFunction(() => document.querySelector(".process-trigger")?.textContent?.includes("准备调用工具"));
      emit("message_update", {
        assistantMessageEvent: {
          type: "toolcall_delta",
          contentIndex: 1,
          delta: "x".repeat(1200),
          partial: { content: [{ type: "thinking", thinking: "" }, { type: "toolCall", id: "prep-1", name: "write", arguments: { path: "src/out.ts" } }] },
        },
      });
      await p.waitForFunction(() => {
        const text = document.querySelector(".process-trigger")?.textContent || "";
        return text.includes("正在生成工具参数") && text.includes("out.ts") && text.includes("1.2 KB");
      });
      assert.equal(await p.locator("[role='timer']").count(), 1);
    }
    delta("准备检查文件");
    emit("message_end", { message: { role: "assistant", stopReason: "toolUse" } });
    const toolCallId = "tool" + i;
    emit("tool_execution_start", { toolName: "read", toolCallId, args: { path: "sample.txt" } });
    if (i === 0) {
      await panel.waitFor();
      // Active stage auto-expands live; completed earlier stages collapse into .stage-row
      assert.equal(await panel.getAttribute("aria-expanded"), "true");
      assert.match(await panel.innerText(), /正在读取/);
      assert.match(await panel.innerText(), /sample\.txt/);
      await p.locator(".tool-head").waitFor();
    }
    emit("tool_execution_end", { toolCallId, isError: i === 1, result: "sample ".repeat(5000) });
    if (i === 0) {
      await p.waitForFunction(() => document.querySelector(".process-trigger")?.textContent?.includes("回传工具结果"));
    }
  }
  // Completed earlier stages are auto-collapsed into single-line .stage-row entries
  await p.locator(".stage-row").nth(6).waitFor();
  assert.equal(await panel.count(), 1);
  assert.equal(await p.locator(".tool-pre").count(), 0);
  // Expand stage 0 to inspect its tool output
  await p.locator(".stage-row-trigger").first().click();
  await p.locator(".tool-head").first().click();
  await p.locator(".tool-pre").waitFor();
  // Read an image file -> semantic "正在查看图片" in ProcessPanel; LiveActivityBar hides while inline indicator is visible,
  // re-appears when scrolled out of view, and hides again when jumping back to bottom.
  const tinyPngB64 = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFElEQVQIW2P8z8BQz0AEYBxVSF+FABJADveWkH6oAAAAAElFTkSuQmCC";
  start();
  emit("message_end", { message: { role: "assistant", stopReason: "toolUse" } });
  emit("tool_execution_start", { toolName: "read", toolCallId: "img-read-1", args: { path: "preview.png" } });
  await p.waitForFunction(() => document.querySelector(".process-trigger")?.textContent?.includes("正在查看图片"));
  await p.waitForFunction(() => !document.querySelector(".live-activity-bar"));
  assert.equal(await p.locator("[role='timer']").count(), 1);
  // Simulate long preceding history so scrolling to top moves ALL active indicators below the viewport.
  await p.evaluate(() => {
    const thread = document.querySelector(".chat-thread");
    const scroller = document.querySelector(".chat-scroll");
    if (thread instanceof HTMLElement && scroller instanceof HTMLElement) {
      thread.style.paddingTop = "1200px";
      scroller.scrollTop = 0;
      scroller.dispatchEvent(new Event("scroll"));
    }
  });
  await p.waitForFunction(() => document.querySelector(".live-activity-bar")?.textContent?.includes("正在查看图片"));
  assert.equal(await p.locator("[role='timer']").count(), 1);
  await statusRow.click();
  await p.waitForFunction(() => !document.querySelector(".live-activity-bar"));
  await p.evaluate(() => {
    const thread = document.querySelector(".chat-thread");
    if (thread instanceof HTMLElement) thread.style.paddingTop = "";
  });
  emit("tool_execution_end", {
    toolCallId: "img-read-1",
    result: { content: [{ type: "image", data: tinyPngB64, mimeType: "image/png" }] },
  });
  await p.locator(".stage-thumb-strip img").waitFor();
  // Toggle panel collapsed & verify tool-pre unmounts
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
  assert.match(await panel.innerText(), /9 次工具/);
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
  // Keep these replays separate from the original link and eight-step assertions.
  await p.setViewportSize({ width: 1400, height: 800 });
  const reset = p.waitForResponse((r) => r.url().endsWith("/" + id + "/history"));
  await p.reload();
  await reset;
  const answers = p.locator(".assistant-col > .md-content");
  const stop = () => emit("message_end", { message: { role: "assistant", stopReason: "stop" } });
  const replay = async (text, index, settle = false) => {
    await p.evaluate(({ index, text }) => {
      const started = performance.now();
      window.framesSeen = [];
      const sample = () => {
        const nodes = document.querySelectorAll(".assistant-col > .md-content");
        const value = nodes[index]?.textContent ?? "";
        const restored = nodes[index]?.closest("article")?.dataset.messageId === "entry-" + index;
        window.framesSeen.push({ value, restored, count: nodes.length, elapsed: performance.now() - started });
        if (value !== text) requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    }, { index, text });
    start();
    delta(text);
    stop();
    if (settle) emit("agent_settled");
    await p.waitForFunction((text) => window.framesSeen.at(-1)?.value === text, text);
    const frames = await p.evaluate(() => window.framesSeen);
    const first = frames.findIndex((f) => f.value.length);
    const visible = frames.slice(first);
    assert.ok(visible.every((f, i) => f.count === index + 1 && text.startsWith(f.value) &&
      (!i || f.value.length >= visible[i - 1].value.length)));
    const lengths = [...new Set(visible.map((f) => f.value.length))];
    assert.ok(lengths.length >= (text.length === 15 ? 2 : 4), JSON.stringify(lengths));
    if (settle) {
      const before = visible.filter((f) => !f.restored);
      const after = visible.filter((f) => f.restored);
      assert.ok(before.length && new Set(after.map((f) => f.value.length)).size >= 4);
    }
    if (text.length === 15) assert.ok(visible[0].elapsed < 280, JSON.stringify(visible[0]));
    assert.equal(await answers.nth(index).textContent(), text);
  };
  const replies = ["长".repeat(400), "短".repeat(15), "终".repeat(400)];
  await replay(replies[0], 0);
  await replay(replies[1], 1);
  start();
  delta("检查文件");
  emit("message_end", { message: { role: "assistant", stopReason: "toolUse" } });
  emit("tool_execution_start", { toolName: "read", toolCallId: "last", args: { path: "sample.txt" } });
  emit("tool_execution_end", { toolCallId: "last", result: "ok" });
  await panel.waitFor();
  const historyPath = "**/" + id + "/history";
  await p.route(historyPath, async (route) => {
    await p.waitForFunction(() => window.framesSeen.some((f) => f.value.length > 0));
    await route.fulfill({ json: {
        messages: replies.map((text, i) => ({
          id: "restored-" + i, entryId: "entry-" + i, role: "assistant", text,
          timestamp: new Date().toISOString(), tools: [], images: [], codeBlocks: [],
          thinking: "", isStreaming: false, phase: "done",
        })),
    } });
  });
  const refreshed = p.waitForResponse(historyPath);
  await replay(replies[2], 2, true);
  await refreshed;
  await panel.waitFor({ state: "detached" });
  assert.deepEqual(await answers.allTextContents(), replies);
  console.log("stream frames", sizes.length, "tool chain and link replay passed");
} finally {
  await b.close();
}
