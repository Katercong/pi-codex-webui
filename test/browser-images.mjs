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

      // 1. Toggle image budget in SystemCapsule and verify persistence
      if (width === 390 && (await btn("展开侧栏").isVisible())) await btn("展开侧栏").click();
      await page.locator(".vps-capsule").click();
      await page.getByRole("tab", { name: "2 MB" }).click();
      await page.waitForTimeout(250);
      assert.deepEqual(await (await fetch(`${server.url}/api/system/image-budget`)).json(), { budgetMb: 2 });
      await page.getByRole("tab", { name: "4 MB" }).click();
      await page.waitForTimeout(250);
      assert.deepEqual(await (await fetch(`${server.url}/api/system/image-budget`)).json(), { budgetMb: 4 });
      await page.getByRole("dialog", { name: "内存与活跃进程" }).getByRole("button", { name: "关闭" }).click();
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
