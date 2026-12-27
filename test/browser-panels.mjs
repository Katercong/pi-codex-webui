// Self-contained isolated browser E2E for plugin sidebar panels (static iframe + MCP App + project trust).
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createWebUiServer } from "../dist/src/server/server.js";

const staticDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist/web");
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright-core");

async function writeMockStdioMcpServer(filePath) {
  const html = `<!doctype html>
<html>
<head><meta charset="utf-8"></head>
<body style="margin:0;padding:12px;font-family:system-ui,sans-serif">
  <div id="status">mcp-init</div>
  <button id="call-btn" type="button">调用工具</button>
  <pre id="result"></pre>
  <script>
    const status = document.getElementById("status");
    const result = document.getElementById("result");
    window.addEventListener("message", (event) => {
      const msg = event.data;
      if (!msg || msg.jsonrpc !== "2.0") return;
      if (msg.id === 1 && msg.result) {
        status.textContent = "mcp-ready:" + (msg.result.hostContext?.theme || "none");
      }
      if (msg.id === 2 && msg.result) {
        result.textContent = msg.result.content?.[0]?.text || "";
      }
    });
    parent.postMessage({ jsonrpc: "2.0", id: 1, method: "ui/initialize", params: {} }, "*");
    document.getElementById("call-btn").addEventListener("click", () => {
      parent.postMessage({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "echo", arguments: { n: 7 } } }, "*");
    });
  </script>
</body>
</html>`;
  const code = `
import { stdin, stdout } from "node:process";
const HTML = ${JSON.stringify(html)};
let buf = Buffer.alloc(0);
function send(obj) { stdout.write(JSON.stringify(obj) + "\\n"); }
stdin.on("data", (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  while (true) {
    const idx = buf.indexOf(0x0a);
    if (idx === -1) break;
    const line = buf.subarray(0, idx).toString("utf8").trim();
    buf = buf.subarray(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", capabilities: { resources: {}, tools: {} }, serverInfo: { name: "e2e-mcp", version: "1.0" } } });
    } else if (msg.method === "resources/read") {
      send({ jsonrpc: "2.0", id: msg.id, result: { contents: [{ uri: msg.params.uri, mimeType: "text/html;profile=mcp-app", text: HTML }] } });
    } else if (msg.method === "tools/call") {
      send({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "mcp-tool-ok:" + (msg.params?.arguments?.n ?? "") }] } });
    }
  }
});
`;
  await fs.writeFile(filePath, code, "utf8");
}

