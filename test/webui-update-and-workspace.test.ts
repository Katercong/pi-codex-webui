import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { WorkerPool } from "../src/server/worker-pool.js";
import { SessionIndex } from "../src/server/session-index.js";
import { createWebUiServer } from "../src/server/server.js";
import { compareSemver, WebUiUpdateService } from "../src/server/webui-update-service.js";

async function fixture(t: TestContext) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "webui-update-")));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

const currentVersion = "0.13.1";
const download = "https://github.com/example/update.tgz";
const published = "2026-12-28T00:00:00Z";
function mockFetch(bytes = Buffer.from("archive"), digest = createHash("sha256").update(bytes).digest("hex")): typeof fetch {
  return async (input, init) => {
    if (String(input) === download) {
      assert.equal(init?.redirect, "manual");
      return new Response(new Uint8Array(bytes));
    }
    assert.equal(String(input), "https://api.github.com/repos/Katercong/pi-codex-webui/releases/latest");
    assert.equal(new Headers(init?.headers).get("User-Agent"), "pi-codex-webui/" + currentVersion);
    return Response.json({ tag_name: "v0.14.0", name: "  v0.14.0 更新  ", body: "修复若干问题。", html_url: "https://github.com/example", published_at: published,
      assets: [{ name: "other.zip" }, { name: "update.tgz", browser_download_url: download, digest: "sha256:" + digest }] });
  };
}

test("workspace aliases survive registration and session drafts", async t => {
  const cwd = await fixture(t);
  const index = new SessionIndex(cwd);
  try {
    index.registerWorkspace(cwd);
    assert.equal(index.renameWorkspace(cwd, "  项\x00目\x7f ")?.name, "项目");
    assert.equal(index.registerWorkspace(cwd).name, "项目");
    await index.createSessionDraft({ cwd });
    assert.equal(index.listWorkspaces()[0].name, "项目");
    const reset = index.renameWorkspace(cwd, "  ");
    assert.equal(reset?.name, path.basename(cwd));
    assert.equal(reset?.sessionCount, 1);
    index.hideWorkspace(cwd);
    assert.equal(index.renameWorkspace(cwd, "隐藏"), null);
  } finally {
    index.close();
  }
});

test("strict numeric versions and prereleases", () => {
  for (const [a, b] of [["v1.10.0", "1.9.99"], ["1.0.0", "1.0.0-rc.1"], ["1.0.0-rc.10", "1.0.0-rc.2"],
    ["9007199254740993.0.0", "9007199254740992.0.0"]]) {
    assert.equal(compareSemver(a, b), 1);
    assert.equal(compareSemver(b, a), -1);
  }
  for (const invalid of ["v9", "01.0.0", "9.0.0/evil", "9.0.0-01"]) assert.equal(compareSemver(invalid, "1.0.0"), 0);
});

test("release metadata, manual mode and corrupt config protection", async t => {
  const agentDir = await fixture(t);
  const service = new WebUiUpdateService({ agentDir, currentVersion, fetchImpl: mockFetch() });
  const checking = service.checkForUpdates();
  assert.equal((await service.getStatus()).state, "checking");
  const result = await checking;
  assert.equal(result.latestVersion, "0.14.0");
  assert.equal(result.assetName, "update.tgz");
  assert.equal(result.publishedAt, published);
  assert.equal(result.state, "updateAvailable");
  assert.equal(result.releaseUrl, "https://github.com/example");
  assert.equal(result.latestReleaseTitle, "v0.14.0 更新");
  assert.equal(result.latestReleaseNotes, "修复若干问题。");
  assert.match(result.assetSha256!, /^[a-f0-9]{64}$/);
  await assert.rejects(service.applyUpdate(), { statusCode: 400 });
  const file = path.join(agentDir, "webui-self-update.json");
  assert.equal((await fs.stat(file)).mode & 0o777, 0o600);
  await fs.writeFile(file, "{");
  await assert.rejects(service.updateConfig({ autoApply: true }));
  await assert.rejects(service.checkForUpdates());
  assert.equal(await fs.readFile(file, "utf8"), "{");
});

