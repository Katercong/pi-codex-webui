import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { FeedbackService, sanitizeSecretText } from "../src/server/feedback-service.js";
import { Resources } from "../src/server/resources.js";
import { PathGuard } from "../src/server/path-guard.js";
import { createWebUiServer } from "../src/server/server.js";

describe("feedback API and plugin update API", () => {
  it("supports feedback CRUD with secret redaction", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "pi-webui-feedback-"));
    const agentDir = path.join(tmp, "agent");
    const server = await createWebUiServer({ host: "127.0.0.1", port: 0, agentDir });
    try {
      const createdRes = await fetch(`${server.url}/api/feedback`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          category: "bug",
          title: "状态栏被图片顶出",
          description: "连续读图后底部状态不可见",
          steps: "上传多张图并执行工具",
          includeDiagnostics: true,
          diagnostics: {
            version: "0.10.0",
            modelId: "test-model",
            thinkingLevel: "medium",
            connectionState: "connected",
            workerStatus: "running",
            viewport: "1440×900",
            userAgent: "TestAgent",
            recentError: "Authorization: Bearer super_secret_tok api_key=abc123 sk-1234567890abcdef",
          },
        }),
      });
      assert.equal(createdRes.status, 201);
      const created = await createdRes.json();
      assert.equal(created.title, "状态栏被图片顶出");
      assert.equal(created.diagnostics.recentError.includes("super_secret_tok"), false);
      assert.equal(created.diagnostics.recentError.includes("sk-1234567890abcdef"), false);
      assert.equal(created.diagnostics.recentError.includes("abc123"), false);

      const listRes = await fetch(`${server.url}/api/feedback`);
      assert.equal(listRes.status, 200);
      const list = await listRes.json();
      assert.equal(list.total, 1);
      assert.equal(list.items[0].id, created.id);

      const delRes = await fetch(`${server.url}/api/feedback/${encodeURIComponent(created.id)}`, {
        method: "DELETE",
      });
      assert.equal(delRes.status, 200);
      const listAfter = await (await fetch(`${server.url}/api/feedback`)).json();
      assert.equal(listAfter.total, 0);
    } finally {
      await server.close();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it("checks and applies plugin updates while preserving custom names, disabled state, and trust gates", async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "pi-webui-updates-"));
    const agentDir = path.join(tmp, "agent");
    const wsDir = path.join(tmp, "workspace");
    await fs.mkdir(agentDir, { recursive: true });
    await fs.mkdir(path.join(wsDir, ".pi"), { recursive: true });

    const oldGit = "git:github.com/example/demo@1111111111111111111111111111111111111111";
    const newGit = "git:github.com/example/demo@2222222222222222222222222222222222222222";
    const oldNpm = "npm:demo-skill@1.0.0";
    const newNpm = "npm:demo-skill@1.2.0";

    await fs.writeFile(
      path.join(agentDir, "settings.json"),
      JSON.stringify(
        {
          packages: [
            oldGit,
            {
              source: oldNpm,
              webuiGroup: "skill",
              webuiDisabled: oldNpm,
              extensions: [],
              skills: [],
              themes: [],
              prompts: [],
            },
          ],
          webuiPackageNames: { [oldGit]: "我的演示插件" },
        },
        null,
        2,
      ),
    );
    await fs.writeFile(
      path.join(wsDir, ".pi", "settings.json"),
      JSON.stringify({ packages: [oldGit] }, null, 2),
    );

    const installedCalls: string[][] = [];
    const server = await createWebUiServer({
      host: "127.0.0.1",
      port: 0,
      agentDir,
      resourcesOptions: {
        resolveLatest: async (spec) => {
          if (spec.kind === "git") return { latestSource: newGit, latestVersion: "2222222" };
          if (spec.kind === "npm") return { latestSource: newNpm, latestVersion: "1.2.0" };
          return null;
        },
        runPi: async (args) => {
          installedCalls.push(args);
        },
      },
    });

    try {
      const wsRes = await fetch(`${server.url}/api/workspaces`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: wsDir }),
      });
      assert.equal(wsRes.status, 201);
      const realWs = (await wsRes.json()).path;

      // Default auto-update config persists
      const cfg0 = await (await fetch(`${server.url}/api/extensions/auto-update`)).json();
      assert.equal(cfg0.checkEnabled, true);
      assert.equal(cfg0.autoApply, false);

      // Turning on autoApply requires confirm header
      const unconfirmedCfg = await fetch(`${server.url}/api/extensions/auto-update`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ autoApply: true }),
      });
      assert.equal(unconfirmedCfg.status, 400);

      const confirmedCfg = await fetch(`${server.url}/api/extensions/auto-update`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Webui-Action": "confirm" },
        body: JSON.stringify({ autoApply: true, intervalHours: 6 }),
      });
      assert.equal(confirmedCfg.status, 200);
      assert.equal((await confirmedCfg.json()).intervalHours, 6);

      // Untrusted project refuses apply with 403 and returns unsupported on check
      const projCheck = await (
        await fetch(`${server.url}/api/extensions/updates/check`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ cwd: realWs }),
        })
      ).json();
      assert.equal(projCheck.updateCount, 0);
      assert.equal(projCheck.items[0].status, "unsupported");

      const projApplyDenied = await fetch(`${server.url}/api/extensions/updates/apply`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Webui-Action": "confirm" },
        body: JSON.stringify({ cwd: realWs }),
      });
      assert.equal(projApplyDenied.status, 403);

      // Global check detects both updates
      const checkRes = await fetch(`${server.url}/api/extensions/updates/check`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      assert.equal(checkRes.status, 200);
      const checked = await checkRes.json();
      assert.equal(checked.updateCount, 2);

      for (const ids of [[], [" ", null, 42]]) {
        const response = await fetch(`${server.url}/api/extensions/updates/apply`, {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Webui-Action": "confirm" },
          body: JSON.stringify({ ids }),
        });
        assert.equal(response.status, 200);
        const result = await response.json();
        assert.equal(result.updatedCount, 0);
        assert.equal(result.failedCount, 0);
        assert.deepEqual(result.results, []);
        assert.equal(installedCalls.length, 0);
      }

      // Global apply updates both, preserves custom name & skill/disabled metadata
      const applyRes = await fetch(`${server.url}/api/extensions/updates/apply`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Webui-Action": "confirm" },
        body: JSON.stringify({}),
      });
      assert.equal(applyRes.status, 200);
      const applied = await applyRes.json();
      assert.equal(applied.updatedCount, 2);
      assert.equal(installedCalls.length, 2);

      const saved = JSON.parse(await fs.readFile(path.join(agentDir, "settings.json"), "utf8"));
      assert.equal(saved.packages.length, 2);
      assert.equal(saved.packages[0], newGit);
      assert.equal(saved.webuiPackageNames[newGit], "我的演示插件");
      assert.equal(saved.webuiPackageNames[oldGit], undefined);
      assert.equal(saved.packages[1].source, newNpm);
      assert.equal(saved.packages[1].webuiGroup, "skill");
      assert.equal(saved.packages[1].webuiDisabled, newNpm);
    } finally {
      await server.close();
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});

