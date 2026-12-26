// Uses the same disposable local gateway as browser-conversations.
import assert from "node:assert/strict";
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright-core");
const url = new URL(process.env.WEBUI_TEST_URL);
const local = (u) => assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(u.hostname));
local(url);
const cfg = await (await fetch(url.origin + "/api/models/providers")).json();
assert.equal(cfg.providers.length, 1);
local(new URL(cfg.providers[0].baseUrl));
assert.ok(cfg.providers[0].models.every((m) => /^model-\d+$/.test(m.id)));
const b = await chromium.launch({ channel: "chrome" });
try {
  const p = await b.newPage({ viewport: { width: 1440, height: 900 } });
  p.setDefaultTimeout(12000);
  const t = p.getByLabel("消息输入框"),
    pane = p.locator(".chat-scroll"),
    rows = p.locator(".thread-row");
  const btn = (name) => p.getByRole("button", { name, exact: true }).first();
  let renames = 0;
  await p.route("**/api/sessions/*/rename", (r) => {
    renames++;
    return r.abort();
  });
  await p.goto(url.origin);
  const create = async () => {
    await btn("在此目录新建会话").click();
    await p.waitForTimeout(600);
  };
  const pos = () => pane.evaluate((el) => Math.round(el.scrollTop));
  const read = async () => {
    await pane.evaluate((el) => (el.scrollTop = 255));
    await p.waitForTimeout(350);
    assert.equal(await pos(), 255);
  };
  const send = async (q, i) => {
    await t.fill(q);
    await t.press("Enter");
    await p
      .getByText("reply" + i + "!", { exact: true })
      .last()
      .waitFor();
    await p.waitForTimeout(850);
  };
  await create();
  await create();
  await send("ask123 " + "长对话参考条目\n".repeat(120), 123);
  await read();
  await send("ask44", 44);
  assert.ok((await pos()) > 1000);
  console.log("active send followed");
  await t.fill("ask55");
  await t.press("Enter");
  await p.waitForTimeout(450);
  await read();
  await btn("有新回复").waitFor();
  await p.waitForTimeout(4300);
  assert.ok(Math.abs((await pos()) - 255) < 4);
  await t.fill("未发送的草稿");
  await rows.nth(1).locator(".thread-select").click();
  await p.waitForTimeout(450);
  await rows.first().getByText("草稿", { exact: true }).waitFor();
  await rows.first().locator(".thread-select").click();
  await p.waitForTimeout(700);
  assert.equal(await t.inputValue(), "未发送的草稿");
  assert.ok(Math.abs((await pos()) - 255) < 4);
  await p.reload();
  await p.waitForTimeout(1200);
  assert.equal(await t.inputValue(), "未发送的草稿");
  assert.ok(Math.abs((await pos()) - 255) < 4);
  console.log("draft, scroll, unread, restore passed");
  await p.locator(".session-title-btn").click();
  async function ime(field) {
    await field.fill("尚未确定");
    await field.evaluate((e) =>
      e.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, isComposing: true })),
    );
    await p.waitForTimeout(220);
    assert.equal(renames, 0);
    assert.equal(await field.inputValue(), "尚未确定");
    await field.press("Escape");
  }
  await ime(p.locator(".session-title-input"));
  await rows.nth(1).getByLabel("会话操作", { exact: true }).first().press("Enter");
  await btn("重命名").press("Enter");
  await ime(p.locator(".thread-rename-input"));
  await p.locator(".session-title-btn").click();
  const title = p.locator(".session-title-input");
  await title.fill("保存失败");
  await title.press("Enter");
  await p.waitForTimeout(500);
  assert.equal(renames, 1);
  assert.equal(await title.inputValue(), "保存失败");
  await title.press("Escape");
  await p.locator(".msg-row.is-assistant .action-trigger").last().click();
  await btn("复制全文").waitFor();
  await btn("从此处分叉").waitFor();
  await p.keyboard.press("Escape");
  console.log("IME, failed rename and message actions passed");
} finally {
  await b.close();
}
