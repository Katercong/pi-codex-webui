// Self-contained isolated browser E2E for background jobs control plane and compute probe (desktop 1440x900).
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createWebUiServer } from "../dist/src/server/server.js";

const staticDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist/web");
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright-core");

const tempRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "pi-webui-jobs-e2e-")));
const agentDir = path.join(tempRoot, "agent");
const workspaceA = path.join(tempRoot, "workspace-a");
const workspaceB = path.join(tempRoot, "workspace-b");
await fs.mkdir(agentDir, { recursive: true });
await fs.mkdir(workspaceA, { recursive: true });
await fs.mkdir(workspaceB, { recursive: true });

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

const itemScript = path.join(workspaceA, "run-items.mjs");
await fs.writeFile(
  itemScript,
  `
const failedOnly = process.env.PI_WEBUI_JOB_FAILED_ONLY === "1";
const items = (process.env.PI_WEBUI_JOB_ITEMS || "").split(",").filter(Boolean);
const emit = (obj) => console.log("@@WEBUI_JOB_EVENT@@ " + JSON.stringify(obj));
if (failedOnly && items.join(",") === "p02") {
  emit({ type: "stage", stage: "重跑失败分项" });
  emit({ type: "item", itemId: "p02", status: "running", progress: 60 });
  console.log("retried-ok");
  emit({ type: "item", itemId: "p02", status: "done", progress: 100 });
  process.exit(0);
}
emit({ type: "items", items: [{ id: "p01", label: "第 1 格" }, { id: "p02", label: "第 2 格" }] });
emit({ type: "stage", stage: "渲染分镜" });
emit({ type: "item", itemId: "p01", status: "done", progress: 100 });
console.log("panel-01-done");
emit({ type: "item", itemId: "p02", status: "failed", error: "模拟渲染失败" });
console.log("panel-02-failed");
process.exit(1);
`,
  "utf8",
);

const stopFlagA = path.join(workspaceA, "stop-a.flag");
const stopFlagB = path.join(workspaceB, "stop-b.flag");
const probeScriptDir = path.join(workspaceA, "scripts");
await fs.mkdir(probeScriptDir, { recursive: true });
await fs.writeFile(
  path.join(probeScriptDir, "check-gpu.sh"),
  "#!/usr/bin/env bash\necho 'NVIDIA L4, 42%, 4096 MiB, 24576 MiB'\n",
  "utf8",
);
const statusCmd = `${JSON.stringify(process.execPath)} -e ${JSON.stringify("console.log('0 sessions active')")}`;
const stopCmdA = `${JSON.stringify(process.execPath)} -e ${JSON.stringify(`require('node:fs').writeFileSync(${JSON.stringify(stopFlagA)}, 'stopped')`)}`;
const stopCmdB = `${JSON.stringify(process.execPath)} -e ${JSON.stringify(`require('node:fs').writeFileSync(${JSON.stringify(stopFlagB)}, 'stopped')`)}`;
const sleepCmd = `${JSON.stringify(process.execPath)} -e ${JSON.stringify("setTimeout(() => {}, 30000)")}`;

const server = await createWebUiServer({ host: "127.0.0.1", port: 0, agentDir, staticDir });
const browser = await chromium.launch({ channel: "chrome" });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
page.setDefaultTimeout(8000);

const pageErrors = [];
page.on("pageerror", (err) => pageErrors.push(err.message));

