// Self-contained unit & HTTP integration tests for plugin sidebar panels and MCP App support.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { createWebUiServer } from "../src/server/server.js";
import { readSessionHistory } from "../src/server/session-reader.js";
import { McpClientPool } from "../src/server/mcp-client.js";
import type { PanelDescriptor, PanelMcpResourceResponse, PanelMcpToolCallResponse } from "../src/shared/index.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(async () => {
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

async function writeMockStdioMcpServer(filePath: string): Promise<void> {
  const code = `
import { stdin, stdout } from "node:process";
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
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          protocolVersion: "2025-06-18",
          capabilities: { resources: {}, tools: {} },
          serverInfo: { name: "mock-stdio-mcp", version: "1.0.0" }
        }
      });
    } else if (msg.method === "resources/read") {
      const uri = msg.params?.uri || "";
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          contents: [{
            uri,
            mimeType: "text/html;profile=mcp-app",
            text: "<!doctype html><html><head></head><body><h1>Mock MCP App</h1></body></html>",
            _meta: { ui: { csp: { connectDomains: ["https://api.example.com", "javascript:alert(1)"], resourceDomains: ["https://cdn.example.com"] }, prefersBorder: true } }
          }]
        }
      });
    } else if (msg.method === "tools/call") {
      send({
        jsonrpc: "2.0",
        id: msg.id,
        result: {
          content: [{ type: "text", text: "echo:" + JSON.stringify(msg.params?.arguments ?? {}) }],
          structuredContent: { ok: true, tool: msg.params?.name },
          isError: false
        }
      });
    } else if (msg.id !== undefined) {
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "not found" } });
    }
  }
});
`;
  await fs.writeFile(filePath, code, "utf8");
}

