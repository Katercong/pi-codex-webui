import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, it } from "node:test";
import {
  decodeAskQuestionEnvelope,
  encodeAskQuestionEnvelope,
  formatAskQuestionSummary,
  normalizeAskQuestionInput,
  parseAskQuestionResponse,
} from "../src/server/ask-question-core.js";
import { PiRpcClient, type RpcResponse } from "../src/server/rpc-client.js";
import { readSessionHistory, readSessionIndexEntry } from "../src/server/session-reader.js";
import registerWebUiTools, { expandGrillMeUserMessages } from "../src/server/webui-tools-extension.js";
import { createWebUiServer } from "../src/server/server.js";
import {
  clearWebSearchConfigCache,
  getWebSearchConfigPath,
  maskWebSearchConfig,
  readWebSearchConfig,
  readWebSearchConfigCached,
  writeWebSearchConfig,
} from "../src/server/web-search-config.js";
import {
  assertSafePublicUrl,
  htmlToMarkdown,
  isRestrictedIp,
  parseDuckDuckGoHtml,
  webFetch,
  webSearch,
} from "../src/server/web-tools-core.js";
import { WorkerPool, type PiRpcClientLike } from "../src/server/worker-pool.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

class FakeRpcClient extends EventEmitter implements PiRpcClientLike {
  readonly rawRecords: Array<Record<string, unknown>> = [];
  alive = false;
  start(): void {
    this.alive = true;
  }
  async sendCommand(command: string): Promise<RpcResponse> {
    return { type: "response", command, success: true, data: {} };
  }
  async sendRaw(obj: Record<string, unknown>): Promise<void> {
    this.rawRecords.push(obj);
  }
  getStderrTail(): string {
    return "";
  }
  getPid(): number | null {
    return null;
  }
  isAlive(): boolean {
    return this.alive;
  }
  async gracefulClose(): Promise<void> {
    this.alive = false;
  }
}

describe("/grill-me", () => {
  for (const idle of [true, false]) {
    it(`sends only one compact user message when idle=${idle}`, async () => {
      type Api = Parameters<typeof registerWebUiTools>[0];
      const commands = new Map<string, Parameters<Api["registerCommand"]>[1]>();
      const calls: unknown[] = [];
      let context: Parameters<Api["on"]>[1] | undefined;
      registerWebUiTools({
        registerTool() {},
        registerCommand(name, command) {
          commands.set(name, command);
        },
        on(name, handler) {
          assert.ok(name === "context" || name === "tool_call" || name === "session_shutdown");
          if (name === "context") context = handler;
        },
        sendUserMessage(content, options) {
          calls.push(["user", content, options]);
        },
      });
      const command = commands.get("grill-me");
      assert.ok(command);
      const topic = idle ? "权限设计" : "";
      await command.handler(`  ${topic}  `, { isIdle: () => idle });
      const displayText = idle ? "/grill-me 权限设计" : "/grill-me";
      assert.deepEqual(calls, [[
        "user",
        displayText,
        idle ? { expandPromptTemplates: false } : { deliverAs: "followUp", expandPromptTemplates: false },
      ]]);
      assert.ok(context);
      assert.equal(context({ messages: [{ role: "user", content: "你好" }] }), undefined);
      const result = context({ messages: [{ role: "user", content: displayText }] });
      assert.match(String(result?.messages[0]?.content), /^请进入 \/grill-me 深度访谈模式/);
    });
  }

  it("expands only the first text block or string without mutating history", () => {
    const image = { type: "image", data: "abc" };
    const tail = { type: "text", text: "补充" };
    const messages = [
      { role: "user", content: "/grill-me 权限设计" },
      { role: "user", content: [image, { type: "text", text: "/grill-me\n权限设计" }, tail] },
    ];
    const original = structuredClone(messages);
    const result = expandGrillMeUserMessages(messages);
    assert.equal(result.changed, true);
    assert.deepEqual(messages, original);
    const prompt = result.messages[0]?.content;
    assert.ok(typeof prompt === "string");
    assert.match(prompt, /^请进入 \/grill-me 深度访谈模式/);
    assert.ok(prompt.includes("本次讨论主题：权限设计"));
    assert.deepEqual(result.messages[1]?.content, [image, { type: "text", text: prompt }, tail]);
    assert.deepEqual(expandGrillMeUserMessages(result.messages), { changed: false, messages: result.messages });
  });

  it("leaves unrelated and already expanded messages alone", () => {
    const messages = [
      { role: "user", content: "你好" },
      { role: "user", content: "/grill-mefoo" },
      { role: "assistant", content: "/grill-me" },
      { role: "user", content: "/grill-me 请进入 /grill-me 深度访谈模式" },
    ];
    assert.deepEqual(expandGrillMeUserMessages(messages), { changed: false, messages });
  });

  it("excludes hidden interview messages from history and search", async (t) => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "grill-me-"));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const file = path.join(dir, "session.jsonl");
    const content = "请进入 /grill-me 深度访谈模式";
    const hidden = { customType: "webui-grill-me", display: false, content };
    const text = "/grill-me 权限设计";
    const entries = [
      { type: "session", id: "session", version: 3, cwd: dir },
      { type: "custom_message", id: "a", parentId: null, ...hidden },
      { type: "message", id: "b", parentId: "a", message: { role: "custom", ...hidden } },
      { type: "message", id: "c", parentId: "b", message: { role: "user", content: text } },
    ];
    await fs.writeFile(file, entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n");
    const history = await readSessionHistory(file);
    assert.deepEqual(history.messages.map(({ role }) => role), ["user"]);
    assert.equal(history.messages[0]?.role === "user" && history.messages[0].text, text);
    assert.ok(!JSON.stringify(history).includes(content));
    assert.equal((await readSessionIndexEntry(file))?.searchText, text);
  });
});

