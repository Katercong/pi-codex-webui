import { resolvePresetMemoryTier } from "./memory-policy-config.js";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import type { MemoryTier, PanelCspPolicy, PanelMcpToolCallResponse, PanelMcpResourceResponse } from "../shared/index.js";
import { ServerApiError } from "./path-guard.js";
import { LfJsonlDecoder } from "./rpc-client.js";

type Scope = { cwd?: string; serverName: string; trusted: boolean };
type Config = { command?: string; args?: string[]; env?: Record<string,string>; url?: string; headers?: Record<string,string> };
type Result = Record<string, unknown>;
const mime = "text/html;profile=mcp-app";
const version = "2025-06-18";
const failure = () => new ServerApiError("INTERNAL_ERROR", "MCP 请求失败", 502);
const bad = () => new ServerApiError("BAD_REQUEST", "MCP 配置或参数无效", 400);
const object = (v: unknown): v is Result => !!v && typeof v === "object" && !Array.isArray(v);

export function sanitizePanelCsp(value: unknown): PanelCspPolicy | undefined {
  if (!object(value)) return;
  const policy: PanelCspPolicy = {};
  for (const key of ["connectDomains", "resourceDomains"] as const) {
    const list = value[key];
    if (!Array.isArray(list)) continue;
    policy[key] = list.filter(item => {
      if (typeof item !== "string" || !/^https?:\/\/(?:[a-z0-9.-]+|\[[a-f0-9:]+\])(?::\d{1,5})?$/i.test(item)) return false;
      try {
        const url = new URL(item);
        if (!url.hostname.startsWith("[") && item.split("/")[2].split(":")[0].split(".").some(
          (part: string) => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(part)
        )) return false;
        return url.protocol === "https:" || /^http:\/\/(?:localhost|127\.0\.0\.1)(?::\d+)?$/i.test(item);
      } catch { return false; }
    });
  }
  return policy;
}

function expand(input: Config["env"]) {
  return Object.fromEntries(Object.entries(input ?? {}).map(([key, value]) => {
    if (typeof value !== "string") throw bad();
    return [key, value.replace(/\$\{([A-Za-z_][A-Za-z_0-9]*)\}/g, (_, name) => process.env[name] ?? "")];
  }));
}

function result(message: unknown, id: number): Result | undefined {
  if (!object(message) || message.id !== id || message.jsonrpc !== "2.0") return;
  if (message.error || !object(message.result)) throw failure();
  return message.result;
}

async function readEvents(response: Response, id: number): Promise<Result> {
  const reader = response.body?.pipeThrough(new TextDecoderStream()).getReader();
  if (!reader) throw failure();
  let tail = "";
  let data: string[] = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      const lines = (tail + (value ?? "")).split(/\r?\n/);
      if (done) lines.push("");
      else tail = lines.pop()!;
      for (const line of lines) {
        if (line.startsWith("data:")) data.push(line.slice(5).trimStart());
        if (line || !data.length) continue;
        const payload = data.join("\n");
        data = [];
        let message: unknown;
        try { message = JSON.parse(payload); } catch { continue; }
        const match = result(message, id);
        if (match) return match;
      }
      if (done) throw failure();
    }
  } finally { void reader.cancel().catch(() => {}); }
}

class Client {
  busy = 0;
  idle?: NodeJS.Timeout;
  private child?: ChildProcessWithoutNullStreams;
  private session?: string;
  private sequence = 0;
  private initialized?: Promise<void>;
  private controller = new AbortController();
  private pending = new Map<number, { resolve: (value: Result) => void; reject: (err: Error) => void }>();

  constructor(readonly cwd: string | undefined, readonly config: Config, private remove: () => void) {}

  close = () => {
    if (this.controller.signal.aborted) return;
    this.remove();
    clearTimeout(this.idle);
    this.controller.abort();
    this.child?.kill("SIGKILL");
    for (const waiter of this.pending.values()) waiter.reject(failure());
    this.pending.clear();
  };