describe("PanelsService & MCP App", () => {
  it("discovers standalone and installed package panels, enforces project trust, and secures static assets", async () => {
    const root = await makeTempDir("pi-webui-panels-");
    const agentDir = path.join(root, "agent");
    const workspaceDir = path.join(root, "workspace");
    const outsideDir = path.join(root, "outside");
    await fs.mkdir(path.join(agentDir, "webui-panels", "todo-web"), { recursive: true });
    await fs.mkdir(path.join(workspaceDir, ".pi", "webui-panels", "proj-web"), { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });
    await fs.writeFile(path.join(outsideDir, "secret.txt"), "TOP_SECRET", "utf8");

    // 1. Global standalone static panel
    await fs.writeFile(
      path.join(agentDir, "webui-panels", "todo.json"),
      JSON.stringify({
        schemaVersion: 1,
        panels: [
          {
            id: "todo",
            title: "待办",
            icon: "list",
            location: "sidebar",
            entry: { kind: "static", dir: "./todo-web", html: "index.html", csp: { connectDomains: ["https://ok.example.com", "evil://bad"] } },
            capabilities: ["readContext", "notify", "storage"],
          },
        ],
      }),
    );
    await fs.writeFile(
      path.join(agentDir, "webui-panels", "todo-web", "index.html"),
      "<!doctype html><html><body>Todo</body></html>",
      "utf8",
    );
    await fs.writeFile(
      path.join(agentDir, "webui-panels", "todo-web", "app.js"),
      "export const ok = true;\n",
      "utf8",
    );
    await fs.symlink(
      path.join(outsideDir, "secret.txt"),
      path.join(agentDir, "webui-panels", "todo-web", "escape.txt"),
    ).catch(() => undefined);

    // 2. Installed git package (pi-gemini-purge style) via pi-webui.json
    const purgeRepo = "github.com/Katercong/pi-gemini-purge";
    const purgeSha = "78258d7da18918e9f636a3ab988456db2b58cfe2";
    const purgeSrc = `git:${purgeRepo}@${purgeSha}`;
    const purgeDir = path.join(agentDir, "git", "github.com", "Katercong", "pi-gemini-purge");
    await fs.mkdir(path.join(purgeDir, "web"), { recursive: true });
    await fs.writeFile(path.join(purgeDir, "web", "index.html"), "<!doctype html><html><body>Purge</body></html>");
    await fs.writeFile(
      path.join(purgeDir, "pi-webui.json"),
      JSON.stringify({
        schemaVersion: 1,
        panels: [
          {
            id: "purge-panel",
            title: "Purge 控制台",
            icon: "shield",
            location: "sidebar",
            entry: { kind: "static", dir: "./web", html: "index.html" },
            capabilities: ["readContext", "notify"],
          },
        ],
      }),
    );

    // 3. Disabled npm package should NOT appear
    const disabledSrc = "npm:disabled-pkg@1.0.0";
    const disabledDir = path.join(agentDir, "npm", "node_modules", "disabled-pkg");
    await fs.mkdir(path.join(disabledDir, "web"), { recursive: true });
    await fs.writeFile(path.join(disabledDir, "web", "index.html"), "<!doctype html><html><body>No</body></html>");
    await fs.writeFile(
      path.join(disabledDir, "package.json"),
      JSON.stringify({
        name: "disabled-pkg",
        piWebui: {
          panels: [{ id: "no", title: "停用面板", entry: { kind: "static", dir: "./web" } }],
        },
      }),
    );

    await fs.writeFile(
      path.join(agentDir, "settings.json"),
      JSON.stringify({
        packages: [purgeSrc, { source: disabledSrc, webuiDisabled: disabledSrc }],
      }),
    );

    // 4. Project standalone static panel (untrusted initially)
    await fs.writeFile(
      path.join(workspaceDir, ".pi", "webui-panels", "proj.json"),
      JSON.stringify({
        panels: [
          {
            id: "proj-panel",
            title: "项目面板",
            icon: "sparkles",
            entry: { kind: "static", dir: "./proj-web" },
          },
        ],
      }),
    );
    await fs.writeFile(
      path.join(workspaceDir, ".pi", "webui-panels", "proj-web", "index.html"),
      "<!doctype html><html><body>Project</body></html>",
    );

    const server = await createWebUiServer({
      host: "127.0.0.1",
      port: 0,
      agentDir,
      token: "secret-admin-token",
    });

    try {
      const authHeaders = { Authorization: "Bearer secret-admin-token" };
      const wsRes = await fetch(`${server.url}/api/workspaces`, {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json" },
        body: JSON.stringify({ path: workspaceDir }),
      });
      assert.equal(wsRes.status, 201);
      const realWs = (await wsRes.json()).path as string;

      const listRes = await fetch(`${server.url}/api/panels?cwd=${encodeURIComponent(realWs)}`, {
        headers: authHeaders,
      });
      assert.equal(listRes.status, 200);
      const panels = (await listRes.json()) as PanelDescriptor[];

      const todo = panels.find((p) => p.id === "global:todo");
      assert.ok(todo);
      assert.equal(todo.trusted, true);
      assert.ok(todo.assetUrl?.includes("/api/panels/global%3Atodo/assets/"));

      const purgeHash = createHash("sha256").update(`global:${purgeSrc}`).digest("hex").slice(0, 12);
      const purge = panels.find((p) => p.id === `pkg:${purgeHash}:purge-panel`);
      assert.ok(purge);
      assert.equal(purge.title, "Purge 控制台");
      assert.equal(purge.trusted, true);

      assert.equal(panels.some((p) => p.title === "停用面板"), false);

      const proj = panels.find((p) => p.id === "project:proj-panel");
      assert.ok(proj);
      assert.equal(proj.trusted, false);
      assert.equal(proj.assetUrl, null);

      // Load static panel HTML WITHOUT admin token (uses capability assetToken only)
      const htmlRes = await fetch(`${server.url}${todo.assetUrl}`);
      assert.equal(htmlRes.status, 200);
      assert.equal(htmlRes.headers.get("access-control-allow-origin"), "*");
      assert.equal(htmlRes.headers.get("x-content-type-options"), "nosniff");
      const csp = htmlRes.headers.get("content-security-policy") ?? "";
      assert.ok(csp.includes("connect-src https://ok.example.com"), csp);
      assert.ok(!csp.includes("evil://"), csp);
      assert.ok(csp.includes("script-src http://127.0.0.1:"), csp);

      // Asset token works for sibling JS module
      const jsUrl = todo.assetUrl!.replace(/index\.html$/, "app.js");
      const jsRes = await fetch(`${server.url}${jsUrl}`);
      assert.equal(jsRes.status, 200);

      // Wrong assetToken rejected
      const badTokenUrl = todo.assetUrl!.replace(/\/assets\/[^/]+\//, "/assets/0000deadbeef/");
      assert.equal((await fetch(`${server.url}${badTokenUrl}`)).status, 403);

      // Traversal & symlink escape blocked
      const travUrl = todo.assetUrl!.replace(/index\.html$/, "..%2Ftodo.json");
      assert.equal((await fetch(`${server.url}${travUrl}`)).status, 403);
      const symUrl = todo.assetUrl!.replace(/index\.html$/, "escape.txt");
      assert.equal((await fetch(`${server.url}${symUrl}`)).status, 403);

      // assetToken CANNOT authenticate admin API
      const tokenPart = /\/assets\/([^/]+)\//.exec(todo.assetUrl!)?.[1] ?? "";
      const adminTry = await fetch(`${server.url}/api/models/providers`, {
        headers: { Authorization: `Bearer ${tokenPart}` },
      });
      assert.equal(adminTry.status, 401);

      // Trust project and confirm project panel gets assetUrl
      const trustRes = await fetch(`${server.url}/api/trust`, {
        method: "POST",
        headers: { ...authHeaders, "Content-Type": "application/json", "X-Webui-Action": "confirm" },
        body: JSON.stringify({ cwd: realWs, trusted: true }),
      });
      assert.equal(trustRes.status, 200);

      const listAfter = (await (
        await fetch(`${server.url}/api/panels?cwd=${encodeURIComponent(realWs)}`, { headers: authHeaders })
      ).json()) as PanelDescriptor[];
      const projAfter = listAfter.find((p) => p.id === "project:proj-panel");
      assert.ok(projAfter);
      assert.equal(projAfter.trusted, true);
      assert.ok(projAfter.assetUrl);
      assert.equal((await fetch(`${server.url}${projAfter.assetUrl}`)).status, 200);
    } finally {
      await server.close();
    }
  });

  it("supports stdio and Streamable HTTP MCP App resources and tool calls with strict URI and capability checks", async () => {
    const root = await makeTempDir("pi-webui-mcp-");
    const agentDir = path.join(root, "agent");
    await fs.mkdir(path.join(agentDir, "webui-panels"), { recursive: true });
    const mockScript = path.join(root, "mock-mcp.mjs");
    await writeMockStdioMcpServer(mockScript);

    // Local Streamable HTTP mock MCP server
    const httpServer = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const msg = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (msg.method === "initialize") {
        res.setHeader("Content-Type", "application/json");
        res.setHeader("Mcp-Session-Id", "sess-123");
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "http-mcp", version: "1.0" } },
          }),
        );
        return;
      }
      if (msg.method === "resources/read") {
        res.setHeader("Content-Type", "text/event-stream");
        res.write(
          `data: ${JSON.stringify({
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              contents: [{ uri: msg.params.uri, mimeType: "text/html;profile=mcp-app", text: "<div>HTTP App</div>" }],
            },
          })}\n\n`,
        );
        res.end();
        return;
      }
      res.setHeader("Content-Type", "application/json");
      res.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: msg.id,
          result: { content: [{ type: "text", text: "http-ok" }] },
        }),
      );
    });
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const httpAddr = httpServer.address() as { port: number };
    const httpUrl = `http://127.0.0.1:${httpAddr.port}/mcp`;

    await fs.writeFile(
      path.join(agentDir, "mcp.json"),
      JSON.stringify({
        mcpServers: {
          "mock-stdio": { command: process.execPath, args: [mockScript] },
          "mock-http": { url: httpUrl },
        },
      }),
    );

    await fs.writeFile(
      path.join(agentDir, "webui-panels", "mcp.json"),
      JSON.stringify({
        panels: [
          {
            id: "stdio-app",
            title: "Stdio App",
            entry: { kind: "mcpApp", mcpServer: "mock-stdio", resourceUri: "ui://mock/app.html" },
            capabilities: ["readContext", "callMcpTool"],
          },
          {
            id: "http-app-ro",
            title: "HTTP App RO",
            entry: { kind: "mcpApp", mcpServer: "mock-http", resourceUri: "ui://http/view.html" },
            capabilities: ["readContext"],
          },
        ],
      }),
    );

    const server = await createWebUiServer({ host: "127.0.0.1", port: 0, agentDir });
    try {
      const resRes = await fetch(`${server.url}/api/panels/${encodeURIComponent("global:stdio-app")}/mcp-resource`);
      assert.equal(resRes.status, 200);
      const resource = (await resRes.json()) as PanelMcpResourceResponse;
      assert.equal(resource.uri, "ui://mock/app.html");
      assert.ok(resource.html.includes("Mock MCP App"));
      assert.deepEqual(resource.csp?.connectDomains, ["https://api.example.com"]);
      assert.equal(resource.prefersBorder, true);

      const callRes = await fetch(`${server.url}/api/panels/${encodeURIComponent("global:stdio-app")}/mcp-call`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "ping", arguments: { x: 42 } }),
      });
      assert.equal(callRes.status, 200);
      const callBody = (await callRes.json()) as PanelMcpToolCallResponse;
      assert.equal((callBody.content[0] as { text: string }).text, 'echo:{"x":42}');

      // HTTP SSE MCP App resource works
      const httpAppRes = await fetch(`${server.url}/api/panels/${encodeURIComponent("global:http-app-ro")}/mcp-resource`);
      assert.equal(httpAppRes.status, 200);
      assert.ok(((await httpAppRes.json()) as PanelMcpResourceResponse).html.includes("HTTP App"));

      // Panel without callMcpTool capability cannot call tools
      const deniedRes = await fetch(`${server.url}/api/panels/${encodeURIComponent("global:http-app-ro")}/mcp-call`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: "ping" }),
      });
      assert.equal(deniedRes.status, 403);

      // Non ui:// URI rejected
      const badUri = await fetch(
        `${server.url}/api/panels/mcp/resource?server=mock-stdio&uri=${encodeURIComponent("file:///etc/passwd")}`,
      );
      assert.equal(badUri.status, 400);

      // Direct McpClientPool rejects non-trusted project scope
      const pool = new McpClientPool({ agentDir });
      await assert.rejects(
        () => pool.readUiResource({ cwd: root, serverName: "mock-stdio", trusted: false }, "ui://mock/a.html"),
        /trust|信任/i,
      );
      await pool.disposeAll();
    } finally {
      await server.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    }
  });

  it("extracts _meta.ui.resourceUri from toolResult entries in session history", async () => {
    const root = await makeTempDir("pi-webui-reader-ui-");
    const filePath = path.join(root, "session.jsonl");
    const lines = [
      JSON.stringify({ type: "session", version: 3, id: "s1", timestamp: "2026-01-01T00:00:00.000Z", cwd: root }),
      JSON.stringify({
        type: "message",
        id: "m1",
        timestamp: "2026-01-01T00:00:01.000Z",
        message: {
          role: "assistant",
          content: [{ type: "toolCall", id: "tc1", name: "mcp__sqlite-mcp__query", arguments: { sql: "SELECT 1" } }],
        },
      }),
      JSON.stringify({
        type: "message",
        id: "m2",
        parentId: "m1",
        timestamp: "2026-01-01T00:00:02.000Z",
        message: {
          role: "toolResult",
          toolCallId: "tc1",
          content: [{ type: "text", text: "1 row" }],
          _meta: { ui: { resourceUri: "ui://sqlite-mcp/table.html", title: "查询结果" } },
        },
      }),
    ];
    await fs.writeFile(filePath, lines.join("\n") + "\n", "utf8");
    const history = await readSessionHistory(filePath, "s1");
    const assistant = history.messages.find((m) => m.role === "assistant");
    assert.ok(assistant && assistant.role === "assistant");
    assert.deepEqual(assistant.tools[0]?.uiResource, {
      uri: "ui://sqlite-mcp/table.html",
      serverName: "sqlite-mcp",
      title: "查询结果",
    });
  });
});
