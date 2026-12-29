import { resolvePresetMemoryTier } from "./memory-policy-config.js";
import { readPermissionConfigCached } from "./permission-guard.js";
import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { MemoryTier, ToolExecutionItem } from "../shared/index.js";
import {
  parseSwarmSessionSnapshot,
  type SwarmSessionSnapshot as State,
  type SwarmAgentSummary as Agent,
  type SwarmAgentDetailResponse,
  type SwarmBoardTask as Task,
} from "../shared/swarm.js";
import {
  atomicSwarmWrite,
  readSwarmConfigCached,
  listAvailableSwarmModels,
  isModelBlocked,
} from "./swarm-config.js";
import { resolveSwarmAllowedExtensions } from "./swarm-extensions.js";
import { PiRpcClient } from "./rpc-client.js";
import type { PiRpcClientLike } from "./worker-pool.js";
import { readSessionHistory } from "./session-reader.js";

export interface SwarmServiceOptions {
  agentDir: string;
  getMemoryTier: () => MemoryTier;
  piBin?: string;
  permissionGuardExtensionPath?: string;
  imageBudgetExtensionPath?: string;
  clientFactory?: (opts: {
    sessionId: string;
    agentId: string;
    cwd: string;
    sessionFile: string;
    extraArgs: string[];
    extraEnv: Record<string, string>;
  }) => PiRpcClientLike;
  reaperIntervalMs?: number;
  nowMs?: () => number;
}
export type SwarmAgentSpec = Partial<
  Pick<Agent, "id" | "name" | "role" | "model" | "permission" | "workspaceMode" | "thinkingLevel">
