// Self-contained isolated browser E2E for conversation & code rewind (/rewind & message menu)
import assert from "node:assert/strict";
import { execFile as execFileCb } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { CheckpointService } from "../dist/src/server/checkpoint-service.js";
import { createWebUiServer } from "../dist/src/server/server.js";

const execFile = promisify(execFileCb);
const staticDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist/web");
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright-core");

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "pw-rewind-"));
const agentDir = path.join(tmp, "agent");
const wsDir = path.join(tmp, "ws");
await fs.mkdir(agentDir, { recursive: true });
await fs.mkdir(wsDir, { recursive: true });

await execFile("git", ["init"], { cwd: wsDir });
await fs.writeFile(path.join(wsDir, "demo.txt"), "version-1\n", "utf8");
await execFile("git", ["-c", "user.name=T", "-c", "user.email=t@local", "add", "demo.txt"], { cwd: wsDir });
await execFile("git", ["-c", "user.name=T", "-c", "user.email=t@local", "commit", "-m", "init"], { cwd: wsDir });

const srv = await createWebUiServer({
  host: "127.0.0.1",
  port: 0,
  agentDir,
  staticDir,
  enableAutoUpdateTimer: false,
});

const browser = await chromium.launch({ channel: "chrome" });
try {
  const created = await (
    await fetch(`${srv.url}/api/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ cwd: wsDir, title: "回滚浏览器测试" }),
    })
  ).json();

  const cp = new CheckpointService(agentDir);
  await cp.captureBeforePrompt(created.id, wsDir, null);
  await cp.bindPendingToEntry(created.id, "u-1");
  await fs.appendFile(
    created.filePath,
    [
      JSON.stringify({
        type: "message",
        id: "u-1",
        parentId: null,
        timestamp: "2026-12-29T10:00:00.000Z",
        message: { role: "user", content: "把 demo.txt 改成 v2", timestamp: 1 },
      }),
      JSON.stringify({
        type: "message",
        id: "a-1",
        parentId: "u-1",
        timestamp: "2026-12-29T10:00:05.000Z",
        message: { role: "assistant", content: [{ type: "text", text: "已经更新为 v2" }], stopReason: "stop", timestamp: 2 },
      }),
    ].join("\n") + "\n",
    "utf8",
  );
  await fs.writeFile(path.join(wsDir, "demo.txt"), "version-2\n", "utf8");

  const page = await browser.newPage({ viewport: { width: 1440, height: 860 } });
  page.setDefaultTimeout(10_000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));

  await page.goto(srv.url);
  await page.locator(".thread-title", { hasText: "回滚浏览器测试" }).click();
  await page.locator(".user-text", { hasText: "把 demo.txt 改成 v2" }).waitFor();

  // Entry A: /rewind slash command opens picker -> select item -> preview diff
  const input = page.locator(".composer-textarea");
  await input.fill("/rewind");
  await page.getByRole("button", { name: "发送消息" }).click();
  await page.locator(".modal-backdrop.open .modal-head h2", { hasText: "选择回滚节点" }).waitFor();
  await page.locator(".modal-backdrop.open .rewind-picker-row").first().click();
  await page.locator(".modal-backdrop.open .modal-head h2", { hasText: "回滚到此处" }).waitFor();
  await page.locator(".modal-backdrop.open .rewind-file-path", { hasText: "demo.txt" }).waitFor();

  // Confirm conversation + code rewind
  await page.locator(".modal-backdrop.open").getByRole("button", { name: "确认回滚" }).click();
  await page.waitForFunction(() => document.querySelector(".composer-textarea")?.value === "把 demo.txt 改成 v2");
  assert.equal(await fs.readFile(path.join(wsDir, "demo.txt"), "utf8"), "version-1\n");
  assert.equal(await page.locator(".msg-row").count(), 0);

  // Toast undo restores conversation and code
  const undoBtn = page.locator(".toast button", { hasText: "撤销" }).first();
  await undoBtn.click();
  await page.locator(".assistant-col", { hasText: "已经更新为 v2" }).waitFor();
  assert.equal(await fs.readFile(path.join(wsDir, "demo.txt"), "utf8"), "version-2\n");

  // Entry B: User message ActionMenu -> "回滚到此处"
  await page.locator(".msg-row.is-user").first().hover();
  await page.locator(".msg-row.is-user .action-trigger").first().click();
  await page.getByRole("button", { name: "回滚到此处" }).click();
  await page.locator(".modal-backdrop.open .modal-head h2", { hasText: "回滚到此处" }).waitFor();
  await page.locator(".modal-backdrop.open").getByRole("button", { name: "取消" }).click();

  assert.equal(errors.length, 0, errors.join("\n"));
  console.log("browser-rewind passed");
} finally {
  await browser.close();
  await srv.close();
  await fs.rm(tmp, { recursive: true, force: true });
}