describe("ask-question-core", () => {
  it("normalizes options, strips recommended prefix, and round-trips envelope", () => {
    const payload = normalizeAskQuestionInput({
      title: "确认方案",
      mode: "grill",
      questions: [
        {
          question: "选哪种缓存？",
          options: ["(Recommended) 内存缓存", { label: "磁盘缓存", description: "持久保留" }],
        },
        {
          question: "需要哪些特性？",
          multiSelect: true,
          options: ["（推荐）自动清理", "压缩存储"],
        },
      ],
    });
    assert.equal(payload.version, 1);
    assert.equal(payload.mode, "grill");
    assert.equal(payload.questions[0]?.options[0]?.label, "内存缓存");
    assert.equal(payload.questions[0]?.options[0]?.recommended, true);
    assert.equal(payload.questions[1]?.options[0]?.label, "自动清理");
    assert.equal(payload.questions[1]?.options[0]?.recommended, true);

    const envelope = encodeAskQuestionEnvelope(payload);
    const decoded = decodeAskQuestionEnvelope(envelope);
    assert.deepEqual(decoded, payload);
    assert.equal(decodeAskQuestionEnvelope("普通提示占位符"), null);
    assert.equal(decodeAskQuestionEnvelope("__pi_webui_ask_question_v1__:{bad"), null);
  });

  it("round-trips question IDs inherited from Object.prototype", () => {
    const ids = ["constructor", "toString"];
    const payload = normalizeAskQuestionInput({
      questions: ids.map((id) => ({ id, question: id, options: ["A", "B"] })),
    });
    assert.deepEqual(payload.questions.map((question) => question.id), ids);
    assert.deepEqual(decodeAskQuestionEnvelope(encodeAskQuestionEnvelope(payload)), payload);
  });

  it("parses structured responses and formats readable summary", () => {
    const payload = normalizeAskQuestionInput({
      title: "架构确认",
      questions: [
        {
          id: "arch",
          question: "怎么部署？",
          options: ["内建", "独立包"],
        },
      ],
    });

    const parsed = parseAskQuestionResponse(
      JSON.stringify({ answers: [{ id: "arch", selected: ["内建"], customText: "先走阶段1" }] }),
      payload,
    );
    assert.equal(parsed.cancelled, false);
    assert.equal(parsed.answers[0]?.selected[0], "内建");
    assert.equal(parsed.answers[0]?.customText, "先走阶段1");

    const summary = formatAskQuestionSummary(payload, parsed.answers, parsed.cancelled);
    assert.match(summary, /怎么部署？/);
    assert.match(summary, /内建/);
    assert.match(summary, /先走阶段1/);

    const cancelled = parseAskQuestionResponse(undefined, payload);
    assert.equal(cancelled.cancelled, true);
    assert.match(formatAskQuestionSummary(payload, [], true), /取消/);
  });
});