  private start() {
    const decoder = new LfJsonlDecoder();
    const child = spawn(this.config.command!, this.config.args ?? [], {
      cwd: this.cwd, env: { ...process.env, ...expand(this.config.env) }, stdio: ["pipe", "pipe", "pipe"],
    });
    this.child = child;
    child.stderr.resume();
    for (const stream of [child, child.stdin, child.stdout, child.stderr]) stream.on("error", this.close);
    child.once("exit", this.close);
    child.stdout.on("data", (chunk: Buffer) => {
      for (const line of decoder.push(chunk)) {
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        const waiter = this.pending.get(message?.id);
        if (!waiter) continue;
        try {
          const match = result(message, message.id);
          if (!match) continue;
          waiter.resolve(match);
        } catch { waiter.reject(failure()); }
        this.pending.delete(message.id);
      }
    });
    return child;
  }

  private async send(method: string, params: Result, notify = false): Promise<Result> {
    if (this.controller.signal.aborted) throw failure();
    const id = ++this.sequence;
    const body = JSON.stringify({ jsonrpc: "2.0", id: notify ? undefined : id, method, params });
    if (!this.config.url) {
      const child = this.child ?? this.start();
      return new Promise<Result>((resolve, reject) => {
        if (!notify) this.pending.set(id, { resolve, reject });
        child.stdin.write(body + "\n", err => {
          if (err) { this.close(); reject(failure()); }
          else if (notify) resolve({});
        });
      });
    }
    const headers = new Headers(expand(this.config.headers));
    headers.set("Content-Type", "application/json");
    headers.set("Accept", "application/json, text/event-stream");
    headers.set("MCP-Protocol-Version", version);
    if (this.session) headers.set("Mcp-Session-Id", this.session);
    const response = await fetch(this.config.url, {
      method: "POST", headers, body, redirect: "error", signal: this.controller.signal,
    });
    if (!response.ok) throw failure();
    this.session = response.headers.get("Mcp-Session-Id") ?? this.session;
    if (notify) { await response.body?.cancel(); return {}; }
    if (response.headers.get("content-type")?.toLowerCase().startsWith("text/event-stream")) return readEvents(response, id);
    const match = result(await response.json(), id);
    if (!match) throw failure();
    return match;
  }

  async request(method: string, params: Result) {
    const timer = setTimeout(this.close, 30_000);
    try {
      this.initialized ??= this.send("initialize", {
        protocolVersion: version, clientInfo: { name: "pi-codex-webui", version: "1.0.0" },
        capabilities: { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: [mime] } } },
      }).then(async () => { await this.send("notifications/initialized", {}, true); });
      await this.initialized;
      return await this.send(method, params);
    } catch (err) {
      this.close();
      throw err instanceof ServerApiError ? err : failure();
    } finally { clearTimeout(timer); }
  }
}

export class McpClientPool {
  private clients = new Map<string, Client>();
  constructor(private options: { agentDir: string; getMemoryTier?: () => MemoryTier }) {}

