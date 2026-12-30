// Self-contained isolated browser E2E for Analytics Dashboard & Post-Update Release Notes Modal (desktop 1440x900).
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { createWebUiServer } from "../dist/src/server/server.js";

const staticDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist/web");
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright-core");

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, "ascii");
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(Buffer.concat([typeBuf, data])) >>> 0, 0);
  return Buffer.concat([len, typeBuf, data, crc]);
}

function makeTestPng(rgb = [96, 165, 250]) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(32, 0);
  ihdr.writeUInt32BE(24, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const raw = Buffer.alloc((32 * 3 + 1) * 24);
  for (let y = 0; y < 24; y++) {
    const row = y * (32 * 3 + 1);
    raw[row] = 0;
    for (let x = 0; x < 32; x++) {
      raw[row + 1 + x * 3] = rgb[0];
      raw[row + 2 + x * 3] = rgb[1];
      raw[row + 3 + x * 3] = rgb[2];
    }
  }
  return Buffer.concat([sig, pngChunk("IHDR", ihdr), pngChunk("IDAT", zlib.deflateSync(raw)), pngChunk("IEND", Buffer.alloc(0))]);
}

const tempRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "pi-webui-analytics-e2e-")));
const agentDir = path.join(tempRoot, "agent");
const workspace = path.join(tempRoot, "workspace");
await fs.mkdir(agentDir, { recursive: true });
await fs.mkdir(path.join(workspace, "out"), { recursive: true });

await fs.writeFile(
  path.join(agentDir, "models.json"),
  JSON.stringify({
    providers: {
      mock: {
        api: "openai-completions",
        apiKey: "test-key",
        baseUrl: "http://127.0.0.1:1/v1",
        models: [
          {
            id: "mock-model",
            name: "Mock Model",
            reasoning: false,
            input: ["text"],
            contextWindow: 65536,
            maxTokens: 2048,
          },
        ],
      },
    },
  }),
  "utf8",
);
await fs.writeFile(
  path.join(agentDir, "settings.json"),
  JSON.stringify({ defaultProvider: "mock", defaultModel: "mock-model" }),
  "utf8",
);
await fs.writeFile(path.join(workspace, "out", "p1_v1.png"), makeTestPng([74, 222, 128]));
await fs.writeFile(path.join(workspace, "out", "p1_v2.png"), makeTestPng([96, 165, 250]));
await fs.writeFile(path.join(workspace, "out", "p2_v1.png"), makeTestPng([248, 113, 113]));

const jobScript = path.join(workspace, "emit-job.mjs");
await fs.writeFile(
  jobScript,
  `
const emit = (o) => console.log("@@WEBUI_JOB_EVENT@@ " + JSON.stringify(o));
emit({ type: "items", items: [{ id: "g1", label: "第 1 格" }, { id: "g2", label: "第 2 格" }] });
emit({ type: "item", itemId: "g1", status: "done", durationMs: 1200 });
emit({ type: "item", itemId: "g2", status: "failed", durationMs: 800, error: "timeout calling http://example" });
process.exit(1);
`,
  "utf8",
);

const server = await createWebUiServer({ host: "127.0.0.1", port: 0, agentDir, staticDir });
const browser = await chromium.launch({ channel: "chrome" });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await context.newPage();
page.setDefaultTimeout(8000);

const pageErrors = [];
const consoleErrors = [];
page.on("pageerror", (err) => pageErrors.push(err.message));
page.on("console", (msg) => {
  if (msg.type() === "error") consoleErrors.push(msg.text());
});

const postJson = async (route, body, confirm = false) => {
  const res = await fetch(`${server.url}${route}`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(confirm ? { "X-Webui-Action": "confirm" } : {}),
    },
    body: JSON.stringify(body),
  });
  assert.ok(res.ok, `${route} failed (${res.status}): ${await res.clone().text()}`);
  return res.json();
};

