import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  extractSemver,
  evaluatePiCompatibility,
} from "../src/server/rpc-client.js";
import {
  PiRuntimeService,
  validatePiTargetVersion,
  formatPiInstallError,
} from "../src/server/pi-runtime-service.js";
import { GeminiPurgeService } from "../src/server/gemini-purge-service.js";
import { PathGuard } from "../src/server/path-guard.js";
import { Resources } from "../src/server/resources.js";
import { createWebUiServer } from "../src/server/server.js";
import {
  readSwarmConfig,
  writeSwarmConfig,
} from "../src/server/swarm-config.js";
import { PI_GEMINI_PURGE_SOURCE as source } from "../src/shared/system.js";

function fixture(t: TestContext) {
  const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "runtime-"));
  t.after(() => fs.rmSync(agentDir, { recursive: true, force: true }));
  let version: string | null = "1.11.0";
  const calls: string[] = [];
  const runtime = {
    agentDir,
    resolveLaunchFn: () => null,
    checkAvailabilityFn: async () => ({
      piAvailable: !!version,
      piVersion: version,
    }),
    fetchLatestVersionFn: async () => "1.13.0",
    runNpmInstallFn: async (v: string) => {
      calls.push(v);
      version = v === "latest" ? "1.13.0" : v;
    },
  };
  const settings = path.join(agentDir, "settings.json");
  const pinned = source + "@" + "a".repeat(40);
  const resourcesOptions = {
    resolveSourceFn: async (s: string) => {
      assert.equal(s, source);
      return pinned;
    },
    runPi: async (args: string[]) => {
      const [op] = args;
      assert.deepEqual(args, [op, pinned, "--no-approve"]);
      calls.push(op);
      fs.writeFileSync(
        settings,
        JSON.stringify({
          packages: op === "install" ? [pinned] : [],
          other: true,
        }),
      );
    },
  };
  return {
    agentDir,
    runtime,
    resourcesOptions,
    calls,
    settings,
    setVersion: (v: string | null) => {
      version = v;
    },
  };
}
test("版本与兼容下限", () => {
  for (const s of [
    "1.12.0",
    "pi v1.12.0",
    "@earendil-works/pi-coding-agent/1.12.0",
  ])
    assert.equal(extractSemver(s), "1.12.0");
  for (const [piVersion, reason] of [
    [null, "missing"],
    ["bad", "error"],
    ["1.11.0", "outdated"],
    ["1.12.0-beta.1", "outdated"],
    ["1.12.0", "ok"],
    ["1.13.0", "ok"],
  ] as const) {
    const value = evaluatePiCompatibility({
      piVersion,
      piAvailable: !!piVersion,
    });
    assert.equal(value.reason, reason);
    assert.equal(value.piCompatible, reason === "ok");
  }
});
test("拒绝注入与非法版本，识别 npm 错误", () => {
  for (const bad of [
    "-g",
    "--registry=x",
    "1.2.3;id",
    "1.2.3|id",
    "1.2.3&&id",
    "`id`",
    " ",
    "1.2.3\n",
    "@evil",
    "a/b",
    "\0",
    "01.1.0",
    "1.0.0-01",
    null,
    2,
  ])
    assert.throws(() => validatePiTargetVersion(bad), { statusCode: 400 });
  for (const s of [undefined, "", "latest", "1.12.0", "1.13.0-beta.1"])
    assert.equal(validatePiTargetVersion(s), s || "latest");
  for (const [code, re] of [
    ["EACCES", /权限/],
    ["EPERM", /权限/],
    ["ETIMEDOUT", /超时/],
    ["AbortError", /超时/],
    ["ENOENT", /npm/],
    ["ENOTFOUND", /网络/],
    ["ECONNRESET", /网络/],
  ] as const)
    assert.match(formatPiInstallError({ code }), re);
});
test("检查去重，任务与待确认拦截，安装互斥，持久化", async (t) => {
  const { runtime, calls, agentDir, setVersion } = fixture(t);
  let checks = 0,
    updated = 0;
  const s = new PiRuntimeService({
    ...runtime,
    fetchLatestVersionFn: async () => {
      checks++;
      return "1.13.0";
    },
    onUpdatedFn: () => {
      updated++;
    },
  });
  assert.equal((await s.getStatus()).reason, "outdated");
  const [a, b] = await Promise.all([s.checkForUpdates(), s.checkForUpdates()]);
  assert.equal(a, b);
  assert.equal(checks, 1);
  assert.ok(a.updateAvailable);
  await assert.rejects(
    new PiRuntimeService({
      ...runtime,
      canApplyNow: async () => false,
    }).installOrUpgrade(),
    { statusCode: 409 },
  );
  for (const v of ["1.11.0", null]) {
    setVersion(v);
    const pending = s.installOrUpgrade();
    await assert.rejects(s.installOrUpgrade(), { statusCode: 409 });
    const result = await pending;
    assert.equal(result.previousVersion, v);
    assert.equal(result.status.piVersion, "1.13.0");
    assert.equal(result.status.operation, "idle");
  }
  assert.equal(updated, 2);
  assert.deepEqual(calls, ["latest", "latest"]);
  assert.ok((await new PiRuntimeService(runtime).getStatus()).lastUpdatedAt);
  const file = path.join(agentDir, "webui-pi-runtime.json");
  assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  fs.writeFileSync(file, "{");
  await new PiRuntimeService(runtime).checkForUpdates();
  assert.equal(fs.readFileSync(file, "utf8"), "{");
});
test("回退成功与失败", async (t) => {
  const { runtime, calls } = fixture(t);
  for (const rolledBack of [true, false]) {
    const s = new PiRuntimeService({
      ...runtime,
      runNpmInstallFn: async (v) => {
        calls.push(v);
        if (v === "latest" || !rolledBack) throw Error("EPERM");
      },
    });
    await assert.rejects(s.installOrUpgrade(), {
      statusCode: 500,
      details: { rolledBack, previousVersion: "1.11.0" },
    });
    assert.match(
      (await s.getStatus()).lastError!,
      rolledBack ? /已回退/ : /回退失败/,
    );
  }
  assert.deepEqual(calls, ["latest", "1.11.0", "latest", "1.11.0"]);
});
test("全局挂载、幂等、启停、卸载和损坏配置保护", async (t) => {
  const { agentDir, resourcesOptions, calls, settings } = fixture(t);
  const service = new GeminiPurgeService(
    agentDir,
    new Resources(agentDir, new PathGuard(), resourcesOptions),
  );
  const initial = await writeSwarmConfig(agentDir, {
    blockedModels: ["blocked"],
    allowedExtensions: ["other"],
    allowWorktree: false,
    idleReapSec: 60,
  });
  for (const action of [
    "mount",
    "mount",
    "disable",
    "enable",
    "disable",
    "mount",
    "uninstall",
  ] as const) {
    const { status } = await service.applyAction(action);
    assert.equal(status.enabled, !["disable", "uninstall"].includes(action));
    assert.equal(status.installed, action !== "uninstall");
    assert.deepEqual(await readSwarmConfig(agentDir), {
      ...initial,
      allowedExtensions: ["other", "pi-gemini-purge"],
    });
    assert.equal(JSON.parse(fs.readFileSync(settings, "utf8")).other, true);
  }
  const file = path.join(agentDir, "webui-swarm.json");
  fs.writeFileSync(file, "{");
  await assert.rejects(service.applyAction("mount"), /损坏/);
  assert.equal(fs.readFileSync(file, "utf8"), "{");
  assert.deepEqual(calls, ["install", "remove"]);
});
test("PI_BIN 指向隔离脚本", async (t) => {
  const { agentDir } = fixture(t);
  const old = process.env.PI_BIN;
  t.after(() => {
    if (old === undefined) delete process.env.PI_BIN;
    else process.env.PI_BIN = old;
  });
  process.env.PI_BIN = path.join(agentDir, "mock.mjs");
  fs.writeFileSync(
    process.env.PI_BIN,
    "console.log(JSON.stringify({servers:[]}))",
  );
  const r = new Resources(agentDir, new PathGuard());
  const check = async () =>
    r.apply(
      (await r.prepare({ group: "mcp", action: "check", name: "", source: "" }))
        .ticket,
    );
  assert.equal(await check(), "暂无服务");
  process.env.PI_BIN += "missing";
  await assert.rejects(check(), { code: "PI_NOT_AVAILABLE", statusCode: 503 });
});
test("HTTP 确认头、健康缓存、升级回退详情与挂载", async (t) => {
  const { runtime, agentDir, resourcesOptions } = fixture(t);
  const server = await createWebUiServer({
    agentDir,
    host: "127.0.0.1",
    port: 0,
    resourcesOptions,
    piRuntimeOptions: {
      ...runtime,
      runNpmInstallFn: async (v) => {
        if (v === "2.0.0") throw Error("EPERM");
        await runtime.runNpmInstallFn(v);
      },
    },
  });
  try {
    const base = "/system/pi-runtime",
      install = base + "/install",
      ext = "/extensions/gemini-purge";
    async function api(
      route: string,
      data?: unknown,
      status = 200,
      confirm = true,
    ) {
      const res = await fetch(
        server.url + "/api" + route,
        data === undefined
          ? {}
          : {
              method: "POST",
              headers: confirm ? { "X-Webui-Action": "confirm" } : {},
              body: JSON.stringify(data),
            },
      );
      const body = (await res.json()) as any;
      assert.equal(res.status, status, JSON.stringify(body));
      return body;
    }
    const health = await api("/health");
    assert.equal(health.piMinVersion, "1.12.0");
    assert.equal(health.piReason, "outdated");
    assert.equal(health.piCompatible, false);
    assert.equal((await api(base)).operation, "idle");
    assert.ok((await api(base + "/check", {}, 200, false)).updateAvailable);
    await api(install, {}, 400, false);
    await api(ext, { action: "mount" }, 400, false);
    await api(install, { version: 1 }, 400);
    await api(ext, { action: "unknown" }, 400);
    assert.ok((await api(install, {})).ok);
    assert.ok((await api("/health")).piCompatible);
    assert.ok(
      (await api(install, { version: "2.0.0" }, 500)).details.rolledBack,
    );
    assert.equal((await api(ext)).installed, false);
    assert.ok((await api(ext, { action: "mount" })).status.enabled);
  } finally {
    await server.close();
  }
});