it("redacts JSON secrets without breaking escaped values or adjacent fields", () => {
  for (const key of ["apiKey", "access_token", "api_key", "token", "secret", "password"]) {
    const raw = JSON.stringify({ [key]: 'abc "def", ghi', ok: true });
    assert.deepEqual(JSON.parse(sanitizeSecretText(raw)), { [key]: "[已脱敏]", ok: true });
  }
  assert.equal(sanitizeSecretText("token=abc AIza1234567890abcdef"), "token=[已脱敏] AIza[已脱敏]");
  assert.equal(sanitizeSecretText('password="sensitiveValue'), 'password="[已脱敏]"');
  assert.equal(sanitizeSecretText("api_key='truncatedVal"), "api_key='[已脱敏]'");
  assert.equal(sanitizeSecretText("password=abc]private"), "password=[已脱敏]");
  assert.equal(sanitizeSecretText("secret=foo}bar"), "secret=[已脱敏]");
  assert.equal(sanitizeSecretText('password="sensitiveValue\\'), 'password="[已脱敏]"');
  assert.equal(sanitizeSecretText("api_key='sensitiveValue\\"), "api_key='[已脱敏]'");
});

it("blocks feedback writes on corrupt or unreadable storage", async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "feedback-store-"));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const service = new FeedbackService(tmp);
  const file = path.join(tmp, "feedback", "items.json");
  await fs.mkdir(path.dirname(file));
  const error = { code: "INTERNAL_ERROR", statusCode: 500 };
  for (const raw of ["[", "{}"]) {
    await fs.writeFile(file, raw);
    await assert.rejects(service.create({ category: "bug", title: "a", description: "b" }, "test"), error);
    await assert.rejects(service.remove("id"), error);
    assert.equal(await fs.readFile(file, "utf8"), raw);
  }
  await fs.unlink(file);
  await fs.mkdir(file);
  await assert.rejects(service.list(), error);
});