describe("worker-pool ask_question decoding", () => {
  it("decodes ask_question input envelopes, strips raw placeholder, and clears on response", async () => {
    const client = new FakeRpcClient();
    const pool = new WorkerPool({
      reaperIntervalMs: 0,
      clientFactory: () => client,
    });
    const events: Array<Record<string, unknown>> = [];
    pool.on("rpcEvent", (ev: { event: Record<string, unknown> }) => events.push(ev.event));

    await pool.ensureWorker("s1", "/tmp", "/tmp/s1.jsonl", "Test");
    const payload = normalizeAskQuestionInput({
      title: "选型",
      mode: "grill",
      questions: [{ question: "A 还是 B？", options: ["(Recommended) A", "B"] }],
    });
    const envelope = encodeAskQuestionEnvelope(payload);

    const lastSeq = pool.getSnapshot("s1")!.seq;
    client.emit("event", {
      type: "extension_ui_request",
      id: "ui-1",
      method: "input",
      title: "选型",
      placeholder: envelope,
    });

    assert.equal(pool.getWorkerStatus("s1"), "waitingUi");
    const snap = pool.getSnapshot("s1");
    assert.ok(snap);
    assert.equal(snap.pendingUiRequests.length, 1);
    const req = snap.pendingUiRequests[0] as Record<string, unknown>;
    assert.equal(req.kind, "askQuestion");
    assert.equal(req.placeholder, null);
    assert.deepEqual(req.askQuestion, payload);
    assert.equal(events[0]?.kind, "askQuestion");
    assert.equal(events[0]?.placeholder, null);

    const response = {
      id: "ui-1",
      value: JSON.stringify({ answers: [{ id: "q1", selected: ["A"] }] }),
    };
    const sendRaw = client.sendRaw;
    client.sendRaw = async () => { throw new Error("write failed"); };
    await assert.rejects(pool.sendExtensionUiResponse("s1", response), /write failed/);
    assert.equal(pool.getWorkerStatus("s1"), "waitingUi");
    assert.deepEqual(pool.getSnapshot("s1")?.pendingUiRequests, [req]);
    assert.equal(pool.getSnapshot("s1")?.seq, snap.seq);
    assert.equal(events.length, 1);

    client.sendRaw = sendRaw;
    await pool.sendExtensionUiResponse("s1", response);
    const resolved = { type: "extension_ui_resolved", id: response.id };
    assert.deepEqual(events[1], resolved);
    const replay = pool.subscribe("s1", lastSeq);
    assert.ok(replay?.mode === "replay" && replay.events);
    assert.deepEqual(replay.events.map(({ event }) => event.type), ["extension_ui_request", "extension_ui_resolved"]);
    assert.deepEqual(replay.events.map(({ seq }) => seq), [lastSeq + 1, lastSeq + 2]);
    assert.deepEqual(replay.events[1]?.event, resolved);
    assert.deepEqual(pool.getSnapshot("s1")?.pendingUiRequests, []);

    await pool.sendExtensionUiResponse("s1", response);
    assert.deepEqual(pool.subscribe("s1", lastSeq), replay);
    assert.equal(events.length, 2);
    assert.equal(pool.getWorkerStatus("s1"), "idle");
    assert.equal(client.rawRecords[0]?.type, "extension_ui_response");
    await pool.disposeAll();
  });
});