test("workspace and update HTTP routes enforce validation, confirmation and busy checks", async t => {
  const agentDir = await fixture(t);
  let busy = true, applied = 0;
  const workerPool = new WorkerPool();
  const metrics = workerPool.getSystemMetrics.bind(workerPool);
  workerPool.getSystemMetrics = () => ({
    ...metrics(),
    workers: busy ? [{ sessionId: "busy", cwd: agentDir, title: "test", status: "running",
      lastActiveAt: new Date().toISOString(), idleSec: 0, rssBytes: null, pendingUiCount: 0 }] : [],
  });
  const server = await createWebUiServer({ agentDir, workerPool, port: 0, version: currentVersion,
    webUiUpdateOptions: { fetchImpl: mockFetch(), applyImpl: () => { applied++; } } });
  t.after(() => server.close());
  const post = (route: string, body: object, confirm = false) => fetch(new URL("/api/" + route, server.url), {
    method: "POST", body: JSON.stringify(body),
    headers: { "Content-Type": "application/json", ...(confirm ? { "X-Webui-Action": "confirm" } : {}) },
  });
  const mkdir = (name: string) => post("workspaces/mkdir", { parentPath: agentDir, name });
  for (const name of ["../a", "a/b", ".", "", "a:b", "..", "a\\b", "x\n", "a".repeat(121)]) {
    assert.equal((await mkdir(name)).status, 400, name);
  }
  const made = await mkdir(" demo ");
  assert.equal(made.status, 201);
  const dir = path.join(agentDir, "demo");
  assert.deepEqual(await made.json(), { path: dir, parent: agentDir, name: "demo" });
  assert.equal((await mkdir("demo")).status, 409);
  await fs.symlink(dir, path.join(agentDir, "link"));
  assert.equal((await mkdir("link")).status, 403);
  const rename = () => post("workspaces/rename", { path: dir, name: "别名" });
  assert.equal((await rename()).status, 404);
  assert.equal((await post("workspaces", { path: dir })).status, 201);
  const renamed = await rename();
  assert.equal(renamed.status, 200);
  assert.equal((await renamed.json() as { name: string }).name, "别名");
  const base = "system/webui-update";
  assert.equal((await fetch(new URL("/api/" + base, server.url))).status, 200);
  const releaseNotesResponse = await fetch(new URL("/api/system/release-notes", server.url));
  assert.equal(releaseNotesResponse.status, 200);
  const releaseNotes = await releaseNotesResponse.json() as { version: string; source: string };
  assert.equal(releaseNotes.version, currentVersion);
  assert.ok(["github", "local", "fallback"].includes(releaseNotes.source));
  assert.equal((await post(base, { autoApply: true })).status, 400);
  assert.equal((await post(base, { autoApply: true }, true)).status, 200);
  assert.equal((await post(base + "/check", {})).status, 200);
  assert.equal((await post(base + "/apply", {})).status, 400);
  assert.equal((await post(base + "/apply", {}, true)).status, 409);
  busy = false;
  assert.equal((await post(base + "/apply", {}, true)).status, 200);
  assert.equal(applied, 1);
});

async function managedFixture(t: TestContext) {
  const agentDir = await fixture(t);
  const releasesRootDir = path.join(agentDir, "releases");
  const rollbackRootDir = path.join(agentDir, "rollback");
  const dropInPath = path.join(agentDir, "90-release.conf");
  const script = "bin/pi-codex-webui.mjs";
  const entryScriptPath = path.join(releasesRootDir, "old", script);
  const unit = "[Service]\nUMask=0077\nExecStart=/usr/bin/node " + entryScriptPath + " --host localhost --port 5174 --no-open\n";
  await fs.writeFile(dropInPath, unit);
  await fs.mkdir(path.join(agentDir, "package/bin"), { recursive: true });
  await fs.mkdir(path.join(agentDir, "package/dist/src/server"), { recursive: true });
  await fs.mkdir(path.join(agentDir, "package/dist/web"), { recursive: true });
  await fs.writeFile(path.join(agentDir, "package", script), "// fixture");
  await fs.writeFile(path.join(agentDir, "package/dist/index.js"), "// fixture");
  await fs.writeFile(path.join(agentDir, "package/dist/src/server/server.js"), "// fixture");
  await fs.writeFile(path.join(agentDir, "package/dist/web/index.html"), "<!doctype html>");
  await fs.writeFile(path.join(agentDir, "package/package.json"), JSON.stringify({ version: "0.14.0" }));
  const bytes = execFileSync("tar", ["-czf", "-", "-C", agentDir, "package"], { env: { ...process.env, COPYFILE_DISABLE: "1" } });
  return { agentDir, releasesRootDir, rollbackRootDir, entryScriptPath, dropInPath, bytes, unit };
}

