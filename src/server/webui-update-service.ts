import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import type { WebUiReleaseNote, WebUiUpdateConfig, WebUiUpdateStatus, WebUiUpdateApplyResponse } from "../shared/system.js";
import { ServerApiError } from "./path-guard.js";

const run = promisify(execFile);
const api = "https://api.github.com/repos/Katercong/pi-codex-webui/releases/latest";
const defaults: WebUiUpdateConfig = { checkEnabled: true, autoApply: false, intervalHours: 12 };
const home = os.homedir();
const unit = "pi-codex-webui.service";
const entry = "bin/pi-codex-webui.mjs";

export interface WebUiUpdateOptions {
  agentDir: string;
  currentVersion: string;
  releaseApiUrl?: string;
  fetchImpl?: typeof fetch;
  canApplyNow?: () => boolean | Promise<boolean>;
  entryScriptPath?: string;
  dropInPath?: string;
  releasesRootDir?: string;
  rollbackRootDir?: string;
  applyImpl?: (status: WebUiUpdateStatus & { downloadUrl: string }) => Promise<void> | void;
  restartImpl?: () => Promise<void> | void;
  intervalCheckMs?: number;
  listWorkspacePaths?: () => string[];
  sourceRepoRemotePattern?: RegExp;
  handoffPath?: string;
}

export function parseVersion(value: string) {
  const match = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/.exec(value);
  if (!match) return null;
  const pre = match[4]?.split(".");
  if (pre?.some(part => /^0\d+$/.test(part))) return null;
  return { core: match.slice(1, 4).map(BigInt), pre };
}

export function compareSemver(a: string, b: string): number {
  const left = parseVersion(a);
  const right = parseVersion(b);
  if (!left || !right) return 0;
  for (let i = 0; i < 3; i++) {
    if (left.core[i] !== right.core[i]) return left.core[i] > right.core[i] ? 1 : -1;
  }
  if (!left.pre || !right.pre) return Number(!left.pre) - Number(!right.pre);
  for (let i = 0; i < Math.min(left.pre.length, right.pre.length); i++) {
    const x = left.pre[i], y = right.pre[i];
    if (x === y) continue;
    const numericX = /^\d+$/.test(x), numericY = /^\d+$/.test(y);
    if (numericX !== numericY) return numericX ? -1 : 1;
    return (numericX ? BigInt(x) > BigInt(y) : x > y) ? 1 : -1;
  }
  return Math.sign(left.pre.length - right.pre.length);
}

type Saved = WebUiUpdateConfig & Partial<Pick<WebUiUpdateStatus,
  "latestVersion" | "releaseUrl" | "assetName" | "assetSha256" | "publishedAt" |
  "lastCheckedAt" | "lastUpdatedAt" | "lastError" | "latestReleaseTitle" | "latestReleaseNotes" | "installedRelease">> &
  { downloadUrl?: string | null };

function truncateUtf8(value: string, maxBytes: number, suffix = "") {
  const suffixBytes = Buffer.byteLength(suffix, "utf8");
  const limit = Math.max(0, maxBytes - suffixBytes);
  const bytes = Buffer.from(value, "utf8");
  if (bytes.length <= maxBytes) return value;
  let end = Math.min(bytes.length, limit);
  while (end > 0) {
    try {
      const decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, end));
      return decoded + suffix;
    } catch {
      end--;
    }
  }
  return suffix;
}