try {
  await postJson("/api/workspaces", { path: workspace });
  const session = await postJson("/api/sessions", { cwd: workspace, title: "评测会话" });

  // 启动一条带分项与失败的后台任务
  await postJson(
    "/api/jobs",
    {
      cwd: workspace,
      sessionId: session.id,
      title: "评测任务",
      command: `${JSON.stringify(process.execPath)} ${JSON.stringify(jobScript)}`,
    },
    true,
  );
  // 等待任务收敛
  for (let i = 0; i < 30; i++) {
    const list = await (await fetch(`${server.url}/api/jobs?cwd=${encodeURIComponent(workspace)}`)).json();
    if (list.jobs.length > 0 && !["queued", "running"].includes(list.jobs[0].status)) break;
    await new Promise((r) => setTimeout(r, 150));
  }

  // 注册 2 组产物（g1 含 v1/v2 重画，g2 含 v1）+ VLM/人工双轨裁决
  const v1 = await postJson(
    "/api/artifacts",
    { cwd: workspace, batchId: "batch-eval", batchTitle: "评测批次", groupKey: "g1", title: "镜头一", path: "out/p1_v1.png" },
    true,
  );
  const v2 = await postJson(
    "/api/artifacts",
    { cwd: workspace, batchId: "batch-eval", batchTitle: "评测批次", groupKey: "g1", title: "镜头一", path: "out/p1_v2.png", parentArtifactId: v1.id },
    true,
  );
  const p2 = await postJson(
    "/api/artifacts",
    { cwd: workspace, batchId: "batch-eval", batchTitle: "评测批次", groupKey: "g2", title: "镜头二", path: "out/p2_v1.png" },
    true,
  );
  // v2: VLM pass + human pass (match)
  await postJson(`/api/artifacts/${encodeURIComponent(v2.id)}/reviews`, { reviewerKind: "vlm", verdict: "pass", score: 88 }, true);
  await postJson(`/api/artifacts/${encodeURIComponent(v2.id)}/reviews`, { reviewerKind: "human", verdict: "pass" }, true);
  // p2: VLM pass + human revise (false positive)
  await postJson(`/api/artifacts/${encodeURIComponent(p2.id)}/reviews`, { reviewerKind: "vlm", verdict: "pass", score: 74 }, true);
  await postJson(`/api/artifacts/${encodeURIComponent(p2.id)}/reviews`, { reviewerKind: "human", verdict: "revise", note: "构图偏左" }, true);

  // 1. 预置旧版本 localStorage -> 打开页面应自动弹出「已更新至 v0.21.0」
  await page.addInitScript(() => {
    window.localStorage.setItem("pi-codex-webui:last-seen-version", "0.20.0");
  });
  await page.goto(server.url, { waitUntil: "networkidle" });
  const rnDialog = page.getByRole("dialog", { name: /已更新至 v0\.21\.0/ });
  await rnDialog.waitFor({ state: "visible" });
  await rnDialog.getByText("本地摘要").waitFor();
  await rnDialog.getByRole("button", { name: "我知道了" }).click();
  await rnDialog.waitFor({ state: "hidden" });
  assert.equal(
    await page.evaluate(() => window.localStorage.getItem("pi-codex-webui:last-seen-version")),
    "0.21.0",
  );

  // 2. 刷新页面不应重复弹出（remove init script effect by overriding storage before reload）
  await page.goto(server.url, { waitUntil: "networkidle" });
  await page.waitForTimeout(300);
  // NOTE: addInitScript runs on every navigation, so clear it via fresh page to verify persistence cleanly
  const page2 = await context.newPage();
  await page2.evaluate(() => window.localStorage.setItem("pi-codex-webui:last-seen-version", "0.21.0")).catch(() => {});
  await page2.goto(server.url, { waitUntil: "networkidle" });
  await page2.evaluate(() => window.localStorage.setItem("pi-codex-webui:last-seen-version", "0.21.0"));
  await page2.reload({ waitUntil: "networkidle" });
  await page2.waitForTimeout(350);
  assert.equal(await page2.getByRole("dialog", { name: /已更新至 v0\.21\.0/ }).count(), 0, "已读版本刷新后不应重复弹窗");

  const p2Errors = [];
  const p2Console = [];
  page2.on("pageerror", (e) => p2Errors.push(e.message));
  page2.on("console", (m) => {
    if (m.type() === "error") p2Console.push(m.text());
  });

  // 3. 手动复看：SystemCapsule -> 版本与内核 -> 本版更新说明
  await page2.locator(".vps-capsule, .system-capsule").first().click();
  await page2.getByRole("button", { name: "版本与内核" }).click();
  const updDialog = page2.getByRole("dialog", { name: "WebUI 与 pi 内核" });
  await updDialog.waitFor({ state: "visible" });
  await updDialog.getByRole("button", { name: "本版更新说明" }).click();
  const manualRn = page2.getByRole("dialog", { name: /版本说明 v0\.21\.0/ });
  await manualRn.waitFor({ state: "visible" });
  await page2.keyboard.press("Escape");
  await manualRn.waitFor({ state: "hidden" });

  // 4. 从 SystemCapsule 打开「评测看板」并核对指标、混淆矩阵、批次直达评审台
  await page2.getByText("评测会话").first().click();
  await page2.locator(".vps-capsule, .system-capsule").first().click();
  await page2.getByRole("button", { name: "查看指标" }).click();
  const anDialog = page2.getByRole("dialog", { name: "评测看板" });
  await anDialog.waitFor({ state: "visible" });
  await anDialog.getByText("50.0%").first().waitFor(); // 重画率 1/2 = 50.0%, 一致率 1/2 = 50.0%
  await anDialog.locator(".an-kpi-card", { hasText: "分镜重画率" }).getByText("1/2 组").waitFor();
  await anDialog.locator(".an-kpi-card", { hasText: "质检一致率" }).getByText("误放行 1").waitFor();
  await anDialog.getByRole("tab", { name: "全部", exact: true }).click();
  await anDialog.getByRole("tab", { name: "当前工作区", exact: true }).click();
  assert.equal(await anDialog.locator("select").count(), 0, "评测看板不应使用原生 <select>");

  // 点击批次直达评审台 -> 打开返工确认态 -> 从评审台顶栏再打开评测看板 -> Escape 先关评测看板（AN-08）
  await anDialog.locator(".an-batch-row.is-btn", { hasText: "评测批次" }).click();
  await anDialog.waitFor({ state: "hidden" });
  const studio = page2.getByRole("dialog", { name: "产物评审台" });
  await studio.waitFor({ state: "visible" });
  await studio.getByRole("button", { name: "发给 Agent 返工" }).click();
  await studio.getByRole("button", { name: "确认派发" }).waitFor({ state: "visible" });
  await studio.getByRole("button", { name: "评测看板" }).click();
  await anDialog.waitFor({ state: "visible" });
  await page2.keyboard.press("Escape");
  await anDialog.waitFor({ state: "hidden" });
  assert.equal(await studio.getByRole("button", { name: "确认派发" }).isVisible(), true, "Escape 应关闭顶层评测看板并保留底层确认态");
  await page2.keyboard.press("Escape");
  assert.equal(await studio.getByRole("button", { name: "确认派发" }).count(), 0);
  await page2.keyboard.press("Escape");
  await studio.waitFor({ state: "hidden" });

  // 5. 模拟运行中热更新重启后 /api/health 返回更高版本 -> 自动弹出带「刷新页面应用新界面」按钮
  await page2.route("**/api/health", async (route) => {
    const res = await route.fetch();
    const json = await res.json();
    await route.fulfill({
      response: res,
      contentType: "application/json",
      body: JSON.stringify({ ...json, version: "0.22.0" }),
    });
  });
  // 等待 5s 轮询触发一次版本检测
  const hotRn = page2.getByRole("dialog", { name: /已更新至 v0\.22\.0/ });
  await hotRn.waitFor({ state: "visible", timeout: 9000 });
  await hotRn.getByRole("button", { name: "刷新页面应用新界面" }).waitFor({ state: "visible" });
  await hotRn.getByRole("button", { name: "稍后刷新" }).click();
  await hotRn.waitFor({ state: "hidden" });

  // 双主题与横向溢出检查
  assert.equal(await page2.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false);
  await page2.getByRole("button", { name: /浅色外观|深色外观/ }).click();
  await page2.waitForTimeout(150);
  assert.equal(await page2.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false);

  assert.deepEqual(p2Errors, [], `页面报错: ${p2Errors.join("; ")}`);
  assert.deepEqual(p2Console, [], `控制台报错: ${p2Console.join("; ")}`);
  assert.deepEqual(pageErrors, [], `首屏页面报错: ${pageErrors.join("; ")}`);
  assert.deepEqual(consoleErrors, [], `首屏控制台报错: ${consoleErrors.join("; ")}`);
  console.log("browser-analytics-whatsnew: ok");
} finally {
  await browser.close();
  await server.close();
  await fs.rm(tempRoot, { recursive: true, force: true });
}