describe("web-tools-core SSRF and fetch", () => {
  it("blocks private, loopback, link-local, metadata, and IPv4-mapped IPv6 addresses", async () => {
    for (const ip of [
      "127.0.0.1",
      "10.0.0.1",
      "172.16.0.5",
      "192.168.1.10",
      "169.254.169.254",
      "100.64.0.1",
      "0.0.0.0",
      "::1",
      "::",
      "fc00::1",
      "fe80::1",
      "::ffff:127.0.0.1",
      "::ffff:7f00:1",
    ]) {
      assert.equal(isRestrictedIp(ip), true, `expected ${ip} to be restricted`);
    }
    assert.equal(isRestrictedIp("93.184.216.34"), false);
    assert.equal(isRestrictedIp("2606:2800:220:1:248:1893:25c8:1946"), false);

    await assert.rejects(() => assertSafePublicUrl("file:///etc/passwd"));
    await assert.rejects(() => assertSafePublicUrl("http://localhost:5174/api/health"));
    await assert.rejects(() => assertSafePublicUrl("http://127.0.0.1/secret"));
    await assert.rejects(() => assertSafePublicUrl("http://169.254.169.254/latest/meta-data"));
    await assert.rejects(() => assertSafePublicUrl("http://[::1]/"));
    await assert.rejects(() =>
      assertSafePublicUrl("https://evil.example/", async () => [{ address: "127.0.0.1", family: 4 }]),
    );
  });

  it("pins literal IPs and rejects empty or loopback DNS results before connecting", async () => {
    const literal = await assertSafePublicUrl("https://8.8.8.8/");
    assert.deepEqual(literal.resolvedAddresses, [{ address: "8.8.8.8", family: 4 }]);
    const target = { url: "http://test.invalid/" };
    await assert.rejects(webFetch(target, { lookupImpl: async () => [] }), /未解析出有效地址/);
    await assert.rejects(webFetch(target, {
      lookupImpl: async () => [{ address: "127.0.0.1", family: 4 }],
    }), /受限或内网/);
  });

  it("uses the validated lookup and original Host, then rechecks redirects", async (t) => {
    const hosts: string[] = [];
    const server = http.createServer((req, res) => {
      hosts.push(req.headers.host ?? "");
      res.writeHead(302, { Location: "http://private.invalid/" }).end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => server.close());
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const get = http.get;
    // 检查原始 lookup 后仅将测试连接转到回环服务。
    t.mock.method(http, "get", (url: URL, options: http.RequestOptions, callback: (res: http.IncomingMessage) => void) => {
      assert.ok(options.lookup);
      options.lookup(url.hostname, { all: true }, (err, addresses) => {
        assert.ifError(err);
        assert.deepEqual(addresses, [{ address: "8.8.8.8", family: 4 }]);
      });
      return get(url, {
        ...options,
        lookup: (_, opts, done) => {
          if (opts.all) done(null, [{ address: "127.0.0.1", family: 4 }]);
          else done(null, "127.0.0.1", 4);
        },
      }, callback);
    });
    const host = `public.invalid:${address.port}`;
    await assert.rejects(webFetch({ url: `http://${host}/` }, {
      lookupImpl: async (name) => [{ address: name === "public.invalid" ? "8.8.8.8" : "127.0.0.1", family: 4 }],
    }), /受限或内网/);
    assert.deepEqual(hosts, [host]);
  });

  it("blocks redirect to private address", async () => {
    const mockFetch: typeof fetch = async () =>
      new Response(null, {
        status: 302,
        headers: { Location: "http://127.0.0.1:8080/admin" },
      });
    await assert.rejects(
      () =>
        webFetch(
          { url: "https://example.com/start" },
          {
            fetchImpl: mockFetch,
            lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
          },
        ),
      /受限|内网|本机/,
    );
  });

  it("converts HTML to clean Markdown, truncates, rejects >2MB, and summarizes binary", async () => {
    const html = `<!doctype html><html><head><title>Hello &amp; World</title><script>alert(1)</script><style>body{}</style></head><body><h1>Title</h1><p>Read <a href="/docs">Docs</a> and <code>npm test</code>.</p><ul><li>One</li><li>Two</li></ul><pre>const x = 1 &lt; 2;</pre></body></html>`;
    const converted = htmlToMarkdown(html, "https://example.com/home");
    assert.equal(converted.title, "Hello & World");
    assert.match(converted.markdown, /# Title/);
    assert.match(converted.markdown, /\[Docs\]\(https:\/\/example\.com\/docs\)/);
    assert.match(converted.markdown, /`npm test`/);
    assert.match(converted.markdown, /const x = 1 < 2;/);
    assert.doesNotMatch(converted.markdown, /alert\(1\)/);

    const longBody = `<html><body><p>${"A".repeat(2500)}</p></body></html>`;
    const fetched = await webFetch(
      { url: "https://example.com/long", maxChars: 1000 },
      {
        lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
        fetchImpl: async () =>
          new Response(longBody, { status: 200, headers: { "content-type": "text/html; charset=utf-8" } }),
      },
    );
    assert.equal(fetched.truncated, true);
    assert.match(fetched.text, /内容已截断/);

    await assert.rejects(
      () =>
        webFetch(
          { url: "https://example.com/huge" },
          {
            lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
            fetchImpl: async () =>
              new Response("x".repeat(2 * 1024 * 1024 + 32), {
                status: 200,
                headers: { "content-type": "text/plain" },
              }),
          },
        ),
      /响应体积过大/,
    );

    const bin = await webFetch(
      { url: "https://example.com/file.png" },
      {
        lookupImpl: async () => [{ address: "93.184.216.34", family: 4 }],
        fetchImpl: async () =>
          new Response(new Uint8Array([1, 2, 3]), {
            status: 200,
            headers: { "content-type": "image/png", "content-length": "3" },
          }),
      },
    );
    assert.match(bin.text, /二进制内容/);
  });

  it("parses DuckDuckGo uddg links and searches Tavily / Brave / SearXNG", async () => {
    const ddgHtml = `
      <div class="result">
        <a class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.com%2Fa">Example A</a>
        <a class="result__snippet">Snippet &amp; details</a>
      </div>
    `;
    const ddg = parseDuckDuckGoHtml(ddgHtml, 5);
    assert.equal(ddg.length, 1);
    assert.equal(ddg[0]?.url, "https://example.com/a");
    assert.equal(ddg[0]?.snippet, "Snippet & details");

    const tavily = await webSearch(
      { query: "pi agent", limit: 3 },
      { provider: "auto", tavilyApiKey: "tvly-123456" },
      {
        fetchImpl: async (url) => {
          assert.equal(String(url), "https://api.tavily.com/search");
          return new Response(
            JSON.stringify({ results: [{ title: "Pi", url: "https://pi.example", content: "Fast agent" }] }),
            { status: 200 },
          );
        },
      },
    );
    assert.equal(tavily.provider, "tavily");
    assert.equal(tavily.results[0]?.title, "Pi");

    const brave = await webSearch(
      { query: "brave test", limit: 2 },
      { provider: "brave", braveApiKey: "BSA-abcdef" },
      {
        fetchImpl: async (url, init) => {
          assert.match(String(url), /api\.search\.brave\.com/);
          assert.equal((init?.headers as Record<string, string>)["X-Subscription-Token"], "BSA-abcdef");
          return new Response(
            JSON.stringify({ web: { results: [{ title: "Brave Hit", url: "https://brave.example", description: "<b>desc</b>" }] } }),
            { status: 200 },
          );
        },
      },
    );
    assert.equal(brave.provider, "brave");
    assert.equal(brave.results[0]?.snippet, "desc");

    const mockSearx = http.createServer((req, res) => {
      assert.match(req.url ?? "", /\/search\?q=hello&format=json/);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ results: [{ title: "SX", url: "https://sx.example", content: "Local hit" }] }));
    });
    await new Promise<void>((resolve) => mockSearx.listen(0, "127.0.0.1", resolve));
    const addr = mockSearx.address() as { port: number };
    try {
      const sx = await webSearch(
        { query: "hello", limit: 3 },
        { provider: "searxng", searxngUrl: `http://127.0.0.1:${addr.port}` },
      );
      assert.equal(sx.provider, "searxng");
      assert.equal(sx.results[0]?.url, "https://sx.example");
    } finally {
      await new Promise<void>((resolve) => mockSearx.close(() => resolve()));
    }
  });
});

