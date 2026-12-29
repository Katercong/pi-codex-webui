// Self-contained isolated browser E2E for Phase A: dual-channel image uploads, image budget UI, and lazy history images.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createWebUiServer } from "../dist/src/server/server.js";

const staticDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist/web");
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright-core");

const browser = await chromium.launch({ channel: "chrome" });
try {
  for (const width of [1440, 390]) {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), `pi-webui-images-${width}-`));
    const agentDir = path.join(tempRoot, "agent");
    const workspaceDir = path.join(tempRoot, "workspace");
    await fs.mkdir(agentDir, { recursive: true });
    await fs.mkdir(workspaceDir, { recursive: true });
    await fs.writeFile(
      path.join(agentDir, "models.json"),
      JSON.stringify({
        providers: {
          mock: {
            baseUrl: "http://127.0.0.1:1/v1",
            apiKey: "test-key",
            models: [{ id: "vision-test", name: "Vision Test", input: ["text", "image"], contextWindow: 128000, maxTokens: 4096, reasoning: false }],
          },
        },
      }),
    );

    const server = await createWebUiServer({ host: "127.0.0.1", port: 0, agentDir, staticDir });
    const page = await browser.newPage({ viewport: { width, height: 844 } });
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));

    try {
      const wsRes = await fetch(`${server.url}/api/workspaces`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: workspaceDir }),
      });
      assert.equal(wsRes.status, 201);
      const realWs = (await wsRes.json()).path;

      const btn = (name) => page.getByRole("button", { name, exact: true }).first();
      await page.goto(server.url);
      if (width === 390 && (await btn("展开侧栏").isVisible())) await btn("展开侧栏").click();
      await page.getByRole("button", { name: "在此目录新建会话" }).first().click();
      await page.waitForTimeout(450);

      // 1. Toggle image budget & custom memory policy in SystemCapsule and verify persistence + reload echo
      if (width === 390 && (await btn("展开侧栏").isVisible())) await btn("展开侧栏").click();
      await page.locator(".vps-capsule").click();
      const vpsDialog = page.getByRole("dialog", { name: "内存与活跃进程" });
      await vpsDialog.waitFor();
      await page.getByRole("tab", { name: "2 MB" }).click();
      await page.waitForTimeout(250);
      assert.deepEqual(await (await fetch(`${server.url}/api/system/image-budget`)).json(), { budgetMb: 2 });
      await page.getByRole("tab", { name: "4 MB" }).click();
      await page.waitForTimeout(250);
      assert.deepEqual(await (await fetch(`${server.url}/api/system/image-budget`)).json(), { budgetMb: 4 });

      // Unlimited image budget
      const imgTablist = page.getByRole("tablist", { name: "图片上下文上限" });
      await imgTablist.getByRole("tab", { name: "不限" }).click();
      await page.waitForTimeout(250);
      assert.deepEqual(await (await fetch(`${server.url}/api/system/image-budget`)).json(), { budgetMb: null });

      // Custom image budget (16 MB)
      await imgTablist.getByRole("tab", { name: "自定义" }).click();
      await page.getByLabel("自定义图片上限 MB").fill("16");
      await page.getByLabel("自定义图片上限 MB").press("Enter");
      await page.waitForTimeout(250);
      assert.deepEqual(await (await fetch(`${server.url}/api/system/image-budget`)).json(), { budgetMb: 16 });

      // Custom memory policy (8 workers / 240s)
      const tierTablist = page.getByRole("tablist", { name: "内存档位" });
      await tierTablist.getByRole("tab", { name: "自定义" }).click();
      await page.getByLabel("自定义最大进程数").fill("8");
      await page.getByLabel("自定义空闲回收秒数").fill("240");
      await page.getByLabel("自定义空闲回收秒数").press("Enter");
      await page.waitForTimeout(300);
      const savedMetrics = await (await fetch(`${server.url}/api/system/metrics`)).json();
      assert.equal(savedMetrics.memoryTier, "custom");
      assert.equal(savedMetrics.maxWorkers, 8);
      assert.equal(savedMetrics.idleTtlSec, 240);

      // Zero horizontal overflow inside .vps-popover
      const popOverflow = await vpsDialog.evaluate((el) => el.scrollWidth - el.clientWidth);
      assert.ok(popOverflow <= 1, `vps-popover overflowed horizontally by ${popOverflow}px`);

      // Reload page and confirm custom values echo back
      await page.reload();
      if (width === 390 && (await btn("展开侧栏").isVisible())) await btn("展开侧栏").click();
      await page.locator(".vps-capsule").click();
      await vpsDialog.waitFor();
      await page.getByLabel("自定义最大进程数").waitFor();
      await page.getByLabel("自定义图片上限 MB").waitFor();
      assert.equal(await page.getByRole("tablist", { name: "内存档位" }).getByRole("tab", { name: "自定义" }).getAttribute("aria-selected"), "true");
      assert.equal(await page.getByLabel("自定义最大进程数").inputValue(), "8");
      assert.equal(await page.getByLabel("自定义空闲回收秒数").inputValue(), "240");
      assert.equal(await page.getByRole("tablist", { name: "图片上下文上限" }).getByRole("tab", { name: "自定义" }).getAttribute("aria-selected"), "true");
      assert.equal(await page.getByLabel("自定义图片上限 MB").inputValue(), "16");

      // Restore defaults before upload assertions
      await page.getByRole("tablist", { name: "内存档位" }).getByRole("tab", { name: "4GB" }).click();
      await page.getByRole("tablist", { name: "图片上下文上限" }).getByRole("tab", { name: "4 MB" }).click();
      await page.waitForTimeout(250);
      assert.deepEqual(await (await fetch(`${server.url}/api/system/image-budget`)).json(), { budgetMb: 4 });
      await vpsDialog.getByRole("button", { name: "关闭" }).click();
      if (width === 390 && (await btn("收起侧栏").isVisible())) {
        await btn("收起侧栏").click();
        await page.waitForTimeout(280);
      }

      // 2. Dual-channel upload of a large 2200x1600 noisy PNG -> original persisted in uploads/, model chip compressed
      const bigPngDataUrl = await page.evaluate(() => {
        const c = document.createElement("canvas");
        c.width = 2200;
        c.height = 1600;
        const ctx = c.getContext("2d");
        const img = ctx.createImageData(c.width, c.height);
        let seed = 0x12345678;
        for (let i = 0; i < img.data.length; i += 4) {
          seed ^= seed << 13;
          seed ^= seed >>> 17;
          seed ^= seed << 5;
          img.data[i] = seed & 255;
          img.data[i + 1] = (seed >>> 8) & 255;
          img.data[i + 2] = (seed >>> 16) & 255;
          img.data[i + 3] = 255;
        }
        ctx.putImageData(img, 0, 0);
        return c.toDataURL("image/png");
      });
      const bigPngBuf = Buffer.from(bigPngDataUrl.split(",")[1], "base64");
      assert.ok(bigPngBuf.length > 500 * 1024, `expected big png, got ${bigPngBuf.length}`);

      const sessions = await (await fetch(`${server.url}/api/sessions`)).json();
      const s1 = sessions[0];
      const uploadDir = path.join(agentDir, "uploads", s1.id);

      const fileInput = page.locator("input[type=file]").last();
      await fileInput.setInputFiles([{ name: "comfy-big.png", mimeType: "image/png", buffer: bigPngBuf }]);
      await page.locator(".attachment-chip .attachment-meta", { hasText: /看图|MB|KB/ }).waitFor();
      await page.waitForTimeout(500);
      const stored = await fs.readdir(uploadDir);
      assert.equal(stored.length, 1);
      const storedStat = await fs.stat(path.join(uploadDir, stored[0]));
      assert.equal(storedStat.size, bigPngBuf.length); // lossless original saved on disk
      assert.equal((await fs.readdir(realWs)).length, 0); // zero workspace pollution

      // Removing image chip also removes uploaded original
      await page.getByRole("button", { name: "移除 comfy-big.png" }).click();
      await page.waitForTimeout(300);
      assert.equal((await fs.readdir(uploadDir)).length, 0);

      // 3. Lazy history images render via URL without inline base64 in /history JSON
      const s2Res = await fetch(`${server.url}/api/sessions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd: realWs, title: "Lazy Images QA" }),
      });
      const s2 = await s2Res.json();
      const tinyPngB64 = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFElEQVQIW2P8z8BQz0AEYBxVSF+FABJADveWkH6oAAAAAElFTkSuQmCC";
      await fs.appendFile(
        s2.filePath,
        [
          JSON.stringify({
            type: "message",
            id: "u1",
            message: { role: "user", content: [{ type: "text", text: "参考图" }, { type: "image", data: tinyPngB64, mimeType: "image/png" }] },
          }),
          JSON.stringify({
            type: "message",
            id: "a1",
            parentId: "u1",
            message: { role: "assistant", content: [{ type: "toolCall", id: "tc1", name: "read", arguments: { path: "out.png" } }] },
          }),
          JSON.stringify({
            type: "message",
            id: "t1",
            parentId: "a1",
            message: { role: "toolResult", toolCallId: "tc1", content: [{ type: "image", data: tinyPngB64, mimeType: "image/png" }] },
          }),
        ].join("\n") + "\n",
      );

      const histText = await (await fetch(`${server.url}/api/sessions/${encodeURIComponent(s2.id)}/history`)).text();
      assert.equal(histText.includes(tinyPngB64), false);

      await page.goto(server.url);
      if (width === 390 && (await btn("展开侧栏").isVisible())) await btn("展开侧栏").click();
      await page.getByText("Lazy Images QA", { exact: true }).first().click();
      await page.locator(".user-img-thumb img").waitFor();
      await page.locator(".agent-img-stage img").waitFor();
      await page.waitForTimeout(300);
      const dims = await page.evaluate(() => ({
        userW: document.querySelector(".user-img-thumb img")?.naturalWidth ?? 0,
        agentW: document.querySelector(".agent-img-stage img")?.naturalWidth ?? 0,
      }));
      assert.ok(dims.userW > 0 && dims.agentW > 0, JSON.stringify(dims));

      // Open lightbox
      await page.locator(".agent-img-stage").click();
      await page.locator(".lightbox-backdrop.open .lb-img").waitFor();
      await page.getByRole("button", { name: "关闭预览" }).click();

      const rawRequests = [];
      page.on("request", (request) => {
        const url = new URL(request.url());
        if (url.pathname === "/api/fs/raw") rawRequests.push(url);
      });
      // 4. Phase B: Workspace path auto-preview (hides missing path silently), adaptive grid, filmstrip, 800% zoom, and A/B compare
      await fs.mkdir(path.join(realWs, "renders"), { recursive: true });
      const pngA = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAADklEQVR42mP8z8AARwQMAF1ABflQ3n7oAAAAAElFTkSuQmCC",
        "base64",
      );
      const pngB = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAADklEQVR42mNg+M/AQAQMAf8EBflW3n7oAAAAAElFTkSuQmCC",
        "base64",
      );
      await fs.writeFile(path.join(realWs, "renders", "comfy_a.png"), pngA);
      await fs.writeFile(path.join(realWs, "renders", "comfy_b.png"), pngB);

      const s3Res = await fetch(`${server.url}/api/sessions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd: realWs, title: "Gallery Compare QA" }),
      });
      const s3 = await s3Res.json();
      await fs.appendFile(
        s3.filePath,
        [
          JSON.stringify({
            type: "message",
            id: "u1",
            message: { role: "user", content: [{ type: "text", text: "生成对比" }, { type: "image", data: tinyPngB64, mimeType: "image/png" }] },
          }),
          JSON.stringify({
            type: "message",
            id: "a1",
            parentId: "u1",
            message: {
              role: "assistant",
              content: [{ type: "text", text: "已输出：`renders/comfy_a.png`、`renders/comfy_b.png`，以及缺失 `renders/missing.png`。" }],
            },
          }),
        ].join("\n") + "\n",
      );

      await page.goto(server.url);
      if (width === 390 && (await btn("展开侧栏").isVisible())) await btn("展开侧栏").click();
      await page.getByText("Gallery Compare QA", { exact: true }).first().click();
      await page.locator('.agent-img-stage img[alt="comfy_a.png"]').waitFor();
      await page.locator('.agent-img-stage img[alt="comfy_b.png"]').waitFor();
      await page.waitForFunction(() => ["comfy_a.png", "comfy_b.png"].every((name) =>
        document.querySelector(`.agent-img-stage img[alt="${name}"]`)?.naturalWidth > 0));

      // Missing image path must be silently hidden (no broken image card)
      assert.equal(await page.locator('.agent-img-card', { hasText: "missing.png" }).count(), 0);
      assert.equal(await page.locator(".agent-img-card").count(), 2);

      // Clean solid background (no checkerboard gradient by default)
      const stageBg = await page.locator(".agent-img-stage").first().evaluate((el) => getComputedStyle(el).backgroundImage);
      assert.equal(stageBg, "none");

      // Open lightbox from comfy_a.png -> cross-session filmstrip shows 3 images (user + comfy_a + comfy_b)
      await page.locator('.agent-img-stage', { has: page.locator('img[alt="comfy_a.png"]') }).click();
      await page.locator(".lightbox-backdrop.open").waitFor();
      assert.equal(await page.locator(".lb-filmstrip .lb-thumb").count(), 3);
      assert.equal(rawRequests.filter((url) => url.searchParams.get("rel") === "renders/missing.png").length, 0);

      // Simplified Lightbox top bar: only 复制路径 / 下载原图 / 关闭 (no split/curtain/checkerboard)
      const lbActions = page.locator(".lb-actions");
      assert.equal(await lbActions.getByRole("button", { name: "复制路径", exact: true }).count(), 1);
      assert.equal(await lbActions.getByRole("link", { name: "下载原图", exact: true }).count(), 1);
      assert.equal(await lbActions.getByRole("button", { name: "关闭预览", exact: true }).count(), 1);
      assert.equal(await lbActions.getByRole("tab", { name: "并排对比" }).count(), 0);
      assert.equal(await lbActions.getByRole("tab", { name: "卷帘对比" }).count(), 0);
      assert.equal(await lbActions.getByRole("button", { name: "棋盘格" }).count(), 0);

      // Zoom up past 400% (max 800%) via button + verify GPU transform updates
      await page.locator(".lightbox-backdrop").getByRole("button", { name: "1:1", exact: true }).click();
      for (let i = 0; i < 8; i += 1) {
        await page.locator(".lightbox-backdrop").getByRole("button", { name: "放大", exact: true }).click();
      }
      const zoomPctText = (await page.locator(".lb-zoom-pct").textContent()) ?? "";
      const zoomVal = Number(zoomPctText.replace("%", ""));
      assert.ok(zoomVal >= 400 && zoomVal <= 800, zoomPctText);

      // Fit button & non-passive wheel/pinch (ctrlKey: true) zoom
      await page.locator(".lightbox-backdrop").getByRole("button", { name: "适应", exact: true }).click();
      const beforeWheel = await page.locator(".lb-zoom-pct").textContent();
      const prevented = await page.evaluate(() => {
        const stage = document.querySelector(".lb-stage");
        if (!stage) return false;
        const rect = stage.getBoundingClientRect();
        const ev = new WheelEvent("wheel", {
          deltaY: -120,
          ctrlKey: true,
          clientX: rect.left + rect.width / 2,
          clientY: rect.top + rect.height / 2,
          bubbles: true,
          cancelable: true,
        });
        stage.dispatchEvent(ev);
        return ev.defaultPrevented;
      });
      assert.equal(prevented, true, "Wheel/pinch event must be intercepted (defaultPrevented)");
      await page.waitForTimeout(80);
      const afterWheel = await page.locator(".lb-zoom-pct").textContent();
      assert.notEqual(afterWheel, beforeWheel, "Wheel zoom must update zoom percentage");

      // Verify no native <select> in lightbox and close
      assert.equal(await page.locator(".lightbox-backdrop select").count(), 0);
      await page.getByRole("button", { name: "关闭预览" }).click();

      // 5. v0.10.0: Inline ordered multimodal conclusion, read-only image exclusion, and >6 overflow fold
      for (let i = 1; i <= 7; i += 1) {
        await fs.writeFile(path.join(realWs, "renders", `batch_${i}.png`), i % 2 === 0 ? pngA : pngB);
      }
      const s4Res = await fetch(`${server.url}/api/sessions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd: realWs, title: "Multimodal Order QA" }),
      });
      const s4 = await s4Res.json();
      await fs.appendFile(
        s4.filePath,
        [
          JSON.stringify({
            type: "message",
            id: "u1",
            message: { role: "user", content: [{ type: "text", text: "对比并生成" }] },
          }),
          JSON.stringify({
            type: "message",
            id: "a1",
            parentId: "u1",
            message: {
              role: "assistant",
              content: [{ type: "toolCall", id: "read-old", name: "read", arguments: { path: "renders/old_ref.png" } }],
            },
          }),
          JSON.stringify({
            type: "message",
            id: "t1",
            parentId: "a1",
            message: {
              role: "toolResult",
              toolCallId: "read-old",
              content: [{ type: "image", data: tinyPngB64, mimeType: "image/png" }],
            },
          }),
          JSON.stringify({
            type: "message",
            id: "a2",
            parentId: "t1",
            message: {
              role: "assistant",
              content: [
                {
                  type: "text",
                  text: "第一段先展示 `renders/comfy_b.png`。\n\n第二段再展示 `renders/comfy_a.png`。",
                },
              ],
            },
          }),
          JSON.stringify({
            type: "message",
            id: "u2",
            parentId: "a2",
            message: { role: "user", content: [{ type: "text", text: "给我七张" }] },
          }),
          JSON.stringify({
            type: "message",
            id: "a3",
            parentId: "u2",
            message: {
              role: "assistant",
              content: [
                {
                  type: "text",
                  text: [1, 2, 3, 4, 5, 6, 7].map((i) => `\`renders/batch_${i}.png\``).join("、"),
                },
              ],
            },
          }),
        ].join("\n") + "\n",
      );

      await page.goto(server.url);
      if (width === 390 && (await btn("展开侧栏").isVisible())) await btn("展开侧栏").click();
      await page.getByText("Multimodal Order QA", { exact: true }).first().click();
      await page.locator('.agent-img-stage img[alt="comfy_b.png"]').waitFor();
      await page.locator('.agent-img-stage img[alt="comfy_a.png"]').waitFor();

      // Strict appearance ordering: comfy_b.png appears before comfy_a.png
      const order = await page.evaluate(() => {
        const imgs = Array.from(document.querySelectorAll(".md-content .agent-img-stage img")).map((el) =>
          el.getAttribute("alt"),
        );
        return imgs.filter((a) => a === "comfy_b.png" || a === "comfy_a.png");
      });
      assert.deepEqual(order, ["comfy_b.png", "comfy_a.png"]);

      // Pure read-only image old_ref.png is excluded from the conclusion gallery
      assert.equal(await page.locator('.md-content .agent-img-card', { hasText: "old_ref.png" }).count(), 0);

      // >6 overflow fold toggle
      const foldBtn = page.getByRole("button", { name: "展开全部 7 张图片" });
      await foldBtn.waitFor();
      await foldBtn.click();
      await page.getByRole("button", { name: "收起多余图片" }).waitFor();
      await page.locator('.agent-img-stage img[alt="batch_7.png"]').waitFor();

      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
      assert.equal(overflow, false);
      assert.deepEqual(errors, []);
      console.log(width, "images e2e pass");
    } finally {
      await page.close();
      await server.close();
      await fs.rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  }
} finally {
  await browser.close();
}
