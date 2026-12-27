import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import type http from "node:http";
import { isIP } from "node:net";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import type { PanelCapability, PanelCspPolicy, PanelDescriptor, PanelIconName, PanelMcpResourceResponse,
  PanelMcpToolCallRequest, PanelMcpToolCallResponse, PanelScope } from "../shared/index.js";
import { getMimeType, isWithinDirectory, ServerApiError, type PathGuard } from "./path-guard.js";
import { normalizeGitInput, type Resources } from "./resources.js";
import { sanitizePanelCsp, type McpClientPool } from "./mcp-client.js";

type Asset = { token: string; assetRootReal: string; csp?: PanelCspPolicy; cwd?: string; scope: PanelScope };
type Source = { base: string; prefix: string; sourceName: string; scope: PanelScope; cwd?: string; trusted: boolean };
const icons = new Set<PanelIconName>(["panel","puzzle","sparkles","database","list","shield","terminal"]);
const capabilities = new Set<PanelCapability>(["readContext","openFilePreview","sendPrompt","notify","storage","callMcpTool"]);
const forbidden = () => new ServerApiError("FORBIDDEN_PATH", "无权访问面板", 403);
const missing = () => new ServerApiError("NOT_FOUND", "未找到面板资源", 404);
const validServer = (name: unknown): name is string => typeof name === "string" && /^[\w-]+$/.test(name);
const relative = (v: unknown): v is string =>
  typeof v === "string" &&
  !!v &&
  !/^(?:\/|[a-z]:)|\0|\\/i.test(v) &&
  !v.split("/").some((seg) => seg === "..");

export function normalizePanelCspOrigin(hostHeader: string | undefined, encrypted: boolean): string | null {
  if (!hostHeader) return null;
  const match = /^(\[[a-f0-9:.]+\]|[a-z0-9.-]+)(?::(\d{1,5}))?$/i.exec(hostHeader);
  if (!match || (match[2] && (+match[2] < 1 || +match[2] > 65535))) return null;
  const host = match[1];
  if (host.startsWith("[")) {
    if (!host.endsWith("]") || isIP(host.slice(1,-1)) !== 6) return null;
  } else if (host.length > 253 || host.split(".").some(s => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(s))) return null;
  const url = URL.parse((encrypted ? "https://" : "http://") + hostHeader);
  return url && (host.startsWith("[") || url.hostname === host.toLowerCase()) ? url.origin : null;
}

async function json(file: string) {
  if (!(await fs.lstat(file)).isFile()) throw forbidden();
  return JSON.parse(await fs.readFile(file, "utf8"));
}

async function packageRoot(folder: string, source: string) {
  let root: string, name: string;
  if (source.startsWith("git:")) {
    const git = normalizeGitInput(source);
    if (!git) throw forbidden();
    root = path.join(folder, "git");
    name = git.repo;
  } else if (source.startsWith("npm:")) {
    const match = /^npm:((?:@[\w.-]+\/)?[\w.-]+)(?:@[^/\\]+)?$/.exec(source);
    if (!match) throw forbidden();
    root = path.join(folder, "npm", "node_modules");
    name = match[1];
  } else return fs.realpath(path.resolve(folder, source));
  if (name.split("/").some(part => !part || part === "." || part === "..")) throw forbidden();
  const candidate = path.resolve(root, name);
  if (!isWithinDirectory(root, candidate)) throw forbidden();
  const real = await fs.realpath(candidate);
  if (!isWithinDirectory(await fs.realpath(root), real)) throw forbidden();
  return real;
}

function policy(origin: string | null, csp?: PanelCspPolicy) {
  const resExtras = csp?.resourceDomains?.length ? csp.resourceDomains.join(" ") + " " : "";
  const src = (origin ? origin + " " : "") + resExtras;
  return [
    "default-src 'none'",
    "script-src " + src + "'unsafe-inline'",
    "style-src " + src + "'unsafe-inline'",
    "img-src " + src + "data: blob:",
    "font-src " + src + "data:",
    "media-src " + src + "data: blob:",
    "connect-src " + (csp?.connectDomains?.join(" ") || "'none'"),
    "form-action 'none'",
    "base-uri 'none'",
  ].join("; ") + ";";
}

export class PanelsService {
  private assets = new Map<string, Asset>();

  constructor(private agentDir: string, private pathGuard: PathGuard, private resources: Resources, private mcpPool: McpClientPool) {}