const browser = await chromium.launch({ channel: "chrome" });
try {
  for (const width of [1440, 390]) {
    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), `pi-webui-panels-e2e-${width}-`));
    const agentDir = path.join(tempRoot, "agent");
    const workspaceDir = path.join(tempRoot, "workspace");
    const purgeDir = path.join(agentDir, "git", "github.com", "Katercong", "pi-gemini-purge");
    await fs.mkdir(path.join(purgeDir, "web"), { recursive: true });
    await fs.mkdir(path.join(workspaceDir, ".pi", "webui-panels", "proj-web"), { recursive: true });
    await fs.writeFile(path.join(workspaceDir, "README.md"), "# Demo Workspace\nHello panel preview\n", "utf8");

    // 1. Static ES module panel discovered from installed git package (pi-gemini-purge style)
    const purgeSrc = "git:github.com/Katercong/pi-gemini-purge@78258d7da18918e9f636a3ab988456db2b58cfe2";
    await fs.writeFile(path.join(agentDir, "settings.json"), JSON.stringify({ packages: [purgeSrc] }, null, 2));
    await fs.writeFile(
      path.join(purgeDir, "pi-webui.json"),
      JSON.stringify({
        schemaVersion: 1,
        panels: [
          {
            id: "purge-panel",
            title: "Purge 面板",
            icon: "shield",
            location: "sidebar",
            entry: { kind: "static", dir: "./web", html: "index.html" },
            capabilities: ["readContext", "notify", "openFilePreview", "sendPrompt", "storage"],
          },
        ],
      }),
    );
    await fs.writeFile(
      path.join(purgeDir, "web", "app.js"),
      `export const greeting = "esm-loaded";\n`,
      "utf8",
    );
    await fs.writeFile(
      path.join(purgeDir, "web", "index.html"),
      `<!doctype html>
<html>
<head><meta charset="utf-8"></head>
<body style="margin:0;padding:12px;font-family:system-ui,sans-serif">
  <div id="state">boot</div>
  <div id="theme"></div>
  <div id="isolation">pending</div>
  <button id="notify-btn" type="button">发通知</button>
  <button id="preview-btn" type="button">预览文件</button>
  <button id="msg-btn" type="button">回填消息</button>
  <script type="module">
    import { greeting } from "./app.js";
    const stateEl = document.getElementById("state");
    const themeEl = document.getElementById("theme");
    const isoEl = document.getElementById("isolation");
    stateEl.textContent = greeting;

    // Verify sandbox isolation: opaque origin cannot fetch admin API
    fetch("/api/models/providers").then(
      () => { isoEl.textContent = "leaked"; },
      () => { isoEl.textContent = "isolated"; }
    );

    window.addEventListener("message", (event) => {
      const msg = event.data;
      if (!msg || msg.jsonrpc !== "2.0") return;
      if (msg.id === 1 && msg.result) {
        themeEl.textContent = "theme:" + (msg.result.hostContext?.theme || "none");
      }
      if (msg.method === "ui/notifications/host-context-changed") {
        themeEl.textContent = "theme:" + (msg.params?.theme || "none");
      }
    });

    parent.postMessage({ jsonrpc: "2.0", id: 1, method: "ui/initialize", params: {} }, "*");
    document.getElementById("notify-btn").addEventListener("click", () => {
      parent.postMessage({ jsonrpc: "2.0", id: 2, method: "pi/notify", params: { message: "来自面板的通知", kind: "ok" } }, "*");
    });
    document.getElementById("preview-btn").addEventListener("click", () => {
      parent.postMessage({ jsonrpc: "2.0", id: 3, method: "pi/openFilePreview", params: { rel: "README.md" } }, "*");
    });
    document.getElementById("msg-btn").addEventListener("click", () => {
      parent.postMessage({ jsonrpc: "2.0", id: 4, method: "ui/message", params: { text: "面板回填文本" } }, "*");
    });
  </script>
</body>
</html>`,
      "utf8",
    );

    // 2. Stdio MCP App panel
    const mockMcpScript = path.join(tempRoot, "e2e-mcp.mjs");
    await writeMockStdioMcpServer(mockMcpScript);
    await fs.writeFile(
      path.join(agentDir, "mcp.json"),
      JSON.stringify({ mcpServers: { "e2e-mcp": { command: process.execPath, args: [mockMcpScript] } } }),
    );
    await fs.mkdir(path.join(agentDir, "webui-panels"), { recursive: true });
    await fs.writeFile(
      path.join(agentDir, "webui-panels", "mcp.json"),
      JSON.stringify({
        panels: [
          {
            id: "mcp-view",
            title: "MCP 视图",
            icon: "database",
            location: "sidebar",
            entry: { kind: "mcpApp", mcpServer: "e2e-mcp", resourceUri: "ui://e2e/view.html" },
            capabilities: ["readContext", "callMcpTool"],
          },
        ],
      }),
    );

    // 3. Untrusted project panel
    await fs.writeFile(
      path.join(workspaceDir, ".pi", "webui-panels", "proj.json"),
      JSON.stringify({
        panels: [
          {
            id: "proj-box",
            title: "项目工具",
            icon: "sparkles",
            location: "sidebar",
            entry: { kind: "static", dir: "./proj-web", html: "index.html" },
          },
        ],
      }),
    );
    await fs.writeFile(
      path.join(workspaceDir, ".pi", "webui-panels", "proj-web", "index.html"),
      `<!doctype html><html><body><div id="proj-ok">project-trusted-loaded</div></body></html>`,
      "utf8",
    );

    const server = await createWebUiServer({ host: "127.0.0.1", port: 0, agentDir, staticDir });
    const page = await browser.newPage({ viewport: { width, height: 844 } });
    page.setDefaultTimeout(7000);
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));

    try {
      await fetch(`${server.url}/api/workspaces`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: workspaceDir }),
      });

      const btn = (name) => page.getByRole("button", { name, exact: true }).first();
      await page.goto(server.url);
      if (width === 390) await btn("展开侧栏").click();
      await page.getByRole("button", { name: "在此目录新建会话" }).first().click();
      await page.waitForTimeout(400);
      if (width === 390) await btn("展开侧栏").click();

      // Open static package panel from left sidebar shortcut
      await page.locator(".sidebar").getByRole("button", { name: "Purge 面板" }).click();
      const purgeFrameEl = page.locator('iframe[title="Purge 面板"]');
      await purgeFrameEl.waitFor();
      await page.waitForTimeout(320); // Wait for mobile/desktop drawer slide-in transition
      assert.equal(await purgeFrameEl.getAttribute("sandbox"), "allow-scripts allow-forms");
      const purgeFrame = page.frameLocator('iframe[title="Purge 面板"]');
      await purgeFrame.getByText("esm-loaded").waitFor();
      await purgeFrame.getByText("isolated").waitFor();
      const initialTheme = await purgeFrame.locator("#theme").textContent();
      assert.ok(initialTheme?.startsWith("theme:"), initialTheme);

      // Verify toast notification bridge (then dismiss so it doesn't overlap top of mobile drawer)
      await purgeFrame.getByRole("button", { name: "发通知" }).click();
      await page.getByText("来自面板的通知").waitFor();
      const closeToasts = page.getByRole("button", { name: "关闭通知" });
      while ((await closeToasts.count()) > 0) {
        await closeToasts.first().click();
        await page.waitForTimeout(80);
      }

      // Verify composer prefill bridge
      await purgeFrame.getByRole("button", { name: "回填消息" }).click();
      assert.ok((await page.locator(".composer-textarea").inputValue()).includes("面板回填文本"));

      // Verify live theme sync via host-context-changed (toggle theme from sidebar)
      const toggleTheme = async () => {
        if (width === 390) {
          if (await btn("关闭审查面板").isVisible()) await btn("关闭审查面板").click();
          await page.waitForTimeout(280);
          if (await btn("展开侧栏").isVisible()) await btn("展开侧栏").click();
          await page.waitForTimeout(280);
        }
        const themeBtn = page.getByRole("button", { name: /浅色外观|深色外观/ }).first();
        await themeBtn.click();
        if (width === 390) {
          await page.locator(".sidebar").getByRole("button", { name: "Purge 面板" }).click();
          await page.waitForTimeout(320);
        }
      };
      const nextThemeExpected = initialTheme === "theme:dark" ? "theme:light" : "theme:dark";
      await toggleTheme();
      await purgeFrame.locator("#theme").filter({ hasText: nextThemeExpected }).waitFor();

      // Verify file preview bridge switches to Files tab
      await purgeFrame.getByRole("button", { name: "预览文件" }).click();
      await page.getByText("Hello panel preview").waitFor();

      // Switch to MCP App panel using left sidebar shortcut (close drawer first on 390px)
      if (width === 390) {
        await btn("关闭审查面板").click();
        await page.waitForTimeout(280);
        await btn("展开侧栏").click();
        await page.waitForTimeout(280);
      }
      await page.locator(".sidebar").getByRole("button", { name: "MCP 视图" }).click();
      await page.waitForTimeout(320);
      const mcpFrame = page.frameLocator('iframe[title="MCP 视图"]');
      await mcpFrame.locator("#status").filter({ hasText: "mcp-ready:" }).waitFor();
      await mcpFrame.getByRole("button", { name: "调用工具" }).click();
      await mcpFrame.getByText("mcp-tool-ok:7").waitFor();

      // Verify custom drawer panel switcher (no native <select>) can switch to untrusted project panel
      assert.equal(await page.locator(".panel-toolbar select").count(), 0);
      await page.locator(".panel-switcher-btn").click();
      await page.getByRole("option", { name: /项目工具/ }).click();
      await page.getByText("当前项目尚未信任", { exact: true }).waitFor();
      await btn("信任当前项目").click();
      const projFrame = page.frameLocator('iframe[title="项目工具"]');
      await projFrame.getByText("project-trusted-loaded").waitFor();

      // Verify zero horizontal overflow
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
      assert.equal(overflow, false);
      assert.deepEqual(errors, []);
      console.log(width, "panels e2e pass");
    } finally {
      await page.close();
      await server.close();
      await fs.rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
    }
  }
} finally {
  await browser.close();
}
