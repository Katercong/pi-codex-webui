// Disposable loopback WebUI with a workspace. Replay inbound events without sending any prompt.
import assert from "node:assert/strict";
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright-core");
const base = new URL(process.env.WEBUI_TEST_URL);
assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(base.hostname));
const b = await chromium.launch({ channel: "chrome" });
try {
  const p = await b.newPage({ viewport: { width: 1400, height: 800 } });
  p.setDefaultTimeout(8000);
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
  const emit = (type, fields = {}) =>
    socket.send(JSON.stringify({ type: "rpcEvent", sessionId: id, seq: ++seq, event: { type, ...fields } }));
  const start = () => emit("message_start", { message: { role: "assistant" } });
  const delta = (text) =>
    emit("message_update", { assistantMessageEvent: { type: "text_delta", delta: text } });
  const errors = [];
  p.on("pageerror", (e) => errors.push(e.message));
  await p.evaluate(() =>
    Object.defineProperty(navigator, "clipboard", {
      value: {
        writeText: async (s) => {
          window.copied = s;
        },
      },
    }),
  );
  const reply = async (text) => {
    const before = await p.locator(".assistant-col > .md-content").count();
    start();
    delta(text);
    emit("message_end", { message: { role: "assistant", stopReason: "stop" } });
    await p.waitForFunction((n) => document.querySelectorAll(".assistant-col > .md-content").length > n, before);
    let prevLen = -1;
    let stable = 0;
    for (let i = 0; i < 40; i++) {
      await p.waitForTimeout(100);
      const cur = await p.evaluate(() => {
        const list = document.querySelectorAll(".assistant-col > .md-content");
        const last = list[list.length - 1];
        return {
          len: last?.textContent?.length ?? 0,
          caret: document.querySelectorAll(".stream-caret").length,
        };
      });
      if (cur.len > 0 && cur.len === prevLen && cur.caret === 0) {
        if (++stable >= 2) break;
      } else {
        stable = 0;
        prevLen = cur.len;
      }
    }
  };
  const shell = "train run demo.py --device gpu --input ./data --output ./results";
  const sample = [
    "**在远程机器上运行脚本**",
    "```bash",
    shell,
    "```",
    "**在终端检查运行环境**",
    "```bash",
    'train exec --session demo --code "print(device.name, device.memory_available)"',
    "```",
    "",
    "---",
    "",
    "### 部署训练环境",
    "先安装命令行工具，再为项目启用所需服务。",
    "#### 1. 安装 `train` 和 `cloud`",
    "在终端确认版本，已有工具可以跳过这一步。",
    "#### 2. 启用项目服务",
    "打开 **[项目控制台](https://example.invalid/project)**，选择当前工作区。",
    "",
    "| 组件 | 状态 | 耗时 |",
    "| --- | --- | ---: |",
    "| 命令行工具 | 已安装 | 2 秒 |",
    "| 项目服务 | 待启用 | 12 秒 |",
  ].join("\n");
  await reply(sample);
  const content = p.locator(".assistant-col > .md-content").first();
  assert.equal(await content.locator("h4").count(), 2);
  assert.equal(await content.locator("hr").count(), 1);
  assert.equal(await content.locator("tbody tr").count(), 2);
  assert.equal(await content.locator("a").count(), 1);
  assert.ok((await content.locator(".code-card").first().boundingBox()).height < 62);
  await content.getByRole("button", { name: "复制代码" }).first().click();
  assert.equal(await p.evaluate(() => window.copied), shell);
  await p.waitForTimeout(1750);
  for (const width of [1440, 390, 320]) {
    await p.setViewportSize({ width, height: 1050 });
    await p.waitForTimeout(400);
    assert.ok(await p.locator(".chat-scroll").evaluate((el) => el.scrollWidth <= el.clientWidth + 1));
    if (process.env.PREVIEW_DIR)
      await content.screenshot({ path: process.env.PREVIEW_DIR + "/reply-" + width + ".png" });
  }
  await reply(
    "##### 子项\n###### 备注\n\n3. 第三步\n   - 子步骤\n4. 第四步\n\n- [x] 已确认\n- [ ] 等待\n\n> **说明**\n\n```js title=sample\n" +
      Array.from({ length: 22 }, (_, i) => "const x" + i + " = " + i).join("\n") +
      "\n```\n\n<img src=x onerror=alert(1)>",
  );
  assert.equal(await p.locator("h5.md-heading,h6.md-heading").count(), 2);
  assert.equal(await p.locator("ol[start='3'] ul").count(), 1);
  assert.equal(await p.locator(".md-task input:checked").count(), 1);
  assert.equal(await p.locator(".md-content img").count(), 0);
  await p.locator(".code-expand").click();
  assert.equal(await p.locator(".code-card").last().locator(".code-line").count(), 22);
  const json = '{"task":12345678912345678901,"items":["a,b",{"ok":true}]}';
  await reply(json);
  const card = p.locator(".code-card").last();
  assert.match(await card.innerText(), /12345678912345678901/);
  await card.getByText("原文").click();
  assert.equal(await card.locator("pre").textContent(), json);
  await card.getByLabel("复制代码").click();
  assert.equal(await p.evaluate(() => window.copied), json);
  assert.deepEqual(errors, []);
  console.log("markdown layout, nested lists, tables, code, JSON and copy passed");
} finally {
  await b.close();
}