describe("web-search-config and HTTP routes", () => {
  it("writes atomically with 0600, masks keys, preserves on blank, clears explicitly, and rejects corrupt file", async () => {
    clearWebSearchConfigCache();
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-ws-cfg-"));
    try {
      const saved = await writeWebSearchConfig(dir, {
        provider: "tavily",
        tavilyApiKey: "tvly-secret-9876",
        searxngUrl: "https://search.example.com/",
      });
      assert.equal(saved.provider, "tavily");
      assert.equal(saved.hasTavilyKey, true);
      assert.ok(saved.maskedTavilyKey && !saved.maskedTavilyKey.includes("secret"));
      assert.equal(saved.searxngUrl, "https://search.example.com");

      const stat = await fs.stat(getWebSearchConfigPath(dir));
      assert.equal(stat.mode & 0o777, 0o600);
      assert.equal(readWebSearchConfigCached(dir).tavilyApiKey, "tvly-secret-9876");

      // Blank key preserves existing value
      const kept = await writeWebSearchConfig(dir, { provider: "auto", tavilyApiKey: "" });
      assert.equal(kept.hasTavilyKey, true);
      assert.equal((await readWebSearchConfig(dir)).tavilyApiKey, "tvly-secret-9876");

      // Explicit clear removes key
      const cleared = await writeWebSearchConfig(dir, { clearTavilyKey: true });
      assert.equal(cleared.hasTavilyKey, false);
      assert.equal(maskWebSearchConfig(await readWebSearchConfig(dir)).maskedTavilyKey, null);

      await assert.rejects(() => writeWebSearchConfig(dir, { tavilyApiKey: "API_KEY=bad" }));
      await assert.rejects(() => writeWebSearchConfig(dir, { searxngUrl: "ftp://example.com" }));

      // Corrupt JSON refuses overwrite
      await fs.writeFile(getWebSearchConfigPath(dir), "{broken", "utf8");
      await assert.rejects(() => writeWebSearchConfig(dir, { provider: "duckduckgo" }), /损坏/);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });

  it("exposes GET/POST /api/system/web-search without leaking plaintext keys", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-ws-http-"));
    const agentDir = path.join(dir, "agent");
    await fs.mkdir(agentDir, { recursive: true });
    const server = await createWebUiServer({ host: "127.0.0.1", port: 0, agentDir });
    try {
      const initial = await (await fetch(`${server.url}/api/system/web-search`)).json();
      assert.equal(initial.provider, "auto");
      assert.equal(initial.hasTavilyKey, false);

      const postRes = await fetch(`${server.url}/api/system/web-search`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ provider: "tavily", tavilyApiKey: "tvly-very-secret-4321" }),
      });
      assert.equal(postRes.status, 200);
      const raw = await postRes.text();
      assert.ok(!raw.includes("very-secret"));
      const parsed = JSON.parse(raw);
      assert.equal(parsed.hasTavilyKey, true);
      assert.match(parsed.maskedTavilyKey, /\*\*\*\*4321/);
    } finally {
      await server.close();
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe("real pi --mode rpc webui-tools-extension smoke", () => {
  it("loads webui-tools-extension.js cleanly and exposes /grill-me command", async () => {
    const extPath = path.join(repoRoot, "dist/src/server/webui-tools-extension.js");
    try {
      await fs.access(extPath);
    } catch {
      return;
    }

    const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "pi-ext-smoke-"));
    const agentDir = path.join(tempRoot, "agent");
    const cwd = path.join(tempRoot, "workspace");
    await fs.mkdir(agentDir, { recursive: true });
    await fs.mkdir(cwd, { recursive: true });

    const client = new PiRpcClient({
      cwd,
      sessionFile: path.join(tempRoot, "session.jsonl"),
      extraArgs: ["--tools", "+grep,+find,+ls", "-e", extPath],
      extraEnv: {
        PI_CODING_AGENT_DIR: agentDir,
        PI_WEBUI_AGENT_DIR: agentDir,
        PI_WEBUI_SESSION_ID: "smoke-session",
      },
    });
    try {
      client.start();
      const res = await client.sendCommand("get_commands", undefined, 10_000);
      assert.equal(res.success, true, `stderr: ${client.getStderrTail()}`);
      const commands = ((res.data as { commands?: Array<{ name: string }> })?.commands ?? []).map((c) => c.name);
      assert.ok(commands.includes("grill-me"), `expected grill-me in ${JSON.stringify(commands)}; stderr: ${client.getStderrTail()}`);
    } finally {
      await client.gracefulClose();
      await fs.rm(tempRoot, { recursive: true, force: true });
    }
  });
});
