// Self-contained isolated browser E2E for multi-format file upload (Scheme A).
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
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), `pi-webui-uploads-${width}-`));
    const agentDir = path.join(tempRoot, "agent");
    const workspaceDir = path.join(tempRoot, "workspace");
    await fs.mkdir(agentDir, { recursive: true });
    await fs.mkdir(workspaceDir, { recursive: true });

    const server = await createWebUiServer({ host: "127.0.0.1", port: 0, agentDir, staticDir });
    const page = await browser.newPage({ viewport: { width, height: 844 } });
    page.setDefaultTimeout(7000);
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

      const sessions = await (await fetch(`${server.url}/api/sessions`)).json();
      assert.equal(sessions.length, 1);
      const sessionId = sessions[0].id;
      const uploadDir = path.join(agentDir, "uploads", sessionId);

      // 1. Upload 4 multi-format files (.txt, .csv, .pdf, .zip) -> stored in agent/uploads/<sessionId>/, zero workspace pollution
      const fileInput = page.locator("input[type=file]").last();
      await fileInput.setInputFiles([
        { name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("hello upload world\n第二行") },
        { name: "data.csv", mimeType: "text/csv", buffer: Buffer.from("col1,col2\n1,2\n") },
        { name: "sample.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.4\n%fake\n") },
        { name: "bundle.zip", mimeType: "application/zip", buffer: Buffer.from([0x50, 0x4b, 0x03, 0x04, 0, 0]) },
      ]);
      await page.locator(".attachment-chip.is-file .attachment-meta", { hasText: /B|KB/ }).nth(3).waitFor();
      assert.equal(await page.locator(".attachment-chip.is-file").count(), 4);
      const storedAfter4 = await fs.readdir(uploadDir);
      assert.equal(storedAfter4.length, 4);
      assert.equal((await fs.readdir(realWs)).length, 0);

      // 2. Remove bundle.zip before sending -> deleted from disk
      await page.getByRole("button", { name: "移除 bundle.zip" }).click();
      await page.waitForTimeout(300);
      assert.equal(await page.locator(".attachment-chip.is-file").count(), 3);
      assert.equal((await fs.readdir(uploadDir)).length, 3);

      // 3. Enforce max 10 attachments cap (3 existing + 8 new -> capped at 10)
      const extra8 = Array.from({ length: 8 }, (_, i) => ({
        name: `extra-${i}.txt`,
        mimeType: "text/plain",
        buffer: Buffer.from(`extra ${i}`),
      }));
      await fileInput.setInputFiles(extra8);
      await page.locator(".attachment-chip.is-file").nth(9).waitFor();
      await page.waitForTimeout(400);
      assert.equal(await page.locator(".attachment-chip.is-file").count(), 10);
      assert.equal((await fs.readdir(uploadDir)).length, 10);

      // 4. Delete session over API -> cleans up uploads directory completely
      const delRes = await fetch(`${server.url}/api/sessions/${encodeURIComponent(sessionId)}`, {
        method: "DELETE",
      });
      assert.equal(delRes.status, 204);
      await assert.rejects(() => fs.access(uploadDir));

      // 5. Verify MessageBubble renders .user-file-card and opens uploaded file preview in right drawer
      const s2Res = await fetch(`${server.url}/api/sessions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd: realWs, title: "Preview QA" }),
      });
      assert.equal(s2Res.status, 201);
      const s2 = await s2Res.json();
      const upRes = await fetch(
        `${server.url}/api/uploads?sessionId=${encodeURIComponent(s2.id)}&name=${encodeURIComponent("memo.txt")}`,
        { method: "POST", headers: { "Content-Type": "application/octet-stream" }, body: "UNIQUE_PREVIEW_CONTENT_42" },
      );
      assert.equal(upRes.status, 201);
      const uploaded = await upRes.json();
      const msgText = `[已上传文件]\n- ${uploaded.name} | 25 B | text/plain | ${uploaded.path}\n\n请总结内容`;
      await fs.appendFile(
        s2.filePath,
        JSON.stringify({ type: "message", id: "u1", message: { role: "user", content: msgText } }) + "\n",
      );
      await page.goto(server.url);
      if (width === 390 && (await btn("展开侧栏").isVisible())) await btn("展开侧栏").click();
      await page.getByText("Preview QA", { exact: true }).first().click();
      await page.locator(".user-file-card", { hasText: "memo.txt" }).click();
      await page.getByText("UNIQUE_PREVIEW_CONTENT_42").first().waitFor();

      assert.deepEqual(errors, []);
      console.log(width, "uploads pass");
    } finally {
      await page.close();
      await server.close();
      await fs.rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  }
} finally {
  await browser.close();
}
