// Self-contained isolated browser E2E for plugin project trust & global/project rename flows.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createWebUiServer } from "../dist/src/server/server.js";

const staticDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist/web");

const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright-core");
const pkgSrc = "git:github.com/Katercong/pi-gemini-purge@78258d7da18918e9f636a3ab988456db2b58cfe2";

const browser = await chromium.launch({ channel: "chrome" });
try {
  for (const width of [1440, 390]) {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), `pi-webui-plugins-${width}-`));
    const agentDir = path.join(tempRoot, "agent");
    const workspaceDir = path.join(tempRoot, "workspace");
    await fs.mkdir(agentDir, { recursive: true });
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.writeFile(path.join(agentDir, "settings.json"), JSON.stringify({ packages: [pkgSrc] }, null, 2));

    const server = await createWebUiServer({ host: "127.0.0.1", port: 0, agentDir, staticDir });
    const page = await browser.newPage({ viewport: { width, height: 844 } });
    page.setDefaultTimeout(7000);
    const errors = [];
    let confirmAction = "accept";
    page.on("pageerror", (e) => errors.push(e.message));
    page.on("dialog", (d) => (confirmAction === "accept" ? d.accept() : d.dismiss()));

    try {
      // Register workspace and create one session so PluginsModal has activeSession.cwd
      const wsRes = await fetch(`${server.url}/api/workspaces`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: workspaceDir }),
      });
      assert.equal(wsRes.status, 201);
      const realWs = (await wsRes.json()).path;

      const btn = (name) => page.getByRole("button", { name, exact: true }).first();
      await page.goto(server.url);
      if (width === 390) await btn("展开侧栏").click();
      await page.getByRole("button", { name: "在此目录新建会话" }).first().click();
      await page.waitForTimeout(400);
      if (width === 390) await btn("展开侧栏").click();
      await page.getByRole("button", { name: "插件与扩展" }).first().click();
      await page.locator(".modal-backdrop.open").waitFor();

      // 1. Project scope initially shows untrusted status card
      await page.getByText("当前项目尚未信任", { exact: true }).waitFor();

      // 2. Trying to install on untrusted project pops Trust Options Panel; "改用个人全局" preserves draft
      await page.getByRole("tab", { name: "MCP 服务", exact: true }).click();
      await page.locator("#plugin-add-name").fill("demo-mcp");
      await page.locator("#plugin-add-source").fill("https://example.invalid/mcp");
      await btn("安装或更新").click();
      await page.getByRole("alertdialog", { name: "项目信任确认" }).waitFor();
      await btn("改用个人全局").click();
      assert.equal(await page.locator("#plugin-add-name").inputValue(), "demo-mcp");
      assert.equal(await page.locator("#plugin-add-source").inputValue(), "https://example.invalid/mcp");

      // 3. Switch back to project scope, trigger Trust Options Panel, trust & proceed seamlessly
      confirmAction = "accept";
      await btn("当前项目").click();
      await page.getByText("当前项目尚未信任", { exact: true }).waitFor();
      await page.getByRole("tab", { name: "MCP 服务", exact: true }).click();
      await page.locator("#plugin-add-name").fill("proj-mcp");
      await page.locator("#plugin-add-source").fill("https://example.invalid/proj-mcp");
      await btn("安装或更新").click();
      await page.getByRole("alertdialog", { name: "项目信任确认" }).waitFor();
      await btn("信任当前项目并继续").click();
      await page.getByText("当前项目已信任", { exact: true }).waitFor();
      await page.getByText("proj-mcp", { exact: true }).first().waitFor();
      const trustJson = JSON.parse(await fs.readFile(path.join(agentDir, "trust.json"), "utf8"));
      assert.equal(trustJson[realWs], true);

      // 4. Rename the installed project MCP server
      await page.locator(".plugin-entry").filter({ hasText: "proj-mcp" }).getByRole("button", { name: "编辑" }).click();
      assert.equal(await page.locator("#plugin-add-name").evaluate((el) => el.readOnly), false);
      await page.locator("#plugin-add-name").fill("proj-mcp-renamed");
      await btn("保存名称").click();
      await page.getByText("proj-mcp-renamed", { exact: true }).first().waitFor();
      const mcpJson = JSON.parse(await fs.readFile(path.join(realWs, ".pi", "mcp.json"), "utf8"));
      assert.ok(Object.hasOwn(mcpJson.mcpServers, "proj-mcp-renamed"));
      assert.equal(Object.hasOwn(mcpJson.mcpServers, "proj-mcp"), false);

      // 5. Switch to global scope, rename git extension (empty source), verify persistence & clean settings.json
      await btn("个人全局").click();
      await page.locator(".plugin-entry").filter({ hasText: pkgSrc }).getByRole("button", { name: "编辑" }).click();
      assert.equal(await page.locator("#plugin-add-name").evaluate((el) => el.readOnly), false);
      await page.locator("#plugin-add-name").fill("pi-gemini-purge");
      await btn("保存名称").click();
      await page.getByText("pi-gemini-purge", { exact: true }).first().waitFor();
      await page.locator(".plugin-entry .ov-row-meta", { hasText: pkgSrc }).waitFor();

      const settingsJson = JSON.parse(await fs.readFile(path.join(agentDir, "settings.json"), "utf8"));
      assert.equal(typeof settingsJson.packages[0], "string");
      assert.equal(settingsJson.packages[0], pkgSrc);
      assert.equal(settingsJson.webuiPackageNames[pkgSrc], "pi-gemini-purge");

      // Reopen modal and confirm global custom name persists
      await btn("关闭").click();
      await page.waitForTimeout(250);
      if (width === 390 && (await btn("展开侧栏").isVisible())) await btn("展开侧栏").click();
      await page.getByRole("button", { name: "插件与扩展" }).first().click();
      await btn("个人全局").click();
      await page.getByText("pi-gemini-purge", { exact: true }).first().waitFor();

      // 6. v0.10.0: Auto-update settings card persists interval cleanly without network errors
      await btn("自动更新设置").click();
      await page.getByRole("tab", { name: "6 小时", exact: true }).click();
      await page.waitForTimeout(200);
      const autoCfg = await (await fetch(`${server.url}/api/extensions/auto-update`)).json();
      assert.equal(autoCfg.intervalHours, 6);
      await btn("关闭").click();
      await page.waitForTimeout(200);

      // 7. v0.10.0 / v0.13.1: Feedback modal lives inside SystemCapsule popover -> submit -> redacted -> delete -> pagination & long GitHub URL guard
      if (width === 390 && (await btn("展开侧栏").isVisible())) await btn("展开侧栏").click();
      await page.locator(".vps-capsule").click();
      await page.getByRole("button", { name: "反馈", exact: true }).click();
      await page.getByRole("dialog", { name: "反馈与问题上报" }).waitFor();
      await page.locator("#feedback-title").fill("状态栏优化反馈");
      await page.locator("#feedback-desc").fill("测试反馈保存与删除流程 client_secret=browser_secret_999");
      await btn("保存反馈").click();
      await page.getByText("状态栏优化反馈", { exact: true }).waitFor();
      const savedText = await page.getByRole("dialog", { name: "反馈与问题上报" }).innerText();
      assert.equal(savedText.includes("browser_secret_999"), false);
      assert.equal(savedText.includes("[已脱敏]"), true);
      await page.getByRole("button", { name: "删除", exact: true }).first().click();
      await page.getByText("暂无已保存反馈", { exact: true }).waitFor();

      // Long Chinese description triggers GitHub URL truncation guard (<= 7500 chars)
      await page.getByRole("tab", { name: "提交反馈", exact: true }).click();
      await page.evaluate(() => {
        window.__capturedGithubUrls = [];
        window.open = (u) => {
          window.__capturedGithubUrls.push(String(u));
          return null;
        };
      });
      await page.locator("#feedback-title").fill("超长描述测试");
      await page
        .locator("#feedback-desc")
        .fill("token=gh_url_secret_start " + "中".repeat(1500) + " token=gh_url_secret_end");
      await btn("前往 GitHub 提交").click();
      await page.waitForFunction(() => window.__capturedGithubUrls.length === 1);
      const capturedUrl = await page.evaluate(() => window.__capturedGithubUrls[0]);
      assert.equal(capturedUrl.length <= 7500, true, `GitHub URL too long: ${capturedUrl.length}`);
      const decodedBody = new URL(capturedUrl).searchParams.get("body") ?? "";
      assert.equal(decodedBody.includes("gh_url_secret_start"), false);
      assert.equal(decodedBody.includes("gh_url_secret_end"), false);
      assert.equal(decodedBody.includes("token=[已脱敏]"), true);
      assert.equal(decodedBody.includes("正文较长已截断"), true);
      await btn("关闭").click();

      // Seed 52 entries to verify pagination ("加载更多") and accurate delete count
      for (let i = 1; i <= 52; i++) {
        const res = await fetch(`${server.url}/api/feedback`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ category: "other", title: `分页反馈-${i}`, description: `内容-${i}` }),
        });
        assert.equal(res.status, 201);
      }
      if (width === 390 && (await btn("展开侧栏").isVisible())) await btn("展开侧栏").click();
      await page.locator(".vps-capsule").click();
      await page.getByRole("button", { name: "反馈", exact: true }).click();
      await page.getByRole("dialog", { name: "反馈与问题上报" }).waitFor();
      await page.getByRole("tab", { name: "已保存反馈 (52)", exact: true }).click();
      await page.getByText("分页反馈-52", { exact: true }).waitFor();
      await page.getByRole("button", { name: "加载更多（剩余 2 条）", exact: true }).click();
      await page.getByText("分页反馈-1", { exact: true }).waitFor();
      await page.getByRole("button", { name: "删除", exact: true }).first().click();
      await page.getByRole("tab", { name: "已保存反馈 (51)", exact: true }).waitFor();
      await btn("关闭").click();

      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
      assert.equal(overflow, false);

      assert.deepEqual(errors, []);
      console.log(width, "plugins pass");
    } finally {
      await page.close();
      await server.close();
      await fs.rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  }
} finally {
  await browser.close();
}
