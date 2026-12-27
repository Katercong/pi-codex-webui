// Requires a disposable instance with a workspace and a four-level reasoning model.
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright-core");
const base = new URL(process.env.WEBUI_TEST_URL);
if (!["localhost", "127.0.0.1", "[::1]"].includes(base.hostname)) throw Error("请使用本地隔离实例");
import assert from "node:assert/strict";
const b = await chromium.launch({ channel: "chrome" }),
  p = await b.newPage({ hasTouch: true });
p.setDefaultTimeout(5500);
let results = [];
async function assertResults(count) {
  for (let i = 0; i < 100 && results.length < count; i++) await p.waitForTimeout(100);
  assert.equal(results.length, count);
  await p.waitForTimeout(850);
}
await p.routeWebSocket("**/ws", (ws) => {
  let r = ws.connectToServer();
  r.onMessage((m) => {
    let x = JSON.parse(m);
    if (x.type === "commandResult") {
      if (x.data?.thinkingLevel) results.push(x.data.thinkingLevel);
      setTimeout(() => ws.send(m), 750);
    } else ws.send(m);
  });
});
try {
  await p.goto(base.origin);
  await p.getByRole("button", { name: "在此目录新建会话" }).first().click();
  await p.waitForTimeout(500);
  let open = async () => {
    await p.locator(".mt-pill").click();
    await p.waitForTimeout(350);
  };
  await open();
  let rail = p.getByRole("slider"),
    rect = await rail.boundingBox(),
    v = () => rail.getAttribute("aria-valuenow");
  const y = rect.y + 18;
  await p.mouse.move(rect.x + rect.width * 0.66, y);
  await p.mouse.down();
  await p.mouse.move(rect.x + rect.width + 12, y, { steps: 9 });
  await p.mouse.up();
  console.log("immediate", await v());
  assert.equal(await v(), "3");
  // Send the next changes before the delayed acknowledgement, even on a cold worker.
  console.log(results);
  assert.equal(await v(), "3");
  await rail.press("Home");
  await rail.press("ArrowRight");
  await rail.press("ArrowRight");
  await assertResults(4);
  console.log(results);
  assert.equal(await v(), "2");
  await p.reload();
  await p.waitForTimeout(600);
  await open();
  assert.equal(await v(), "2");
  await p.setViewportSize({ width: 390, height: 844 });
  await p.waitForTimeout(400);
  console.log("mobile", await p.locator(".mt-popover").boundingBox());
  await p.locator(".effort-step-btn").nth(1).tap();
  await assertResults(5);
  assert.equal(await v(), "1");
  console.log(results);
  assert.deepEqual(results, ["high", "off", "low", "medium", "low"]);
} finally {
  await b.close();
}
