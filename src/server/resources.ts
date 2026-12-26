import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID, createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { ExtensionItem, ResourceChange } from "../shared/index.js";
import { PathGuard, ServerApiError } from "./path-guard.js";

const run = promisify(execFile);
function fail(reason: string): never {
  throw new ServerApiError("BAD_REQUEST", reason, 400);
}
async function read(file: string) {
  try {
    return JSON.parse(await fs.readFile(file, "utf8"));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
    fail("配置文件无法读取，请先检查格式");
  }
}
async function write(file: string, data: unknown) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = file + "." + randomUUID();
  await fs.writeFile(tmp, JSON.stringify(data, null, 2) + "\n", { flag: "wx", mode: 0o600 });
  await fs.rename(tmp, file);
}
function sourceOf(pkg: string | { source: string }) {
  return typeof pkg === "string" ? pkg : pkg.source;
}
function clean(source: string) {
  return source.replace(/(https?:\/\/)[^/]*@/, "$1").split(/[?#]/)[0];
}
function key(source: string) {
  return createHash("sha256").update(source).digest("hex").slice(0, 24);
}
async function resolveSource(input: string, cwd: string) {
  const s = input.trim();
  if (s.startsWith(".") || path.isAbsolute(s)) return fs.realpath(path.resolve(cwd, s));
  if (/^(?:git:|https:\/\/)[\w.-]+\/[\w./-]+(?:@[\w./-]+)?$/.test(s)) {
    const [repo, ref = "HEAD"] = s.replace(/^(git:|https:\/\/)/, "").split("@");
    const sha = /^[a-f0-9]{40}$/.test(ref)
      ? ref
      : (
          await run("git", ["ls-remote", "--", "https://" + repo, ref], {
            cwd,
            timeout: 20000,
            env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
          })
        ).stdout.split(/\s/)[0];
    if (!/^[a-f0-9]{40}$/.test(sha)) fail("无法解析 Git 提交");
    return "git:" + repo + "@" + sha;
  }
  const name = s.replace(/^npm:/, "");
  const m = /^((?:@[\w.-]+\/)?[a-zA-Z0-9][\w.-]*)(?:@([\w.-]+))?$/.exec(name);
  if (!m) fail("请输入 npm 包名、HTTPS Git 地址或本地路径");
  const v = JSON.parse(
    (await run("npm", ["view", name, "version", "--json", "--ignore-scripts"], { cwd, timeout: 20000 }))
      .stdout,
  );
  if (typeof v !== "string" || !/^\d+\.\d+\.\d+[\w.+-]*$/.test(v)) fail("未找到确定版本");
  return "npm:" + m[1] + "@" + v;
}
function parseMcp(source: string, token?: string) {
  if (/^https?:\/\//.test(source)) {
    const u = new URL(source);
    if (u.username || u.password || u.search || u.hash) fail("请使用不含凭据的地址");
    if (token && !/^[A-Za-z_][A-Za-z_0-9]*$/.test(token)) fail("无效环境变量名");
    return { url: u.toString(), ...(token ? { headers: { Authorization: "Bearer ${" + token + "}" } } : {}) };
  }
  const args = JSON.parse(source);
  if (!Array.isArray(args) || !args.length || !args.every((s) => typeof s === "string" && !s.includes("\0")))
    fail("请输入命令参数数组");
  return { command: args[0], args: args.slice(1) };
}
export class Resources {
  private tickets = new Map<string, { expires: number; change: ResourceChange }>();
  private busy = false;
  constructor(
    private agent: string,
    private guard: PathGuard,
  ) {}
  async scope(cwd?: string) {
    if (!cwd) return { folder: this.agent, root: this.agent, trusted: true };
    const root = await this.guard.assertAllowedWorkspace(cwd);
    const folder = path.join(root, ".pi");
    if ((await fs.lstat(folder).catch(() => null))?.isSymbolicLink()) fail("项目配置目录不能是符号链接");
    const trust = await read(path.join(this.agent, "trust.json"));
    let cur = root;
    while (typeof trust[cur] !== "boolean" && path.dirname(cur) !== cur) cur = path.dirname(cur);
    return { folder, root, trusted: trust[cur] === true };
  }
  async list(cwd?: string): Promise<ExtensionItem[]> {
    const { folder, trusted } = await this.scope(cwd);
    const config = await read(path.join(folder, "settings.json")),
      mcp = await read(path.join(folder, "mcp.json"));
    const items: ExtensionItem[] = [];
    for (const p of config.packages ?? []) {
      const source = sourceOf(p);
      if (!source) continue;
      const display = clean(source);
      items.push({
        id: key(source),
        name: display,
        group: p.webuiGroup === "skill" ? "skill" : "ext",
        description: trusted ? "已登记" : "待信任项目",
        enabled: !p.webuiDisabled,
      });
    }
    for (const [name, raw] of Object.entries(mcp.mcpServers ?? {})) {
      const c = raw as { url?: string; command?: string; enabled?: boolean };
      items.push({
        id: "mcp:" + name,
        name,
        description: trusted ? (c.url ? clean(c.url) : (c.command ?? "本地服务")) : "待信任项目",
        enabled: c.enabled !== false,
        group: "mcp",
      });
    }
    return items;
  }
  async prepare(body: ResourceChange) {
    const { root, trusted } = await this.scope(body.cwd);
    if (!trusted) fail("请先在该项目中使用 pi 的 /trust 确认信任，再重新操作");
    if (!["install", "remove", "enable", "disable", "check"].includes(body.action)) fail("操作无效");
    if (!["ext", "skill", "mcp"].includes(body.group)) fail("类型无效");
    if (body.action === "install") {
      if (body.group === "mcp") {
        if (!/^[\w-]+$/.test(body.name) || ["__proto__", "constructor", "prototype"].includes(body.name))
          fail("服务名无效");
        parseMcp(body.source, body.tokenEnv);
      } else body.source = await resolveSource(body.source, root);
    } else if (body.action !== "check") {
      const entry = (await this.list(body.cwd)).find((x) => x.id === body.id && x.group === body.group);
      if (!entry) fail("条目已变化，请刷新");
      body.name = entry.name;
      body.source = entry.description;
    }
    for (const [id, t] of this.tickets) if (t.expires < Date.now()) this.tickets.delete(id);
    if (this.tickets.size >= 100) fail("请稍后再试");
    const ticket = randomUUID();
    this.tickets.set(ticket, { change: structuredClone(body), expires: Date.now() + 120000 });
    return { ticket, source: body.source, scope: body.cwd ? root : "个人全局", name: body.name };
  }
  async apply(ticket: string) {
    const t = this.tickets.get(ticket);
    this.tickets.delete(ticket);
    if (!t || t.expires < Date.now() || this.busy) fail("确认已失效或正在执行其他操作");
    this.busy = true;
    try {
      const b = t.change;
      const { folder, root, trusted } = await this.scope(b.cwd);
      if (!trusted) fail("项目尚未信任");
      const opts = {
        cwd: root,
        timeout: 90000,
        env: { ...process.env, PI_CODING_AGENT_DIR: this.agent, GIT_TERMINAL_PROMPT: "0" },
      };
      if (b.action === "check") {
        const result = await run("pi", ["mcp", "list", "--json"], opts).catch((e) => ({ stdout: e.stdout }));
        const state = JSON.parse(result.stdout);
        return (
          state.servers
            .map(
              (s: { name: string; state: string; tools: unknown[] }) =>
                s.name + " · " + s.state + " · " + s.tools.length + " 个工具",
            )
            .join("\n") || "暂无服务"
        );
      }
      if (b.group === "mcp") {
        const file = path.join(folder, "mcp.json"),
          config = await read(file);
        const servers = (config.mcpServers ??= {});
        if (b.action === "install") servers[b.name] = parseMcp(b.source, b.tokenEnv);
        else if (!Object.hasOwn(servers, b.name)) fail("找不到服务");
        else if (b.action === "remove") delete servers[b.name];
        else servers[b.name].enabled = b.action === "enable";
        await write(file, config);
      } else {
        const file = path.join(folder, "settings.json"),
          config = await read(file);
        const list = config.packages ?? [],
          i = list.findIndex((x: string) => key(sourceOf(x)) === b.id);
        const cli = async (op: string, src: string) =>
          run("pi", [op, src, ...(b.cwd ? ["--local", "--approve"] : ["--no-approve"])], opts);
        if (b.action === "install") {
          await cli("install", b.source);
          const next = await read(file);
          const j = next.packages?.findIndex(
            (x: string) => sourceOf(x) === b.source || path.resolve(folder, sourceOf(x)) === b.source,
          );
          if (j == null || j < 0) fail("未能核对已安装的来源，请刷新");
          if (b.group === "skill") {
            next.packages[j] = {
              source: sourceOf(next.packages[j]),
              webuiGroup: "skill",
              extensions: [],
              themes: [],
              prompts: [],
            };
            await write(file, next);
          }
        } else {
          if (i < 0) fail("找不到扩展");
          const p = list[i],
            src = sourceOf(p);
          if (b.action === "remove") {
            const resolved = /^\./.test(src) ? path.resolve(folder, src) : src;
            if (resolved.startsWith("-")) fail("来源无效");
            await cli("remove", resolved);
          } else {
            if (b.action === "disable" && !p.webuiDisabled)
              list[i] = {
                source: src,
                webuiGroup: p.webuiGroup,
                webuiDisabled: p,
                extensions: [],
                skills: [],
                themes: [],
                prompts: [],
              };
            if (b.action === "enable" && p.webuiDisabled) list[i] = p.webuiDisabled;
            await write(file, config);
          }
        }
      }
      console.info("资源操作", b.action, b.group, b.cwd ? "project" : "global", key(b.name));
      return "配置已更新";
    } finally {
      this.busy = false;
    }
  }
}