let dialogSeen = false;
page.on("dialog", async (dialog) => {
  dialogSeen = true;
  await dialog.dismiss();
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
  assert.ok(res.ok, `${route} failed with ${res.status}: ${await res.clone().text()}`);
  return res.json();
};

try {
  await postJson("/api/workspaces", { path: workspaceA });
  await postJson("/api/workspaces", { path: workspaceB });
  const sessionA = await postJson("/api/sessions", { cwd: workspaceA, title: "任务会话 A" });
  const sessionB = await postJson("/api/sessions", { cwd: workspaceB, title: "任务会话 B" });
  assert.ok(sessionA.id && sessionB.id);

  await page.goto(server.url, { waitUntil: "networkidle" });
  await page.getByText("任务会话 A").first().click();
  await page.waitForTimeout(300);

  // 1. 初始右侧抽屉收起，顶栏无任务胶囊
  assert.equal(await page.locator("#app").getAttribute("data-drawer-open"), "false");
  assert.equal(await page.locator(".topbar-job-capsule").count(), 0);

  // 2. 启动分项任务 -> WS 实时推送顶栏胶囊出现 -> 点击打开抽屉「任务」Tab
  await postJson(
    "/api/jobs",
    {
      cwd: workspaceA,
      sessionId: sessionA.id,
      title: "漫画分镜批处理",
      command: `${JSON.stringify(process.execPath)} ${JSON.stringify(itemScript)}`,
    },
    true,
  );

  const capsule = page.locator(".topbar-job-capsule");
  await capsule.waitFor({ state: "visible" });
  await capsule.click();

  assert.equal(await page.locator("#app").getAttribute("data-drawer-open"), "true");
  const jobsTabBtn = page.getByRole("tab", { name: /任务/ });
  assert.equal(await jobsTabBtn.getAttribute("aria-selected"), "true");

  // 3. 验证部分完成、1/2、分项卡片与实时日志
  await page.locator(".jobs-detail").getByText("部分完成", { exact: true }).waitFor();
  await page.locator(".jobs-detail").getByText("1/2", { exact: true }).waitFor();
  await page.locator(".jobs-items-grid").getByText("第 1 格").waitFor();
  await page.locator(".jobs-items-grid").getByText("第 2 格").waitFor();
  await page.locator(".jobs-log-box").getByText("panel-02-failed").waitFor();

  // 4. 仅重跑失败项 -> 自动选中第 2 次任务并完成 2/2
  await page.getByRole("button", { name: "仅重跑失败项" }).click();
  await page.locator(".jobs-row", { hasText: "第 2 次" }).waitFor();
  await page.locator(".jobs-detail .jobs-detail-sub").getByText("已完成", { exact: true }).waitFor();
  await page.locator(".jobs-detail").getByText("2/2", { exact: true }).waitFor();
  await page.locator(".jobs-log-box").getByText("retried-ok").waitFor();

  // 5. 长任务行内二次确认中止（禁用 window.confirm）
  await postJson(
    "/api/jobs",
    {
      cwd: workspaceA,
      sessionId: sessionA.id,
      title: "长耗时渲染任务",
      command: sleepCmd,
    },
    true,
  );
  await page.locator(".jobs-row", { hasText: "长耗时渲染任务" }).click();
  await page.locator(".jobs-detail .jobs-detail-sub").getByText("运行中", { exact: true }).waitFor();
  await page.getByRole("button", { name: "中止" }).click();
  await page.getByRole("button", { name: "保留" }).waitFor();
  await page.getByRole("button", { name: "确认中止" }).click();
  await page.locator(".jobs-detail .jobs-detail-sub").getByText("已取消", { exact: true }).waitFor();
  assert.equal(dialogSeen, false, "不应调用原生 window.confirm");

  // 5.5 后台任务运行态实时预览展示与终态自动隐藏
  const previewPng = Buffer.from(
    "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082",
    "hex",
  ).toString("base64");
  const previewScript = `${JSON.stringify(process.execPath)} -e ${JSON.stringify(
    `console.log("@@WEBUI_JOB_EVENT@@ " + JSON.stringify({ type: "preview", dataUrl: "data:image/png;base64,${previewPng}", stage: "采样预览", step: 3, totalSteps: 8 })); setTimeout(() => process.exit(0), 1500);`,
  )}`;
  await postJson(
    "/api/jobs",
    {
      cwd: workspaceA,
      sessionId: sessionA.id,
      title: "实时预览测试任务",
      command: previewScript,
    },
    true,
  );
  await page.locator(".jobs-row", { hasText: "实时预览测试任务" }).click();
  await page.locator(".jobs-preview-section").waitFor({ state: "visible" });
  await page.locator(".jobs-preview-section").getByText("步数 3/8").waitFor();
  await page.locator(".jobs-detail .jobs-detail-sub").getByText("已完成", { exact: true }).waitFor();
  assert.equal(await page.locator(".jobs-preview-section").count(), 0, "任务结束后预览卡片应自动隐藏");

  // 6. 算力探针自动发现 + 一键接入 + WS 实时推送 + 手动配置与跨工作区防误停
  const scriptCandidate = page.locator(".jobs-probe-candidate", { hasText: "scripts/check-gpu.sh" });
  await scriptCandidate.waitFor({ state: "visible" });
  await scriptCandidate.getByRole("button", { name: "一键接入" }).click();
  await page.locator(".jobs-probe-title", { hasText: "scripts/check-gpu.sh" }).waitFor();
  await page.locator(".jobs-probe-badge", { hasText: "运行中" }).waitFor();
  await page.locator(".jobs-probe-summary", { hasText: "42%" }).waitFor();

  // 通过后端更新探针配置，验证 computeProbeUpdated WS 事件自动同步到前端（无需手动刷新）
  await postJson(
    "/api/compute-probe/config",
    {
      cwd: workspaceA,
      enabled: true,
      label: "WS 自动同步算力",
      statusCommand: statusCmd,
      stopCommand: "",
      timeoutSec: 30,
    },
    true,
  );
  await page.locator(".jobs-probe-title", { hasText: "WS 自动同步算力" }).waitFor();

  const errorCmd = `${JSON.stringify(process.execPath)} -e ${JSON.stringify("console.error('HTTP 401 unauthorized'); process.exit(1)")}`;
  await postJson(
    "/api/compute-probe/config",
    {
      cwd: workspaceA,
      enabled: true,
      label: "异常探针提示",
      statusCommand: errorCmd,
      stopCommand: "",
      timeoutSec: 15,
    },
    true,
  );
  await page.getByRole("button", { name: "检测算力状态" }).click();
  await page.locator(".jobs-probe-hint").waitFor({ state: "visible" });

  await page.getByRole("button", { name: "配置算力探针" }).click();
  await page.locator(".jobs-probe-form input[placeholder='例如：Colab GPU']").fill("Colab L4");
  await page.locator(".jobs-probe-form input[placeholder='colabctl sessions']").fill(statusCmd);
  await page.locator(".jobs-probe-form input[placeholder='可选，点击停机前需二次确认']").fill(stopCmdA);
  await page.locator(".jobs-probe-form").getByRole("button", { name: "保存" }).click();
  await page.locator(".jobs-probe-title", { hasText: "Colab L4" }).waitFor();
  await page.getByRole("button", { name: "检测算力状态" }).click();
  await page.locator(".jobs-probe-badge", { hasText: "空闲" }).waitFor();

  // 通过 API 给 workspaceB 配置停机命令
  await postJson(
    "/api/compute-probe/config",
    {
      cwd: workspaceB,
      enabled: true,
      label: "Colab B",
      statusCommand: statusCmd,
      stopCommand: stopCmdB,
      timeoutSec: 30,
    },
    true,
  );

  // 在 workspaceA 打开停机二次确认，直接切到 workspaceB -> 确认条自动消失且绝不误停 B
  await page.locator(".jobs-probe-card").getByRole("button", { name: "停机" }).click();
  await page.getByText("确认执行停机命令？").waitFor();
  await page.getByText("任务会话 B").first().click();
  await page.locator(".jobs-probe-title", { hasText: "Colab B" }).waitFor();
  assert.equal(await page.getByText("确认执行停机命令？").count(), 0);
  await page.waitForTimeout(200);
  assert.equal(await fs.access(stopFlagB).then(() => true, () => false), false, "不得误停 workspaceB");
  assert.equal(await fs.access(stopFlagA).then(() => true, () => false), false, "未确认不得停止 workspaceA");

  // 7. 零原生 <select>、双主题切换无报错、1440px 零横向溢出
  assert.equal(await page.locator(".jobs-tab select").count(), 0);
  const overflowLight = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  assert.equal(overflowLight, false, "浅色主题不应出现横向溢出");

  await page.getByRole("button", { name: /浅色外观|深色外观/ }).click();
  await page.waitForTimeout(150);
  const overflowDark = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth);
  assert.equal(overflowDark, false, "深色主题不应出现横向溢出");

  assert.deepEqual(pageErrors, [], `页面报错: ${pageErrors.join("; ")}`);
  console.log("browser-jobs: ok");
} finally {
  await browser.close();
  await server.close();
  await fs.rm(tempRoot, { recursive: true, force: true });
}