function validateReleaseNote(value: unknown): value is WebUiReleaseNote {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const note = value as Record<string, unknown>;
  return typeof note.version === "string" && (note.previousVersion === null || typeof note.previousVersion === "string") &&
    typeof note.title === "string" && typeof note.notes === "string" &&
    (note.releaseUrl === null || typeof note.releaseUrl === "string") &&
    (note.publishedAt === null || typeof note.publishedAt === "string") &&
    (note.source === "github" || note.source === "local" || note.source === "fallback");
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function validateConfig(config: WebUiUpdateConfig) {
  if (typeof config.checkEnabled !== "boolean" || typeof config.autoApply !== "boolean" ||
      ![6, 12, 24].includes(config.intervalHours)) {
    throw new ServerApiError("BAD_REQUEST", "更新设置无效", 400);
  }
}

function atomicWrite(file: string, content: string) {
  const temp = file + "." + randomUUID();
  try {
    fs.writeFileSync(temp, content, { mode: 0o600, flag: "wx" });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

function trustedUrl(input: string, base?: string) {
  const url = new URL(input, base);
  if (url.protocol !== "https:" || url.username || url.password ||
      !["github.com", "objects.githubusercontent.com", "release-assets.githubusercontent.com"].includes(url.hostname)) {
    throw new Error("更新包下载地址不受信任");
  }
  return url;
}

export class WebUiUpdateService {
  private readonly file: string;
  private readonly dropIn: string;
  private readonly currentDir: string;
  private readonly handoffPath: string;
  private readonly fetchImpl: typeof fetch;
  private checking?: Promise<WebUiUpdateStatus>;
  private applying = false;
  private restartRequired = false;
  private restarting = false;
  private restartTimer?: NodeJS.Timeout;
  private closed = false;

  constructor(private readonly options: WebUiUpdateOptions) {
    this.file = path.join(options.agentDir, "webui-self-update.json");
    this.dropIn = options.dropInPath ?? path.join(home, ".config/systemd/user", unit + ".d", "90-release.conf");
    this.currentDir = path.resolve(options.entryScriptPath ?? process.argv[1] ?? "", "../..");
    const entryHandoff = path.resolve(this.currentDir, "HANDOFF.md");
    const moduleDir = path.dirname(fileURLToPath(import.meta.url));
    this.handoffPath = options.handoffPath ?? [entryHandoff, path.resolve(moduleDir, "../../HANDOFF.md"),
      path.resolve(moduleDir, "../../../HANDOFF.md")].find(file => fs.existsSync(file)) ?? entryHandoff;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private managed() {
    if (this.options.applyImpl) return true;
    const script = this.options.entryScriptPath ?? process.argv[1];
    if (!script || path.resolve(script) !== path.join(this.currentDir, entry) ||
        path.basename(path.dirname(this.currentDir)) !== "releases") return false;
    try {
      fs.accessSync(this.dropIn, fs.constants.W_OK);
      return fs.lstatSync(this.dropIn).isFile();
    } catch {
      return false;
    }
  }

  private read(): Saved {
    try {
      const data = JSON.parse(fs.readFileSync(this.file, "utf8"));
      validateConfig(data);
      for (const key of ["latestVersion", "releaseUrl", "assetName", "assetSha256", "publishedAt",
          "lastCheckedAt", "lastUpdatedAt", "lastError", "downloadUrl", "latestReleaseTitle", "latestReleaseNotes"]) {
        if (data[key] != null && typeof data[key] !== "string") throw new Error("更新配置损坏");
      }
      if (data.installedRelease != null && !validateReleaseNote(data.installedRelease)) throw new Error("更新配置损坏");
      return data;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return { ...defaults };
      throw err;
    }
  }

  // Keep read/merge/replace synchronous so a completed fetch cannot revert a concurrent settings change.
  private save(patch: Partial<Saved>) {
    const data = { ...this.read(), ...patch };
    validateConfig(data);
    fs.mkdirSync(this.options.agentDir, { recursive: true });
    atomicWrite(this.file, JSON.stringify(data, null, 2) + "\n");
  }

  async updateConfig(patch: Partial<WebUiUpdateConfig>) {
    if (Object.keys(patch).some(key => !Object.hasOwn(defaults, key))) {
      throw new ServerApiError("BAD_REQUEST", "未知更新设置", 400);
    }
    this.save(patch);
    return this.getStatus();
  }

  async getStatus(): Promise<WebUiUpdateStatus> {
    const { checkEnabled, autoApply, intervalHours, latestVersion = null, releaseUrl = null,
      assetName = null, assetSha256 = null, publishedAt = null, lastCheckedAt = null,
      lastUpdatedAt = null, lastError = null, latestReleaseTitle = null, latestReleaseNotes = null,
      installedRelease = null } = this.read();
    const currentVersion = this.options.currentVersion;
    const canSelfUpdate = this.managed();
    const updateAvailable = !!latestVersion && compareSemver(latestVersion, currentVersion) > 0;
    const state = this.applying ? "updating" : this.checking ? "checking" : this.restartRequired ? "restartRequired" :
      lastError ? "error" : updateAvailable ? "updateAvailable" : latestVersion ? "upToDate" : "idle";
    return { checkEnabled, autoApply, intervalHours, currentVersion, latestVersion, updateAvailable,
      releaseUrl, assetName, assetSha256, publishedAt, lastCheckedAt, lastUpdatedAt, lastError,
      latestReleaseTitle, latestReleaseNotes, installedRelease,
      state, canSelfUpdate, selfUpdateMode: canSelfUpdate ? "systemd-release" : "manual" };
  }

  getCurrentReleaseNote(): WebUiReleaseNote {
    const currentVersion = this.options.currentVersion.replace(/^v/, "");
    let saved: Saved | null = null;
    try { saved = this.read(); } catch { /* damaged update metadata must not prevent the local fallback */ }
    const installed = saved?.installedRelease;
    if (installed && installed.version.replace(/^v/, "") === currentVersion && validateReleaseNote(installed)) return installed;
    if (saved?.latestVersion?.replace(/^v/, "") === currentVersion && saved.latestReleaseNotes?.trim()) {
      return { version: currentVersion, previousVersion: null,
        title: saved.latestReleaseTitle?.trim() || `v${currentVersion}`, notes: saved.latestReleaseNotes,
        releaseUrl: saved.releaseUrl ?? null, publishedAt: saved.publishedAt ?? null, source: "github" };
    }
    try {
      const stat = fs.statSync(this.handoffPath);
      if (stat.isFile() && stat.size <= 256 * 1024) {
        const text = fs.readFileSync(this.handoffPath, "utf8");
        const sectionStart = text.indexOf("## 近期更新记录");
        if (sectionStart >= 0) {
          const rest = text.slice(sectionStart).split(/\r?\n/);
          const headingEnd = rest.findIndex((line, index) => index > 0 && /^##\s+/.test(line));
          const section = headingEnd > 0 ? rest.slice(0, headingEnd) : rest;
          const versionPattern = new RegExp(`[（(]v${escapeRegExp(currentVersion)}[）)]`);
          const start = section.findIndex(line => /^\s*[-*+]\s+/.test(line) && versionPattern.test(line));
          if (start >= 0) {
            const lines = [section[start]];
            let blank: string[] = [];
            for (const line of section.slice(start + 1)) {
              if (!line.trim()) { blank.push(line); continue; }
              if (/^\s+/.test(line)) { lines.push(...blank, line); blank = []; continue; }
              break;
            }
            const raw = lines.join("\n").trim();
            const title = section[start].replace(/^\s*[-*+]\s+/, "").replace(versionPattern, "").replace(/[*_`]/g, "").trim();
            return { version: currentVersion, previousVersion: null, title: title || `v${currentVersion}`,
              notes: truncateUtf8(raw, 16 * 1024), releaseUrl: null, publishedAt: null, source: "local" };
          }
        }
      }
    } catch { /* optional package handoff */ }
    return { version: currentVersion, previousVersion: null, title: `v${currentVersion}`,
      notes: `当前已运行 v${currentVersion}。`, releaseUrl: null, publishedAt: null, source: "fallback" };
  }

  async checkForUpdates(): Promise<WebUiUpdateStatus> {
    if (this.applying && !this.checking) return this.getStatus();
    return this.checkLatest();
  }

  private checkLatest() {
    return this.checking ??= this.fetchRelease().finally(() => {
      this.checking = undefined;
    }).then(() => this.getStatus());
  }

  private async fetchRelease() {
    this.read();
    const lastCheckedAt = new Date().toISOString();
    try {
      const response = await this.fetchImpl(this.options.releaseApiUrl ?? api, {
        signal: AbortSignal.timeout(10_000),
        headers: { Accept: "application/vnd.github+json", "User-Agent": "pi-codex-webui/" + this.options.currentVersion },
      });
      if (!response.ok) throw new Error("GitHub HTTP " + response.status);
      const release = await response.json() as {
        tag_name: string; name?: unknown; body?: unknown; html_url?: string; published_at?: string;
        assets?: { name: string; browser_download_url?: string; digest?: string }[];
      };
      if (typeof release.tag_name !== "string" || !parseVersion(release.tag_name)) throw new Error("版本号无效");
      const asset = release.assets?.find(a => typeof a.name === "string" && a.name.endsWith(".tgz"));
      const digest = asset?.digest?.match(/^sha256:([a-f0-9]{64})$/i);
      if (asset?.digest != null && !digest) throw new Error("SHA256 格式无效");
      const optional = (value: unknown) => typeof value === "string" ? value : null;
      const title = typeof release.name === "string" ? Array.from(release.name.trim()).slice(0, 200).join("") || null : null;
      const body = typeof release.body === "string" ? release.body.trim() : "";
      const notes = body ? truncateUtf8(body, 32 * 1024, "\n\n…（内容已截断）") : null;
      this.save({ lastCheckedAt, latestVersion: release.tag_name.replace(/^v/, ""),
        releaseUrl: optional(release.html_url), publishedAt: optional(release.published_at),
        latestReleaseTitle: title, latestReleaseNotes: notes,
        assetName: asset?.name ?? null, downloadUrl: optional(asset?.browser_download_url),
        assetSha256: digest?.[1].toLowerCase() ?? null, lastError: null });
    } catch (err) {
      this.save({ lastCheckedAt, lastError: (err as Error).message, downloadUrl: null });
    }
  }

  private async download(source: string, file: string, digest: string | null) {
    let url = trustedUrl(source);
    const signal = AbortSignal.timeout(60_000);
    for (let hop = 0; hop <= 5; hop++) {
      const response = await this.fetchImpl(url.href, { redirect: "manual", signal });
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        await response.body?.cancel();
        const location = response.headers.get("location");
        if (!location) throw new Error("重定向地址缺失");
        url = trustedUrl(location, url.href);
        continue;
      }
      if (!response.ok || !response.body) throw new Error("更新包下载失败");
      const hash = createHash("sha256");
      let size = 0;
      await pipeline(response.body, async function* (chunks) {
        for await (const chunk of chunks) {
          size += chunk.byteLength;
          if (size > 20 * 1024 * 1024) throw new Error("更新包超过 20 MB");
          hash.update(chunk);
          yield chunk;
        }
      }, fs.createWriteStream(file, { mode: 0o600, flags: "wx" }), { signal });
      if (!digest) throw new Error("更新包缺少 SHA256 校验摘要");
      if (hash.digest("hex") !== digest.toLowerCase()) throw new Error("SHA256 校验失败");
      return;
    }
    throw new Error("重定向次数过多");
  }

  private async install(version: string, source: string, digest: string | null) {
    const root = this.options.releasesRootDir ?? path.dirname(this.currentDir);
    const destination = path.join(root, "v" + version);
    const rollback = path.join(this.options.rollbackRootDir ?? path.join(path.dirname(root), "rollback"),
      "webui-rollback.auto-" + Date.now());
    const original = fs.readFileSync(this.dropIn, "utf8");
    const oldScript = path.join(this.currentDir, entry);
    if (!original.includes(oldScript)) throw new Error("服务启动路径不匹配");
    await fs.promises.mkdir(root, { recursive: true });
    const temp = await fs.promises.mkdtemp(path.join(root, ".update-"));
    const archive = path.join(temp, "release.tgz");
    const staged = path.join(temp, "staged");
    try {
      await this.download(source, archive, digest);
      const { stdout } = await run("tar", ["-tzf", archive]);
      if (stdout.trimEnd().split("\n").some(name => !name.startsWith("package/") ||
          name.includes("\\") || name.split("/").includes("..") || path.isAbsolute(name))) {
        throw new Error("更新包路径无效");
      }
      const listing = await run("tar", ["-tvzf", archive]);
      if (listing.stdout.trimEnd().split("\n").some(line => !/^[-d]/.test(line) || line.includes(" link to "))) {
        throw new Error("更新包包含链接或特殊文件");
      }
      await fs.promises.mkdir(staged);
      await run("tar", ["-xzf", archive, "-C", staged, "--strip-components=1"]);
      for (const reqFile of [entry, "dist/index.js", "dist/src/server/server.js", "dist/web/index.html", "package.json"]) {
        const stat = await fs.promises.lstat(path.join(staged, reqFile)).catch(() => null);
        if (!stat?.isFile()) throw new Error(`更新包缺少必要文件：${reqFile}`);
      }
      const pkg = JSON.parse(await fs.promises.readFile(path.join(staged, "package.json"), "utf8")) as { version?: unknown };
      if (typeof pkg.version !== "string" || pkg.version.replace(/^v/, "") !== version) {
        throw new Error("更新包版本号不匹配");
      }
      await fs.promises.mkdir(rollback, { recursive: true, mode: 0o700 });
      atomicWrite(path.join(rollback, "90-release.conf"), original);
      if (fs.readFileSync(this.dropIn, "utf8") !== original) throw new Error("服务配置已变更");
      if (fs.existsSync(destination)) throw new Error("目标版本目录已存在，请先检查 releases 目录");
      fs.renameSync(staged, destination);
      try {
        atomicWrite(this.dropIn, original.replaceAll(oldScript, () => path.join(destination, entry)));
        if (!this.options.restartImpl) await run("systemctl", ["--user", "daemon-reload"]);
      } catch (err) {
        atomicWrite(this.dropIn, original);
        await fs.promises.rename(destination, staged);
        throw err;
      }
      try {
        await this.syncManagedSourceCheckouts(version);
      } catch {
        // Workspace discovery must never roll back an installed release.
      }
    } finally {
      await fs.promises.rm(temp, { recursive: true, force: true });
    }
  }

  private async syncManagedSourceCheckouts(version: string): Promise<void> {
    const pattern =
      this.options.sourceRepoRemotePattern ??
      /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)Katercong\/pi-codex-webui(?:\.git)?$/i;
    const tag = "refs/tags/v" + version.replace(/^v/, "");
    const seen = new Set<string>();
    const isInside = (root: string, target: string) => {
      const rel = path.relative(root, target);
      return !path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + path.sep);
    };
    for (const wsPath of this.options.listWorkspacePaths?.() ?? []) {
      let wsReal: string;
      try {
        wsReal = fs.realpathSync(wsPath);
      } catch {
        continue;
      }
      for (const dir of [wsPath, path.join(wsPath, "pi-codex-webui")]) {
        try {
          if (!fs.existsSync(path.join(dir, ".git"))) continue;
          const repoDir = fs.realpathSync(dir);
          if (!isInside(wsReal, repoDir)) continue;
          if (seen.has(repoDir)) continue;
          seen.add(repoDir);
          const git = (...args: string[]) =>
            run("git", ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", ...args], {
              cwd: repoDir,
              timeout: 15_000,
            });
          const remoteUrl = (await git("remote", "get-url", "origin")).stdout.trim();
          if (!pattern.test(remoteUrl)) continue;
          if ((await git("symbolic-ref", "--short", "HEAD")).stdout.trim() !== "main") continue;
          if ((await git("status", "--porcelain")).stdout.trim()) continue;
          const hasRemoteTag = await git("ls-remote", "--exit-code", "--tags", "origin", tag)
            .then(() => true, () => false);
          if (hasRemoteTag) {
            await git("fetch", "--no-tags", "--quiet", "origin", tag);
          } else {
            await git("fetch", "--no-tags", "--quiet", "origin", "refs/heads/main");
          }
          // fetch 后再次校验分支与工作区洁净度，避免期间切换分支或产生改动
          if ((await git("symbolic-ref", "--short", "HEAD")).stdout.trim() !== "main") continue;
          if ((await git("status", "--porcelain")).stdout.trim()) continue;
          await git("merge", "--ff-only", "--quiet", "FETCH_HEAD");
        } catch {
          // A failed checkout must not prevent syncing other workspaces.
        }
      }
    }
  }

  private async restart() {
    if (this.restarting || this.closed || !this.restartRequired) return;
    if (!await this.canApplyNow() || this.closed) return;
    this.restarting = true;
    try {
      if (this.options.restartImpl) return await this.options.restartImpl();
      if (this.options.applyImpl) return;
      const child = spawn("systemctl", ["--user", "restart", unit], { detached: true, stdio: "ignore" });
      child.unref();
      await new Promise<void>((resolve, reject) => {
        child.once("error", reject);
        child.once("exit", code => code === 0 ? resolve() : reject(new Error("服务重启失败")));
      });
    } finally {
      this.restarting = false;
    }
  }

  private canApplyNow() {
    return this.options.canApplyNow?.() ?? true;
  }

  async applyUpdate(expectedVersion?: string): Promise<WebUiUpdateApplyResponse> {
    if (this.applying || this.restartRequired || this.closed) {
      throw new ServerApiError("CONFLICT", "正在更新或等待重启", 409);
    }
    this.applying = true;
    try {
      if (!this.managed()) throw new ServerApiError("BAD_REQUEST", "当前环境需要手动更新", 400);
      if (!await this.canApplyNow()) {
        throw new ServerApiError("CONFLICT", "当前有正在运行的会话，请等待任务结束后再更新", 409);
      }
      if (this.checking || !this.read().downloadUrl || !(await this.getStatus()).updateAvailable) {
        await this.checkLatest();
      }
      const status = await this.getStatus();
      const { downloadUrl } = this.read();
      if (!status.updateAvailable || !status.latestVersion || !downloadUrl) {
        throw new ServerApiError("BAD_REQUEST", status.lastError || "没有可用的更新包", 400);
      }
      if (expectedVersion && status.latestVersion !== expectedVersion.replace(/^v/, "")) {
        throw new ServerApiError("CONFLICT", `目标版本已变更为 v${status.latestVersion}，请重新确认`, 409);
      }
      if (!status.assetSha256) {
        throw new ServerApiError("BAD_REQUEST", "更新包缺少 SHA256 校验摘要，已拒绝安装", 400);
      }
      trustedUrl(downloadUrl);
      if (this.options.applyImpl) await this.options.applyImpl({ ...status, downloadUrl });
      else await this.install(status.latestVersion, downloadUrl, status.assetSha256);
      this.restartRequired = true;
      const latestReleaseNotes = status.latestReleaseNotes;
      const installedRelease: WebUiReleaseNote = {
        version: status.latestVersion,
        previousVersion: this.options.currentVersion.replace(/^v/, ""),
        title: status.latestReleaseTitle || `v${status.latestVersion}`,
        notes: latestReleaseNotes || `已更新至 v${status.latestVersion}。`,
        releaseUrl: status.releaseUrl,
        publishedAt: status.publishedAt,
        source: latestReleaseNotes ? "github" : "fallback",
      };
      this.save({ lastUpdatedAt: new Date().toISOString(), lastError: null, installedRelease });
      if (!this.closed) {
        this.restartTimer = setTimeout(() => {
          void this.restart().catch(err => {
            try { this.save({ lastError: String(err) }); } catch { /* 保留损坏的配置 */ }
          });
        }, 400);
        this.restartTimer.unref();
      }
    } catch (err) {
      if (!(err instanceof ServerApiError)) this.save({ lastError: (err as Error).message });
      throw err;
    } finally {
      this.applying = false;
    }
    return { ok: true, status: await this.getStatus(), message: "更新已安装，等待服务重启" };
  }

  async tick() {
    if (this.closed || this.applying || this.checking) return;
    if (this.restartRequired) {
      await this.restart();
      return;
    }
    const config = await this.getStatus();
    if (!config.checkEnabled || (config.lastCheckedAt &&
        Date.now() - Date.parse(config.lastCheckedAt) < config.intervalHours * 3600_000)) return;
    const status = await this.checkForUpdates();
    if (!status.lastError && status.checkEnabled && status.autoApply && status.canSelfUpdate &&
        status.updateAvailable && await this.canApplyNow() && !this.closed) await this.applyUpdate();
  }

  close() {
    this.closed = true;
    clearTimeout(this.restartTimer);
  }
}