  private async config(scope: Scope): Promise<Config | undefined> {
    if (scope.cwd !== undefined && scope.trusted !== true)
      throw new ServerApiError("FORBIDDEN_PATH", "项目未信任", 403, { reason: "untrusted", cwd: scope.cwd });
    const folder = scope.cwd === undefined ? this.options.agentDir : path.join(scope.cwd, ".pi");
    if (scope.cwd !== undefined && !(await fs.lstat(folder).catch(() => null))?.isDirectory()) return;
    const file = path.join(folder, "mcp.json");
    if (!(await fs.lstat(file).catch(() => null))?.isFile()) return;
    let servers;
    try { servers = JSON.parse(await fs.readFile(file, "utf8")).mcpServers; } catch { throw bad(); }
    if (!servers || !Object.hasOwn(servers, scope.serverName)) return;
    const entry = servers[scope.serverName];
    if (!entry || entry.enabled === false) return;
    if (entry.url !== undefined) {
      if (typeof entry.url !== "string" || !/^https?:\/\/[^/@\\\s]+(?:[/?#]|$)/i.test(entry.url)) throw bad();
      const url = URL.parse(entry.url);
      if (!url || url.username || url.password) throw bad();
    } else if (typeof entry.command !== "string" || !entry.command.trim() ||
      (entry.args !== undefined && (!Array.isArray(entry.args) || !entry.args.every((v: unknown) => typeof v === "string")))) throw bad();
    return entry;
  }

  async hasEnabledServer(scope: Scope): Promise<boolean> {
    if (scope.cwd !== undefined && scope.trusted !== true) return false;
    return !!(await this.config(scope));
  }

  private async request(scope: Scope, method: string, params: Result) {
    const config = await this.config(scope);
    if (!config) throw bad();
    const preset = resolvePresetMemoryTier(this.options.getMemoryTier?.() ?? "standard");
    const key = JSON.stringify([scope.cwd, scope.serverName]);
    let client = this.clients.get(key);
    if (client && JSON.stringify(client.config) !== JSON.stringify(config)) {
      client.close();
      client = undefined;
    }
    if (!client) {
      if (!config.url) {
        const workers = [...this.clients.values()].filter(c => !c.config.url);
        while (workers.length >= { low: 2, standard: 4, high: 6 }[preset]) {
          const index = workers.findIndex(c => !c.busy);
          if (index < 0) throw new ServerApiError("WORKER_LIMIT_REACHED", "MCP 进程繁忙", 429);
          workers.splice(index, 1)[0].close();
        }
      }
      client = new Client(scope.cwd, config, () => this.clients.delete(key));
      this.clients.set(key, client);
    }
    clearTimeout(client.idle);
    client.busy++;
    try { return await client.request(method, params); }
    finally {
      if (--client.busy === 0 && this.clients.get(key) === client) {
        // Map 顺序按最近一次空闲时间排列。
        this.clients.delete(key);
        this.clients.set(key, client);
        client.idle = setTimeout(client.close, { low: 90, standard: 180, high: 300 }[preset] * 1000).unref();
      }
    }
  }

  async readUiResource(scope: Scope, uri: string): Promise<Omit<PanelMcpResourceResponse, "panelId">> {
    if (typeof uri !== "string" || !uri.startsWith("ui://")) throw bad();
    const { contents } = await this.request(scope, "resources/read", { uri });
    const item = Array.isArray(contents) && contents[0];
    const bytes = typeof item?.text === "string" ? Buffer.from(item.text) :
      typeof item?.blob === "string" ? Buffer.from(item.blob, "base64") : null;
    if (!bytes) throw failure();
    if (bytes.length > 2 * 1024 * 1024) throw new ServerApiError("BAD_REQUEST", "面板资源过大", 413);
    const ui = item._meta?.ui;
    const csp = sanitizePanelCsp(ui?.csp);
    return { uri, mimeType: typeof item.mimeType === "string" ? item.mimeType : mime, html: bytes.toString(),
      ...(csp && { csp }), ...(typeof ui?.prefersBorder === "boolean" && { prefersBorder: ui.prefersBorder }) };
  }

  async callTool(scope: Scope, name: string, args?: Result): Promise<PanelMcpToolCallResponse> {
    if (typeof name !== "string" || !name.trim() || (args !== undefined && !object(args))) throw bad();
    const r = await this.request(scope, "tools/call", { name, arguments: args ?? {} });
    return { content: Array.isArray(r.content) ? r.content : [],
      ...("structuredContent" in r && { structuredContent: r.structuredContent }),
      ...(typeof r.isError === "boolean" && { isError: r.isError }), ...(object(r._meta) && { _meta: r._meta }) };
  }

  async disposeScope(cwd?: string): Promise<void> {
    for (const client of this.clients.values()) if (client.cwd === cwd) client.close();
  }

  async disposeAll(): Promise<void> {
    for (const client of this.clients.values()) client.close();
  }
}