it("locks before scope lookup, guards each install and persists independent scope counts", async (t) => {
  const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "updates-lock-")));
  t.after(() => fs.rm(tmp, { recursive: true, force: true }));
  const root = path.join(tmp, "project");
  await fs.mkdir(path.join(root, ".pi"), { recursive: true });
  await fs.writeFile(path.join(tmp, "trust.json"), JSON.stringify({ [root]: true }));
  for (const folder of [tmp, path.join(root, ".pi")]) {
    await fs.writeFile(path.join(folder, "settings.json"), JSON.stringify({ packages: ["npm:a@1.0.0", "npm:b@1.0.0"] }));
  }
  let installs = 0;
  const guard = new PathGuard([root]);
  const resources = new Resources(tmp, guard, {
    resolveLatest: async (spec) => spec.kind === "npm"
      ? { latestSource: `npm:${spec.pkg}@2.0.0`, latestVersion: "2.0.0" }
      : null,
    runPi: async () => { installs++; },
  });
  await Promise.all([resources.checkUpdates(), resources.checkUpdates(root)]);
  const config = await resources.setAutoUpdateConfig({ autoApply: true });
  assert.equal(config.availableCount, 4);
  assert.equal("availableByScope" in config, false);
  assert.deepEqual((await resources.applyUpdates({ ids: [] })).results, []);
  assert.equal(installs, 0);
  const first = resources.applyUpdates({ auto: true, canContinue: () => installs === 0 });
  await assert.rejects(resources.applyUpdates({}), { code: "CONFLICT" });
  assert.equal((await first).updatedCount, 1);
  assert.equal(installs, 1);
  const reopened = new Resources(tmp, guard);
  assert.equal((await reopened.getAutoUpdateConfig()).availableCount, 3);
  await reopened.pruneUpdateScopes([]);
  assert.equal((await reopened.getAutoUpdateConfig()).availableCount, 1);

  // Legacy config migration preserves availableCount without availableByScope
  const legacyDir = await fs.mkdtemp(path.join(os.tmpdir(), "updates-legacy-"));
  t.after(() => fs.rm(legacyDir, { recursive: true, force: true }));
  await fs.writeFile(
    path.join(legacyDir, "webui-plugin-updates.json"),
    JSON.stringify({ checkEnabled: true, autoApply: false, intervalHours: 12, availableCount: 5 }),
  );
  const legacyRes = new Resources(legacyDir, new PathGuard([]));
  const updatedLegacy = await legacyRes.setAutoUpdateConfig({ intervalHours: 6 });
  assert.equal(updatedLegacy.availableCount, 5);
  assert.equal(updatedLegacy.intervalHours, 6);

  await fs.writeFile(path.join(legacyDir, "settings.json"), JSON.stringify({ packages: ["npm:a@1.0.0"] }));
  const legacyPartial = new Resources(legacyDir, new PathGuard([]), {
    resolveLatest: async () => ({ latestSource: "npm:a@2.0.0", latestVersion: "2.0.0" }),
    runPi: async () => {},
  });
  assert.equal((await legacyPartial.applyUpdates({})).updatedCount, 1);
  assert.equal((await legacyPartial.getAutoUpdateConfig()).availableCount, 4);

  // Fresh install records failed updates even before any prior checkUpdates call
  const freshDir = await fs.mkdtemp(path.join(os.tmpdir(), "updates-fresh-"));
  t.after(() => fs.rm(freshDir, { recursive: true, force: true }));
  await fs.writeFile(path.join(freshDir, "settings.json"), JSON.stringify({ packages: ["npm:fail@1.0.0"] }));
  const freshRes = new Resources(freshDir, new PathGuard([]), {
    resolveLatest: async () => ({ latestSource: "npm:fail@2.0.0", latestVersion: "2.0.0" }),
    runPi: async () => {
      throw new Error("install failed");
    },
  });
  assert.equal((await freshRes.applyUpdates({})).failedCount, 1);
  assert.equal((await freshRes.getAutoUpdateConfig()).availableCount, 1);

  // Version lookup error does NOT count as an available update
  const errDir = await fs.mkdtemp(path.join(os.tmpdir(), "updates-lookup-err-"));
  t.after(() => fs.rm(errDir, { recursive: true, force: true }));
  await fs.writeFile(path.join(errDir, "settings.json"), JSON.stringify({ packages: ["npm:offline@1.0.0"] }));
  const errRes = new Resources(errDir, new PathGuard([]), {
    resolveLatest: async () => {
      throw new Error("network down");
    },
  });
  assert.equal((await errRes.applyUpdates({})).failedCount, 1);
  assert.equal((await errRes.getAutoUpdateConfig()).availableCount, 0);
});
