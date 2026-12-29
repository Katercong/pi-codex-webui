import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID, createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type {
  ExtensionAutoUpdateConfig,
  ExtensionItem,
  ExtensionUpdateApplyResponse,
  ExtensionUpdateApplyResultItem,
  ExtensionUpdateCheckResponse,
  ExtensionUpdateItem,
  ProjectTrustStatus,
  ResourceChange,
} from "../shared/index.js";
import { resolvePiLaunch } from "./rpc-client.js";
import { PathGuard, ServerApiError } from "./path-guard.js";

const run = promisify(execFile);
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const SHA40_RE = /^[a-f0-9]{40}$/i;
const VALID_REF_RE = /^[\w./-]+$/;
const VALID_MCP_NAME_RE = /^[\w-]+$/;
const VALID_ENV_RE = /^[A-Za-z_][A-Za-z_0-9]*$/;
const MAX_PACKAGE_NAME_LEN = 80;
const BARE_GIT_HOSTS = new Set(["github.com", "gitlab.com", "codeberg.org"]);

function fail(reason: string): never {
  throw new ServerApiError("BAD_REQUEST", reason, 400);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function pathsEqual(a: string, b: string): boolean {
  const na = path.resolve(a);
  const nb = path.resolve(b);
  return process.platform === "win32" ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

async function read(file: string): Promise<Record<string, any>> {
  try {
    const parsed = JSON.parse(await fs.readFile(file, "utf8"));
    if (!isPlainObject(parsed)) fail("配置文件无法读取，请先检查格式");
    return parsed;
  } catch (e) {
    if (e instanceof ServerApiError) throw e;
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

function validatePackageName(raw: unknown): string {
  if (raw === undefined || raw === null) return "";
  if (typeof raw !== "string") fail("名称格式无效");
  const trimmed = raw.trim();
  if (trimmed.length > MAX_PACKAGE_NAME_LEN || /[\r\n\0]/.test(trimmed)) {
    fail(`名称长度不能超过 ${MAX_PACKAGE_NAME_LEN} 个字符且不能包含换行符`);
  }
  return trimmed;
}

function validateMcpName(raw: unknown): string {
  if (typeof raw !== "string") fail("服务名无效");
  const trimmed = raw.trim();
  if (!VALID_MCP_NAME_RE.test(trimmed) || FORBIDDEN_KEYS.has(trimmed)) fail("服务名无效");
  return trimmed;
}

function readCustomNames(config: Record<string, any>): Record<string, string> {
  return isPlainObject(config.webuiPackageNames) ? (config.webuiPackageNames as Record<string, string>) : {};
}

function setCustomName(config: Record<string, any>, source: string, name: string): boolean {
  const existing = readCustomNames(config);
  const current = Object.hasOwn(existing, source) ? existing[source] : undefined;
  const trimmed = name.trim();
  if (trimmed) {
    if (current === trimmed) return false;
    config.webuiPackageNames = { ...existing, [source]: trimmed };
    return true;
  }
  if (!Object.hasOwn(existing, source)) return false;
  const next = { ...existing };
  delete next[source];
  if (Object.keys(next).length > 0) config.webuiPackageNames = next;
  else delete config.webuiPackageNames;
  return true;
}

function isValidRef(ref: string): boolean {
  if (!ref || ref.startsWith("-") || !VALID_REF_RE.test(ref)) return false;
  return !ref.split("/").some((seg) => seg === "" || seg === "." || seg === "..");
}

function isValidRepoPath(repo: string): boolean {
  const parts = repo.split("/");
  if (parts.length < 3) return false;
  const host = parts[0]!;
  if (!host || !/^[A-Za-z0-9.-]+$/.test(host) || !host.includes(".") || host.startsWith("-")) return false;
  for (let i = 1; i < parts.length; i += 1) {
    const seg = parts[i]!;
    if (!seg || seg === "." || seg === ".." || !/^[\w.-]+$/.test(seg)) return false;
  }
  return true;
}

export function normalizeGitInput(input: string): { repo: string; ref: string } | null {
  const s = input.trim();
  if (!s || /[\s\0\\?#]/.test(s)) return null;

  let body = "";
  if (s.startsWith("git:")) {
    body = s.slice(4);
    if (body.startsWith("https://")) body = body.slice(8);
  } else if (s.startsWith("https://")) {
    body = s.slice(8);
  } else {
    const firstSlash = s.indexOf("/");
    if (firstSlash <= 0) return null;
    const host = s.slice(0, firstSlash).toLowerCase();
    if (!BARE_GIT_HOSTS.has(host)) return null;
    body = s;
  }

  // Strip userinfo if accidentally pasted
  if (body.includes("@")) {
    const firstSlash = body.indexOf("/");
    const firstAt = body.indexOf("@");
    if (firstAt !== -1 && (firstSlash === -1 || firstAt < firstSlash)) {
      return null;
    }
  }

  let repo = body;
  let ref = "HEAD";

  const atIndex = body.lastIndexOf("@");
  if (atIndex > 0) {
    repo = body.slice(0, atIndex);
    ref = body.slice(atIndex + 1);
  } else {
    const treeMatch = /^([^/]+\/[^/]+\/[^/]+)\/tree\/(.+)$/.exec(body);
    const commitMatch = /^([^/]+\/[^/]+\/[^/]+)\/commit\/([a-f0-9]{40})\/?$/i.exec(body);
    if (treeMatch) {
      repo = treeMatch[1]!;
      ref = treeMatch[2]!.replace(/\/+$/, "");
    } else if (commitMatch) {
      repo = commitMatch[1]!;
      ref = commitMatch[2]!.toLowerCase();
    }
  }

  repo = repo.replace(/\/+$/, "").replace(/\.git$/i, "");
  if (!isValidRepoPath(repo)) return null;
  if (!isValidRef(ref)) return null;

  return { repo, ref };
}

function pickRemoteSha(stdout: string, ref: string): string | null {
  const rows: Array<{ sha: string; refName: string }> = [];
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(/\s+/);
    const sha = parts[0];
    const refName = parts[1];
    if (sha && SHA40_RE.test(sha) && refName) {
      rows.push({ sha: sha.toLowerCase(), refName });
    }
  }
  if (rows.length === 0) return null;
  if (ref === "HEAD") {
    return rows.find((r) => r.refName === "HEAD")?.sha ?? rows[0]!.sha;
  }
  return (
    rows.find((r) => r.refName === `refs/tags/${ref}^{}`)?.sha ??
    rows.find((r) => r.refName === `refs/heads/${ref}`)?.sha ??
    rows.find((r) => r.refName === `refs/tags/${ref}`)?.sha ??
    rows.find((r) => r.refName === ref)?.sha ??
    rows[0]!.sha
  );
}

async function resolveSource(input: string, cwd: string) {
  const s = input.trim();
  if (s.startsWith(".") || path.isAbsolute(s)) return fs.realpath(path.resolve(cwd, s));

  const git = normalizeGitInput(s);
  if (git) {
    if (SHA40_RE.test(git.ref)) {
      return "git:" + git.repo + "@" + git.ref.toLowerCase();
    }
    const refArgs =
      git.ref === "HEAD"
        ? ["HEAD"]
        : [git.ref, `refs/heads/${git.ref}`, `refs/tags/${git.ref}`, `refs/tags/${git.ref}^{}`];
    let sha: string | null = null;
    try {
      const { stdout } = await run("git", ["ls-remote", "--", "https://" + git.repo, ...refArgs], {
        cwd,
        timeout: 20000,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      });
      sha = pickRemoteSha(stdout, git.ref);
    } catch {
      fail("无法解析 Git 仓库或提交，请检查地址与分支");
    }
    if (!sha) fail("无法解析 Git 仓库或提交，请检查地址与分支");
    return "git:" + git.repo + "@" + sha;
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
    if (token && !VALID_ENV_RE.test(token)) fail("无效环境变量名");
    return { url: u.toString(), ...(token ? { headers: { Authorization: "Bearer ${" + token + "}" } } : {}) };
  }
  const args = JSON.parse(source);
  if (!Array.isArray(args) || !args.length || !args.every((s) => typeof s === "string" && !s.includes("\0")))
    fail("请输入命令参数数组");
  return { command: args[0], args: args.slice(1) };
}

function describeMcpSource(c: { url?: string; command?: string; args?: string[] }): string {
  if (c.url) return clean(c.url);
  if (c.command) return JSON.stringify([c.command, ...(Array.isArray(c.args) ? c.args : [])]);
  return "本地服务";
}

export type ParsedPackageSpec =
  | { kind: "git"; repo: string; currentVersion: string; ref: string }
  | { kind: "npm"; pkg: string; currentVersion: string }
  | { kind: "local"; currentVersion: string };

export function parsePackageSpec(source: string): ParsedPackageSpec {
  const s = source.trim();
  if (s.startsWith(".") || path.isAbsolute(s)) {
    return { kind: "local", currentVersion: "local" };
  }
  const git = normalizeGitInput(s);
  if (git) {
    const version = SHA40_RE.test(git.ref) ? git.ref.slice(0, 7).toLowerCase() : git.ref;
    return { kind: "git", repo: git.repo, currentVersion: version, ref: git.ref };
  }
  const withoutPrefix = s.replace(/^npm:/, "");
  const m = /^((?:@[\w.-]+\/)?[a-zA-Z0-9][\w.-]*)(?:@([\w.+-]+))?$/.exec(withoutPrefix);
  if (m) {
    return { kind: "npm", pkg: m[1]!, currentVersion: m[2] ?? "latest" };
  }
  return { kind: "local", currentVersion: s.slice(0, 24) };
}

function samePackageTarget(a: string, b: string): boolean {
  const pa = parsePackageSpec(a);
  const pb = parsePackageSpec(b);
  if (pa.kind !== pb.kind) return false;
  if (pa.kind === "git" && pb.kind === "git") return pa.repo.toLowerCase() === pb.repo.toLowerCase();
  if (pa.kind === "npm" && pb.kind === "npm") return pa.pkg === pb.pkg;
  return a === b;
}

const VALID_INTERVALS = new Set<6 | 12 | 24>([6, 12, 24]);

function defaultAutoUpdateConfig(): ExtensionAutoUpdateConfig {
  return {
    checkEnabled: true,
    autoApply: false,
    intervalHours: 12,
    lastCheckedAt: null,
    lastUpdatedAt: null,
    lastSummary: null,
    availableCount: 0,
  };
}

export interface ResourcesOptions {
  piBin?: string;
  resolveSourceFn?: typeof resolveSource;
  resolveLatest?: (
    spec: ParsedPackageSpec,
    cwd: string,
  ) => Promise<{ latestSource: string; latestVersion: string } | null>;
  runPi?: (
    args: string[],
    opts: { cwd: string; timeout: number; env: NodeJS.ProcessEnv },
  ) => Promise<void | { stdout: string }>;
}

export class Resources {
  private tickets = new Map<string, { expires: number; change: ResourceChange }>();
  private busy = false;
  private readonly updatesFile: string;

  constructor(
    private agent: string,
    private guard: PathGuard,
    private readonly options: ResourcesOptions = {},
  ) {
    this.updatesFile = path.join(agent, "webui-plugin-updates.json");
  }

  private async defaultResolveLatest(
    spec: ParsedPackageSpec,
    cwd: string,
  ): Promise<{ latestSource: string; latestVersion: string } | null> {
    if (spec.kind === "local") return null;
    if (spec.kind === "git") {
      const { stdout } = await run("git", ["ls-remote", "--", "https://" + spec.repo, "HEAD"], {
        cwd,
        timeout: 15000,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      });
      const sha = pickRemoteSha(stdout, "HEAD");
      if (!sha) return null;
      return {
        latestSource: `git:${spec.repo}@${sha}`,
        latestVersion: sha.slice(0, 7).toLowerCase(),
      };
    }
    const { stdout } = await run(
      "npm",
      ["view", spec.pkg, "version", "--json", "--ignore-scripts"],
      { cwd, timeout: 15000 },
    );
    const ver: unknown = JSON.parse(stdout);
    if (typeof ver !== "string" || !/^\d+\.\d+\.\d+[\w.+-]*$/.test(ver)) return null;
    return {
      latestSource: `npm:${spec.pkg}@${ver}`,
      latestVersion: ver,
    };
  }

  private async resolveLatestPackage(
    spec: ParsedPackageSpec,
    cwd: string,
  ): Promise<{ latestSource: string; latestVersion: string } | null> {
    if (this.options.resolveLatest) return this.options.resolveLatest(spec, cwd);
    return this.defaultResolveLatest(spec, cwd);
  }

  private async runPiCli(
    args: string[],
    opts: { cwd: string; timeout: number; env: NodeJS.ProcessEnv },
  ): Promise<string> {
    if (this.options.runPi) return (await this.options.runPi(args, opts))?.stdout ?? "";
    const spec = resolvePiLaunch(this.options.piBin);
    if (!spec) throw new ServerApiError("PI_NOT_AVAILABLE", "未检测到可用的 pi CLI", 503);
    return (await run(spec.command, [...spec.args, ...args], opts)).stdout;
  }

  async getAutoUpdateConfig(): Promise<ExtensionAutoUpdateConfig> {
    return this.publicConfig(await read(this.updatesFile));
  }

  private publicConfig(raw: Record<string, unknown>): ExtensionAutoUpdateConfig {
    const base = defaultAutoUpdateConfig();
    const interval =
      typeof raw.intervalHours === "number" && VALID_INTERVALS.has(raw.intervalHours as 6 | 12 | 24)
        ? (raw.intervalHours as 6 | 12 | 24)
        : base.intervalHours;
    return {
      checkEnabled: typeof raw.checkEnabled === "boolean" ? raw.checkEnabled : base.checkEnabled,
      autoApply: typeof raw.autoApply === "boolean" ? raw.autoApply : base.autoApply,
      intervalHours: interval,
      lastCheckedAt: typeof raw.lastCheckedAt === "string" ? raw.lastCheckedAt : null,
      lastUpdatedAt: typeof raw.lastUpdatedAt === "string" ? raw.lastUpdatedAt : null,
      lastSummary: typeof raw.lastSummary === "string" ? raw.lastSummary : null,
      availableCount:
        typeof raw.availableCount === "number" && Number.isFinite(raw.availableCount)
          ? Math.max(0, Math.floor(raw.availableCount))
          : 0,
    };
  }

  async setAutoUpdateConfig(
    patch: Partial<Pick<ExtensionAutoUpdateConfig, "checkEnabled" | "autoApply" | "intervalHours">>,
  ): Promise<ExtensionAutoUpdateConfig> {
    return this.editUpdates((config) => {
      if (typeof patch.checkEnabled === "boolean") config.checkEnabled = patch.checkEnabled;
      if (typeof patch.autoApply === "boolean") config.autoApply = patch.autoApply;
      if (patch.intervalHours !== undefined && VALID_INTERVALS.has(patch.intervalHours)) {
        config.intervalHours = patch.intervalHours;
      }
    });
  }

  private updateWrites = Promise.resolve();
  private scopeRevisions = new Map<string, number>();
  private applyingScopes = new Set<string>();

  private bumpScopeRevision(scope: string): void {
    this.scopeRevisions.set(scope, (this.scopeRevisions.get(scope) ?? 0) + 1);
  }

  private editUpdates(
    edit: (config: ExtensionAutoUpdateConfig, counts: Record<string, number>, hasScopeMap: boolean) => void,
  ): Promise<ExtensionAutoUpdateConfig> {
    const task = this.updateWrites.then(async () => {
      const raw = await read(this.updatesFile);
      const config = this.publicConfig(raw);
      const counts: Record<string, number> = {};
      const hasScopeMap = isPlainObject(raw.availableByScope);
      if (hasScopeMap) {
        for (const [key, count] of Object.entries(raw.availableByScope as Record<string, unknown>)) {
          if (typeof count === "number" && Number.isSafeInteger(count) && count > 0) counts[key] = count;
        }
      }
      const hadLegacyCount = !hasScopeMap && config.availableCount > 0;
      const beforeScopes = hasScopeMap ? JSON.stringify(counts) : "";
      edit(config, counts, hasScopeMap);
      const scopesChanged = hasScopeMap ? JSON.stringify(counts) !== beforeScopes : Object.keys(counts).length > 0;
      if (scopesChanged || !hadLegacyCount) {
        config.availableCount = Object.values(counts).reduce((sum, n) => sum + n, 0);
        await write(this.updatesFile, { ...config, availableByScope: counts });
      } else {
        await write(this.updatesFile, config);
      }
      return config;
    });
    this.updateWrites = task.then(() => undefined, () => undefined);
    return task;
  }

  async pruneUpdateScopes(roots: string[]) {
    const active = new Set(["global", ...roots]);
    await this.editUpdates((_, counts) => {
      for (const key of Object.keys(counts)) if (!active.has(key)) delete counts[key];
    });
  }

  async checkUpdates(cwd?: string): Promise<ExtensionUpdateCheckResponse> {
    const { folder, root, trusted } = await this.scope(cwd);
    const scopeKey = cwd ? root : "global";
    const startRevision = this.scopeRevisions.get(scopeKey) ?? 0;
    const config = await read(path.join(folder, "settings.json"));
    const customNames = readCustomNames(config);
    const packages: Array<string | { source: string; webuiGroup?: string; webuiDisabled?: unknown }> =
      Array.isArray(config.packages) ? config.packages : [];

    const scopeName: "global" | "project" = cwd ? "project" : "global";
    const items: ExtensionUpdateItem[] = [];

    const validEntries = packages
      .map((pkg) => {
        const source = sourceOf(pkg);
        if (!source) return null;
        return { pkg, source };
      })
      .filter((entry): entry is NonNullable<typeof entry> => entry !== null);

    if (!trusted) {
      for (const { pkg, source } of validEntries) {
        const spec = parsePackageSpec(source);
        const displaySource = clean(source);
        const custom = Object.hasOwn(customNames, source) ? customNames[source] : undefined;
        items.push({
          id: key(source),
          name: typeof custom === "string" && custom.trim() ? custom.trim() : displaySource,
          group: isPlainObject(pkg) && pkg.webuiGroup === "skill" ? "skill" : "ext",
          scope: scopeName,
          cwd: cwd ? root : undefined,
          sourceKind: spec.kind,
          currentSource: displaySource,
          currentVersion: spec.currentVersion,
          latestSource: null,
          latestVersion: null,
          status: "unsupported",
          message: "项目尚未信任",
          enabled: !(isPlainObject(pkg) && pkg.webuiDisabled),
        });
      }
      await this.editUpdates((_, counts) => { delete counts[root]; });
      return { checkedAt: new Date().toISOString(), items, updateCount: 0 };
    }

    const checkOne = async ({
      pkg,
      source,
    }: {
      pkg: string | { source: string; webuiGroup?: string; webuiDisabled?: unknown };
      source: string;
    }): Promise<ExtensionUpdateItem> => {
      const spec = parsePackageSpec(source);
      const displaySource = clean(source);
      const custom = Object.hasOwn(customNames, source) ? customNames[source] : undefined;
      const baseItem: ExtensionUpdateItem = {
        id: key(source),
        name: typeof custom === "string" && custom.trim() ? custom.trim() : displaySource,
        group: isPlainObject(pkg) && pkg.webuiGroup === "skill" ? "skill" : "ext",
        scope: scopeName,
        cwd: cwd ? root : undefined,
        sourceKind: spec.kind,
        currentSource: displaySource,
        currentVersion: spec.currentVersion,
        latestSource: null,
        latestVersion: null,
        status: "unsupported",
        enabled: !(isPlainObject(pkg) && pkg.webuiDisabled),
      };
      if (spec.kind === "local") {
        return { ...baseItem, status: "unsupported", message: "本地路径不自动检查" };
      }
      try {
        const latest = await this.resolveLatestPackage(spec, root);
        if (!latest) {
          return { ...baseItem, status: "error", message: "未能获取最新版本" };
        }
        const same = latest.latestSource.toLowerCase() === source.toLowerCase();
        return {
          ...baseItem,
          latestSource: clean(latest.latestSource),
          latestVersion: latest.latestVersion,
          status: same ? "upToDate" : "updateAvailable",
        };
      } catch {
        return { ...baseItem, status: "error", message: "检查失败，请稍后重试" };
      }
    };

    const concurrency = 4;
    for (let i = 0; i < validEntries.length; i += concurrency) {
      const batch = validEntries.slice(i, i + concurrency);
      const resolved = await Promise.all(batch.map(checkOne));
      items.push(...resolved);
    }

    const checkedAt = new Date().toISOString();
    const updateCount = items.filter((item) => item.status === "updateAvailable").length;
    await this.editUpdates((meta, counts) => {
      meta.lastCheckedAt = checkedAt;
      if (!this.applyingScopes.has(scopeKey) && (this.scopeRevisions.get(scopeKey) ?? 0) === startRevision) {
        counts[scopeKey] = updateCount;
      }
    });
    return { checkedAt, items, updateCount };
  }

  async applyUpdates(req: {
    cwd?: string;
    ids?: string[];
    auto?: boolean;
    canContinue?: () => boolean;
  }): Promise<ExtensionUpdateApplyResponse> {
    if (this.busy) {
      throw new ServerApiError("CONFLICT", "正在执行其他扩展操作，请稍后再试", 409);
    }
    this.busy = true;
    try {
      const empty = () => ({ appliedAt: new Date().toISOString(), updatedCount: 0, failedCount: 0, results: [] });
      if (req.ids?.length === 0) return empty();
      const { folder, root, trusted } = await this.scope(req.cwd);
      if (!trusted) {
        if (req.auto) return empty();
        throw new ServerApiError(
          "BAD_REQUEST",
          "当前项目尚未信任（trust），请先确认信任当前项目后再操作",
          403,
          { reason: "untrusted", cwd: root },
        );
      }

      const results: ExtensionUpdateApplyResultItem[] = [];
      const scope = req.cwd ? root : "global";
      this.applyingScopes.add(scope);
      let interrupted = false;
      let installFailedCount = 0;
      const settingsFile = path.join(folder, "settings.json");
      const config = await read(settingsFile);
      const customNames = readCustomNames(config);
      const rawPackages: Array<string | Record<string, any>> = Array.isArray(config.packages)
        ? config.packages
        : [];
      const wantedIds = req.ids === undefined ? null : new Set(req.ids);
      const opts = {
        cwd: root,
        timeout: 90000,
        env: { ...process.env, PI_CODING_AGENT_DIR: this.agent, GIT_TERMINAL_PROMPT: "0" },
      };

      for (const rawPkg of rawPackages) {
        const currentSource = sourceOf(rawPkg as string | { source: string });
        if (!currentSource) continue;
        const id = key(currentSource);
        if (wantedIds && !wantedIds.has(id)) continue;

        const spec = parsePackageSpec(currentSource);
        if (spec.kind === "local") continue;

        const displaySource = clean(currentSource);
        const customName = Object.hasOwn(customNames, currentSource) ? customNames[currentSource] : undefined;
        const name = typeof customName === "string" && customName.trim() ? customName.trim() : displaySource;

        let latest: { latestSource: string; latestVersion: string } | null = null;
        try {
          latest = await this.resolveLatestPackage(spec, root);
        } catch {
          results.push({
            id,
            name,
            previousSource: displaySource,
            nextSource: null,
            updated: false,
            error: "获取最新版本失败",
          });
          continue;
        }
        if (!latest || latest.latestSource.toLowerCase() === currentSource.toLowerCase()) {
          continue;
        }

        try {
          const oldGroup = isPlainObject(rawPkg) ? rawPkg.webuiGroup : undefined;
          const oldDisabled = isPlainObject(rawPkg) ? rawPkg.webuiDisabled : undefined;
          const installArgs = [
            "install",
            latest.latestSource,
            ...(req.cwd ? ["--local", "--approve"] : ["--no-approve"]),
          ];
          if (req.canContinue && !req.canContinue()) {
            interrupted = true;
            break;
          }
          await this.runPiCli(installArgs, opts);

          const nextConfig = await read(settingsFile);
          const nextPackages: Array<string | Record<string, any>> = Array.isArray(nextConfig.packages)
            ? nextConfig.packages
            : [];

          let targetIdx = nextPackages.findIndex(
            (entry) => sourceOf(entry as string | { source: string }).toLowerCase() === latest!.latestSource.toLowerCase(),
          );
          if (targetIdx < 0) {
            // If CLI was mocked or didn't write settings.json, replace in place safely
            const oldIdx = nextPackages.findIndex(
              (entry) => sourceOf(entry as string | { source: string }) === currentSource,
            );
            if (oldIdx >= 0) {
              const prevEntry = nextPackages[oldIdx];
              nextPackages[oldIdx] = isPlainObject(prevEntry)
                ? { ...prevEntry, source: latest.latestSource }
                : latest.latestSource;
              targetIdx = oldIdx;
            } else {
              nextPackages.push(latest.latestSource);
              targetIdx = nextPackages.length - 1;
            }
          }

          // Preserve skill group & disabled state on the updated entry
          if (oldDisabled) {
            const nextDisabled =
              typeof oldDisabled === "string"
                ? latest.latestSource
                : isPlainObject(oldDisabled)
                  ? { ...oldDisabled, source: latest.latestSource }
                  : oldDisabled;
            nextPackages[targetIdx] = {
              source: latest.latestSource,
              ...(oldGroup ? { webuiGroup: oldGroup } : {}),
              webuiDisabled: nextDisabled,
              extensions: [],
              skills: [],
              themes: [],
              prompts: [],
            };
          } else if (oldGroup === "skill") {
            nextPackages[targetIdx] = {
              source: latest.latestSource,
              webuiGroup: "skill",
              extensions: [],
              themes: [],
              prompts: [],
            };
          }

          // Drop stale duplicate entry for the same package if pi install appended a new one
          const keptTarget = nextPackages[targetIdx];
          const deduped = nextPackages.filter((entry, idx) => {
            if (idx === targetIdx) return true;
            const entrySrc = sourceOf(entry as string | { source: string });
            if (!entrySrc) return false;
            return !samePackageTarget(entrySrc, latest!.latestSource);
          });
          if (keptTarget && !deduped.includes(keptTarget)) deduped.push(keptTarget);
          nextConfig.packages = deduped;

          if (customName && customName.trim()) {
            setCustomName(nextConfig, currentSource, "");
            setCustomName(nextConfig, latest.latestSource, customName.trim());
          } else if (Object.hasOwn(readCustomNames(nextConfig), currentSource)) {
            setCustomName(nextConfig, currentSource, "");
          }

          await write(settingsFile, nextConfig);
          this.bumpScopeRevision(scope);
          results.push({
            id,
            name,
            previousSource: displaySource,
            nextSource: clean(latest.latestSource),
            updated: true,
          });
        } catch (err) {
          results.push({
            id,
            name,
            previousSource: displaySource,
            nextSource: null,
            updated: false,
            error: err instanceof Error ? err.message.slice(0, 120) : "更新失败",
          });
          installFailedCount += 1;
        }
      }

      const appliedAt = new Date().toISOString();
      const updatedCount = results.filter((r) => r.updated).length;
      const failedCount = results.filter((r) => !r.updated).length;
      const summary =
        updatedCount > 0
          ? `已更新 ${updatedCount} 项${failedCount > 0 ? `，失败 ${failedCount} 项` : ""}${interrupted ? "，其余已暂停" : ""}`
          : failedCount > 0
            ? `更新失败 ${failedCount} 项`
            : interrupted
              ? "任务繁忙，已暂停自动更新"
              : "暂无可更新插件";
      await this.editUpdates((meta, counts, hasScopeMap) => {
        if (updatedCount > 0) meta.lastUpdatedAt = appliedAt;
        meta.lastSummary = summary;
        if (!hasScopeMap && meta.availableCount > 0) {
          meta.availableCount = Math.max(installFailedCount, meta.availableCount - updatedCount);
          return;
        }
        counts[scope] = wantedIds || interrupted
          ? Math.max(installFailedCount, (counts[scope] ?? 0) - updatedCount)
          : installFailedCount;
      });

      return { appliedAt, updatedCount, failedCount, results };
    } finally {
      this.applyingScopes.clear();
      this.busy = false;
    }
  }

  private async resolveTrust(root: string): Promise<ProjectTrustStatus> {
    const trust = await read(path.join(this.agent, "trust.json"));
    const keys = Object.keys(trust);
    let cur = path.resolve(root);
    while (true) {
      for (const k of keys) {
        if (pathsEqual(k, cur)) {
          const val = trust[k];
          if (val === true || val === false) {
            return {
              cwd: root,
              trusted: val === true,
              decision: val,
              inherited: !pathsEqual(k, root),
            };
          }
        }
      }
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
    return { cwd: root, trusted: false, decision: null, inherited: false };
  }

  async getTrust(cwd: string): Promise<ProjectTrustStatus> {
    const root = await this.guard.assertAllowedWorkspace(cwd);
    return this.resolveTrust(root);
  }

  async setTrust(cwd: string, decision: boolean | null): Promise<ProjectTrustStatus> {
    const root = await this.guard.assertAllowedWorkspace(cwd);
    const folder = path.join(root, ".pi");
    if ((await fs.lstat(folder).catch(() => null))?.isSymbolicLink()) fail("项目配置目录不能是符号链接");
    const trustFile = path.join(this.agent, "trust.json");
    const raw = await read(trustFile);
    const data: Record<string, boolean> = {};
    for (const k of Object.keys(raw).sort()) {
      if (pathsEqual(k, root)) continue;
      if (raw[k] === true || raw[k] === false) {
        data[k] = raw[k];
      }
    }
    if (decision !== null) {
      data[root] = decision;
    }
    const sorted: Record<string, boolean> = {};
    for (const k of Object.keys(data).sort()) {
      sorted[k] = data[k]!;
    }
    await write(trustFile, sorted);
    return this.resolveTrust(root);
  }

  async scope(cwd?: string) {
    if (!cwd) return { folder: this.agent, root: this.agent, trusted: true };
    const root = await this.guard.assertAllowedWorkspace(cwd);
    const folder = path.join(root, ".pi");
    if ((await fs.lstat(folder).catch(() => null))?.isSymbolicLink()) fail("项目配置目录不能是符号链接");
    const trust = await this.resolveTrust(root);
    return { folder, root, trusted: trust.trusted };
  }

  async list(cwd?: string): Promise<ExtensionItem[]> {
    const { folder, trusted } = await this.scope(cwd);
    const config = await read(path.join(folder, "settings.json")),
      mcp = await read(path.join(folder, "mcp.json"));
    const customNames = readCustomNames(config);
    const items: ExtensionItem[] = [];
    for (const p of config.packages ?? []) {
      const source = sourceOf(p);
      if (!source) continue;
      const displaySource = clean(source);
      const custom = Object.hasOwn(customNames, source) ? customNames[source] : undefined;
      const displayName = typeof custom === "string" && custom.trim() ? custom.trim() : displaySource;
      items.push({
        id: key(source),
        name: displayName,
        source: displaySource,
        group: p.webuiGroup === "skill" ? "skill" : "ext",
        description: trusted ? (p.webuiDisabled ? "已停用" : "已登记") : "待信任项目",
        enabled: !p.webuiDisabled,
      });
    }
    for (const [name, raw] of Object.entries(mcp.mcpServers ?? {})) {
      const c = raw as { url?: string; command?: string; args?: string[]; enabled?: boolean };
      items.push({
        id: "mcp:" + name,
        name,
        source: describeMcpSource(c),
        description: trusted ? (c.url ? clean(c.url) : (c.command ?? "本地服务")) : "待信任项目",
        enabled: c.enabled !== false,
        group: "mcp",
      });
    }
    return items;
  }

  async prepare(body: ResourceChange) {
    const { folder, root, trusted } = await this.scope(body.cwd);
    if (!trusted) {
      throw new ServerApiError(
        "BAD_REQUEST",
        "当前项目尚未信任（trust），请先确认信任当前项目后再操作",
        403,
        { reason: "untrusted", cwd: root },
      );
    }
    if (!["install", "rename", "remove", "enable", "disable", "check"].includes(body.action))
      fail("操作无效");
    if (!["ext", "skill", "mcp"].includes(body.group)) fail("类型无效");

    const change: ResourceChange = { ...body };
    let previewName = change.name;
    let previewSource = change.source;

    if (change.action === "install") {
      if (change.group === "mcp") {
        const nextName = validateMcpName(change.name);
        change.name = nextName;
        previewName = nextName;
        const sourceText = typeof change.source === "string" ? change.source.trim() : "";
        change.source = sourceText;
        const tokenEnv = typeof change.tokenEnv === "string" ? change.tokenEnv.trim() : undefined;
        change.tokenEnv = tokenEnv || undefined;

        const mcp = await read(path.join(folder, "mcp.json"));
        const servers = isPlainObject(mcp.mcpServers) ? mcp.mcpServers : {};
        const oldName = change.id?.startsWith("mcp:") ? change.id.slice(4) : "";
        if (change.id && (!oldName || !Object.hasOwn(servers, oldName))) {
          fail("条目已变化，请刷新");
        }
        if (oldName && nextName !== oldName && Object.hasOwn(servers, nextName)) {
          fail("同名 MCP 服务已存在");
        }
        if (!sourceText) {
          if (!oldName) fail("请填写来源");
          const existing = servers[oldName] as { url?: string; command?: string; args?: string[] };
          if (change.tokenEnv) {
            if (!existing.url) fail("仅 HTTP MCP 服务支持设置令牌环境变量");
            if (!VALID_ENV_RE.test(change.tokenEnv)) fail("无效环境变量名");
          }
          previewSource = describeMcpSource(existing);
        } else {
          parseMcp(sourceText, change.tokenEnv);
          previewSource = sourceText;
        }
      } else {
        const customName = validatePackageName(change.name);
        change.name = customName;
        change.source = await (this.options.resolveSourceFn ?? resolveSource)(change.source, root);
        previewName = customName || clean(change.source);
        previewSource = change.source;
      }
    } else if (change.action === "rename") {
      const entry = (await this.list(change.cwd)).find((x) => x.id === change.id && x.group === change.group);
      if (!entry) fail("条目已变化，请刷新");
      if (change.group === "mcp") {
        const nextName = validateMcpName(change.name);
        const mcp = await read(path.join(folder, "mcp.json"));
        const servers = isPlainObject(mcp.mcpServers) ? mcp.mcpServers : {};
        const oldName = entry.name;
        if (!Object.hasOwn(servers, oldName)) fail("条目已变化，请刷新");
        if (nextName !== oldName && Object.hasOwn(servers, nextName)) fail("同名 MCP 服务已存在");
        change.name = nextName;
        previewName = nextName;
      } else {
        const customName = validatePackageName(change.name);
        change.name = customName;
        previewName = customName || entry.source || entry.name;
      }
      change.source = entry.source ?? entry.name;
      previewSource = change.source;
    } else if (change.action !== "check") {
      const entry = (await this.list(change.cwd)).find((x) => x.id === change.id && x.group === change.group);
      if (!entry) fail("条目已变化，请刷新");
      change.name = entry.name;
      change.source = entry.source ?? entry.description;
      previewName = change.name;
      previewSource = change.source;
    }

    for (const [id, t] of this.tickets) if (t.expires < Date.now()) this.tickets.delete(id);
    if (this.tickets.size >= 100) fail("请稍后再试");
    const ticket = randomUUID();
    this.tickets.set(ticket, { change: structuredClone(change), expires: Date.now() + 120000 });
    return { ticket, source: previewSource, scope: change.cwd ? root : "个人全局", name: previewName };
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
        const result = await this.runPiCli(["mcp", "list", "--json"], opts).catch((e) => {
          if (!e.stdout) throw e;
          return e.stdout;
        });
        const state = JSON.parse(result);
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
        if (b.action === "install") {
          const oldName = b.id?.startsWith("mcp:") ? b.id.slice(4) : "";
          const prev = oldName && Object.hasOwn(servers, oldName) ? servers[oldName] : undefined;
          if (oldName && !prev) fail("找不到服务");
          if (oldName && b.name !== oldName && Object.hasOwn(servers, b.name)) fail("同名 MCP 服务已存在");
          let nextEntry: Record<string, any>;
          if (b.source) {
            nextEntry = parseMcp(b.source, b.tokenEnv);
          } else {
            if (!prev) fail("找不到服务");
            nextEntry = structuredClone(prev);
            if (b.tokenEnv) {
              if (!nextEntry.url) fail("仅 HTTP MCP 服务支持设置令牌环境变量");
              if (!VALID_ENV_RE.test(b.tokenEnv)) fail("无效环境变量名");
              nextEntry.headers = {
                ...(isPlainObject(nextEntry.headers) ? nextEntry.headers : {}),
                Authorization: "Bearer ${" + b.tokenEnv + "}",
              };
            }
          }
          if (prev && prev.enabled === false) nextEntry.enabled = false;
          if (oldName && b.name !== oldName) delete servers[oldName];
          servers[b.name] = nextEntry;
        } else if (b.action === "rename") {
          const oldName = b.id?.startsWith("mcp:") ? b.id.slice(4) : "";
          if (!oldName || !Object.hasOwn(servers, oldName)) fail("找不到服务");
          if (b.name !== oldName) {
            if (Object.hasOwn(servers, b.name)) fail("同名 MCP 服务已存在");
            servers[b.name] = servers[oldName];
            delete servers[oldName];
          }
        } else if (!Object.hasOwn(servers, b.name)) {
          fail("找不到服务");
        } else if (b.action === "remove") {
          delete servers[b.name];
        } else {
          servers[b.name].enabled = b.action === "enable";
        }
        await write(file, config);
      } else {
        const file = path.join(folder, "settings.json"),
          config = await read(file);
        const list = config.packages ?? [],
          i = list.findIndex((x: string | { source: string }) => key(sourceOf(x)) === b.id);
        const cli = async (op: string, src: string) =>
          this.runPiCli([op, src, ...(b.cwd ? ["--local", "--approve"] : ["--no-approve"])], opts);

        if (b.action === "install") {
          const oldSource = i >= 0 ? sourceOf(list[i]) : "";
          const customNames = readCustomNames(config);
          const oldCustomName =
            oldSource && Object.hasOwn(customNames, oldSource) ? customNames[oldSource] : undefined;

          await cli("install", b.source);
          const next = await read(file);
          const j = next.packages?.findIndex(
            (x: string | { source: string }) =>
              sourceOf(x) === b.source || path.resolve(folder, sourceOf(x)) === b.source,
          );
          if (j == null || j < 0) fail("未能核对已安装的来源，请刷新");
          const pkg = next.packages[j];
          const installedSource = sourceOf(pkg);
          let dirty = false;

          if (isPlainObject(pkg) && pkg.webuiDisabled) {
            const disabled = pkg.webuiDisabled;
            const nextDisabled =
              typeof disabled === "string"
                ? installedSource
                : isPlainObject(disabled)
                  ? { ...disabled, source: installedSource }
                  : disabled;
            next.packages[j] = { ...pkg, source: installedSource, webuiDisabled: nextDisabled };
            dirty = true;
          } else if (b.group === "skill") {
            next.packages[j] = {
              source: installedSource,
              webuiGroup: "skill",
              extensions: [],
              themes: [],
              prompts: [],
            };
            dirty = true;
          }

          if (oldSource && oldSource !== installedSource) {
            if (setCustomName(next, oldSource, "")) dirty = true;
          }
          const keptOldDefault = Boolean(oldSource && !oldCustomName && b.name === clean(oldSource));
          const targetCustomName =
            keptOldDefault || !b.name || b.name === clean(installedSource) ? "" : b.name;
          if (setCustomName(next, installedSource, targetCustomName)) dirty = true;

          if (dirty) await write(file, next);
        } else if (b.action === "rename") {
          if (i < 0) fail("找不到扩展");
          const src = sourceOf(list[i]);
          const targetCustomName = b.name && b.name !== clean(src) ? b.name : "";
          setCustomName(config, src, targetCustomName);
          await write(file, config);
        } else {
          if (i < 0) fail("找不到扩展");
          const p = list[i],
            src = sourceOf(p);
          if (b.action === "remove") {
            const resolved = /^\./.test(src) ? path.resolve(folder, src) : src;
            if (resolved.startsWith("-")) fail("来源无效");
            await cli("remove", resolved);
            const next = await read(file);
            if (setCustomName(next, src, "")) await write(file, next);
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
      console.info("资源操作", b.action, b.group, b.cwd ? "project" : "global", key(b.name || b.source));
      return b.action === "rename" && b.group !== "mcp" ? "名称已更新" : "配置已更新";
    } finally {
      this.busy = false;
    }
  }
}
