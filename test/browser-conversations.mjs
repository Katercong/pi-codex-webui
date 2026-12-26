// Requires a disposable local WebUI, 205 fixture threads and a local test gateway.
// ask419 returns a 403, askN returns replyN!. No external model may be configured.
import assert from "node:assert/strict";
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright-core");
const url = new URL(process.env.WEBUI_TEST_URL);
const loopback = (u) => assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(u.hostname));
loopback(url);
const get = async (path) => (await fetch(url.origin + "/api/" + path)).json();
const cfg = await get("models/providers");
assert.equal(cfg.providers.length, 1);
loopback(new URL(cfg.providers[0].baseUrl));
assert.ok(cfg.providers[0].models.every((m) => /^model-\d+$/.test(m.id)));
const all = await get("sessions?limit=500");
const first = all.find((s) => s.title === "FIRST-unique");
assert.ok(first && all.length >= 205);
assert.equal((await get("sessions?id=" + first.id)).length, 1);
const b = await chromium.launch({ channel: "chrome" });
try {
  const p = await b.newPage({ viewport: { width: 1440, height: 900 } });
  p.setDefaultTimeout(9500);
  const errors = [],
    sent = [];
  p.on("pageerror", (e) => errors.push(e.message));
  p.on("websocket", (ws) =>
    ws.on("framesent", ({ payload }) => {
      const msg = JSON.parse(payload);
      if (msg.type === "prompt") sent.push(msg);
    }),
  );
  const t = p.getByLabel("消息输入框"),
    field = p.getByRole("textbox", { name: "搜索会话", exact: true }),
    rows = p.locator(".thread-row");
  const btn = (name) => p.getByRole("button", { name, exact: true }).first();
  await p.goto(url.origin);
  await rows.first().waitFor();
  await t.fill("草稿");
  await t.press("Control+k");
  await field.fill("abc");
  await field.press("Escape");
  await p.waitForTimeout(300);
  await p.keyboard.type("xyz");
  assert.equal(await t.inputValue(), "草稿xyz");
  await t.press("Control+k");
  await field.fill("FIRST-unique");
  await p.getByText("FIRST-unique", { exact: true }).first().click();
  await p.locator(".chat-header").getByText("FIRST-unique", { exact: true }).waitFor();
  await p.waitForTimeout(450);
  await btn("加载更多会话").click();
  await p.waitForFunction((n) => document.querySelectorAll(".thread-row").length >= n, all.length);
  assert.equal(await rows.count(), all.length);
  await t.fill("ask712");
  await t.press("Enter");
  await p.getByText("reply712!", { exact: true }).last().waitFor();
  assert.equal(sent.length, 1);
  assert.equal(sent[0].sessionId, first.id);
  console.log("focus, page, old session prompt passed");
  await btn("在此目录新建会话").click();
  await p.waitForTimeout(650);
  await t.fill("ask419");
  await t.press("Enter");
  const retry = btn("重新发送");
  await retry.waitFor();
  await t.fill("下一条草稿");
  await t.evaluate((e) => e.setSelectionRange(1, 3));
  const data = await p.evaluate(() => document.createElement("canvas").toDataURL().split(",")[1]);
  await p
    .locator("input[type=file]")
    .setInputFiles({ name: "draft.png", mimeType: "image/png", buffer: Buffer.from(data, "base64") });
  await p.locator(".attachment-thumb").waitFor();
  await retry.click();
  await p.waitForTimeout(1800);
  assert.equal(await t.inputValue(), "下一条草稿");
  assert.deepEqual(await t.evaluate((e) => [e.selectionStart, e.selectionEnd]), [1, 3]);
  assert.equal(await p.locator(".attachment-thumb").count(), 1);
  assert.equal(sent.at(-1).message, "ask419");
  assert.equal(sent.length, 3);
  assert.ok(!sent.at(-1).images?.length);
  assert.deepEqual(errors, []);
  console.log("retry draft, selection and attachment passed");
} finally {
  await b.close();
}