test("managed installation validates digest, backs up unit and defers a busy restart", async t => {
  const { agentDir, releasesRootDir, rollbackRootDir, entryScriptPath, dropInPath, bytes, unit } = await managedFixture(t);
  let busy = false, restarted = false;
  const options = { agentDir, currentVersion, releasesRootDir, rollbackRootDir, entryScriptPath, dropInPath,
    canApplyNow: () => !busy, restartImpl: () => { restarted = true; } };
  const redirected = new WebUiUpdateService({ ...options, fetchImpl: async (url, init) =>
    String(url) === download ? Response.redirect("https://github.com.invalid/archive", 302) : mockFetch()(url, init) });
  await assert.rejects(redirected.applyUpdate(), /不受信任/);
  const bad = new WebUiUpdateService({ ...options, fetchImpl: mockFetch(bytes, "0".repeat(64)) });
  await bad.checkForUpdates();
  await assert.rejects(bad.applyUpdate(), /SHA256/);
  assert.equal(await fs.readFile(dropInPath, "utf8"), unit);
  const service = new WebUiUpdateService({ ...options, fetchImpl: mockFetch(bytes) });
  await service.checkForUpdates();
  const applying = service.applyUpdate();
  await assert.rejects(service.applyUpdate(), { statusCode: 409 });
  const result = await applying;
  busy = true;
  assert.equal(result.status.state, "restartRequired");
  assert.deepEqual(result.status.installedRelease, {
    version: "0.14.0", previousVersion: currentVersion, title: "v0.14.0 更新", notes: "修复若干问题。",
    releaseUrl: "https://github.com/example", publishedAt: published, source: "github",
  });
  assert.ok(result.status.lastUpdatedAt);
  assert.equal(await fs.readFile(dropInPath, "utf8"), unit.replace("/old/", "/v0.14.0/"));
  const [backup] = await fs.readdir(rollbackRootDir);
  assert.equal(await fs.readFile(path.join(rollbackRootDir, backup, "90-release.conf"), "utf8"), unit);
  await delay(480);
  assert.equal(restarted, false);
  // Once workers become idle, subsequent tick retries the deferred restart
  busy = false;
  await service.tick();
  assert.equal(restarted, true);
  // Reject expectedVersion mismatch
  const mismatchSvc = new WebUiUpdateService({ ...options, fetchImpl: mockFetch(bytes) });
  await mismatchSvc.checkForUpdates();
  await assert.rejects(mismatchSvc.applyUpdate("9.9.9"), { statusCode: 409 });
});

test("release metadata truncates UTF-8 safely and preserves the package title", async t => {
  const agentDir = await fixture(t);
  const longBody = "🧪".repeat(10_000);
  const service = new WebUiUpdateService({ agentDir, currentVersion, fetchImpl: async () => Response.json({
    tag_name: "v0.14.0", name: "  " + "标题".repeat(150) + "  ", body: longBody, assets: [],
  }) });
  const status = await service.checkForUpdates();
  assert.equal(status.latestReleaseTitle?.length, 200);
  assert.equal(status.latestReleaseTitle?.trim(), status.latestReleaseTitle);
  assert.ok(status.latestReleaseNotes?.endsWith("\n\n…（内容已截断）"));
  assert.ok(Buffer.byteLength(status.latestReleaseNotes!, "utf8") <= 32 * 1024);
  assert.doesNotMatch(status.latestReleaseNotes!, /�/);
});

