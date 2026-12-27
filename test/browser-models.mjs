// Intercept model routes. No credentials, edits or inference leave this browser.
import assert from "node:assert/strict";
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright-core");
const base = new URL(process.env.WEBUI_TEST_URL);
assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(base.hostname));
const b = await chromium.launch({ channel: "chrome" });
try {
  await Promise.all(
    [1440, 390].map(async (width) => {
      for (const count of [1, 10, 50]) {
        const p = await b.newPage({
          viewport: { width, height: width === 390 ? 844 : 900 },
          colorScheme: width === 390 ? "dark" : "light",
        });
        p.setDefaultTimeout(5000);
        const errors = [],
          requests = [];
        p.on("pageerror", (e) => errors.push(e.message));
        const model = (i) => ({
          name: "Example " + i,
          id: "model-" + i,
          contextWindow: 4096,
          maxTokens: 1024,
          input: ["text"],
          reasoning: true,
        });
        const provider = {
          id: "example",
          name: "Example",
          protocol: "openai-compatible",
          hasKey: true,
          baseUrl: "https://example.invalid",
          models: Array.from({ length: count }, (_, i) => model(i)),
        };
        const config = { providers: [provider], defaultProviderId: provider.id, defaultModelId: "model-0" };
        let calls = 0;
        p.on("dialog", (d) => d.dismiss());
        await p.route("**/api/models/**", async (route) => {
          const req = route.request();
          if (req.method() === "PUT") {
            requests.push(req.postDataJSON());
            if (requests.length === 1) return route.abort();
            provider.models = requests.at(-1).models;
          }
          if (req.url().endsWith("/discover"))
            return route.fulfill({ json: { ok: true, models: [model(0), model(99)] } });
          if (req.method() !== "GET" && req.method() !== "PUT") {
            calls++;
            return route.abort();
          }
          return route.fulfill({ json: config });
        });
        const btn = (name) => p.getByRole("button", { name, exact: true }).first();
        await p.goto(base.origin);
        if (width === 390) await btn("展开侧栏").click();
        await btn("模型管理").click();
        await btn("删除 Example").click();
        await btn("编辑 Example").click();
        const rows = p.locator(".model-entry"),
          input = p.locator("#model-name-input");
        await btn("测试全部模型").click();
        await btn("拉取模型").click();
        await btn("选择本页").click();
        await btn("导入所选（1）").click();
        await btn("编辑模型 Example 99").click();
        assert.equal(await p.locator("#model-ctx-input").inputValue(), "262144");
        assert.equal(await p.locator("#model-max-input").inputValue(), "65536");
        for (const chip of ["支持推理", "文本输入", "图像输入"]) {
          const active = await btn(chip).evaluate((el) => el.classList.contains("is-active"));
          assert.equal(active, true, `${chip} should default on for imported model`);
        }
        await btn("收起").click();
        await btn("撤销本行").click();
        assert.equal(await rows.count(), count);
        await btn("新增模型").click();
        assert.equal(await p.locator("#model-ctx-input").inputValue(), "262144");
        assert.equal(await p.locator("#model-max-input").inputValue(), "65536");
        for (const chip of ["支持推理", "文本输入", "图像输入"]) {
          const active = await btn(chip).evaluate((el) => el.classList.contains("is-active"));
          assert.equal(active, true, `${chip} should default on for new model`);
        }
        await btn("收起").click();
        await btn("撤销本行").click();
        assert.equal(await rows.count(), count);
        for (const n of new Set([0, Math.floor(count / 2), count - 1])) {
          await btn("编辑模型 Example " + n).click();
          await p.waitForTimeout(220);
          const ok = await input.evaluate((el) => {
            const box = el.getBoundingClientRect(),
              body = el.closest(".modal-body"),
              rect = body.getBoundingClientRect(),
              row = el.closest(".model-entry").getBoundingClientRect();
            return (
              row.top >= rect.top - 2 &&
              box.bottom <= rect.bottom + 1 &&
              body.scrollWidth <= body.clientWidth + 1
            );
          });
          assert.ok(ok, "inline layout " + width + " " + count + " " + n);
          await btn("收起").click();
        }
        const n = count > 1 ? 1 : 0;
        await btn("编辑模型 Example " + n).click();
        await input.fill("Edited");
        if (count > 1) {
          await btn("移除模型 Example 0").click();
          const id = p.locator("#model-id-input");
          await id.fill("model-2");
          await btn("保存配置").click();
          await p.locator(".inline-edit .ov-error").first().waitFor();
          assert.equal(requests.length, 0);
          await p.getByPlaceholder("搜索名称或模型 ID").fill("Edited");
          await btn("编辑模型 Edited").click();
          await id.fill("model-1");
        }
        await p.keyboard.press("Escape");
        await btn("继续编辑").click();
        await btn("保存配置").click();
        await p.getByRole("alert").waitFor();
        assert.equal(await input.inputValue(), "Edited");
        await btn("保存配置").click();
        await btn("编辑 Example").waitFor();
        assert.equal(requests.length, 2);
        assert.equal(requests[1].models[0].name, "Edited");
        assert.equal(requests[1].models[0].id, "model-" + n);
        assert.equal(requests[1].models.length, count - n);
        if (n) assert.equal(requests[1].models[1].id, "model-2");
        assert.ok(!requests[1].apiKey);
        await btn("编辑 Example").click();
        await btn("编辑模型 Edited").waitFor();
        assert.equal(calls, 0);
        assert.deepEqual(errors, []);
        console.log(width, count, "pass");
        await p.close();
      }
    }),
  );
} finally {
  await b.close();
}