  async listPanels(cwd?: string): Promise<PanelDescriptor[]> {
    const panels = new Map<string, PanelDescriptor>();
    const next = new Map<string, Asset>();
    const workspace = cwd === undefined ? undefined : await this.pathGuard.assertAllowedWorkspace(cwd);

    const discover = async (folder: string, scope: PanelScope, trusted: boolean) => {
      const context = { scope, trusted, ...(scope === "project" && { cwd: workspace }) };
      const directory = path.join(folder, "webui-panels");
      if ((await fs.lstat(directory).catch(() => null))?.isDirectory()) {
        const files = await fs.readdir(directory).catch(() => []);
        for (const file of files.sort()) {
          if (!file.endsWith(".json")) continue;
          const manifest = await json(path.join(directory, file)).catch(() => null);
          await this.addManifest(manifest, { ...context, base: directory, prefix: scope, sourceName: file }, panels, next);
        }
      }
      const settings = await json(path.join(folder, "settings.json")).catch(() => null);
      if (!Array.isArray(settings?.packages)) return;
      for (const pkg of settings.packages) {
        if (!pkg) continue;
        const source = typeof pkg === "string" ? pkg : (pkg as { source?: unknown }).source;
        if (
          typeof source !== "string" ||
          !source.trim() ||
          (typeof pkg === "object" && (pkg as { webuiDisabled?: unknown }).webuiDisabled)
        ) {
          continue;
        }
        try {
          const base = await packageRoot(folder, source);
          const file = path.join(base, "pi-webui.json");
          const exists = await fs.lstat(file).catch(err => {
            if (err.code !== "ENOENT") throw err;
            return null;
          });
          const manifest = exists ? await json(file) : (await json(path.join(base, "package.json"))).piWebui;
          const prefix = "pkg:" + createHash("sha256").update(`${scope}:${source}`).digest("hex").slice(0, 12);
          await this.addManifest(manifest, { ...context, prefix, base, sourceName: path.basename(base) }, panels, next);
        } catch { /* 忽略未安装或损坏的包 */ }
      }
    };

    await discover(this.agentDir, "global", true);
    if (workspace) {
      const folder = path.join(workspace, ".pi");
      if ((await fs.lstat(folder).catch(() => null))?.isDirectory())
        await discover(folder, "project", (await this.resources.getTrust(workspace)).trusted === true);
    }
    // 仅替换本次扫描范围（全局，以及可选的当前 workspace），避免刷新全局列表时误清其他工作区的有效令牌。
    const merged = new Map<string, Asset>();
    for (const [id, existing] of this.assets) {
      if (existing.scope === "project" && existing.cwd !== workspace) {
        merged.set(id, existing);
      }
    }
    for (const [id, asset] of next) {
      const current = this.assets.get(id);
      if (current?.assetRootReal === asset.assetRootReal && current.cwd === asset.cwd && current.token !== asset.token) {
        const panel = panels.get(id)!;
        panel.assetUrl = panel.assetUrl!.replace("/assets/" + asset.token + "/", "/assets/" + current.token + "/");
        asset.token = current.token;
      }
      merged.set(id, asset);
    }
    this.assets = merged;
    return [...panels.values()];
  }

  private async addManifest(manifest: unknown, source: Source, panels: Map<string, PanelDescriptor>, next: Map<string, Asset>) {
    if (!manifest || typeof manifest !== "object" || !("panels" in manifest) || !Array.isArray(manifest.panels) ||
      ("schemaVersion" in manifest && manifest.schemaVersion !== 1)) return;
    const { scope, cwd, trusted, sourceName } = source;
    for (const p of manifest.panels) {
      if (typeof p?.id !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/.test(p.id)) continue;
      const id = source.prefix + ":" + p.id;
      const title = typeof p.title === "string" ? p.title.trim() : "";
      if (!title || title.length > 40 || panels.has(id)) continue;
      const entry = p.entry;
      const panel: PanelDescriptor = {
        id, manifestId: p.id, title, scope, trusted, sourceName, ...(cwd && { cwd }),
        ...(typeof p.description === "string" && { description: p.description.trim() }),
        icon: icons.has(p.icon) ? p.icon : "puzzle", location: p.location === "drawer" ? "drawer" : "sidebar",
        entryKind: entry?.kind, assetUrl: null, keepAlive: p.keepAlive === true,
        capabilities: Array.isArray(p.capabilities) ? p.capabilities.filter((c: PanelCapability) => capabilities.has(c)) : ["readContext"],
      };
      if (entry?.kind === "mcpApp") {
        if (!validServer(entry.mcpServer) || typeof entry.resourceUri !== "string" || !entry.resourceUri.startsWith("ui://")) continue;
        panel.mcpServer = entry.mcpServer;
        panel.resourceUri = entry.resourceUri;
      } else if (entry?.kind === "static") {
        const { dir = ".", html = "index.html" } = entry;
        if (!relative(dir) || !relative(html)) continue;
        if (trusted) {
          try {
            const base = await fs.realpath(source.base);
            const assetRootReal = await fs.realpath(path.resolve(base, dir));
            if (!isWithinDirectory(base, assetRootReal)) continue;
            const file = path.resolve(assetRootReal, html);
            if (!isWithinDirectory(assetRootReal, await fs.realpath(file)) || !(await fs.lstat(file)).isFile()) continue;
            const old = this.assets.get(id);
            const token = old?.assetRootReal === assetRootReal && old.cwd === cwd ? old.token : randomBytes(32).toString("base64url");
            const rel = path.relative(assetRootReal, file).split(path.sep).map(encodeURIComponent).join("/");
            panel.assetUrl = "/api/panels/" + encodeURIComponent(id) + "/assets/" + token + "/" + rel;
            next.set(id, { token, assetRootReal, scope, cwd, csp: sanitizePanelCsp(entry.csp) });
          } catch { continue; }
        }
      } else continue;
      panels.set(id, panel);
    }
  }

