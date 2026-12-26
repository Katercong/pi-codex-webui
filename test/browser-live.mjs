// Run separately against a disposable, single-model server. Sends real requests.
import assert from "node:assert/strict";
const { WEBUI_TEST_URL, WEBUI_TEST_MODEL, PLAYWRIGHT_MODULE } = process.env;
assert.ok(WEBUI_TEST_URL && WEBUI_TEST_MODEL, "请指定独立测试服务和模型");
const { origin: base, hostname } = new URL(WEBUI_TEST_URL);
assert.ok(["127.0.0.1", "localhost", "[::1]"].includes(hostname));
const rounds = Number(process.argv[2] ?? 2);
assert.ok(Number.isInteger(rounds) && rounds > 0 && rounds <= 20);
const config = await (await fetch(base + "/api/models/providers")).json();
assert.equal(config.defaultModelId, WEBUI_TEST_MODEL);
assert.deepEqual(
  config.providers.flatMap((p) => p.models.map((m) => m.id)),
  [WEBUI_TEST_MODEL],
);
const { chromium } = await import(PLAYWRIGHT_MODULE || "playwright-core");
const b = await chromium.launch({ channel: "chrome" }),
  p = await b.newPage({ viewport: { width: 1440, height: 900 } });
let id,
  errors = [],
  settled = 0;
p.on("pageerror", (e) => errors.push(e.message));
p.on("websocket", (w) =>
  w.on("framereceived", ({ payload }) => {
    const a = JSON.parse(payload);
    if (a.type === "subscribed" && !id) id = a.sessionId;
    if (a.event?.type === "agent_settled" && id === a.sessionId) settled++;
  }),
);
try {
  await p.goto(base);
  const created = p.waitForResponse(
    (r) => r.url() === base + "/api/sessions" && r.request().method() === "POST",
  );
  await p.getByRole("button", { name: "在此目录新建会话" }).first().click();
  id = (await (await created).json()).id;
  assert.ok(id);
  await p.waitForTimeout(900);
  for (let i = 1; i <= rounds; i++) {
    const t = p.locator("textarea:visible").first(),
      q = "Reply only reply" + i + "! No tools.";
    await t.fill(q);
    await t.press("Enter");
    await p.locator("article.is-user").last().getByText(q, { exact: true }).waitFor({ timeout: 2500 });
    await p
      .locator("article.is-assistant")
      .last()
      .getByText(new RegExp("^reply" + i + "[!！.]?$", "i"))
      .waitFor({ timeout: 35000 });
    for (let j = 0; j < 150 && settled < i; j++) await p.waitForTimeout(100);
    assert.equal(settled, i);
    await p.waitForTimeout(450);
    assert.equal(await p.locator("article.is-user").count(), i);
    assert.equal(await p.locator("article.is-assistant").count(), i);
    console.log("pass", i);
  }
  await p.reload();
  await p
    .locator("article.is-assistant")
    .nth(rounds - 1)
    .waitFor({ timeout: 12000 });
  assert.equal(await p.locator("article.is-user").count(), rounds);
  const history = await (await fetch(base + "/api/sessions/" + id + "/history")).json();
  assert.equal(history.model, WEBUI_TEST_MODEL);
  assert.deepEqual(errors, []);
} finally {
  await b.close();
}