> & { prompt: string };
type Live = {
  s: State;
  a: Agent;
  client: PiRpcClientLike;
  mountedExtKey: string;
  idle?: number;
  tools: Map<string, ToolExecutionItem>;
  text: string;
  thinking: string;
  done: Promise<void>;
  resolve: () => void;
};
function safe(id: string) {
  if (typeof id !== "string" || !/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127}$/.test(id) || id.includes(".."))
    throw Error("无效编号");
  return id;
}
function required(v: string) {
  if (typeof v !== "string" || !v.trim()) throw Error("缺少必要文本");
  return v;
}
const busy = (a: Agent) => a.status === "running" || a.status === "starting";
const run = promisify(execFile);
async function git(dir: string, ...args: string[]) {
  return (await run("git", ["-C", dir, ...args], { maxBuffer: 32 * 1024 * 1024 })).stdout;
}
function checkedFile(root: string, name: string) {
  let file = root;
  for (const part of name.split("/")) {
    if (
      !part ||
      part === "." ||
      part === ".." ||
      part.includes("\\") ||
      part.includes(":") ||
      part.toLowerCase() === ".git"
    )
      throw Error("不安全的文件路径");
    file = path.join(file, part);
    if (fs.lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) throw Error("禁止通过符号链接合并");
  }
  return file;
}
export class SwarmService extends EventEmitter {
  private states = new Map<string, State>();
  private parents = new Map<string, string>();
  private baseCommits = new Map<string, string>();
  private live = new Map<string, Live>();
  private timer?: NodeJS.Timeout;
  private queue = Promise.resolve();
  private closed = false;
  constructor(private opts: SwarmServiceOptions) {
    super();
    const interval = opts.reaperIntervalMs ?? 10000;
    if (interval > 0)
      this.timer = setInterval(
        () =>
          void this.serial(async () => {
            for (const l of this.live.values())
              if (l.idle !== undefined && this.now() - l.idle >= this.config.idleReapSec * 1000)
                await this.stop(l);
          }).catch((e) => this.emit("reaperError", e)),
        interval,
      ).unref();
  }
  // Serialize admission and teardown, never hold the queue while awaiting a turn.
  private serial<T>(fn: () => Promise<T>) {
    const p = this.queue.then(fn);
    this.queue = p.then(
      () => {},
      () => {},
    );
    return p;
  }
  private now() {
    return this.opts.nowMs?.() ?? Date.now();
  }
  private stamp() {
    return new Date(this.now()).toISOString();
  }
  private get config() {
    return readSwarmConfigCached(this.opts.agentDir);
  }
  private get limit() {
    return this.config.maxConcurrencyByTier[resolvePresetMemoryTier(this.opts.getMemoryTier())];
  }
  private root(id: string) {
    return checkedFile(path.resolve(this.opts.agentDir), "swarm/" + safe(id));
  }
  private file(id: string, aid: string) {
    return checkedFile(this.root(id), "agents/" + safe(aid) + ".jsonl");
  }
  private tree(id: string, aid: string) {
    return checkedFile(this.root(id), "worktrees/" + safe(aid));
  }
  private load(id: string) {
    const file = checkedFile(this.root(id), "state.json");
    const hit = this.states.get(id);
    if (hit) return hit;
    if (!fs.existsSync(file)) return null;
    const raw = JSON.parse(fs.readFileSync(file, "utf8")),
      s = parseSwarmSessionSnapshot(raw);
    if (!s || s.sessionId !== id) throw Error("协同状态损坏");
    if (raw.parentCwd) this.parents.set(id, raw.parentCwd);
    if (raw.worktreeBaseCommits && typeof raw.worktreeBaseCommits === "object") {
      for (const [aid, sha] of Object.entries(raw.worktreeBaseCommits as Record<string, unknown>)) {
        if (typeof sha === "string" && /^[0-9a-f]{7,64}$/i.test(sha)) {
          this.baseCommits.set(id + ":" + aid, sha);
        }
      }
    }
    let dirty = false;
    for (const a of s.agents) {
      safe(a.id);
      if (a.worktreePath && a.worktreePath !== this.tree(id, a.id)) throw Error("工作树路径异常");
      if (a.processAlive || busy(a)) dirty = true;
      a.processAlive = false;
      if (busy(a)) this.finish(a, "aborted");
    }
    this.states.set(id, s);
    if (dirty) this.save(s);
    return s;
  }
  private state(id: string): State {
    const s = this.load(id) ?? {
      sessionId: id,
      version: 1,
      agents: [],
      board: [],
      activeCount: 0,
      maxConcurrency: this.limit,
      revision: 0,
      updatedAt: this.stamp(),
    };
    return s;
  }
  private agent(id: string, aid: string) {
    safe(aid);
    const s = this.load(id),
      a = s?.agents.find((x) => x.id === aid);
    if (!s || !a) throw Error("代理不存在");
    return { s, a };
  }
  // Synchronous atomic replacement keeps revisions ordered even across RPC callbacks.
  private save(s: State) {
    s.revision++;
    s.updatedAt = this.stamp();
    s.activeCount = s.agents.filter(busy).length;
    s.maxConcurrency = this.limit;
    const worktreeBaseCommits: Record<string, string> = {};
    const prefix = s.sessionId + ":";
    for (const [k, sha] of this.baseCommits.entries()) {
      if (k.startsWith(prefix)) worktreeBaseCommits[k.slice(prefix.length)] = sha;
    }
    atomicSwarmWrite(path.join(this.root(s.sessionId), "state.json"), {
      ...s,
      parentCwd: this.parents.get(s.sessionId),
      worktreeBaseCommits,
    });
    this.states.set(s.sessionId, s);
    this.emit("swarmUpdated", { sessionId: s.sessionId, snapshot: structuredClone(s) });
  }
  async getSnapshot(id: string) {
    return structuredClone(this.load(id));
  }
  async listModels(id?: string) {
    if (id !== undefined) safe(id);
    return listAvailableSwarmModels(this.opts.agentDir, this.config);
  }
  private async prepare(id: string, spec: SwarmAgentSpec, parent?: string | null): Promise<Agent> {
    required(spec.prompt);
    const cfg = this.config,
      models = await listAvailableSwarmModels(this.opts.agentDir, { ...cfg, blockedModels: [] });
    const allowed = models.filter((m) => !isModelBlocked(m.ref, cfg.blockedModels, m.id));
    function find(ref?: string | null) {
      const matches = models.filter((m) => m.id === ref || m.ref === ref);
      return matches.length === 1 ? matches[0] : undefined;
    }
    const role = spec.role?.trim() || "助手",
      pref = cfg.roleModelPreferences[role];
    const model = spec.model
      ? find(spec.model)
      : [find(pref), find(parent), allowed[0]].find((m) => m && allowed.includes(m));
    if (!model || !allowed.includes(model)) {
      const blocked = model || (spec.model && isModelBlocked(spec.model, cfg.blockedModels));
      throw Error(
        (blocked ? "模型已被禁用" : "模型不存在或编号不唯一") +
          "，可用模型：" +
          (allowed.map((m) => m.ref).join("、") || "无"),
      );
    }
    const permission = spec.permission ?? "read_only",
      workspaceMode = spec.workspaceMode ?? "shared";
    if (
      !["read_only", "workspace_write"].includes(permission) ||
      !["shared", "worktree"].includes(workspaceMode) ||
      (workspaceMode === "worktree" && (permission !== "workspace_write" || !cfg.allowWorktree))
    )
      throw Error("当前权限或配置不允许使用工作树");
    if (spec.thinkingLevel && !/^[a-z0-9_-]+$/i.test(spec.thinkingLevel)) throw Error("思考等级无效");
    return {
      id: safe(spec.id ?? randomUUID()),
      name: spec.name?.trim() || role,
      role,
      permission,
      workspaceMode,
      model: model.ref,
      modelId: model.id,
      provider: model.provider || null,
      thinkingLevel: spec.thinkingLevel ?? null,
      prompt: spec.prompt,
      status: "starting",
      currentActivity: null,
      summary: null,
      toolCount: 0,
      processAlive: false,
      startedAt: this.stamp(),
      updatedAt: this.stamp(),
      finishedAt: null,
      durationMs: null,
      errorMessage: null,
    };
  }
  private finish(a: Agent, status: Agent["status"], error?: string) {
    a.status = status;
    a.updatedAt = a.finishedAt = this.stamp();
    a.durationMs = Math.max(0, this.now() - Date.parse(a.startedAt));
    a.currentActivity = null;
    a.errorMessage = error ?? null;
  }
  private settle(l: Live, status: Agent["status"], error?: string) {
    if (!busy(l.a)) return;
    this.finish(l.a, status, error);
    l.idle = this.now();
    l.a.summary = l.text.slice(-4000) || null;
    l.resolve();
    this.save(l.s);
  }
  private async stop(l: Live, abort = false) {
    this.live.delete(l.s.sessionId + ":" + l.a.id);
    if (abort || busy(l.a)) this.finish(l.a, "aborted");
    l.a.processAlive = false;
    l.resolve();
    if (abort) await l.client.sendCommand("abort", {}, 1500).catch(() => {});
    await l.client.gracefulClose();
    this.save(l.s);
  }
  private async room() {
    while (this.live.size >= this.limit) {
      const idle = [...this.live.values()]
        .filter((l) => l.idle !== undefined)
        .sort((a, b) => a.idle! - b.idle!)[0];
      if (!idle) throw Error("已达到并发上限 " + this.limit + "，当前活动代理 " + this.live.size);
      await this.stop(idle);
    }
  }
  private attach(key: string, l: Live) {
    const { client, a } = l;
    const current = () => this.live.get(key) === l;
    const exit = (err?: Error) => {
      if (!current()) return;
      this.live.delete(key);
      a.processAlive = false;
      if (busy(a)) this.settle(l, "error", err?.message || "代理进程退出");
      else this.save(l.s);
    };
    client.on("exit", () => exit());
    client.on("error", (err) => {
      if (!client.isAlive()) exit(err);
      else if (current()) this.settle(l, "error", err.message);
    });
    client.on("event", (e) => {
      if (!current() || !busy(a)) return;
      const delta = e.assistantMessageEvent;
      if (delta?.type === "text_delta") l.text += delta.delta;
      if (delta?.type === "thinking_delta") l.thinking += delta.delta;
      if (e.type === "message_start" && e.message?.role === "assistant") {
        l.text = "";
        l.thinking = "";
      }
      if (e.type === "message_update" && !delta && typeof e.message?.content === "string")
        l.text = e.message.content;
      if (e.type === "message_end" && e.message?.role === "assistant") {
        const m = e.message;
        l.text =
          m.content
            ?.filter?.((b: { type: string }) => b.type === "text")
            .map((b: { text: string }) => b.text)
            .join("") || l.text;
        a.errorMessage =
          m.stopReason === "error"
            ? m.errorMessage || "代理执行失败"
            : m.stopReason === "aborted"
              ? "已中止"
              : null;
      }
      if (e.type === "tool_execution_start") {
        a.currentActivity = e.toolName;
        a.toolCount++;
        l.tools.set(e.toolCallId, {
          toolCallId: e.toolCallId,
          toolName: e.toolName,
          args: e.args ?? {},
          status: "running",
          output: null,
          isError: false,
          durationMs: null,
          startedAt: this.stamp(),
          finishedAt: null,
          miniDiff: null,
        });
        this.save(l.s);
      }
      if (e.type === "tool_execution_end") {
        const tool = l.tools.get(e.toolCallId);
        if (tool)
          Object.assign(tool, {
            status: e.isError ? "error" : "done",
            finishedAt: this.stamp(),
            isError: !!e.isError,
            output: JSON.stringify(e.result) ?? null,
          });
        a.currentActivity = null;
        this.save(l.s);
      }
      if (e.type === "agent_settled" || e.type === "error" || e.type === "aborted") {
        const error = e.error ?? e.errorMessage ?? a.errorMessage;
        this.settle(
          l,
          e.type === "aborted" || e.aborted || e.status === "aborted" || error === "已中止"
            ? "aborted"
            : error || e.type === "error" || e.status === "error"
              ? "error"
              : "done",
          error ? String(error) : undefined,
        );
      }
    });
  }
  private async launch(s: State, a: Agent, cwd: string) {
    const id = s.sessionId,
      key = id + ":" + a.id;
    let l = this.live.get(key);
    const resolvedExt = resolveSwarmAllowedExtensions(
      this.opts.agentDir,
      this.config.allowedExtensions,
      cwd,
    );
    const mode = readPermissionConfigCached(this.opts.agentDir).mode;
    const writable = a.permission === "workspace_write";
    if (writable && mode === "read_only") throw Error("当前处于只读权限模式，禁止派发可写子代理");
    // Always mount the lightweight permission guard on subagents (both writable and read-only) so
    // live permission changes apply immediately and read-only subagents also block sensitive paths.
    const guard = this.opts.permissionGuardExtensionPath;
    const nextExtKey = JSON.stringify([guard ?? null, ...[...resolvedExt.entryPaths].sort()]);
    if (l && (!l.client.isAlive() || l.mountedExtKey !== nextExtKey)) {
      await this.stop(l);
      l = undefined;
    }
    if (resolvedExt.loadedNames.length > 0) a.loadedExtensions = resolvedExt.loadedNames;
    else delete a.loadedExtensions;
    if (resolvedExt.skipped.length > 0) {
      a.skippedExtensions = resolvedExt.skipped;
      console.warn(
        `[swarm] 跳过部分子代理扩展 (${a.id}):`,
        resolvedExt.skipped.map((x) => `${x.entry} (${x.reason})`).join(", "),
      );
    } else {
      delete a.skippedExtensions;
    }
    if (!l) {
      await this.room();
      if (a.workspaceMode === "worktree") {
        if (!this.config.allowWorktree) throw Error("工作树已禁用");
        if (!a.worktreePath) {
          if (s.agents.includes(a)) throw Error("工作树已清理");

          const tree = this.tree(id, a.id);
          const baseSha = (await git(cwd, "rev-parse", "HEAD")).trim();
          await git(cwd, "worktree", "add", "--detach", tree, baseSha);
          a.worktreePath = tree;
          this.baseCommits.set(key, baseSha);
        }
      }
      const sessionFile = this.file(id, a.id);
      fs.mkdirSync(path.dirname(sessionFile), { recursive: true, mode: 0o700 });
      const extraArgs = [
        "--tools",
        a.permission === "workspace_write" ? "read,edit,write,bash,grep,find,ls" : "read,grep,find,ls",
        "--no-mcp",
        "--no-extensions",
      ];
      const mounted = new Set<string>();
      for (const extPath of [this.opts.imageBudgetExtensionPath, guard, ...resolvedExt.entryPaths]) {
        if (!extPath) continue;
        let resolved: string;
        try {
          resolved = fs.realpathSync(extPath);
        } catch {
          resolved = path.resolve(extPath);
        }
        if (mounted.has(resolved)) continue;
        mounted.add(resolved);
        extraArgs.push("-e", extPath);
      }
      if (a.provider) extraArgs.push("--provider", a.provider);
      extraArgs.push("--model", a.modelId);
      if (a.thinkingLevel) extraArgs.push("--thinking", a.thinkingLevel);
      const options = {
        sessionId: id,
        agentId: a.id,
        cwd: a.worktreePath || cwd,
        sessionFile,
        extraArgs,
        extraEnv: {
          PI_CODING_AGENT_DIR: this.opts.agentDir,
          PI_WEBUI_SUBAGENT: "1",
          PI_WEBUI_AGENT_DIR: this.opts.agentDir,
          PI_WEBUI_AGENT_ID: a.id,
          PI_WEBUI_SESSION_ID: key,
          PI_WEBUI_INTERNAL_TOKEN: "",
          PI_WEBUI_INTERNAL_URL: "",
        },
      };
      const client =
        this.opts.clientFactory?.(options) ?? new PiRpcClient({ ...options, piBin: this.opts.piBin });
      l = {
        s,
        a,
        client,
        mountedExtKey: nextExtKey,
        tools: new Map(),
        text: "",
        thinking: "",
        done: Promise.resolve(),
        resolve: () => {},
      };
      this.live.set(key, l);
      this.attach(key, l);
    }
    if (!s.agents.includes(a)) s.agents.push(a);
    const start = !a.processAlive;
    Object.assign(a, {
      processAlive: true,
      status: "running",
      startedAt: this.stamp(),
      updatedAt: this.stamp(),
      finishedAt: null,
      durationMs: null,
      errorMessage: null,
      summary: null,
      currentActivity: null,
    });
    l.tools.clear();
    l.text = l.thinking = "";
    l.idle = undefined;
    const live = l,
      done = new Promise<void>((resolve) => (live.resolve = resolve));
    l.done = done;
    this.save(s);
    const fail = (err: Error) => {
      if (this.live.get(key) !== live || live.done !== done) return;
      if (!live.client.isAlive()) {
        this.live.delete(key);
        a.processAlive = false;
      }
      this.settle(live, "error", err.message);
    };
    try {
      if (start) l.client.start();
      void l.client.sendCommand("prompt", { message: a.prompt }).then((r) => {
        if (!r.success) fail(Error(r.error || "启动失败"));
      }, fail);
    } catch (err) {
      fail(err as Error);
    }
    return { done };
  }
  async spawnAgents(
    id: string,
    cwd: string,
    parent: string | null | undefined,
    specs: SwarmAgentSpec[] | SwarmAgentSpec,
    options: { wait?: boolean } = {},
  ) {
    safe(id);
    if (readPermissionConfigCached(this.opts.agentDir).mode === "read_only" &&
        (Array.isArray(specs) ? specs : [specs]).some((spec) => spec.permission === "workspace_write"))
      throw Error("当前处于只读权限模式，禁止派发可写子代理");
    const agents = await Promise.all(
      (Array.isArray(specs) ? specs : [specs]).map((x) => this.prepare(id, x, parent)),
    );
    if (!agents.length) throw Error("缺少代理");
    const turns = await this.serial(async () => {
      const s = this.state(id);
      if (
        this.closed ||
        new Set([...s.agents, ...agents].map((a) => a.id)).size !== s.agents.length + agents.length
      )
        throw Error("服务已关闭或代理编号重复");
      if (agents.length + [...this.live.values()].filter((l) => busy(l.a)).length > this.limit)
        throw Error(
          "并发上限 " +
            this.limit +
            "，当前活动代理 " +
            [...this.live.values()].filter((l) => busy(l.a)).length,
        );
      if (this.parents.has(id) && this.parents.get(id) !== cwd) throw Error("工作目录不一致");
      this.parents.set(id, cwd);
      if (
        agents.some((a) => a.workspaceMode === "worktree") &&
        (await git(cwd, "rev-parse", "--is-inside-work-tree").catch(() => "")).trim() !== "true"
      )
        throw Error("工作树需要 Git 仓库");
      const results = [];
      for (const a of agents) results.push(await this.launch(s, a, cwd));
      return results;
    });
    if (options.wait !== false) await Promise.allSettled(turns.map((t) => t.done));
    return (await this.getSnapshot(id))!;
  }
  async sendToAgent(id: string, cwd: string, aid: string, prompt: string, options: { wait?: boolean } = {}) {
    const turn = await this.serial(async () => {
      const { s, a } = this.agent(id, aid);
      if (this.closed || busy(a)) throw Error("服务已关闭或代理正在运行");
      if (a.permission === "workspace_write" && readPermissionConfigCached(this.opts.agentDir).mode === "read_only")
        throw Error("当前处于只读权限模式，禁止唤醒可写子代理");
      await this.prepare(id, { ...a, prompt });
      const prior = a.prompt;
      a.prompt = prompt;
      try {
        return await this.launch(s, a, this.parents.get(id) ?? cwd);
      } catch (err) {
        a.prompt = prior;
        throw err;
      }
    });
    if (options.wait !== false) await turn.done;
    return (await this.getSnapshot(id))!;
  }
  async waitAgents(id: string, ids?: string[], timeoutSec?: number) {
    safe(id);
    ids?.forEach((x) => this.agent(id, x));
    const turns = [...this.live.values()].filter(
      (l) => l.s.sessionId === id && (!ids || ids.includes(l.a.id)),
    );
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        Promise.allSettled(turns.map((l) => l.done)),
        new Promise<void>((resolve) => {
          if (timeoutSec !== undefined) timer = setTimeout(resolve, timeoutSec * 1000);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
    return this.getSnapshot(id);
  }
  async abortAgent(id: string, aid?: string) {
    return this.serial(async () => {
      const s = aid !== undefined ? this.agent(id, aid).s : this.load(id);
      for (const a of s?.agents ?? []) {
        if (aid !== undefined && a.id !== aid) continue;
        const l = this.live.get(id + ":" + a.id);
        if (l) await this.stop(l, busy(a));
        else if (aid && s && busy(a)) {
          this.finish(a, "aborted");
          this.save(s);
        }
      }
      return this.getSnapshot(id);
    });
  }
  async updateBoard(id: string, op: "add" | "update" | "remove", p: Partial<Task>) {
    return this.serial(async () => {
      const s = this.state(id),
        key = safe(p.id ?? randomUUID()),
        old = s.board.find((t) => t.id === key);
      if (op === "add" ? old : !old) throw Error("任务编号重复或不存在");
      if (op === "remove") s.board = s.board.filter((t) => t !== old);
      else {
        const status = p.status ?? old?.status ?? "pending";
        if (!["add", "update"].includes(op) || !["pending", "in_progress", "done", "failed"].includes(status))
          throw Error("任务操作无效");
        if (p.ownerAgentId != null) safe(p.ownerAgentId);
        if (p.note !== undefined && typeof p.note !== "string") throw Error("备注无效");
        const task = {
          id: key,
          title: required(p.title ?? old?.title ?? ""),
          status,
          note: p.note ?? old?.note,
          ownerAgentId: p.ownerAgentId === undefined ? old?.ownerAgentId : p.ownerAgentId,
          updatedAt: this.stamp(),
        };
        if (old) Object.assign(old, task);
        else s.board.push(task);
      }
      this.save(s);
      return structuredClone(s);
    });
  }
  private workspace(id: string, aid: string) {
    const { s, a } = this.agent(id, aid),
      tree = a.worktreePath,
      parent = this.parents.get(id);
    if (!tree || !parent || tree !== this.tree(id, aid) || fs.lstatSync(tree).isSymbolicLink())
      throw Error("工作树不可用");
    return { s, a, tree, parent };
  }
  private async changes(id: string, aid: string, tree: string) {
    const baseRef = this.baseCommits.get(id + ":" + aid) ?? "HEAD";
    const names = async (...args: string[]) => (await git(tree, ...args)).split("\0").filter(Boolean);
    const status = await git(tree, "status", "--porcelain");
    const untracked = await names("ls-files", "--others", "--exclude-standard", "-z");
    const tracked = await names("diff", "--no-renames", "--name-only", "-z", baseRef);
    const patch = await git(tree, "diff", "--binary", "--no-ext-diff", baseRef);
    return { status, changedFiles: [...tracked, ...untracked], untracked, patch };
  }
  async diffWorktree(id: string, aid: string) {
    const { tree } = this.workspace(id, aid);
    const { patch, ...info } = await this.changes(id, aid, tree);
    return { ...info, diff: Buffer.from(patch).subarray(0, 65536).toString() };
  }
  async mergeWorktree(id: string, aid: string) {
    return this.serial(async () => {
      const { tree, parent, a } = this.workspace(id, aid);
      if (busy(a)) throw Error("请等待代理完成");
      const root = (await git(parent, "rev-parse", "--show-toplevel")).trimEnd();
      const { patch, changedFiles, untracked } = await this.changes(id, aid, tree);
      const tmp = path.join(this.root(id), randomUUID() + ".patch");
      const copied: string[] = [];
      try {
        if (patch) {
          fs.writeFileSync(tmp, patch, { mode: 0o600, flag: "wx" });
          await git(root, "apply", "--check", tmp);
        }
        const files = untracked.map((name) => {
          const src = checkedFile(tree, name),
            dest = checkedFile(root, name);
          if (!fs.lstatSync(src).isFile() || fs.existsSync(dest)) throw Error("文件冲突：" + name);
          return { src, dest };
        });
        for (const { src, dest } of files) {
          fs.mkdirSync(path.dirname(dest), { recursive: true });
          fs.copyFileSync(src, dest, fs.constants.COPYFILE_EXCL);
          copied.push(dest);
        }
        if (patch) await git(root, "apply", tmp);
        return { mergedFiles: changedFiles };
      } catch (err) {
        for (const f of copied) fs.rmSync(f, { force: true });
        throw err;
      } finally {
        fs.rmSync(tmp, { force: true });
      }
    });
  }
  private async removeTree(s: State, a: Agent) {
    const id = s.sessionId,
      parent = this.parents.get(id),
      tree = this.tree(id, a.id);
    if (!a.worktreePath || !parent) return;
    const l = this.live.get(id + ":" + a.id);
    if (l) await this.stop(l);
    if (fs.existsSync(tree)) await git(parent, "worktree", "remove", "--force", tree);
    await git(parent, "worktree", "prune");
    fs.rmSync(tree, { force: true, recursive: true });
    a.worktreePath = null;
    this.baseCommits.delete(id + ":" + a.id);
    this.save(s);
  }
  async cleanupWorktree(id: string, aid: string) {
    return this.serial(async () => {
      const { s, a } = this.agent(id, aid);
      await this.removeTree(s, a);
      return structuredClone(s);
    });
  }
  async cleanupSession(id: string) {
    return this.serial(async () => {
      const s = this.load(id);
      for (const l of this.live.values()) if (l.s === s) await this.stop(l);
      if (s) for (const a of s.agents) await this.removeTree(s, a);
      fs.rmSync(this.root(id), { force: true, recursive: true });
      this.states.delete(id);
      this.parents.delete(id);
    });
  }
  async disposeAll() {
    this.closed = true;
    clearInterval(this.timer);
    await this.serial(async () => {
      await Promise.all([...this.live.values()].map((l) => this.stop(l)));
    });
  }
  async getAgentDetail(id: string, aid: string): Promise<SwarmAgentDetailResponse> {
    const { a } = this.agent(id, aid),
      file = this.file(id, aid);
    const messages = fs.existsSync(file) ? (await readSessionHistory(file, aid)).messages : [];
    const l = this.live.get(id + ":" + aid);
    if (l && busy(a) && (l.text || l.thinking || l.tools.size))
      messages.push({
        id: "live-" + aid,
        role: "assistant",
        entryId: null,
        timestamp: a.startedAt,
        model: a.modelId,
        provider: a.provider,
        thinking: l.thinking,
        thinkingDurationMs: null,
        tools: structuredClone([...l.tools.values()]),
        phase: l.tools.size ? "tools" : "answering",
        text: l.text,
        codeBlocks: [],
        images: [],
        usageTokens: null,
        costUsd: null,
        durationMs: null,
        isStreaming: true,
      });
    const result: SwarmAgentDetailResponse = { sessionId: id, agent: structuredClone(a), messages };
    if (a.worktreePath && fs.existsSync(a.worktreePath)) {
      try {
        const d = await this.diffWorktree(id, aid);
        result.worktreeChangedFiles = d.changedFiles;
        result.worktreeDiff = d.diff;
      } catch {
        // 工作树已清理或不可用时仅返回代理消息与摘要
      }
    }
    return result;
  }
}
export interface SwarmRequest {
  sessionId: string;
  cwd: string;
  parentModel?: string | null;
  action: string;
  params: {
    agents?: SwarmAgentSpec[];
    specs?: SwarmAgentSpec[];
    agentId?: string;
    agentIds?: string[];
    wait?: boolean;
    timeoutSec?: number;
    op?: string;
    task?: Partial<Task>;
    payload?: Partial<Task>;
  } & Partial<SwarmAgentSpec>;
}
export async function dispatchSwarm(service: SwarmService, request: SwarmRequest) {
  const { sessionId: id, cwd, parentModel, action, params: p } = request;
  const aid = () => safe(p.agentId!);
  let text = "";
  switch (action) {
    case "models":
      text = "可用模型：" + (await service.listModels(id)).map((m) => m.ref).join("、");
      break;
    case "spawn":
      await service.spawnAgents(
        id,
        cwd,
        parentModel,
        p.agents ?? p.specs ?? { ...p, prompt: required(p.prompt!) },
        p,
      );
      break;
    case "send":
      await service.sendToAgent(id, cwd, aid(), required(p.prompt!), p);
      break;
    case "wait":
      await service.waitAgents(id, p.agentIds ?? (p.agentId ? [p.agentId] : undefined), p.timeoutSec);
      break;
    case "abort":
      await service.abortAgent(id, p.agentId);
      break;
    case "board":
      await service.updateBoard(id, p.op as "add" | "update" | "remove", p.task ?? p.payload ?? p);
      break;
    case "worktree":
      if (p.op === "merge")
        text = "已合并：" + (await service.mergeWorktree(id, aid())).mergedFiles.join("、");
      else if (p.op === "cleanup") await service.cleanupWorktree(id, aid());
      else if (p.op === "diff") {
        const d = await service.diffWorktree(id, aid());
        text = d.status + d.diff;
      } else throw Error("未知工作树操作");
      break;
    case "status":
      break;
    default:
      throw Error("未知协同操作");
  }
  const snapshot = await service.getSnapshot(id);
  if (!text && snapshot)
    text = [
      ...snapshot.agents.map(
        (a) =>
          a.name +
          " (" +
          a.id +
          ") " +
          {
            starting: "启动中",
            running: "运行中",
            idle: "空闲",
            done: "完成",
            error: "失败",
            aborted: "已中止",
          }[a.status] +
          " " +
          (a.errorMessage ?? a.summary ?? "").slice(-800),
      ),
      ...snapshot.board.map(
        (t) =>
          t.id +
          " " +
          t.title +
          " " +
          { pending: "待处理", in_progress: "进行中", done: "完成", failed: "失败" }[t.status] +
          (t.note ? " " + t.note : ""),
      ),
    ].join("\n");
  return { text: text || "暂无协同任务", snapshot };
}
