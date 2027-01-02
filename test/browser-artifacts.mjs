// Self-contained isolated browser E2E for Artifact Review Studio (desktop 1440x900).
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

function makeTestPng({ rgb = [96, 165, 250], width = 64, height = 48, textEntries = {} }) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (width * 3 + 1);
    raw[rowStart] = 0;
    for (let x = 0; x < width; x++) {
      raw[rowStart + 1 + x * 3] = rgb[0];
      raw[rowStart + 2 + x * 3] = rgb[1];
      raw[rowStart + 3 + x * 3] = rgb[2];
    }
  }
  const chunks = [pngChunk("IHDR", ihdr)];
  for (const [k, v] of Object.entries(textEntries)) {
    chunks.push(pngChunk("tEXt", Buffer.concat([Buffer.from(k, "latin1"), Buffer.from([0]), Buffer.from(v, "utf8")])));
  }
  chunks.push(pngChunk("IDAT", zlib.deflateSync(raw)));
  chunks.push(pngChunk("IEND", Buffer.alloc(0)));
  return Buffer.concat([sig, ...chunks]);
}

const tempRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "pi-webui-artifacts-e2e-")));
const agentDir = path.join(tempRoot, "agent");
const workspace = path.join(tempRoot, "workspace");
const batchDir = path.join(workspace, "out", "ch01");
const extraDir = path.join(workspace, "out", "ch02");
const jobAutoDir = path.join(workspace, "out", "job-auto");
await fs.mkdir(agentDir, { recursive: true });
await fs.mkdir(batchDir, { recursive: true });
await fs.mkdir(extraDir, { recursive: true });
await fs.mkdir(jobAutoDir, { recursive: true });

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

const panel1V1 = path.join(batchDir, "panel_01.png");
const panel2V1 = path.join(batchDir, "panel_02.png");
await fs.writeFile(
  panel1V1,
  makeTestPng({
    rgb: [74, 222, 128],
    width: 64,
    height: 48,
    textEntries: {
      parameters:
        "hero standing on rooftop, cinematic lighting <lora:comic_style:0.8>\nNegative prompt: blurry, lowres\nSteps: 28, Sampler: Euler a, CFG scale: 7, Seed: 12345, Model: anime_v3",
    },
  }),
);
await fs.writeFile(
  panel2V1,
  makeTestPng({
    rgb: [248, 113, 113],
    width: 80,
    height: 60,
    textEntries: {
      parameters:
        "hero close up expression, rain drops\nNegative prompt: deformed\nSteps: 24, Sampler: DPM++ 2M, CFG scale: 6.5, Seed: 67890, Model: anime_v4",
    },
  }),
);

// Extra file for v2 lineage registration
const panel1V2 = path.join(batchDir, "panel_01_v2.png");
await fs.writeFile(
  panel1V2,
  makeTestPng({
    rgb: [96, 165, 250],
    width: 64,
    height: 48,
    textEntries: {
      parameters:
        "hero standing on rooftop, sharper cape <lora:comic_style:0.9>\nNegative prompt: blurry\nSteps: 30, Sampler: Euler a, CFG scale: 7, Seed: 12346, Model: anime_v3",
    },
  }),
);

// Extra folder to test one-click discovery banner after manual/picker import
await fs.writeFile(
  path.join(extraDir, "scene_01.png"),
  makeTestPng({ rgb: [250, 204, 21], width: 64, height: 48 }),
);

// Directory populated for terminal job outputDir auto-registration test
const jobAutoImg = path.join(jobAutoDir, "auto_01.png");

const server = await createWebUiServer({ host: "127.0.0.1", port: 0, agentDir, staticDir });
const browser = await chromium.launch({ channel: "chrome" });
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
page.setDefaultTimeout(8000);

