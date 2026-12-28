// Run only against a disposable loopback WebUI with a workspace.
import assert from "node:assert/strict";
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright-core");
const base = new URL(process.env.WEBUI_TEST_URL);
assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(base.hostname));
const b = await chromium.launch({ channel: "chrome" });
try {
  for (const width of [1440, 390]) {
    const p = await b.newPage({ viewport: { width, height: 844 } });
    p.setDefaultTimeout(5000);
    let posted,
      actions = 0,
      confirmed = false,
      errors = [],
      extraRemoved = false,
      searchUnavailable = true;
    const workspaces = await (await fetch(base.origin + "/api/workspaces")).json(),
      cwd = workspaces[0].path;
    p.on("pageerror", (e) => errors.push(e.message));
    p.on("dialog", (d) => (confirmed ? d.accept() : d.dismiss()));
    const tasks = Array.from({ length: 6 }, (_, i) => ({
      id: "t" + i,
      workspacePath: cwd,
      name: "Task " + i,
      frequency: "weekly",
      weekday: 3,
      timeOfDay: "14:30",
      enabled: false,
      writable: true,
      prompt: "sample",
      runs: [],
    }));
    await p.route("**/api/schedules**", (r) => {
      if (r.request().method() !== "GET") {
        actions++;
        posted = r.request().postDataJSON();
      }
      return r.fulfill({ json: tasks });
    });
    await p.route("**/api/extensions**", (r) => {
      if (r.request().method() !== "GET") {
        actions++;
        posted = r.request().postDataJSON();
        return r.fulfill({ json: { ticket: "test", source: posted.source, scope: cwd, name: posted.name } });
      }
      return r.fulfill({
        json: [
          {
            id: "mcp:test",
            group: "mcp",
            name: "test",
            description: "https://example.invalid",
            enabled: true,
          },
        ],
      });
    });
    await p.route("**/api/workspaces", (r) =>
      r.fulfill({
        json: extraRemoved
          ? workspaces
          : [...workspaces, { path: cwd + "/other", name: "Extra", sessionCount: 0 }],
      }),
    );
    await p.route("**/api/workspaces/remove", (r) => {
      extraRemoved = true;
      return r.fulfill({ json: { ok: true } });
    });
    await p.route("**/api/sessions?*", async (r) => {
      const q = new URL(r.request().url()).searchParams.get("q");
      if (!q) return r.continue();
      if (q === "fail" && searchUnavailable) return r.abort();
      if (q === "late") await new Promise((done) => setTimeout(done, 900));
      return r.fulfill({
        json: [{ id: "x", title: "result-" + q, cwd, messageCount: 1, updatedAt: new Date().toISOString() }],
      });
    });
    const btn = (name) => p.getByRole("button", { name, exact: true }).first();
    const open = async (name) => {
      await p.getByRole("button", { name }).first().click();
      await p.waitForTimeout(350);
    };
    await p.goto(base.origin);
    if (width === 390) await btn("展开侧栏").click();
    await p.getByRole("button", { name: "在此目录新建会话" }).first().click();
    await p.waitForTimeout(600);
    const composer = p.locator("textarea:visible").first();
    await composer.fill("DRAFT");
    const img = await p.evaluate(() => {
      const c = document.createElement("canvas");
      return c.toDataURL().split(",")[1];
    });
    await p
      .locator("input[type=file]")
      .last()
      .setInputFiles({ name: "draft.png", mimeType: "image/png", buffer: Buffer.from(img, "base64") });
    await p.locator(".attachment-thumb").waitFor();
    if (width === 390) await btn("展开侧栏").click();
    await open("定时任务");
    await btn("删除任务 Task 0").click();
    assert.equal(actions, 0);
    await btn("编辑").click();
    await p.locator(".task-entry").first().locator("#sched-name").waitFor();
    await btn("保存任务").click();
    assert.equal(actions, 0);
    await btn("取消编辑").click();
    assert.equal(await p.locator("#sched-name").inputValue(), "");
    assert.equal(await p.locator(".modal-backdrop.open input[type=checkbox]").first().isChecked(), false);
    await btn("编辑").click();
    await p.locator("#sched-name").fill("Updated");
    confirmed = true;
    await btn("保存任务").click();
    await btn("保存并启用").waitFor();
    assert.equal(posted.id, "t0");
    assert.equal(posted.enabled, false);
    assert.equal(posted.name, "Updated");
    await p.keyboard.press("Escape");
    await open("插件与扩展");
    await btn("编辑").click();
    const src = p.locator(".plugin-entry #plugin-add-source");
    await src.fill("https://new.invalid");
    assert.equal(await p.locator("#plugin-add-name").inputValue(), "test");
    confirmed = false;
    await btn("安装或更新").click();
    await p.waitForTimeout(400);
    assert.equal(actions, 2);
    assert.equal(posted.cwd, cwd);
    confirmed = true;
    await btn("个人全局").click();
    assert.equal(await p.locator("#plugin-add-source").inputValue(), "");
    await p.keyboard.press("Escape");
    await open("新建会话");
    await p.getByRole("button", { name: "移除", exact: true }).last().click();
    await p.getByText("Extra", { exact: true }).first().waitFor({ state: "detached" });
    assert.equal(await p.getByText("Extra", { exact: true }).count(), 0);
    assert.ok(extraRemoved);
    assert.equal(await p.locator(".attachment-thumb").count(), 1);
    // Explorer is embedded directly inside NewSessionModal; test mkdir inline and manual toggle
    await p.locator(".ov-explorer").waitFor();
    await btn("新建文件夹").click();
    await p.getByLabel("新文件夹名称").fill("qa-sub-dir");
    await p.getByLabel("新文件夹名称").press("Enter");
    await p.waitForTimeout(250);
    await p.getByText("手动输入路径", { exact: true }).click();
    await p.getByLabel("自定义工作区目录").waitFor();
    await p.keyboard.press("Escape");
    if (width === 1440) {
      // Verify workspace rename alias & >3 recent session cap
      const firstWs = p.locator(".ws-group").first();
      const origName = (await firstWs.locator(".ws-name").innerText()).trim();
      await firstWs.getByRole("button", { name: "重命名工作区" }).click();
      const renameInput = firstWs.getByLabel("重命名工作区输入");
      await renameInput.fill("别名项目");
      await renameInput.press("Enter");
      await p.waitForTimeout(250);
      assert.equal((await firstWs.locator(".ws-name").innerText()).trim(), "别名项目");
      // Reset back to default folder name
      await firstWs.getByRole("button", { name: "重命名工作区" }).click();
      await firstWs.getByLabel("重命名工作区输入").fill("");
      await firstWs.getByLabel("重命名工作区输入").press("Enter");
      await p.waitForTimeout(250);
      assert.equal((await firstWs.locator(".ws-name").innerText()).trim(), origName);

      // Verify cap at 3 recent sessions + expand/collapse
      const visibleBefore = await firstWs.locator(".thread-row").count();
      const expandBtn = firstWs.locator(".ws-more-btn", { hasText: /展开全部/ });
      if ((await expandBtn.count()) > 0) {
        assert.ok(visibleBefore <= 4, `expected <= 4 (3 recent + active), got ${visibleBefore}`);
        await expandBtn.click();
        await firstWs.getByRole("button", { name: "收起至最近 3 条" }).waitFor();
        await firstWs.getByRole("button", { name: "收起至最近 3 条" }).click();
      }
    }
    if (width === 1440) {
      await p.keyboard.press("Control+k");
      const field = p.getByLabel("搜索会话", { exact: true }).filter({ visible: true }).last();
      await field.fill("first");
      await p.getByText("result-first", { exact: true }).first().waitFor();
      await field.fill("fail");
      await btn("重试").waitFor();
      await p.getByText("result-first", { exact: true }).first().waitFor();
      searchUnavailable = false;
      await btn("重试").click();
      await p.getByText("result-fail", { exact: true }).first().waitFor();
      await field.fill("late");
      await p.waitForTimeout(400);
      await field.fill("new");
      await p.waitForTimeout(1200);
      await p.getByText("result-new", { exact: true }).first().waitFor();
      await p.keyboard.press("Escape");
    }
    assert.equal(await composer.inputValue(), "DRAFT");
    assert.deepEqual(errors, []);
    console.log(width, "lists pass");
    await p.close();
  }
} finally {
  await b.close();
}