  async servePanelAsset(req: http.IncomingMessage, res: http.ServerResponse, panelId: string, assetToken: string, relPath: string): Promise<void> {
    if (req.method !== "GET" && req.method !== "HEAD") throw new ServerApiError("BAD_REQUEST", "请求方法不支持", 405);
    const asset = this.assets.get(panelId);
    const token = Buffer.from(assetToken ?? "");
    if (!asset || token.length !== asset.token.length || !timingSafeEqual(token, Buffer.from(asset.token))) throw forbidden();
    if (asset.scope === "project" && (!asset.cwd || !(await this.resources.getTrust(asset.cwd)).trusted)) throw forbidden();
    if (!relative(relPath)) throw forbidden();
    const file = path.resolve(asset.assetRootReal, relPath);
    const stat = await fs.lstat(file).catch(() => null);
    if (!stat) throw missing();
    if (!stat.isFile()) throw forbidden();
    const real = await fs.realpath(file).catch(() => { throw missing(); });
    if (!isWithinDirectory(asset.assetRootReal, real)) throw forbidden();
    const handle = await fs.open(real, constants.O_RDONLY | (constants.O_NOFOLLOW || 0) | constants.O_NONBLOCK)
      .catch(() => { throw forbidden(); });
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.dev !== stat.dev || info.ino !== stat.ino) throw forbidden();
      if (info.size > 10 * 1024 * 1024) throw new ServerApiError("BAD_REQUEST", "面板文件过大", 413);
      res.setHeader("Content-Type", getMimeType(file));
      res.setHeader("Content-Length", info.size);
      res.setHeader("X-Content-Type-Options", "nosniff");
      res.setHeader("Access-Control-Allow-Origin", "*");
      res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
      res.setHeader("Cache-Control", "no-store");
      if (/\.html?$/i.test(file)) {
        const tls = "encrypted" in req.socket && req.socket.encrypted === true;
        res.setHeader("Content-Security-Policy", policy(normalizePanelCspOrigin(req.headers.host, tls), asset.csp));
      }
      if (req.method === "HEAD" || !info.size) res.end();
      else await pipeline(handle.createReadStream({ end: info.size - 1 }), res);
    } finally { await handle.close(); }
  }

  private async bound(panelId: string, cwd?: string) {
    const panel = (await this.listPanels(cwd)).find(p => p.id === panelId);
    if (!panel?.mcpServer || !panel.resourceUri) throw missing();
    if (!panel.trusted) throw forbidden();
    return { panel, uri: panel.resourceUri, scope: { serverName: panel.mcpServer, cwd: panel.cwd, trusted: true } };
  }

  async readMcpAppResource(panelId: string, cwd?: string): Promise<PanelMcpResourceResponse> {
    const { scope, uri } = await this.bound(panelId, cwd);
    return { panelId, ...await this.mcpPool.readUiResource(scope, uri) };
  }

  async callMcpAppTool(panelId: string, cwd: string | undefined, req: PanelMcpToolCallRequest): Promise<PanelMcpToolCallResponse> {
    const { panel, scope } = await this.bound(panelId, cwd);
    if (!panel.capabilities.includes("callMcpTool")) throw forbidden();
    return this.mcpPool.callTool(scope, req.name, req.arguments);
  }

  private async adHoc(serverName: string, cwd?: string) {
    if (!validServer(serverName)) throw new ServerApiError("BAD_REQUEST", "MCP 服务名无效", 400);
    if (cwd !== undefined) {
      const realCwd = await this.pathGuard.assertAllowedWorkspace(cwd);
      const trust = await this.resources.getTrust(realCwd);
      if (trust.trusted) {
        const projectScope = { serverName, cwd: realCwd, trusted: true };
        if (await this.mcpPool.hasEnabledServer(projectScope)) return projectScope;
      }
    }
    const globalScope = { serverName, cwd: undefined, trusted: true };
    if (await this.mcpPool.hasEnabledServer(globalScope)) return globalScope;
    throw missing();
  }

  async readAdHocMcpResource(serverName: string, uri: string, cwd?: string): Promise<PanelMcpResourceResponse> {
    const scope = await this.adHoc(serverName, cwd);
    return { panelId: "mcp:" + serverName, ...await this.mcpPool.readUiResource(scope, uri) };
  }

  async callAdHocMcpTool(serverName: string, cwd: string | undefined, req: PanelMcpToolCallRequest): Promise<PanelMcpToolCallResponse> {
    return this.mcpPool.callTool(await this.adHoc(serverName, cwd), req.name, req.arguments);
  }
}