test("CLI 非交互启动、显式安装复检和跳过检查", (t) => {
  const { agentDir } = fixture(t);
  const bin = path.join(agentDir, "bin");
  const server = path.join(agentDir, "dist/src/server");
  fs.mkdirSync(bin);
  fs.mkdirSync(server, { recursive: true });
  fs.writeFileSync(path.join(agentDir, "package.json"), '{"type":"module"}');
  const cli = path.join(bin, "cli.mjs");
  fs.copyFileSync("bin/pi-codex-webui.mjs", cli);
  fs.writeFileSync(
    path.join(server, "index.js"),
    `
    let installed=false;
    export function checkPiAvailability(){ console.log("probe");return installed }
    export function evaluatePiCompatibility(piCompatible){return {piCompatible,reason:"missing"}}
    export function installPi(target){ console.log("install:"+target);installed=true }
    export function createWebUiServer(opts){return {url:"mock:"+opts.port}}
  `,
  );
  const start = (...args: string[]) => {
    const result = spawnSync(
      process.execPath,
      [cli, "--port", "5199", "--no-open", ...args],
      { cwd: agentDir, encoding: "utf8", timeout: 5000 },
    );
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /mock:5199/);
    return result;
  };
  const normal = start();
  assert.match(normal.stderr, /npm install -g/);
  assert.doesNotMatch(normal.stdout, /install:/);
  assert.match(start("--install-pi").stdout, /probe\s+install:latest\s+probe/);
  assert.doesNotMatch(start("--skip-pi-check").stdout, /probe/);
});