const pageErrors = [];
const consoleErrors = [];
page.on("pageerror", (err) => pageErrors.push(err.message));
page.on("console", (msg) => {
  if (msg.type() === "error") consoleErrors.push(msg.text());
});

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
  await postJson("/api/workspaces", { path: workspace });
  const session = await postJson("/api/sessions", { cwd: workspace, title: "评审会话" });
  assert.ok(session.id);

  await page.goto(server.url, { waitUntil: "networkidle" });
  await page.getByText("评审会话").first().click();
  await page.waitForTimeout(300);

  // 1. 打开右侧抽屉 -> 切换到「产物」页签 -> 自动发现未登记产出条 -> 图形化选目录导入 ch01 -> 一键导入 ch02
  await page.getByRole("button", { name: /变更/ }).click();
  assert.equal(await page.locator("#app").getAttribute("data-drawer-open"), "true");
  await page.getByRole("tab", { name: /产物/ }).click();

  const discoverBanner = page.locator(".artifacts-discover-banner");
  await discoverBanner.waitFor({ state: "visible" });
  await discoverBanner.getByText("4", { exact: true }).waitFor();

  // 使用图形化目录选择器逐级点选 out -> ch01 并导入
  await page.getByRole("button", { name: "选目录" }).click();
  await page.locator(".artifacts-dir-picker").waitFor({ state: "visible" });
  await page.locator(".artifacts-folder-row", { hasText: "out" }).click();
  await page.locator(".artifacts-folder-row", { hasText: "ch01" }).click();
  assert.equal(
    await page.locator(".artifacts-import-form input[placeholder*='图片目录']").inputValue(),
    "out/ch01",
    "图形化点选子目录应自动同步目录输入框",
  );
  await page.locator(".artifacts-import-form input[placeholder*='批次名称']").fill("第一章分镜");
  await page.getByRole("button", { name: "扫描导入" }).click();

  await page.locator(".artifacts-stats-bar").getByText("待评 3").waitFor();
  assert.equal(await page.locator(".artifacts-thumb-card").count(), 3);

  // 剩余 out/ch02 应在顶部提示条支持一键导入，导入后提示条自动消失
  await discoverBanner.waitFor({ state: "visible" });
  await discoverBanner.getByText("out/ch02").waitFor();
  await discoverBanner.getByRole("button", { name: "一键导入" }).click();
  await discoverBanner.waitFor({ state: "hidden" });
  await page.locator(".artifacts-stats-bar").getByText("待评 1").waitFor();

  // 切回「第一章分镜」批次继续验收宽屏评审台
  await page.locator(".artifacts-batch-btn").click();
  await page.getByRole("menuitem", { name: /第一章分镜/ }).click();
  await page.locator(".artifacts-stats-bar").getByText("待评 3").waitFor();

  // 验证终态任务 outputDir 自动兜底入库并通过 WS 同步到批次列表
  await fs.writeFile(jobAutoImg, makeTestPng({ rgb: [167, 139, 250], width: 64, height: 48 }));
  await postJson(
    "/api/jobs",
    {
      cwd: workspace,
      sessionId: session.id,
      title: "自动兜底出图批次",
      command: `${JSON.stringify(process.execPath)} -e "console.log('render done')"`,
      outputDir: "out/job-auto",
    },
    true,
  );
  await page.locator(".artifacts-batch-btn").click();
  await page.getByRole("menuitem", { name: /自动兜底出图批次/ }).waitFor({ state: "visible" });
  await page.keyboard.press("Escape");

  // 确认缩略图 URL 使用 SHA256 校验的产物预览端点 (/api/artifacts/:id/raw?w=480)
  const firstThumbSrc = await page.locator(".artifacts-thumb-card img").first().getAttribute("src");
  assert.ok(
    firstThumbSrc && firstThumbSrc.includes("/api/artifacts/") && firstThumbSrc.includes("/raw?w=480"),
    `缩略图应走 /api/artifacts/:id/raw?w=480 预览管线: ${firstThumbSrc}`,
  );

  // 2. 通过 API 注册 panel_01 的 v2 版本与一条 VLM 质检记录，验证 WS 同步
  const listRes = await (await fetch(`${server.url}/api/artifacts?cwd=${encodeURIComponent(workspace)}`)).json();
  const p1 = listRes.items.find((a) => a.path.endsWith("panel_01.png"));
  assert.ok(p1, "应存在 panel_01.png");
  const v2 = await postJson(
    "/api/artifacts",
    {
      cwd: workspace,
      batchId: p1.batchId,
      groupKey: p1.groupKey,
      path: "out/ch01/panel_01_v2.png",
      title: "panel_01",
      parentArtifactId: p1.id,
      sessionId: session.id,
    },
    true,
  );
  await postJson(
    `/api/artifacts/${encodeURIComponent(v2.id)}/reviews`,
    {
      reviewerKind: "vlm",
      reviewerName: "VLM 质检",
      verdict: "revise",
      score: 72,
      note: "披风边缘略糊，建议提升细节",
    },
    true,
  );

  // 3. 顶栏出现「评审台」胶囊 -> 打开宽屏评审台
  const capsule = page.locator(".topbar-artifact-capsule");
  await capsule.waitFor({ state: "visible" });
  await capsule.click();

  const studio = page.getByRole("dialog", { name: "产物评审台" });
  await studio.waitFor({ state: "visible" });

  // 验证网格视图显示 VLM 质检评分与版本 pill
  await studio.locator(".artifact-score-chip", { hasText: "质检 72" }).waitFor();
  assert.ok((await studio.locator(".artifact-ver-pill").count()) >= 2, "同组应显示多个版本 pill");

  // 选中含 v2 的卡片并切换 v1 -> v2
  const p1Card = studio.locator(".artifact-card", { hasText: "质检 72" });
  await p1Card.locator(".artifact-ver-pill", { hasText: "v1" }).click();
  await studio.locator(".artifact-detail-meta", { hasText: "v1" }).waitFor();
  await p1Card.locator(".artifact-ver-pill", { hasText: "v2" }).click();
  await studio.locator(".artifact-detail-meta", { hasText: "v2" }).waitFor();

  // 定稿星标 + 人工评审（返工 + 意见保存）
  await studio.locator(".artifact-detail-card").first().getByRole("button", { name: "定稿" }).click();
  await studio.locator(".artifact-detail-card").first().getByRole("button", { name: "已定稿" }).waitFor();
  await studio.locator(".artifact-verdict-seg").getByRole("button", { name: "返工" }).click();
  await studio.locator(".artifact-note-input").fill("请把披风轮廓锐化并保留构图");
  await studio.getByRole("button", { name: "保存评审" }).click();
  await studio.locator(".artifact-review-log").getByText("请把披风轮廓锐化并保留构图").waitFor();

  // 4. 并排 A/B 对比视图与参数差异高亮
  await p1Card.getByRole("button", { name: "对比" }).click();
  await studio.locator(".artifact-compare-view").waitFor({ state: "visible" });
  assert.equal(await studio.locator(".artifact-compare-card").count(), 2);
  assert.ok((await studio.locator(".artifact-compare-row.is-diff").count()) >= 1, "对比表应高亮差异参数行");

  // 5. 打开全屏灯箱并验证 Escape 分层关闭（先关灯箱、再关评审台）
  await studio.locator(".artifact-compare-card").first().getByRole("button", { name: "全屏放大" }).click();
  const lightbox = page.locator(".lightbox-backdrop.open, [role='dialog'][aria-label*='图片']");
  await lightbox.first().waitFor({ state: "visible" });
  await page.keyboard.press("Escape");
  await page.waitForTimeout(150);
  assert.equal(await studio.isVisible(), true, "首次 Esc 应只关闭灯箱，保留评审台");

  // 6. 返工底栏「回填输入框」关闭评审台并把返工指令填入 Composer
  await studio.getByRole("button", { name: "回填输入框" }).click();
  await studio.waitFor({ state: "hidden" });
  const composerVal = await page.locator(".composer-textarea").inputValue();
  assert.ok(composerVal.includes("请把披风轮廓锐化并保留构图"), `回填应含评审意见: ${composerVal}`);
  assert.ok(composerVal.includes("第一章分镜"), `回填应含批次名: ${composerVal}`);
  assert.ok(composerVal.includes("batchId=`"), `回填应含真实 batchId: ${composerVal}`);
  assert.ok(composerVal.includes("groupKey=`"), `回填应含真实 groupKey: ${composerVal}`);
  assert.ok(composerVal.includes("parentArtifactId=`"), `回填应含真实 parentArtifactId: ${composerVal}`);

  // 6.5 正向「复用参数」与「复制参数」按钮交互
  await capsule.click();
  await studio.waitFor({ state: "visible" });
  await studio.getByRole("button", { name: "复制参数" }).waitFor({ state: "visible" });
  await studio.getByRole("button", { name: "复用参数" }).click();
  await studio.waitFor({ state: "hidden" });
  const reusedVal = await page.locator(".composer-textarea").inputValue();
  assert.ok(reusedVal.includes("请参考以下产物的生成参数继续出图"), `复用参数应填入结构化引导: ${reusedVal}`);
  assert.ok(reusedVal.includes("模型：anime_v3"), `复用参数应含模型名: ${reusedVal}`);

  // 7. 再次打开评审台，校验图形化导入选择器、返工行内二次确认、Escape 先退出确认态、零 window.confirm / 零原生 select / 双主题无溢出
  await capsule.click();
  await studio.waitFor({ state: "visible" });
  await studio.getByRole("button", { name: "导入目录" }).click();
  await studio.locator(".artifacts-dir-picker").waitFor({ state: "visible" });
  await studio.locator(".artifacts-dir-picker").getByRole("button", { name: "取消" }).click();
  await studio.getByRole("button", { name: "发给 Agent 返工" }).click();
  await studio.getByRole("button", { name: "确认派发" }).waitFor();
  await page.keyboard.press("Escape");
  await page.waitForTimeout(100);
  assert.equal(await studio.isVisible(), true, "Escape 应先取消返工二次确认，保留评审台");
  assert.equal(await studio.getByRole("button", { name: "确认派发" }).count(), 0);

  assert.equal(await studio.locator("select").count(), 0, "评审台不应使用原生 <select>");
  assert.equal(dialogSeen, false, "不应调用原生 window.confirm");
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false);

  // Escape 关闭评审台
  await page.keyboard.press("Escape");
  await studio.waitFor({ state: "hidden" });

  // 深色/浅色主题切换
  await page.getByRole("button", { name: /浅色外观|深色外观/ }).click();
  await page.waitForTimeout(150);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth), false);

  assert.deepEqual(pageErrors, [], `页面报错: ${pageErrors.join("; ")}`);
  assert.deepEqual(consoleErrors, [], `控制台报错: ${consoleErrors.join("; ")}`);
  console.log("browser-artifacts: ok");
} finally {
  await browser.close();
  await server.close();
  await fs.rm(tempRoot, { recursive: true, force: true });
}