test("release notes fall back from installed snapshot to latest release, HANDOFF and built-in text", async t => {
  const agentDir = await fixture(t);
  const handoffPath = path.join(agentDir, "HANDOFF.md");
  const configPath = path.join(agentDir, "webui-self-update.json");
  const service = new WebUiUpdateService({ agentDir, currentVersion, handoffPath });
  const base = { checkEnabled: true, autoApply: false, intervalHours: 12 };
  await fs.writeFile(handoffPath, ["# Handoff", "## 近期更新记录", "- **本地更新标题** (v0.13.1)",
    "  - 第一条说明", "  - 第二条说明", "- 其他版本 (v0.14.0)", "  - 不应混入", "## 后续章节", "正文"].join("\n"));
  const fallback = () => service.getCurrentReleaseNote();
  await fs.writeFile(configPath, JSON.stringify({ ...base, latestVersion: "0.14.0", latestReleaseTitle: "远端标题",
    latestReleaseNotes: "远端说明", installedRelease: { version: "v0.13.1", previousVersion: "0.13.0",
      title: "已安装标题", notes: "已安装说明", releaseUrl: null, publishedAt: null, source: "local" } }));
  assert.deepEqual(fallback(), { version: "v" + currentVersion, previousVersion: "0.13.0", title: "已安装标题", notes: "已安装说明",
    releaseUrl: null, publishedAt: null, source: "local" });
  await fs.writeFile(configPath, JSON.stringify({ ...base, latestVersion: "v0.13.1", latestReleaseTitle: "远端标题",
    latestReleaseNotes: "远端说明", releaseUrl: "https://github.com/example", publishedAt: published, installedRelease: null }));
  assert.deepEqual(fallback(), { version: currentVersion, previousVersion: null, title: "远端标题", notes: "远端说明",
    releaseUrl: "https://github.com/example", publishedAt: published, source: "github" });
  await fs.writeFile(configPath, JSON.stringify({ ...base, latestVersion: "0.14.0", installedRelease: null }));
  const local = fallback();
  assert.equal(local.source, "local");
  assert.equal(local.title, "本地更新标题");
  assert.match(local.notes, /第一条说明/);
  assert.match(local.notes, /第二条说明/);
  assert.doesNotMatch(local.notes, /不应混入/);
  await fs.rm(handoffPath);
  assert.deepEqual(fallback(), { version: currentVersion, previousVersion: null, title: "v0.13.1",
    notes: "当前已运行 v0.13.1。", releaseUrl: null, publishedAt: null, source: "fallback" });
});

test("old update config remains readable while invalid new fields cannot be overwritten", async t => {
  const agentDir = await fixture(t);
  const service = new WebUiUpdateService({ agentDir, currentVersion });
  const file = path.join(agentDir, "webui-self-update.json");
  await fs.writeFile(file, JSON.stringify({ checkEnabled: true, autoApply: false, intervalHours: 12, latestVersion: "0.13.1" }));
  assert.equal((await service.getStatus()).latestVersion, "0.13.1");
  await service.updateConfig({ autoApply: true });
  const valid = JSON.parse(await fs.readFile(file, "utf8"));
  assert.equal(valid.autoApply, true);
  assert.equal(Object.hasOwn(valid, "installedRelease"), false);
  const corrupt = JSON.stringify({ ...valid, latestReleaseNotes: 42 });
  await fs.writeFile(file, corrupt);
  await assert.rejects(service.updateConfig({ autoApply: false }));
  assert.equal(await fs.readFile(file, "utf8"), corrupt);
  const invalidRelease = JSON.stringify({ ...valid, installedRelease: { version: "0.13.1", title: "bad", notes: "bad",
    previousVersion: null, releaseUrl: null, publishedAt: null, source: "unknown" } });
  await fs.writeFile(file, invalidRelease);
  await assert.rejects(service.checkForUpdates());
  assert.equal(await fs.readFile(file, "utf8"), invalidRelease);
});

