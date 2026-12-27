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
  const p = await b.newPage({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    reducedMotion: "reduce",
  });
  p.setDefaultTimeout(16000);
  const one = (s) => p.locator(s).first(),
    btn = (name) => p.getByRole("button", { name, exact: true }).first(),
    t = p.getByLabel("消息输入框");
  const resize = async (width, height) => {
    await p.setViewportSize({ width, height });
    await p.waitForTimeout(300);
  };
  const closed = async () =>
    p.waitForSelector('#app[data-sidebar-open="false"] .sidebar[inert]', { state: "attached" });
  await p.goto(url.origin);
  await btn("展开侧栏").tap();
  await btn("在此目录新建会话").tap();
  await closed();
  await p.waitForTimeout(550);
  await btn("展开侧栏").tap();
  const menu = one(".thread-row .action-trigger");
  await menu.tap();
  const box = await menu.boundingBox();
  assert.ok(box.width >= 44 && box.height >= 44);
  await btn("克隆会话").waitFor();
  await menu.tap();
  await btn("克隆会话").waitFor({ state: "hidden" });
  await menu.press("Space");
  await p.keyboard.press("Escape");
  assert.ok(await menu.evaluate((e) => e === document.activeElement));
  await menu.tap();
  await btn("克隆会话").tap();
  await closed();
  await resize(390, 440);
  await t.fill("test");
  await t.press("Enter");
  assert.equal(await t.inputValue(), "test\n");
  await t.fill("ask55");
  await btn("发送消息").tap();
  await btn("停止生成").waitFor();
  await t.fill("ask42\n".repeat(8));
  await p.waitForTimeout(300);
  const layout = async () => {
    const h = (await one(".chat-scroll").boundingBox()).height;
    const w = p.viewportSize().width;
    console.log(w, "chat height", h);
    assert.ok(h >= 160);
    for (const s of [
      ".mode-toggle",
      ".mt-pill",
      ".is-stop.composer-action-btn",
      ".is-send.composer-action-btn",
    ]) {
      const a = await one(s).boundingBox();
      assert.ok(a.x >= 0 && a.x + a.width <= w && a.y + a.height <= 440 && a.height >= 44, JSON.stringify(a));
    }
  };
  await layout();
  await resize(320, 440);
  await layout();
  await btn("切换发送方式").tap();
  await btn("排队下条").tap();
  await p.getByText("reply42!", { exact: true }).first().waitFor();
  await p.waitForTimeout(900);
  const turns = await p.locator("article.is-user, article.is-assistant").allInnerTexts();
  assert.deepEqual(
    turns.map((turn) => turn.match(/(?:ask|reply)\d+/)?.[0]),
    ["ask55", "reply55", "ask42", "reply42"],
  );
  await t.fill("line\n".repeat(10));
  await btn("展开输入框").tap();
  assert.ok((await t.boundingBox()).height > 100);
  await one(".mt-pill").tap();
  await one(".mt-model-switch").tap();
  await p.waitForTimeout(300);
  const pop = await one(".mt-popover").boundingBox();
  assert.ok(
    pop.y >= 0 && pop.x >= 0 && pop.x + pop.width <= 320 && pop.y + pop.height <= (await t.boundingBox()).y,
    JSON.stringify(pop),
  );
  await p.keyboard.press("Escape");
  await one(".mt-model-switch").waitFor();
  await p.keyboard.press("Escape");
  assert.ok(await one(".mt-pill").evaluate((e) => document.activeElement === e));
  await one(".plus-btn").tap();
  await p.getByRole("menuitemcheckbox", { name: /回车发送/ }).tap();
  await p.reload();
  await p.waitForSelector('textarea[enterkeyhint="send"]');
  await resize(768, 375);
  await t.fill("ask43");
  await t.press("Enter");
  await p.getByText("reply43!", { exact: true }).first().waitFor();
  const tablet = await b.newPage({ viewport: { width: 1024, height: 780 } });
  tablet.setDefaultTimeout(5000);
  await tablet.goto(url.origin);
  await tablet.waitForSelector('#app[data-sidebar-open="true"]');
  if (await tablet.locator('#app[data-drawer-open="false"]').count())
    await tablet.getByTitle("切换右侧变更与文件面板").click();
  await tablet.waitForSelector('#app[data-drawer-open="true"]');
  await tablet.waitForTimeout(400);
  await tablet.mouse.click(460, 420);
  await tablet.waitForSelector('#app[data-sidebar-open="true"][data-drawer-open="false"]');
  console.log("mobile and tablet passed");
} finally {
  await b.close();
}
