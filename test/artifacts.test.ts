import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { deflateSync } from "node:zlib";
import { setTimeout as delay } from "node:timers/promises";
import { ArtifactsService } from "../src/server/artifacts-service.js";
import { sniffImageMetadata } from "../src/server/png-metadata.js";
import { formatArtifactReusePrompt } from "../src/shared/artifacts.js";
import { JobsService } from "../src/server/jobs-service.js";
import { WorkerPool } from "../src/server/worker-pool.js";
import { createWebUiServer } from "../src/server/server.js";
import { evaluateToolCallPermission, writePermissionConfig } from "../src/server/permission-guard.js";
import { isOrchestratorPlanReadOnlyAllowed } from "../src/server/orchestrator-core.js";
import register from "../src/server/webui-tools-extension.js";

function chunk(type: string, data: Buffer) {
  const size = Buffer.alloc(4);
  size.writeUInt32BE(data.length);
  return Buffer.concat([size, Buffer.from(type), data, Buffer.alloc(4)]);
}
function png(...chunks: Buffer[]) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(800);
  header.writeUInt32BE(600, 4);
  return Buffer.concat([
    Buffer.from("89504e470d0a1a0a", "hex"),
    chunk("IHDR", header),
    ...chunks,
    chunk("IEND", Buffer.alloc(0)),
  ]);
}
function fixture(t: TestContext) {
  const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "artifact-test-"))),
    cwd = join(root, "work"),
    agentDir = join(root, "agent");
  fs.mkdirSync(cwd);
  fs.mkdirSync(agentDir);
  const file = join(cwd, "a.png");
  fs.writeFileSync(file, png());
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, cwd, agentDir, file };
}
test("ComfyUI 正负向引用、生成参数与 A1111 压缩文本，超限或损坏块降级", (t) => {
  const { file } = fixture(t);
  const graph = {
    1: { class_type: "CLIPTextEncode", inputs: { text: "bad" } },
    2: { class_type: "CLIPTextEncode", inputs: { text: "good" } },
    3: {
      inputs: {
        positive: ["2", 0],
        negative: ["1", 0],
        seed: 0,
        steps: 21,
        cfg: 6,
        sampler_name: "euler",
        scheduler: "normal",
        unet_name: "m",
        lora_name: "l",
      },
    },
  };
  fs.writeFileSync(file, png(chunk("tEXt", Buffer.from("prompt\0" + JSON.stringify(graph)))));
  const meta = sniffImageMetadata(file);
  assert.deepEqual(
    [meta.width, meta.height, meta.mimeType, meta.sha256.length, meta.sizeBytes],
    [800, 600, "image/png", 64, fs.statSync(file).size],
  );
  assert.deepEqual(meta.params, {
    prompt: "good",
    negativePrompt: "bad",
    seed: 0,
    steps: 21,
    cfg: 6,
    sampler: "euler",
    scheduler: "normal",
    model: "m",
    lora: ["l"],
  });
  const text = Buffer.from(
    "sun <lora:x:1>\nNegative prompt: rain\nSteps: 12, Sampler: DPM, Schedule type: Karras, CFG scale: 4.5, Seed: 42, Model: test",
  );
  for (const type of ["zTXt", "iTXt", "tEXt"]) {
    const prefix = Buffer.from(
      "parameters\0" + (type === "iTXt" ? "\x01\0\0\0" : type === "zTXt" ? "\0" : ""),
    );
    const save = (b: Buffer) => fs.writeFileSync(file, png(chunk(type, Buffer.concat([prefix, b]))));
    save(type === "tEXt" ? text : deflateSync(text));
    assert.deepEqual(sniffImageMetadata(file).params, {
      prompt: "sun <lora:x:1>",
      negativePrompt: "rain",
      steps: 12,
      sampler: "DPM",
      scheduler: "Karras",
      cfg: 4.5,
      seed: 42,
      model: "test",
      lora: ["x"],
    });
    if (type !== "tEXt")
      for (const b of [deflateSync(Buffer.alloc(2097153, 65)), Buffer.from("broken")]) {
        save(b);
        assert.equal(sniffImageMetadata(file).params, null);
      }
  }
});
test("JPEG 帧头与 WebP 三类尺寸", (t) => {
  const { cwd } = fixture(t);
  for (const marker of [192, 193, 194]) {
    const file = join(cwd, "b.jpg");
    fs.writeFileSync(file, Buffer.from([255, 216, 255, 224, 0, 2, 255, marker, 0, 8, 8, 0, 23, 0, 42, 0]));
    const m = sniffImageMetadata(file);
    assert.deepEqual([m.width, m.height], [42, 23]);
  }
  for (const kind of ["VP8 ", "VP8L", "VP8X"]) {
    const b = Buffer.alloc(30);
    b.write("RIFF");
    b.write("WEBP" + kind, 8);
    if (kind === "VP8 ") {
      b.writeUInt16LE(42, 26);
      b.writeUInt16LE(23, 28);
    } else if (kind === "VP8L") {
      b[20] = 47;
      b.writeUInt32LE(41 + (22 << 14), 21);
    } else {
      b[24] = 41;
      b[27] = 22;
    }
    const file = join(cwd, "b.webp");
    fs.writeFileSync(file, b);
    const m = sniffImageMetadata(file);
    assert.deepEqual([m.width, m.height], [42, 23]);
  }
});
test("共享 SQLite 迁移与软关联、双连接版本链、双轨裁决和级联删除", async (t) => {
  const { agentDir, cwd, file } = fixture(t);
  const opts = { agentDir, getMemoryTier: () => "low" as const };
  await new JobsService(opts).close();
  const db = new DatabaseSync(join(agentDir, "webui-workbench.sqlite"));
  const version = () => db.prepare("PRAGMA user_version").get()!.user_version;
  assert.equal(version(), 1);
  const s = new ArtifactsService(opts),
    other = new ArtifactsService(opts);
  try {
    assert.equal(version(), 2);
    await new JobsService(opts).close();
    assert.equal(version(), 2);
    db.exec("PRAGMA foreign_keys=ON;INSERT INTO job_runs(id) VALUES('j')");
    const req = { cwd, path: "a.png", jobId: "j", groupKey: "a", batchId: "b", batchTitle: "批次" };
    fs.writeFileSync(file, png(chunk("tEXt", Buffer.from("parameters\0test\nSteps: 1, Seed: 3"))));
    const a = await s.registerArtifact({ ...req, params: { seed: 7 } });
    assert.deepEqual(a.params, { prompt: "test", steps: 1, seed: 7 });
    db.exec("DELETE FROM job_runs");
    assert.equal((await other.registerArtifact(req)).id, a.id);
    fs.writeFileSync(file, png());
    const b = await s.registerArtifact(req);
    assert.equal(b.parentArtifactId, a.id);
    for (const name of ["b.png", "c.png"]) fs.copyFileSync(file, join(cwd, name));
    const [c, d] = await Promise.all([
      s.registerArtifact({ ...req, path: "b.png" }),
      other.registerArtifact({ ...req, path: "c.png" }),
    ]);
    assert.equal(c.parentArtifactId, b.id);
    assert.equal(d.parentArtifactId, c.id);
    assert.deepEqual(
      d.versions.map((v) => v.version),
      [4, 3, 2, 1],
    );
    assert.equal((await s.registerArtifact({ ...req, path: "b.png" })).id, c.id);
    const { id } = d;
    for (const invalid of [
      { score: -1 },
      { score: 101 },
      { score: NaN },
      { tags: [1] },
      { verdict: "invalid" },
      { reviewerKind: "other" },
    ])
      await assert.rejects(s.reviewArtifact(id, { verdict: "pass", ...invalid } as never), {
        statusCode: 400,
      });
    assert.equal(
      (await s.reviewArtifact(id, { reviewerKind: "vlm", score: 0, verdict: "reject" })).latestVerdict,
      "reject",
    );
    await s.reviewArtifact(id, { verdict: "revise", note: "改色", tags: ["颜色"] });
    const r = await s.reviewArtifact(id, { reviewerKind: "vlm", score: 100, verdict: "pass" });
    assert.deepEqual(
      [
        r.latestVerdict,
        r.latestHumanVerdict,
        r.latestVlmVerdict,
        r.latestVlmScore,
        r.latestNote,
        r.reviewCount,
        r.revision,
      ],
      ["revise", "revise", "pass", 100, "改色", 3, 4],
    );
    assert.deepEqual(
      r.reviews.map((v) => v.verdict),
      ["pass", "revise", "reject"],
    );
    assert.equal((await s.pinArtifact(id, true)).revision, 5);
    const list = await s.listArtifacts({ cwd, pinned: true, verdict: "revise", q: "改色" });
    assert.equal(list.total, 1);
    const batch = list.batches[0];
    assert.deepEqual(
      [
        batch.title,
        batch.totalCount,
        batch.groupCount,
        batch.pinnedCount,
        batch.reviseCount,
        batch.latestJobId,
      ],
      ["批次", 4, 1, 1, 1, "j"],
    );
    assert.equal((await s.pinArtifact(id, false)).pinned, false);
    assert.ok(await s.deleteArtifact(id));
    assert.equal(await s.getArtifact(id), null);
    assert.equal(db.prepare("SELECT count(*) n FROM artifact_reviews").get()?.n, 0);
    assert.ok(fs.existsSync(join(cwd, d.path)));
  } finally {
    s.close();
    s.close();
    other.close();
    db.close();
  }
});
test("路径拒绝、目录深度、容量与内容幂等", async (t) => {
  const { root, cwd, agentDir, file } = fixture(t),
    s = new ArtifactsService({ agentDir });
  try {
    const outside = join(root, "outside.png");
    fs.copyFileSync(file, outside);
    fs.symlinkSync(outside, join(cwd, "link.png"));
    for (const path of ["../outside.png", "a\0.png", outside, "link.png"])
      await assert.rejects(s.registerArtifact({ cwd, path }), { statusCode: 403 });
    for (const dir of ["x/y/z", "x/y/z/w", ".git", "node_modules"]) {
      fs.mkdirSync(join(cwd, dir), { recursive: true });
      fs.copyFileSync(file, join(cwd, dir, "a.png"));
    }
    const big = join(cwd, "big.png");
    fs.copyFileSync(file, big);
    fs.truncateSync(big, 16777217);
    assert.throws(() => sniffImageMetadata(big), { statusCode: 413 });
    const scan = () => s.importDirectory({ cwd, dir: "." });
    const a = await scan();
    assert.deepEqual([a.scannedCount, a.importedCount, a.skippedCount, a.truncated], [3, 2, 1, true]);
    assert.equal((await scan()).skippedCount, 3);
    fs.writeFileSync(file, png(chunk("tEXt", Buffer.from("parameters\0updated"))));
    const b = await scan();
    assert.equal(b.updatedCount, 1);
    assert.equal(b.items[0].version, 2);
    fs.mkdirSync(join(cwd, "many"));
    for (let i = 0; i < 101; i++) fs.copyFileSync(file, join(cwd, "many", i + ".png"));
    const many = await s.importDirectory({ cwd, dir: "many" });
    assert.equal(many.importedCount, 100);
    assert.ok(many.truncated);
  } finally {
    s.close();
  }
});
test("产物工具权限矩阵与主模只读计划", () => {
  for (const mode of ["read_only", "workspace_only", "guardrail", "unrestricted"] as const)
    for (const toolName of ["artifact_register", "artifact_review", "artifact_list"]) {
      const read = toolName === "artifact_list";
      assert.equal(isOrchestratorPlanReadOnlyAllowed(toolName, {}), read);
      assert.equal(
        evaluateToolCallPermission({ mode, cwd: process.cwd(), toolName, args: {}, interactive: false })
          .decision,
        read || mode !== "read_only" ? "allow" : "block",
      );
    }
});
test("内部工具按服务端权限和工作区校验写操作，默认 VLM", async (t) => {
  const { agentDir, cwd, root } = fixture(t);
  const service = new ArtifactsService({ agentDir });
  try {
    const request = { cwd, action: "register", params: { path: "a.png" } };
    writePermissionConfig(agentDir, "read_only");
    await assert.rejects(service.handleInternalAction(request), { statusCode: 403 });
    await service.handleInternalAction({ cwd, action: "list" });
    writePermissionConfig(agentDir, "guardrail");
    const { id } = await service.registerArtifact({ cwd, path: "a.png" });
    const review = {
      cwd,
      action: "review",
      params: { artifactId: id, verdict: "pass", note: "完成", score: 90 },
    };
    await assert.rejects(service.handleInternalAction({ ...review, cwd: root }), { statusCode: 403 });
    await service.handleInternalAction(review);
    const item = await service.getArtifact(id);
    assert.equal(item?.latestVlmNote, "完成");
    assert.equal(item?.latestHumanVerdict, null);
    writePermissionConfig(agentDir, "read_only");
    await assert.rejects(service.handleInternalAction(review), { statusCode: 403 });
  } finally {
    service.close();
  }
});
test("回环 REST、WS、返工队列、双入口鉴权、工具与终态任务自动登记", { timeout: 20000 }, async (t) => {
  const { root, cwd, agentDir } = fixture(t);
  const pool = new WorkerPool({ reaperIntervalMs: 0 });
  let bridge = "",
    token = "",
    busy = false;
  const sent: unknown[] = [];
  pool.ensureWorker = async (_id, _cwd, _file, _title, _args, env) => {
    bridge = env!.PI_WEBUI_INTERNAL_URL!;
    token = env!.PI_WEBUI_INTERNAL_TOKEN!;
  };
  pool.getWorkerStatus = () => (busy ? "running" : "idle");
  pool.sendCommand = async (_id, command, args) => {
    sent.push([command, args]);
    return { type: "response", command, success: true };
  };
  const server = await createWebUiServer({ host: "127.0.0.1", port: 0, workerPool: pool, agentDir });
  const request = (
    route: string,
    body?: unknown,
    method = body === undefined ? "GET" : "POST",
    confirm = true,
    base = server.url,
    key = "",
  ) =>
    fetch(base + "/api/" + route, {
      method,
      headers: {
        "content-type": "application/json",
        "x-webui-action": confirm ? "confirm" : "",
        "x-webui-internal-token": key,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const socket = new WebSocket(server.url.replace(/^http/, "ws") + "/ws");
  const events: { type: string; artifact?: { id: string; jobId: string }; batchId?: string }[] = [];
  socket.onmessage = (e) => events.push(JSON.parse(String(e.data)));
  const old = process.env;
  try {
    await new Promise<void>((resolve, reject) => {
      socket.onopen = () => resolve();
      socket.onerror = reject;
    });
    const other = join(root, "other");
    fs.mkdirSync(other);
    for (const path of [cwd, other]) assert.equal((await request("workspaces", { path })).status, 201);
    const sessionId = (await (await request("sessions", { cwd, title: "artifacts" })).json()).id;
    assert.ok(sessionId);
    const discovery = await request("artifacts/discover?cwd=" + encodeURIComponent(cwd));
    assert.equal(discovery.status, 200);
    assert.ok((await discovery.json()).totalUnregistered > 0);
    const body = { cwd, path: "a.png", batchId: "art", groupKey: "g", title: "镜头一", params: { seed: 42 } };
    const response = await request("artifacts", body);
    assert.equal(response.status, 201);
    const { id } = await response.json(),
      route = "artifacts/" + id;
    for (const [url, method] of [
      ["artifacts", "POST"],
      ["artifacts/import-dir", "POST"],
      ["artifacts/rework", "POST"],
      [route + "/reviews", "POST"],
      [route + "/pin", "PATCH"],
      [route, "DELETE"],
    ])
      assert.equal((await request(url, {}, method, false)).status, 400);
    assert.equal((await request(route + "/reviews", { verdict: "revise", note: "修正" })).status, 200);
    assert.equal((await (await request(route + "/pin", { pinned: true }, "PATCH")).json()).pinned, true);
    assert.equal((await (await request(route)).json()).reviews.length, 1);
    assert.equal(
      (await (await request("artifacts/import-dir", { cwd, dir: ".", batchId: "scan" })).json())
        .importedCount,
      1,
    );
    const dispatch = { cwd, sessionId, batchTitle: "分镜", artifactIds: [id] };
    for (const [extra, status] of [
      [{ sessionId: "" }, 400],
      [{ sessionId: "missing" }, 404],
      [{ cwd: other }, 400],
    ] as const)
      assert.equal((await request("artifacts/rework", { ...dispatch, ...extra })).status, status);
    assert.equal(sent.length, 0);
    for (const delivery of ["prompt", "follow_up"]) {
      const result = await (await request("artifacts/rework", dispatch)).json();
      assert.equal(result.delivery, delivery);
      if (delivery === "prompt") await t.test("返工携带真实批次和版本标识", () => {
        for (const part of ["分镜", "镜头一", "a.png", "待返工", "修正", "seed=42",
          "batchId=`art`", "groupKey=`g`", "parentArtifactId=`" + id + "`"])
          assert.ok(result.prompt.includes(part), part);
      });
      assert.deepEqual(sent.at(-1), [delivery, { message: result.prompt }]);
      busy = true;
    }
    assert.ok(bridge && token);
    writePermissionConfig(agentDir, "read_only");
    for (const base of [server.url, bridge]) {
      const internal = (action: string, key = token) =>
        request(
          "internal/artifacts",
          { action, cwd, sessionId, params: { artifactId: id, verdict: "pass", path: "a.png" } },
          "POST",
          false,
          base,
          key,
        );
      assert.equal((await internal("list", "wrong")).status, 401);
      assert.equal((await internal("list")).status, 200);
      assert.equal((await internal("discover")).status, 200);
      for (const action of ["register", "review", "importDir"]) assert.equal((await internal(action)).status, 403);
    }
    writePermissionConfig(agentDir, "workspace_only");
    fs.mkdirSync(join(cwd, "bridge"));
    fs.writeFileSync(join(cwd, "bridge", "new.png"), png());
    const imported = await request("internal/artifacts", {
      action: "importDir", cwd, sessionId, params: { dir: "bridge", batchId: "bridge" },
    }, "POST", false, bridge, token);
    assert.equal((await imported.json()).importedCount, 1);
    await t.test("内部通道不能覆盖人工拒绝", async () => {
      assert.equal((await request(route + "/reviews", { verdict: "reject" })).status, 200);
      const forged = await request("internal/artifacts", {
        action: "review", cwd, sessionId, params: { artifactId: id, reviewerKind: "human", verdict: "pass" },
      }, "POST", false, bridge, token);
      assert.equal(forged.status, 403);
      assert.equal((await (await request(route)).json()).latestHumanVerdict, "reject");
    });
    await t.test("显式参数按 UTF-8 字节拒绝超限", async () => {
      const result = await request("artifacts", { ...body, params: { prompt: "猫".repeat(22000) } });
      assert.equal(result.status, 400);
    });
    await t.test("覆盖同路径后拒绝展示旧版，原图与预览均校验", async () => {
      const path = "overwrite.png";
      const file = join(cwd, path);
      const registerImage = async (bytes: Buffer) => {
        fs.writeFileSync(file, bytes);
        return (await request("artifacts", { cwd, path })).json();
      };
      const a = await registerImage(png());
      const bytes = png(chunk("tEXt", Buffer.from("new")));
      const b = await registerImage(bytes);
      assert.equal(b.version, 2);
      for (const suffix of ["", "?w=160"]) {
        const stale = await request("artifacts/" + a.id + "/raw" + suffix);
        assert.equal(stale.status, 409);
        assert.equal(stale.headers.get("cache-control"), "no-store");
        assert.deepEqual(await stale.json(), { code: "ARTIFACT_FILE_CHANGED", message: "原图文件已变更，无法展示历史版本" });
      }
      const url = "artifacts/" + b.id + "/raw";
      const raw = await request(url);
      assert.equal(raw.status, 200);
      assert.equal(raw.headers.get("etag"), '"' + b.sha256 + '"');
      assert.equal(raw.headers.get("cache-control"), "private, no-cache");
      assert.deepEqual(Buffer.from(await raw.arrayBuffer()), bytes);
      fs.unlinkSync(file);
      assert.equal((await request(url)).status, 404);
      fs.symlinkSync(join(cwd, "a.png"), file);
      assert.equal((await request(url)).status, 403);
    });
    process.env = {
      ...old,
      PI_WEBUI_INTERNAL_URL: bridge,
      PI_WEBUI_INTERNAL_TOKEN: token,
      PI_WEBUI_SESSION_ID: sessionId,
      PI_WEBUI_AGENT_DIR: agentDir,
    };
    type Api = Parameters<typeof register>[0];
    const tools = new Map<string, Parameters<Api["registerTool"]>[0]>();
    let shutdown = 0;
    register({
      registerTool(tool) {
        tools.set(tool.name, tool);
      },
      registerCommand() {},
      sendUserMessage() {},
      on(name) {
        if (String(name) === "session_shutdown") shutdown++;
      },
    });
    assert.equal(shutdown, 1);
    async function call(name: string, args: Record<string, unknown>) {
      const result = await tools.get("artifact_" + name)!.execute("id", args, undefined, undefined, { cwd });
      return JSON.parse(result.content[0].text);
    }
    assert.equal((await call("register", { path: "a.png", batchId: "tool" })).sessionId, sessionId);
    assert.equal(
      (await call("review", { artifactId: id, verdict: "pass", score: 98 })).reviews[0].reviewerKind,
      "vlm",
    );
    assert.equal((await call("list", { batchId: "tool" })).total, 1);
    process.env = old;
    const js = `for(const [itemId,artifact] of [["missing","missing.png"],["valid","a.png"]])console.log("@@WEBUI_JOB_EVENT@@ "+JSON.stringify({type:"item",itemId,status:"done",artifact}))`;
    const command =
      '"' +
      process.execPath +
      '" -e "eval(Buffer.from(\'' +
      Buffer.from(js).toString("base64") +
      "','base64').toString())\"";
    const job = await (
      await request("jobs", {
        cwd,
        sessionId,
        title: "出图",
        command,
        items: [{ id: "missing" }, { id: "valid" }],
      })
    ).json();
    assert.ok(job.id);
    for (let i = 0; i < 150 && !events.some((e) => e.artifact?.jobId === job.id); i++) await delay(20);
    assert.ok(events.some((e) => e.type === "artifactUpdated" && e.artifact?.id === id));
    assert.ok(events.some((e) => e.type === "artifactsBatchImported" && e.batchId === "scan"));
    assert.ok(events.some((e) => e.artifact?.jobId === job.id));
    const list = await (await request("artifacts?" + new URLSearchParams({ cwd, batchId: job.id }))).json();
    assert.equal(list.total, 1);
    const item = list.items[0];
    assert.deepEqual(
      [item.groupKey, item.jobItemId, item.sessionId, item.title],
      ["valid", "valid", sessionId, "出图"],
    );
    const service = new ArtifactsService({ agentDir });
    try {
      const detail = await (await request("jobs/" + job.id)).json();
      assert.equal((await service.registerFromTerminalJob(detail))[0].id, item.id);
      assert.equal((await service.getArtifact(item.id))?.versions.length, 1);
    } finally {
      service.close();
    }
    assert.deepEqual(await (await request(route, {}, "DELETE")).json(), { deleted: true, id });
    assert.equal((await request(route)).status, 404);
    await t.test("删除广播标识且保留原图", async () => {
      const deleted = () => events.find(e => e.type === "artifactDeleted");
      for (let i = 0; i < 50 && !deleted(); i++) await delay(10);
      assert.deepEqual(deleted(), { type: "artifactDeleted", id, cwd, batchId: "art" });
      assert.deepEqual(fs.readFileSync(join(cwd, "a.png")), png());
    });
  } finally {
    process.env = old;
    socket.close();
    await server.close();
  }
});

test("压缩 PNG 转义后的参数受字节预算约束，百图导入和重开列表可序列化", async (t) => {
  const { cwd, agentDir, file } = fixture(t);
  const text = "\x01".repeat(12000) + "\nNegative prompt: " + "猫".repeat(3000) + "\nSteps: 22";
  fs.writeFileSync(file, png(chunk("zTXt", Buffer.concat([Buffer.from("parameters\0\0"), deflateSync(text)]))));
  for (let i = 1; i < 100; i++) fs.copyFileSync(file, join(cwd, i + ".png"));
  let service = new ArtifactsService({ agentDir });
  try {
    const batch = await service.importDirectory({ cwd, dir: "." });
    service.close();
    service = new ArtifactsService({ agentDir });
    for (const result of [batch, await service.listArtifacts({ cwd })]) {
      assert.equal(result.items.length, 100);
      for (const item of result.items) {
        assert.ok(Buffer.byteLength(JSON.stringify(item.params)) <= 16 * 1024);
        assert.equal(item.params?.steps, 22);
      }
      assert.ok(Buffer.byteLength(JSON.stringify(result)) < 2 * 1024 * 1024);
    }
  } finally {
    service.close();
  }
});

test("按批次读取百组及历史版本，旧版评审不挤掉最新版本", async (t) => {
  const { cwd, agentDir } = fixture(t);
  const service = new ArtifactsService({ agentDir });
  try {
    for (let i = 1; i < 100; i++) fs.writeFileSync(join(cwd, i + ".png"), png());
    const filters = { cwd, batchId: "A" };
    const first = await service.importDirectory({ ...filters, dir: "." });
    await service.importDirectory({ cwd, batchId: "B", dir: "." });
    assert.equal((await service.listArtifacts(filters)).items.length, 100);
    const old = first.items[0];
    const latest = await service.registerArtifact({
      ...filters, path: old.path, groupKey: old.groupKey, parentArtifactId: old.id,
    });
    await service.reviewArtifact(old.id, { verdict: "reject" });
    const { items } = await service.listArtifacts(filters);
    assert.ok(items.some(item => item.id === latest.id));
    assert.equal(new Set(items.map(item => item.groupKey)).size, 100);
    assert.equal(items.length, 101);
    assert.equal((await service.listArtifacts({ ...filters, limit: 5 })).items.length, 5);
  } finally {
    service.close();
  }
});

test("目录导入仅广播一次批次事件", async (t) => {
  const { cwd, agentDir } = fixture(t);
  const service = new ArtifactsService({ agentDir });
  try {
    for (const name of ["b.png", "c.png"]) fs.writeFileSync(join(cwd, name), png());
    const events: string[] = [];
    for (const name of ["updated", "batchImported"]) service.on(name, () => events.push(name));
    assert.equal((await service.importDirectory({ cwd, dir: "." })).importedCount, 3);
    assert.deepEqual(events, ["batchImported"]);
  } finally {
    service.close();
  }
});

test("工作区发现按时间排序，区分同尺寸更新、历史版本与未登记图片", async (t) => {
  const { cwd, file, agentDir } = fixture(t);
  const service = new ArtifactsService({ agentDir });
  t.after(() => service.close());
  for (const dir of [".git", ".hidden", ".next", ".turbo", "node_modules", "dist", "coverage", "out"]) {
    fs.mkdirSync(join(cwd, dir));
    fs.copyFileSync(file, join(cwd, dir, "b.png"));
  }
  fs.symlinkSync(file, join(cwd, "link.png"));
  fs.symlinkSync(join(cwd, "out"), join(cwd, "link"));
  fs.writeFileSync(join(cwd, "big.png"), "");
  fs.truncateSync(join(cwd, "big.png"), 16 * 1024 * 1024 + 1);
  const original = fs.readFileSync(file);
  const req = { cwd, path: "a.png" };
  await service.registerArtifact(req);
  const discover = () => service.discoverDirectories(cwd);
  assert.deepEqual((await discover()).dirs.map(d => d.dir), ["out"]);
  const changed = Buffer.from(original);
  changed[20]++;
  fs.writeFileSync(file, changed);
  fs.utimesSync(file, 1, 1);
  const result = await discover();
  assert.deepEqual(result.dirs.map(d => [d.dir, d.totalImages, d.sampleFiles]), [
    ["out", 1, ["b.png"]], [".", 1, ["a.png"]],
  ]);
  assert.deepEqual([result.totalUnregistered, result.totalUpdated, result.truncated], [1, 1, false]);
  fs.writeFileSync(file, png(chunk("tEXt", Buffer.from("more"))));
  assert.equal((await discover()).totalUpdated, 1);
  await service.registerArtifact(req);
  fs.writeFileSync(file, original);
  assert.equal((await discover()).totalUpdated, 0);
  writePermissionConfig(agentDir, "read_only");
  assert.deepEqual((await service.handleInternalAction({ action: "discover", cwd }) as typeof result).dirs, result.dirs.slice(0, 1));
  const payload = { action: "importDir", cwd, sessionId: "s", params: { dir: "out", batchId: "b" } };
  await assert.rejects(service.handleInternalAction(payload), { statusCode: 403 });
  writePermissionConfig(agentDir, "workspace_only");
  await service.handleInternalAction(payload);
  assert.equal((await service.listArtifacts({ cwd, batchId: "b" })).items[0].sessionId, "s");
  assert.deepEqual((await discover()).dirs, []);
  await assert.rejects(service.handleInternalAction({ ...payload, params: { dir: ".." } }), { statusCode: 403 });
});

test("发现按目录、样本、图片数量与扫描深度截断", async (t) => {
  const { cwd, agentDir } = fixture(t);
  const service = new ArtifactsService({ agentDir });
  t.after(() => service.close());
  fs.mkdirSync(join(cwd, "1/2/3/4/5"), { recursive: true });
  for (const dir of ["1/2/3/4", "1/2/3/4/5"]) fs.writeFileSync(join(cwd, dir, "b.png"), png());
  const deep = await service.discoverDirectories(cwd);
  assert.equal(deep.totalUnregistered, 2);
  assert.ok(deep.truncated);
  for (let i = 0; i < 35; i++) {
    const dir = join(cwd, "out" + i);
    fs.mkdirSync(dir);
    for (let j = 0; j < 6; j++) fs.writeFileSync(join(dir, j + ".png"), png());
  }
  const result = await service.discoverDirectories(cwd);
  assert.ok(result.truncated);
  assert.equal(result.totalUnregistered, 200);
  assert.equal(result.dirs.length, 30);
  assert.ok(result.dirs.every(d => d.sampleFiles.length <= 4));
});

test("终态按条目优先登记，目录补登继承根批次并按历史内容去重", async (t) => {
  const { cwd, agentDir } = fixture(t);
  const service = new ArtifactsService({ agentDir });
  t.after(() => service.close());
  const extra = join(cwd, "extra.png");
  fs.writeFileSync(extra, png());
  const job = {
    cwd, status: "partial", id: "retry", rootJobId: "root", title: "批处理", sessionId: "s", outputDir: ".",
    items: [{ status: "done", artifactPath: "a.png", itemId: "frame" }],
  } as Parameters<ArtifactsService["registerFromTerminalJob"]>[0];
  const events: unknown[] = [];
  service.on("batchImported", event => events.push(event));
  const [explicit, fallback] = await service.registerFromTerminalJob(job);
  assert.equal(explicit.jobItemId, "frame");
  assert.deepEqual([fallback.path, fallback.jobId, fallback.batchId, fallback.sessionId], ["extra.png", "retry", "root", "s"]);
  await service.registerFromTerminalJob(job);
  assert.equal(events.length, 1);
  fs.writeFileSync(extra, png(chunk("tEXt", Buffer.from("updated"))));
  await service.registerFromTerminalJob(job);
  fs.writeFileSync(extra, png());
  await service.registerFromTerminalJob(job);
  assert.equal(events.length, 2);
  const result = await service.listArtifacts({ cwd, batchId: "root" });
  assert.equal(result.total, 3);
  assert.equal(result.batches[0].title, job.title);
});

test("formatArtifactReusePrompt 支持完整参数与仅含模型/种子的缺省场景", () => {
  const full = formatArtifactReusePrompt({
    title: "shot_01",
    groupKey: "g1",
    version: 3,
    path: "out/shot_01_v3.png",
    params: {
      model: "krea2_turbo",
      lora: ["style_a", "char_b"],
      sampler: "euler",
      scheduler: "simple",
      steps: 8,
      cfg: 1,
      seed: 424242,
      prompt: "anime girl on rooftop",
      negativePrompt: "blurry, watermark",
    },
  });
  assert.match(full, /shot_01 · v3/);
  assert.match(full, /out\/shot_01_v3\.png/);
  assert.match(full, /模型：krea2_turbo/);
  assert.match(full, /LoRA：style_a、char_b/);
  assert.match(full, /步数：8/);
  assert.match(full, /CFG：1/);
  assert.match(full, /Seed：424242/);
  assert.match(full, /正向提示词：anime girl on rooftop/);
  assert.match(full, /反向提示词：blurry, watermark/);

  const minimal = formatArtifactReusePrompt({
    title: "",
    groupKey: "panel_2",
    version: 1,
    path: "out/panel_2.png",
    params: { model: "anime_v4", seed: 7 },
  });
  assert.match(minimal, /panel_2 · v1/);
  assert.match(minimal, /模型：anime_v4/);
  assert.match(minimal, /Seed：7/);
  assert.doesNotMatch(minimal, /正向提示词/);
});