test("managed updates fast-forward only clean main source checkouts to the release tag", async t => {
  const { bytes, unit, ...options } = await managedFixture(t);
  const root = options.agentDir;
  const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
  const remote = pathToFileURL(path.join(root, "pi-codex-webui.git")).href;
  git(root, "init", "--quiet", "--bare", "-b", "main", "pi-codex-webui.git");
  git(root, "init", "--quiet", "-b", "main", "source");
  const source = path.join(root, "source");
  const commit = (message: string) => git(source, "-c", "user.name=Test", "-c", "user.email=test@example.com",
    "commit", "--no-gpg-sign", "--allow-empty", "-qm", message);
  commit("base");
  git(source, "push", "--quiet", remote, "main");
  const clone = (name: string) => {
    git(root, "clone", "--quiet", remote, name);
    return path.join(root, name);
  };
  const clean = clone("clean");
  const child = clone("parent/pi-codex-webui");
  const dirty = clone("dirty");
  const branch = clone("branch");
  const unrelated = clone("unrelated");
  const base = git(clean, "rev-parse", "HEAD");
  await fs.writeFile(path.join(dirty, "local"), "keep");
  git(branch, "checkout", "-qb", "feature");
  commit("release");
  const release = git(source, "rev-parse", "HEAD");
  git(source, "tag", "v0.14.0");
  commit("next");
  git(source, "push", "--quiet", "--tags", remote, "main");
  git(root, "clone", "--quiet", "--bare", remote, "other.git");
  git(unrelated, "remote", "set-url", "origin", pathToFileURL(path.join(root, "other.git")).href);

  const service = new WebUiUpdateService({ ...options, currentVersion, fetchImpl: mockFetch(bytes),
    restartImpl: () => {}, sourceRepoRemotePattern: /pi-codex-webui/,
    listWorkspacePaths: () => [dirty, branch, unrelated, clean, path.dirname(child)],
  });
  t.after(() => service.close());
  await service.checkForUpdates();
  assert.equal((await service.applyUpdate()).status.state, "restartRequired");
  for (const repo of [clean, child]) assert.equal(git(repo, "rev-parse", "HEAD"), release);
  for (const repo of [dirty, branch, unrelated]) {
    assert.equal(git(repo, "rev-parse", "HEAD"), base);
    assert.equal(git(repo, "rev-parse", "origin/main"), base);
  }
  assert.equal(await fs.readFile(path.join(dirty, "local"), "utf8"), "keep");
  assert.equal(git(branch, "symbolic-ref", "--short", "HEAD"), "feature");
});

test("periodic checks honor settings, elapsed interval and automatic installation", async t => {
  const agentDir = await fixture(t);
  let checked = 0, applied = 0;
  const service = new WebUiUpdateService({ agentDir, currentVersion,
    fetchImpl: async (...args) => { checked++; return mockFetch()(...args); },
    applyImpl: () => { applied++; },
  });
  t.after(() => service.close());
  await service.updateConfig({ checkEnabled: false, autoApply: true });
  await service.tick();
  assert.equal(checked, 0);
  await service.updateConfig({ checkEnabled: true, autoApply: false });
  await service.tick();
  await service.tick();
  assert.equal(checked, 1);
  assert.equal(applied, 0);
  await service.updateConfig({ autoApply: true });
  const file = path.join(agentDir, "webui-self-update.json");
  const previous = JSON.parse(await fs.readFile(file, "utf8"));
  await fs.writeFile(file, JSON.stringify({ ...previous, lastCheckedAt: new Date(0).toISOString() }));
  await service.tick();
  assert.equal(checked, 2);
  assert.equal(applied, 1);
});

test("module entry outside the package finds the local HANDOFF", async t => {
  const agentDir = await fixture(t);
  const { version } = JSON.parse(await fs.readFile("package.json", "utf8"));
  const service = new WebUiUpdateService({ agentDir, currentVersion: version,
    entryScriptPath: path.join(agentDir, "scripts", "embed.mjs") });
  assert.equal(service.getCurrentReleaseNote().source, "local");
});
