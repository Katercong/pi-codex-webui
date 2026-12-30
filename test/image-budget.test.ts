// Self-contained tests for image budget governance, config persistence, lazy history images, and real pi extension loading.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import {
  applyImageBudget,
  DEFAULT_PROTOCOL_OVERHEAD_BYTES,
  formatImageBudgetStatus,
  imageHash,
  ImagePayloadRecoveryState,
  ImageReadLoopGuard,
  inspectProviderPayload,
  MAX_SAME_TURN_IMAGE_READS,
  isExternalImageRef,
  isPayloadFailureErrorMessage,
  isPayloadFailureStatus,
  isValidImageBudgetMb,
  hasInlineImages,
  readImageBudgetConfigCached,
  readImageBudgetConfig,
  writeImageBudgetConfig,
} from "../src/server/image-budget-core.js";
import { execFileSync, spawnSync } from "node:child_process";
import registerWebUiImageBudget, { compressWithPillow } from "../src/server/image-budget-extension.js";
import { checkPiAvailability, PiRpcClient } from "../src/server/rpc-client.js";
import { buildInteractiveWorkerArgs, createWebUiServer, INTERACTIVE_EFFICIENCY_PROMPT } from "../src/server/server.js";
import { readSessionHistory, readSessionImage } from "../src/server/session-reader.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function fakeImage(tag: string, sizeBytes: number): { type: "image"; data: string; mimeType: string } {
  const raw = Buffer.alloc(Math.ceil((sizeBytes * 3) / 4));
  raw.write(tag, 0, "utf8");
  const data = raw.toString("base64").slice(0, sizeBytes);
  return { type: "image", data, mimeType: "image/png" };
}

after(async () => {
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("Image budget core", () => {
  it("builds stable interactive arguments with an optional extension", () => {
    const args = ["--tools", "+grep,+find,+ls", "--append-system-prompt", INTERACTIVE_EFFICIENCY_PROMPT];
    assert.match(INTERACTIVE_EFFICIENCY_PROMPT, /parallel in the same turn/);
    assert.deepEqual(buildInteractiveWorkerArgs(), args);
    assert.deepEqual(buildInteractiveWorkerArgs("a b.js"), [...args, "-e", "a b.js"]);
  });

  it("caches missing and unchanged configs and observes atomic replacement and deletion", async () => {
    const dir = await makeTempDir("pi-img-cache-");
    const read = () => readImageBudgetConfigCached(dir);
    const missing = read();
    assert.equal(missing.budgetMb, 4);
    assert.equal(read(), missing);
    await writeImageBudgetConfig(dir, { budgetMb: 2 });
    const first = read();
    assert.equal(first.budgetMb, 2);
    assert.equal(read(), first);
    await writeImageBudgetConfig(dir, { budgetMb: 8 });
    assert.equal(read().budgetMb, 8);
    await fs.unlink(path.join(dir, "webui-image-budget.json"));
    assert.equal(read().budgetMb, 4);
  });

  it("detects only inline user and tool images", () => {
    assert.equal(hasInlineImages([{ role: "user", content: "text" }]), false);
    const image = (data: unknown) => ({ type: "image", data });
    const content = [null, ...["", 42, "/local", "HTTPS://host", "http://host", "data:image/png;base64,"].map(image)];
    assert.equal(hasInlineImages([{ role: "user", content }]), false);
    for (const role of ["user", "toolResult", "assistant"]) {
      assert.equal(hasInlineImages([{ role, content: [...content, image("YQ==")] }]), role !== "assistant");
    }
  });

  it("deduplicates image status per extension and clears it once on text-only turns", async () => {
    const dir = await makeTempDir("pi-img-status-");
    const previous = process.env.PI_WEBUI_AGENT_DIR;
    process.env.PI_WEBUI_AGENT_DIR = dir;
    try {
      const statuses: string[] = [];
      const ctx = { ui: { setStatus: (_key: string, value: string) => statuses.push(value) } };
      const image = { messages: [{ role: "user", content: [fakeImage("small", 100)] }] };
      const text = { messages: [{ role: "user", content: "hello" }] };
      let handle!: (event: { messages: Array<{ role?: string; content?: unknown }> }, ctx?: { ui?: { setStatus?: (key: string, value: string) => void } }) => Promise<{ messages: unknown[] } | undefined>;
      registerWebUiImageBudget({
        on: ((name: string, handler: typeof handle) => {
          if (name === "context") handle = handler;
        }) as Parameters<typeof registerWebUiImageBudget>[0]["on"],
      });
      for (const event of [text, image, image, text, text]) {
        assert.equal(await handle(event, ctx), undefined);
      }
      assert.deepEqual(statuses, ["带图 1 张 · 约 0.0 MB", ""]);
    } finally {
      if (previous === undefined) delete process.env.PI_WEBUI_AGENT_DIR;
      else process.env.PI_WEBUI_AGENT_DIR = previous;
    }
  });

  it("reserves whole 128 KiB buckets while reporting exact text bytes", async () => {
    const step = 128 * 1024;
    for (const n of [0, 1, step - 1, step, step + 1]) {
      const { stats } = await applyImageBudget([{ role: "user", content: "x".repeat(n) }], { budgetMb: 2 });
      assert.equal(stats.nonImageBytes, n);
      assert.equal(stats.budgetBytes, (16 - Math.ceil(n / step)) * step);
    }
  });

  it("trims old images to 75% only on overflow and allows pins and recent images above it", async () => {
    const unit = 256 * 1024;
    const pin = fakeImage("pin", 3 * unit);
    const old = fakeImage("old", unit);
    for (const recent of [2, 3, 4]) {
      const { stats } = await applyImageBudget([
        { role: "user", content: [pin, old, old, old] },
        { role: "user", content: [] },
        { role: "user", content: [fakeImage("recent", recent * unit)] },
      ], { budgetMb: 2, pinnedIds: new Set([imageHash(pin.data)]) });
      assert.equal(stats.keptBytes, (recent === 2 ? 8 : 3 + recent) * unit);
      assert.equal(stats.omittedImages, recent === 2 ? 0 : 3);
    }
  });

  it("persists budget config atomically and defaults to 4 MB", async () => {
    const agentDir = await makeTempDir("pi-img-cfg-");
    const def = await readImageBudgetConfig(agentDir);
    assert.equal(def.budgetMb, 4);

    const saved = await writeImageBudgetConfig(agentDir, { budgetMb: 2, pinnedBySession: { s1: ["abc"] } });
    assert.equal(saved.budgetMb, 2);
    assert.deepEqual(saved.pinnedBySession, { s1: ["abc"] });

    const reloaded = await readImageBudgetConfig(agentDir);
    assert.equal(reloaded.budgetMb, 2);
    assert.deepEqual(reloaded.pinnedBySession, { s1: ["abc"] });
  });

  it("leaves messages untouched when under budget", async () => {
    const img = fakeImage("small", 10_000);
    const messages = [{ role: "user", content: [{ type: "text", text: "hi" }, img] }];
    const res = await applyImageBudget(messages, { budgetMb: 4 });
    assert.equal(res.changed, false);
    assert.equal(res.messages, messages);
    assert.equal(res.stats.totalImages, 1);
    assert.equal(res.stats.keptImages, 1);
    assert.equal(res.stats.omittedImages, 0);
    assert.equal(formatImageBudgetStatus(res.stats), "带图 1 张 · 约 0.0 MB");
  });

  it("compresses oversized images and evicts older read images with path placeholders without mutating input", async () => {
    const pinnedImg = fakeImage("pinned-ref", 1_200_000);
    const firstTurnRef = fakeImage("first-turn", 1_200_000);
    const oldReadImg1 = fakeImage("old-read-1", 1_200_000);
    const oldReadImg2 = fakeImage("old-read-2", 1_200_000);
    const oldReadImg3 = fakeImage("old-read-3", 1_200_000);
    const recentImg = fakeImage("recent-1", 1_200_000);
    const newestImg = fakeImage("newest-1", 1_200_000);

    const messages = [
      { role: "user", content: [{ type: "text", text: "initial ref" }, firstTurnRef] },
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "c1", name: "read", arguments: { path: "outputs/old1.png" } }],
      },
      { role: "toolResult", toolCallId: "c1", content: [oldReadImg1] },
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "c2", name: "read", arguments: { path: "outputs/old2.png" } }],
      },
      { role: "toolResult", toolCallId: "c2", content: [oldReadImg2] },
      { role: "user", content: [{ type: "text", text: "keep this" }, pinnedImg] },
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "c3", name: "read", arguments: { path: "outputs/old3.png" } }],
      },
      { role: "toolResult", toolCallId: "c3", content: [oldReadImg3] },
      { role: "user", content: [{ type: "text", text: "turn penult" }, recentImg] },
      { role: "user", content: [{ type: "text", text: "turn last" }, newestImg] },
    ];

    const originalSnapshot = structuredClone(messages);
    const pinnedHash = imageHash(pinnedImg.data);
    let compressCalls = 0;

    // Simulate a compressor that shrinks images to 900KB (still > 2MB total for 7 images, forcing eviction too)
    const res = await applyImageBudget(messages, {
      budgetMb: 2,
      pinnedIds: new Set([pinnedHash]),
      compressImage: async (b64) => {
        compressCalls += 1;
        return { data: b64.slice(0, 900_000), mimeType: "image/webp" };
      },
    });

    assert.equal(res.changed, true);
    assert.ok(compressCalls > 0);
    assert.ok(res.stats.keptBytes <= 2 * 1024 * 1024);
    assert.ok(res.stats.omittedImages >= 4);
    assert.ok(formatImageBudgetStatus(res.stats).includes("已省略"));

    // Original input must remain completely unmutated
    assert.deepEqual(messages, originalSnapshot);

    // Pinned image (tier 3) and newest image (tier 2) MUST be preserved
    const pinnedOut = (res.messages[5]!.content as Array<{ type: string }>)[1]!;
    const newestOut = (res.messages[9]!.content as Array<{ type: string }>)[1]!;
    assert.equal(pinnedOut.type, "image");
    assert.equal(newestOut.type, "image");

    // Old read image must be replaced by text placeholder containing its source path
    const oldOut = (res.messages[2]!.content as Array<{ type: string; text?: string }>)[0]!;
    assert.equal(oldOut.type, "text");
    assert.ok(oldOut.text?.includes("outputs/old1.png"));
  });

  it("proactively compresses active >300KB images, expires old toolResult images, and reserves text headroom", async () => {
    const oldRead = fakeImage("old-ephemeral", 100_000);
    const recentRead = fakeImage("recent-large", 400_000);
    const messages = [
      { role: "user", content: [{ type: "text", text: "t0" }] },
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "old1", name: "read", arguments: { path: "renders/old.png" } }],
      },
      { role: "toolResult", toolCallId: "old1", content: [oldRead] },
      { role: "user", content: [{ type: "text", text: "t1" }] },
      { role: "user", content: [{ type: "text", text: "t2 " + "x".repeat(40_000) }] },
      {
        role: "assistant",
        content: [{ type: "toolCall", id: "new1", name: "read", arguments: { path: "renders/new.png" } }],
      },
      { role: "toolResult", toolCallId: "new1", content: [recentRead] },
    ];

    let compressed = 0;
    const res = await applyImageBudget(messages, {
      budgetMb: 4,
      compressImage: async (b64) => {
        compressed += 1;
        return { data: b64.slice(0, 180_000), mimeType: "image/webp" };
      },
    });

    assert.equal(res.changed, true);
    assert.equal(res.stats.ephemeralOmitted, 1);
    assert.equal(compressed, 1); // old read expired without wasting compression; recent read proactively compressed
    assert.ok((res.stats.nonImageBytes ?? 0) >= 40_000);
    assert.ok(res.stats.budgetBytes < 4 * 1024 * 1024);

    const oldBlock = (res.messages[2]!.content as Array<{ type: string; text?: string }>)[0]!;
    assert.equal(oldBlock.type, "text");
    assert.ok(oldBlock.text?.includes("renders/old.png"));

    const newBlock = (res.messages[6]!.content as Array<{ type: string; data?: string }>)[0]!;
    assert.equal(newBlock.type, "image");
    assert.equal(newBlock.data?.length, 180_000);
  });
});

describe("Lazy history images & HTTP image-budget endpoints", () => {
  it("replaces inline base64 with lazy URLs in /history, serves image with ETag/304, and persists budget", async () => {
    const root = await makeTempDir("pi-img-http-");
    const agentDir = path.join(root, "agent");
    const workspaceDir = path.join(root, "workspace");
    await fs.mkdir(agentDir, { recursive: true });
    await fs.mkdir(workspaceDir, { recursive: true });

    const server = await createWebUiServer({ host: "127.0.0.1", port: 0, agentDir });
    try {
      // Budget config REST
      assert.deepEqual(await (await fetch(`${server.url}/api/system/image-budget`)).json(), { budgetMb: 4 });
      const url = server.url + "/api/system/image-budget";
      const post = (budgetMb: unknown) => fetch(url, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ budgetMb }),
      });
      for (const value of [0, -1, 0.1, "bad", undefined]) {
        assert.equal((await post(value)).status, 400);
      }
      for (const value of [16, 99, 0.5, 1.236, null]) {
        const expected = { budgetMb: value === 1.236 ? 1.24 : value };
        const response = await post(value);
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), expected);
        assert.deepEqual(await (await fetch(url)).json(), expected);
        assert.deepEqual(readImageBudgetConfigCached(agentDir), expected);
      }
      const file = path.join(agentDir, "webui-image-budget.json");
      for (const broken of ["{", '{"budgetMb":0}', '{"budgetMb":4,"pinnedBySession":{"a":1}}']) {
        await fs.writeFile(file, broken);
        assert.equal((await post(null)).status, 400);
        assert.equal(await fs.readFile(file, "utf8"), broken);
        assert.equal((await readImageBudgetConfig(agentDir)).budgetMb, 4);
        assert.equal(readImageBudgetConfigCached(agentDir).budgetMb, 4);
      }
      await fs.unlink(file);
      const ok = await fetch(`${server.url}/api/system/image-budget`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ budgetMb: 8 }),
      });
      assert.equal(ok.status, 200);
      assert.deepEqual(await ok.json(), { budgetMb: 8 });

      // Session with inline user & toolResult base64 images
      const sRes = await fetch(`${server.url}/api/sessions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd: workspaceDir, title: "Image Lazy QA" }),
      });
      assert.equal(sRes.status, 201);
      const session = await sRes.json();
      const pngBytes = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/p9sAAAAASUVORK5CYII=",
        "base64",
      );
      const pngB64 = pngBytes.toString("base64");
      const rows = [
        JSON.stringify({
          type: "message",
          id: "u1",
          timestamp: "2026-01-01T00:00:01.000Z",
          message: {
            role: "user",
            content: [
              { type: "text", text: "看图" },
              { type: "image", data: pngB64, mimeType: "image/png" },
            ],
          },
        }),
        JSON.stringify({
          type: "message",
          id: "a1",
          parentId: "u1",
          timestamp: "2026-01-01T00:00:02.000Z",
          message: {
            role: "assistant",
            content: [{ type: "toolCall", id: "tc1", name: "read", arguments: { path: "a.png" } }],
          },
        }),
        JSON.stringify({
          type: "message",
          id: "t1",
          parentId: "a1",
          timestamp: "2026-01-01T00:00:03.000Z",
          message: {
            role: "toolResult",
            toolCallId: "tc1",
            content: [{ type: "image", data: pngB64, mimeType: "image/png" }],
          },
        }),
      ];
      await fs.appendFile(session.filePath, rows.join("\n") + "\n", "utf8");

      // Non-lazy default still keeps base64 for backward compatibility
      const rawHistory = await readSessionHistory(session.filePath, session.id);
      const rawUser = rawHistory.messages.find((m) => m.role === "user");
      assert.ok(rawUser && rawUser.role === "user" && rawUser.images[0]?.data === pngB64);

      // HTTP /history uses lazy URLs
      const histRes = await fetch(`${server.url}/api/sessions/${encodeURIComponent(session.id)}/history`);
      assert.equal(histRes.status, 200);
      const histText = await histRes.text();
      assert.equal(histText.includes(pngB64), false);
      const hist = JSON.parse(histText);
      const userUrl = hist.messages.find((m: { role: string }) => m.role === "user").images[0].data as string;
      const toolUrl = hist.messages.find((m: { role: string }) => m.role === "assistant").images[0].data as string;
      assert.ok(userUrl.startsWith(`/api/sessions/${encodeURIComponent(session.id)}/images/u-`));
      assert.ok(toolUrl.startsWith(`/api/sessions/${encodeURIComponent(session.id)}/images/t-`));

      // Fetching lazy image URL returns raw PNG bytes + ETag + 304
      const imgRes = await fetch(`${server.url}${userUrl}`);
      assert.equal(imgRes.status, 200);
      assert.equal(imgRes.headers.get("content-type"), "image/png");
      const etag = imgRes.headers.get("etag");
      assert.ok(etag);
      assert.deepEqual(Buffer.from(await imgRes.arrayBuffer()), pngBytes);

      const notMod = await fetch(`${server.url}${userUrl}`, { headers: { "If-None-Match": etag } });
      assert.equal(notMod.status, 304);

      const badId = await fetch(`${server.url}/api/sessions/${encodeURIComponent(session.id)}/images/invalid`);
      assert.equal(badId.status, 404);
      assert.equal(await readSessionImage(session.filePath, "../secret"), null);
    } finally {
      await server.close();
    }
  });

  it("loads image-budget-extension cleanly in real pi --mode rpc when pi CLI is available", async () => {
    const avail = await checkPiAvailability();
    if (!avail.piAvailable) return;
    const root = await makeTempDir("pi-img-ext-");
    const extPath = path.resolve("dist/src/server/image-budget-extension.js");
    const client = new PiRpcClient({
      cwd: root,
      noSession: true,
      extraArgs: [...buildInteractiveWorkerArgs(extPath), "--no-mcp", "--no-skills", "--no-prompt-templates", "--no-context-files"],
      extraEnv: { PI_WEBUI_AGENT_DIR: root, PI_WEBUI_SESSION_ID: "test-s1" },
    });
    try {
      client.start();
      const res = await client.sendCommand("get_state", undefined, 10_000);
      assert.equal(res.success, true);
    } finally {
      await client.gracefulClose();
    }
  });
});

it("keeps distinct tool images across same-turn steps up to cap, deduplicates repeats, and avoids re-read prompts", async () => {
  const messages = [
    { role: "user", content: [fakeImage("reference", 100)] },
    ...[4, 2, 4].flatMap((length, step) => {
      const calls = Array.from({ length }, (_, i) => ({
        type: "toolCall", id: step + "_" + i, arguments: { path: step + "_" + i + ".png" },
      }));
      return [
        { role: "assistant", content: calls },
        ...calls.map(({ id }) => ({ role: "toolResult", toolCallId: id, content: [fakeImage(id, 100)] })),
      ];
    }),
  ];
  const result = await applyImageBudget(messages, { budgetMb: 4 });
  assert.equal(result.stats.ephemeralOmitted, 0);
  assert.equal(result.stats.keptImages, 8); // 1 user reference + 7 newest tool images
  assert.equal(result.stats.omittedImages, 3);
  assert.equal(result.messages[0], messages[0]);

  const keptIds = new Set(["1_0", "1_1", "2_0", "2_1", "2_2", "2_3", "0_3"]);
  for (const msg of result.messages) {
    if (!("toolCallId" in msg)) continue;
    const block = msg.content[0] as { type: string; text?: string };
    if (keptIds.has(msg.toolCallId)) {
      assert.equal(block.type, "image", `expected kept image for ${msg.toolCallId}`);
    } else {
      assert.equal(block.type, "text", `expected placeholder for ${msg.toolCallId}`);
      assert.ok(block.text?.includes(msg.toolCallId + ".png"));
      assert.equal(block.text?.includes("请重新 read"), false);
      assert.equal(block.text?.includes("请重新读取"), false);
      assert.match(block.text ?? "", /请勿重复 read/);
    }
  }

  // Same-turn duplicate path or hash immediately drops the older copy and retains the newest copy
  const dupMessages = [
    { role: "user", content: [{ type: "text", text: "compare" }] },
    { role: "assistant", content: [{ type: "toolCall", id: "d1", arguments: { path: "shot/a.png" } }] },
    { role: "toolResult", toolCallId: "d1", content: [fakeImage("dup-a", 120)] },
    { role: "assistant", content: [{ type: "toolCall", id: "d2", arguments: { path: "shot/b.png" } }] },
    { role: "toolResult", toolCallId: "d2", content: [fakeImage("unique-b", 120)] },
    { role: "assistant", content: [{ type: "toolCall", id: "d3", arguments: { path: "shot/a.png" } }] },
    { role: "toolResult", toolCallId: "d3", content: [fakeImage("dup-a-v2", 120)] },
  ];
  const dupRes = await applyImageBudget(dupMessages, { budgetMb: 4 });
  assert.equal(dupRes.stats.ephemeralOmitted, 1);
  assert.equal(dupRes.stats.keptImages, 2);
  const d1Block = (dupRes.messages[2]!.content as Array<{ type: string; text?: string }>)[0]!;
  assert.equal(d1Block.type, "text");
  assert.match(d1Block.text ?? "", /重复读取的旧图副本已省略/);
  assert.equal(d1Block.text?.includes("请重新 read"), false);
  assert.equal((dupRes.messages[4]!.content as Array<{ type: string }>)[0]!.type, "image");
  assert.equal((dupRes.messages[6]!.content as Array<{ type: string }>)[0]!.type, "image");

  // P2-5a: Two distinct images inside ONE toolResult must both be kept even though they share sourcePath
  const multiImgOneTool = [
    { role: "user", content: [{ type: "text", text: "inspect both" }] },
    { role: "assistant", content: [{ type: "toolCall", id: "m1", arguments: { path: "sheet/page.png" } }] },
    { role: "toolResult", toolCallId: "m1", content: [fakeImage("img-left", 120), fakeImage("img-right", 120)] },
  ];
  const multiRes = await applyImageBudget(multiImgOneTool, { budgetMb: 4 });
  assert.equal(multiRes.stats.keptImages, 2);
  assert.equal(multiRes.stats.omittedImages, 0);

  // P2-5b: a.png(V1) -> a.png(V2) -> b.png(V2) must omit stale a.png(V1) as well
  const stalePathChain = [
    { role: "user", content: [{ type: "text", text: "check updated" }] },
    { role: "assistant", content: [{ type: "toolCall", id: "s1", arguments: { path: "a.png" } }] },
    { role: "toolResult", toolCallId: "s1", content: [fakeImage("version-1", 120)] },
    { role: "assistant", content: [{ type: "toolCall", id: "s2", arguments: { path: "a.png" } }] },
    { role: "toolResult", toolCallId: "s2", content: [fakeImage("version-2", 120)] },
    { role: "assistant", content: [{ type: "toolCall", id: "s3", arguments: { path: "b.png" } }] },
    { role: "toolResult", toolCallId: "s3", content: [fakeImage("version-2", 120)] },
  ];
  const staleChainRes = await applyImageBudget(stalePathChain, { budgetMb: 4 });
  assert.equal(staleChainRes.stats.keptImages, 1);
  assert.equal((staleChainRes.messages[2]!.content as Array<{ type: string }>)[0]!.type, "text");
  assert.equal((staleChainRes.messages[4]!.content as Array<{ type: string }>)[0]!.type, "text");
  assert.equal((staleChainRes.messages[6]!.content as Array<{ type: string }>)[0]!.type, "image");

  // P2-5c: If the newer duplicate is later evicted by cap, the older duplicate's placeholder must NOT claim latest is kept
  const dupThenCap = [
    { role: "user", content: [{ type: "text", text: "cap 1" }] },
    { role: "assistant", content: [{ type: "toolCall", id: "c1", arguments: { path: "a.png" } }] },
    { role: "toolResult", toolCallId: "c1", content: [fakeImage("dup-a", 120)] },
    { role: "assistant", content: [{ type: "toolCall", id: "c2", arguments: { path: "a.png" } }] },
    { role: "toolResult", toolCallId: "c2", content: [fakeImage("dup-a", 120)] },
    { role: "assistant", content: [{ type: "toolCall", id: "c3", arguments: { path: "b.png" } }] },
    { role: "toolResult", toolCallId: "c3", content: [fakeImage("unique-b", 120)] },
  ];
  const capRes = await applyImageBudget(dupThenCap, { budgetMb: 4, maxKeptImages: 1 });
  assert.equal(capRes.stats.keptImages, 1);
  const c1Block = (capRes.messages[2]!.content as Array<{ type: string; text?: string }>)[0]!;
  assert.equal(c1Block.type, "text");
  assert.equal(c1Block.text?.includes("最新版本已保留"), false);

  // Pi-3: Normalized path dedup treats ./shot/a.png and shot/a.png as the same path
  const relNormMessages = [
    { role: "user", content: [{ type: "text", text: "norm" }] },
    { role: "assistant", content: [{ type: "toolCall", id: "n1", arguments: { path: "./shot/a.png" } }] },
    { role: "toolResult", toolCallId: "n1", content: [fakeImage("rel-v1", 120)] },
    { role: "assistant", content: [{ type: "toolCall", id: "n2", arguments: { path: "shot/a.png" } }] },
    { role: "toolResult", toolCallId: "n2", content: [fakeImage("rel-v2", 120)] },
  ];
  const relNormRes = await applyImageBudget(relNormMessages, { budgetMb: 4 });
  assert.equal(relNormRes.stats.keptImages, 1);
  assert.equal((relNormRes.messages[2]!.content as Array<{ type: string }>)[0]!.type, "text");
  assert.equal((relNormRes.messages[4]!.content as Array<{ type: string }>)[0]!.type, "image");

  // Pi-2: compressedCount only counts surviving compressed images, not omitted ones
  const compCapRes = await applyImageBudget(
    [{ role: "user", content: [fakeImage("big-1", 400_000), fakeImage("big-2", 400_000)] }],
    {
      budgetMb: 4,
      maxKeptImages: 1,
      compressImage: async (b64, mimeType) => ({ data: b64.slice(0, 120_000), mimeType }),
    },
  );
  assert.equal(compCapRes.stats.keptImages, 1);
  assert.equal(compCapRes.stats.compressedCount, 1);
});

it("guards against repeated same-turn image reads, resets on file change or new turn, and strips duplicate tool results", async () => {
  const stamps = new Map<string, string>([
    ["/ws/img1.png", "100:50"],
    ["/ws/link1.png", "200:50"],
    ["/ws/link2.png", "300:50"],
    ["/ws/note.txt", "400:10"],
  ]);
  const guard = new ImageReadLoopGuard({
    maxReads: MAX_SAME_TURN_IMAGE_READS,
    statPath: (p) => stamps.get(p) ?? null,
    homedir: () => "/home/tester",
  });
  const imgBlock = fakeImage("same-bytes", 200);

  // Text files are never blocked even if read many times
  for (let i = 0; i < 5; i++) {
    assert.equal(guard.checkBeforeRead("read", { path: "note.txt" }, "/ws"), undefined);
    assert.equal(
      guard.inspectToolResult("read", { path: "note.txt" }, [{ type: "text", text: "hello" }], "/ws").replaced,
      false,
    );
  }

  // First two reads of unchanged image succeed
  assert.equal(guard.checkBeforeRead("read", { path: "img1.png" }, "/ws"), undefined);
  assert.equal(guard.inspectToolResult("read", { path: "img1.png" }, [imgBlock], "/ws").replaced, false);
  assert.equal(guard.checkBeforeRead("read", { path: "img1.png" }, "/ws"), undefined);
  assert.equal(guard.inspectToolResult("read", { path: "img1.png" }, [imgBlock], "/ws").replaced, false);

  // Third read of unchanged image is blocked at tool_call and stripped if tool_result fires anyway
  const blocked = guard.checkBeforeRead("read", { path: "img1.png" }, "/ws");
  assert.equal(blocked?.block, true);
  assert.match(blocked?.reason ?? "", /防循环熔断/);
  const stripped = guard.inspectToolResult("read", { path: "img1.png" }, [imgBlock], "/ws");
  assert.equal(stripped.replaced, true);
  assert.equal(stripped.content?.[0]?.type, "text");
  assert.match(String(stripped.content?.[0]?.text ?? ""), /重复读图熔断/);

  // Different path/symlink reading same image hash past limit is also stripped at tool_result
  const hashRes = guard.inspectToolResult("read", { path: "link1.png" }, [imgBlock], "/ws");
  assert.equal(hashRes.replaced, true);
  assert.equal(hashRes.content?.[0]?.type, "text");

  // File change on disk allows reading again
  stamps.set("/ws/img1.png", "999:60");
  assert.equal(guard.checkBeforeRead("read", { path: "img1.png" }, "/ws"), undefined);
  const newImgBlock = fakeImage("updated-bytes", 200);
  assert.equal(guard.inspectToolResult("read", { path: "img1.png" }, [newImgBlock], "/ws").replaced, false);

  // Resetting turn clears counters so same image can be read again on next user turn
  guard.syncTurnSignature("0:0:aaa");
  guard.syncTurnSignature("0:1:bbb");
  assert.equal(guard.checkBeforeRead("read", { path: "img1.png" }, "/ws"), undefined);

  // Extension integration registers before_agent_start, tool_call, tool_result, and context (context last)
  const dir = await makeTempDir("pi-img-loop-ext-");
  const prevDir = process.env.PI_WEBUI_AGENT_DIR;
  process.env.PI_WEBUI_AGENT_DIR = dir;
  try {
    const handlers = new Map<string, (event: any, ctx?: any) => any>();
    const registeredOrder: string[] = [];
    registerWebUiImageBudget({
      on: (name: string, handler: (event: any, ctx?: any) => any) => {
        registeredOrder.push(name);
        handlers.set(name, handler);
      },
    } as Parameters<typeof registerWebUiImageBudget>[0]);
    assert.equal(registeredOrder.at(-1), "context");

    const ctx = { cwd: dir, ui: { setStatus: () => {} } };
    const toolCall = handlers.get("tool_call")!;
    const toolResult = handlers.get("tool_result")!;
    const beforeAgentStart = handlers.get("before_agent_start")!;
    const context = handlers.get("context")!;
    const extImg = fakeImage("ext-dup", 120);
    await fs.writeFile(path.join(dir, "shot.png"), Buffer.from(extImg.data, "base64"));

    await context({ messages: [{ role: "user", content: "turn 0" }] }, ctx);
    assert.equal(toolCall({ toolName: "read", input: { path: "shot.png" } }, ctx), undefined);
    assert.equal(toolResult({ toolName: "read", input: { path: "shot.png" }, content: [extImg] }, ctx), undefined);
    assert.equal(toolCall({ toolName: "read", input: { path: "shot.png" } }, ctx), undefined);
    assert.equal(toolResult({ toolName: "read", input: { path: "shot.png" }, content: [extImg] }, ctx), undefined);
    assert.equal(toolCall({ toolName: "read", input: { path: "shot.png" } }, ctx)?.block, true);

    beforeAgentStart({});
    assert.equal(toolCall({ toolName: "read", input: { path: "shot.png" } }, ctx), undefined);

    // P2-4: Same-turn compaction must NOT reset the loop guard counter
    await context({
      messages: [
        { role: "user", content: "earlier turn" },
        { role: "user", content: "active turn" },
      ],
    }, ctx);
    assert.equal(toolCall({ toolName: "read", toolCallId: "t1", input: { path: "shot.png" } }, ctx), undefined);
    assert.equal(toolResult({ toolName: "read", toolCallId: "t1", input: { path: "shot.png" }, content: [extImg] }, ctx), undefined);
    assert.equal(toolCall({ toolName: "read", toolCallId: "t2", input: { path: "shot.png" } }, ctx), undefined);
    assert.equal(toolResult({ toolName: "read", toolCallId: "t2", input: { path: "shot.png" }, content: [extImg] }, ctx), undefined);
    // Simulate mid-turn compaction replacing earlier turn with compactionSummary
    await context({
      messages: [
        { role: "compactionSummary", summary: "compacted earlier turn" },
        { role: "user", content: "active turn" },
      ],
    }, ctx);
    assert.equal(toolCall({ toolName: "read", toolCallId: "t3", input: { path: "shot.png" } }, ctx)?.block, true);
  } finally {
    if (prevDir === undefined) delete process.env.PI_WEBUI_AGENT_DIR;
    else process.env.PI_WEBUI_AGENT_DIR = prevDir;
  }
});

it("handles parallel read batches, symlink/file:// canonical paths, null stamps, and mid-read mutations", () => {
  const imgV1 = fakeImage("v1-bytes", 150);
  const imgV2 = fakeImage("v2-bytes", 150);

  // P2-1: Parallel batch after path is known as image blocks calls beyond maxReads at tool_call
  const stamps1 = new Map<string, string>([["/ws/p.png", "10:10"]]);
  const g1 = new ImageReadLoopGuard({ maxReads: 2, statPath: (p) => stamps1.get(p) ?? null });
  // Seed knowledge that /ws/p.png is an image (1 read completed)
  assert.equal(g1.checkBeforeRead("read", { path: "p.png" }, "/ws", "c0"), undefined);
  assert.equal(g1.inspectToolResult("read", { path: "p.png" }, [imgV1], "/ws", false, "c0").replaced, false);
  // Now 2 parallel tool_call hooks fire before any tool_result returns
  assert.equal(g1.checkBeforeRead("read", { path: "p.png" }, "/ws", "c1"), undefined); // 1 done + 1 in-flight = 2 allowed
  assert.equal(g1.checkBeforeRead("read", { path: "p.png" }, "/ws", "c2")?.block, true); // would be 3rd
  // Error result releases in-flight reservation
  g1.inspectToolResult("read", { path: "p.png" }, [{ type: "text", text: "err" }], "/ws", true, "c1");
  assert.equal(g1.checkBeforeRead("read", { path: "p.png" }, "/ws", "c3"), undefined);

  // P2-2: Symlink canonicalization, file:// URL, and null-stamp non-blocking
  const stamps2 = new Map<string, string>([["/real/img.png", "50:50"]]);
  const g2 = new ImageReadLoopGuard({
    maxReads: 2,
    statPath: (p) => stamps2.get(p) ?? null,
    canonicalizePath: (p) => (p === "/ws/alias.png" ? "/real/img.png" : p),
  });
  assert.equal(g2.checkBeforeRead("read", { path: "/real/img.png" }, "/ws", "s1"), undefined);
  assert.equal(g2.inspectToolResult("read", { path: "/real/img.png" }, [imgV1], "/ws", false, "s1").replaced, false);
  assert.equal(g2.checkBeforeRead("read", { path: "file:///real/img.png" }, "/ws", "s2"), undefined);
  assert.equal(g2.inspectToolResult("read", { path: "file:///real/img.png" }, [imgV1], "/ws", false, "s2").replaced, false);
  // Third read via symlink alias is blocked at tool_call
  assert.equal(g2.checkBeforeRead("read", { path: "alias.png" }, "/ws", "s3")?.block, true);

  // Null stamp (unverifiable file stat) must NOT permanently hard-block after file appears with valid stamp
  const stamps3 = new Map<string, string>();
  const g3 = new ImageReadLoopGuard({ maxReads: 2, statPath: (p) => stamps3.get(p) ?? null });
  g3.inspectToolResult("read", { path: "ephemeral.png" }, [imgV1], "/ws", false, "n1");
  g3.inspectToolResult("read", { path: "ephemeral.png" }, [imgV2], "/ws", false, "n2");
  stamps3.set("/ws/ephemeral.png", "2:2");
  assert.equal(g3.checkBeforeRead("read", { path: "ephemeral.png" }, "/ws", "n3"), undefined);

  // P2-3: Mid-read file mutation must not charge stale V1 result against V2 stamp
  const stamps4 = new Map<string, string>([["/ws/live.png", "1:100"]]);
  const g4 = new ImageReadLoopGuard({ maxReads: 2, statPath: (p) => stamps4.get(p) ?? null });
  assert.equal(g4.checkBeforeRead("read", { path: "live.png" }, "/ws", "m1"), undefined);
  assert.equal(g4.inspectToolResult("read", { path: "live.png" }, [imgV1], "/ws", false, "m1").replaced, false);
  // Second read starts while file is V1, file mutates to V2 before tool_result finishes
  assert.equal(g4.checkBeforeRead("read", { path: "live.png" }, "/ws", "m2"), undefined);
  stamps4.set("/ws/live.png", "2:200");
  assert.equal(g4.inspectToolResult("read", { path: "live.png" }, [imgV1], "/ws", false, "m2").replaced, false);
  // Reading V2 twice should still be allowed (stale V1 result did not consume V2's budget)
  assert.equal(g4.checkBeforeRead("read", { path: "live.png" }, "/ws", "m3"), undefined);
  assert.equal(g4.inspectToolResult("read", { path: "live.png" }, [imgV2], "/ws", false, "m3").replaced, false);
  assert.equal(g4.checkBeforeRead("read", { path: "live.png" }, "/ws", "m4"), undefined);
  assert.equal(g4.inspectToolResult("read", { path: "live.png" }, [imgV2], "/ws", false, "m4").replaced, false);
  assert.equal(g4.checkBeforeRead("read", { path: "live.png" }, "/ws", "m5")?.block, true);

  // Pi-1: Orphaned inFlight toolCallId cleared on next context step so it doesn't leak and block prematurely
  const g5 = new ImageReadLoopGuard({ maxReads: 2, statPath: () => "10:10" });
  assert.equal(g5.checkBeforeRead("read", { path: "leak.png" }, "/ws", "l1"), undefined);
  assert.equal(g5.inspectToolResult("read", { path: "leak.png" }, [imgV1], "/ws", false, "l1").replaced, false);
  // Start l2 that never produces tool_result (e.g. cancelled by another hook)
  assert.equal(g5.checkBeforeRead("read", { path: "leak.png" }, "/ws", "l2"), undefined);
  // Next context step starts (same turn signature) -> clears stale in-flight reservation
  g5.syncTurnSignature("same-turn");
  assert.equal(g5.checkBeforeRead("read", { path: "leak.png" }, "/ws", "l3"), undefined);
});

it("separates adaptive and overflow cache profiles before enforcing the count cap", async () => {
  const calls: number[][] = [];
  const result = await applyImageBudget([{ role: "user", content: [
    { type: "text", text: "x".repeat(1500 * 1024) }, ...Array(7).fill(fakeImage("same", 240 * 1024)),
  ] }], {
    budgetMb: 2, maxKeptImages: 4, cache: new Map(),
    compressImage: async (data, mimeType, { maxDim, targetMaxBytes }) => {
      calls.push([maxDim, targetMaxBytes]);
      return { data: data.slice(0, targetMaxBytes), mimeType };
    },
  });
  assert.deepEqual(calls, [[1280, 200 * 1024], [1024, Math.floor(128 * 1024 * 0.85)]]);
  assert.equal(result.stats.keptImages, 4);
  assert.ok(result.stats.keptBytes <= result.stats.budgetBytes);
});

it("compresses noisy PNG within the requested base64 budget with Pillow", (t) => {
  if (spawnSync("python3", ["-c", "from PIL import Image"]).status !== 0) return t.skip("Pillow unavailable");
  const input = execFileSync("python3", ["-c", `
import os, sys
from PIL import Image
Image.frombytes("RGB", (1600,1600), os.urandom(1600*1600*3)).save(sys.stdout.buffer, "PNG")
`], { maxBuffer: 10 * 1024 * 1024 });
  const target = 200 * 1024;
  return compressWithPillow(input, 1280, target).then((result) => {
    assert.ok(result && result.data.length > 0 && result.data.length <= target);
  });
});

it("persists custom and unlimited budgets without losing pins", async () => {
  const dir = await makeTempDir("pi-images-custom-");
  const pinnedBySession = { test: ["image"] };
  await writeImageBudgetConfig(dir, { pinnedBySession });
  for (const budgetMb of [16, 99, 0.5, Number.MAX_VALUE, null]) {
    await writeImageBudgetConfig(dir, { budgetMb });
    assert.deepEqual(await readImageBudgetConfig(dir), { budgetMb, pinnedBySession });
    assert.deepEqual(readImageBudgetConfigCached(dir), { budgetMb, pinnedBySession });
  }
});

it("rejects nonfinite budgets and protects corrupt image configuration", async () => {
  const dir = await makeTempDir("pi-images-invalid-");
  await fs.writeFile(path.join(dir, "webui-image-budget.json"), "{");
  await assert.rejects(writeImageBudgetConfig(dir, { budgetMb: 4 }), {
    code: "BAD_REQUEST", statusCode: 400, message: "图片上下文配置文件损坏，拒绝覆盖",
  });
  for (const value of [NaN, Infinity, -Infinity]) assert.equal(isValidImageBudgetMb(value), false);
});

it("uses only the byte limit for custom budgets without crowded compression", async () => {
  const messages = [{ role: "user", content: Array(15).fill(fakeImage("small", 240 * 1024)) }];
  const result = await applyImageBudget(messages, {
    budgetMb: 16, compressImage: async () => assert.fail("unexpected compression"),
  });
  assert.equal(result.stats.keptImages, 15);
  assert.ok((await applyImageBudget(messages, { budgetMb: 0.5 })).stats.omittedImages > 0);
  for (const [budgetMb, count] of [[2, 6], [4, 8], [8, 12]]) {
    assert.equal((await applyImageBudget(messages, { budgetMb })).stats.keptImages, count);
  }
});

it("unlimited budget preserves expired tool images and bypasses compression and eviction", async () => {
  const messages = [
    { role: "toolResult", content: [fakeImage("old", 1024 * 1024)] },
    { role: "assistant", content: "next" },
    { role: "user", content: [fakeImage("new", 1024 * 1024)] },
  ];
  const result = await applyImageBudget(messages, {
    budgetMb: null, maxKeptImages: 1, compressImage: async () => assert.fail("unexpected compression"),
  });
  assert.equal(result.changed, false);
  assert.equal(result.messages, messages);
  const { nonImageBytes, ...stats } = result.stats;
  assert.ok(nonImageBytes && nonImageBytes > 0);
  assert.deepEqual(stats, {
    totalImages: 2, keptImages: 2, omittedImages: 0, keptBytes: 2097152, originalBytes: 2097152,
    compressedCount: 0, budgetBytes: Infinity, extraOverheadBytes: 0, ephemeralOmitted: 0,
    unlimited: true, lastTurn: 0,
  });
  assert.equal(formatImageBudgetStatus(result.stats), "带图 2 张 · 约 2.0 MB · 不限");
  assert.equal(formatImageBudgetStatus({
    totalImages: 0, keptImages: 0, omittedImages: 0, keptBytes: 0, originalBytes: 0,
    compressedCount: 0, budgetBytes: Infinity, unlimited: true,
  }), "");
});

describe("JPEG /9j/ detection, compaction accounting, and 413/502 adaptive recovery", () => {
  it("distinguishes JPEG/Base64 strings starting with slash from external paths and URLs", () => {
    const inlineSamples = [
      "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAA==",
      "/9j/abcd",
      "data:image/jpeg;base64,/9j/4AAQSkZJRg==",
      "/w==",
      "////" + "A".repeat(40),
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAAB",
      "  /9j/4AAQSkZJRg==  ",
    ];
    for (const sample of inlineSamples) {
      assert.equal(isExternalImageRef(sample), false, `expected inline: ${sample}`);
      assert.equal(hasInlineImages([{ role: "toolResult", content: [{ type: "image", data: sample }] }]), true);
    }

    const externalSamples = [
      "/local",
      "/tmp/images/photo",
      "/home/dev/workspace/a.jpg",
      "/api/sessions/s1/images/u-0",
      "https://example.com/a.jpg",
      "HTTP://example.com/b.png",
      "blob:https://example.com/1234",
      "file:///tmp/a.png",
      "/short",
    ];
    for (const sample of externalSamples) {
      assert.equal(isExternalImageRef(sample), true, `expected external: ${sample}`);
      assert.equal(hasInlineImages([{ role: "toolResult", content: [{ type: "image", data: sample }] }]), false);
    }
    assert.equal(isExternalImageRef(""), false);
    assert.equal(hasInlineImages([{ role: "user", content: [{ type: "image", data: "   " }] }]), false);
    assert.equal(hasInlineImages([{ role: "user", content: [{ type: "image", data: "data:image/jpeg;base64,   " }] }]), false);
  });

  it("evicts 28 pure-JPEG images with compactionSummary and blocks turn-0 promotion after compaction", async () => {
    const jpeg = (tag: string, size: number) => ({
      type: "image" as const,
      mimeType: "image/jpeg",
      data: "/9j/" + tag.replace(/[^A-Za-z0-9]/g, "A").padEnd(size - 4, "B"),
    });
    const messages: Array<Record<string, unknown>> = [
      { role: "user", content: [{ type: "text", text: "pre-compact ref" }, jpeg("pre", 400_000)] },
      { role: "assistant", content: [{ type: "toolCall", id: "old0", arguments: { path: "old/p0.jpg" } }] },
      { role: "toolResult", toolCallId: "old0", content: [jpeg("old0", 400_000)] },
      { role: "compactionSummary", summary: "S".repeat(120_000), tokensBefore: 29_000 },
      { role: "user", content: [{ type: "text", text: "kept early user" }, jpeg("kept0", 400_000)] },
    ];
    // Add 25 more JPEGs across turns matching session 2 profile (~8 MB total).
    for (let i = 0; i < 25; i++) {
      if (i % 5 === 0) messages.push({ role: "user", content: `turn ${i}` });
      const id = `j${i}`;
      messages.push({ role: "assistant", content: [{ type: "toolCall", id, arguments: { path: `shot/${id}.jpg` } }] });
      messages.push({ role: "toolResult", toolCallId: id, content: [jpeg(id, 300_000)] });
    }
    assert.equal(hasInlineImages(messages), true);

    const res = await applyImageBudget(messages, {
      budgetMb: 8,
      extraOverheadBytes: DEFAULT_PROTOCOL_OVERHEAD_BYTES,
      compressImage: async (b64, _mime, { targetMaxBytes }) => ({
        data: b64.slice(0, Math.min(b64.length, targetMaxBytes)),
        mimeType: "image/jpeg",
      }),
    });
    assert.equal(res.changed, true);
    assert.equal(res.stats.totalImages, 28);
    assert.ok((res.stats.nonImageBytes ?? 0) >= 120_000);
    assert.ok(res.stats.keptBytes + (res.stats.nonImageBytes ?? 0) + DEFAULT_PROTOCOL_OVERHEAD_BYTES <= 8 * 1024 * 1024);
    assert.ok(res.stats.omittedImages >= 20);
    // Pre-compaction image must be omitted.
    const preBlock = (res.messages[0]!.content as Array<{ type: string }>)[1]!;
    assert.equal(preBlock.type, "text");
    // Post-compaction early user image should not be promoted as turn-0 reference when competing with newer turns.
    const postCompactionMessages = [
      { role: "compactionSummary", summary: "ok" },
      { role: "user", content: [jpeg("early", 600_000)] },
      { role: "user", content: "mid" },
      { role: "user", content: [jpeg("latest", 600_000)] },
    ];
    const postRes = await applyImageBudget(postCompactionMessages, { budgetMb: 1 });
    assert.equal((postRes.messages[1]!.content as Array<{ type: string }>)[0]!.type, "text");
    assert.equal((postRes.messages[3]!.content as Array<{ type: string }>)[0]!.type, "image");
  });

  it("sets budgetBytes to zero without 1.25x single-image overflow when non-image text exhausts budget", async () => {
    const messages = [
      { role: "user", content: [{ type: "text", text: "x".repeat(Math.floor(1.95 * 1024 * 1024)) }, fakeImage("one", 100_000)] },
    ];
    const res = await applyImageBudget(messages, {
      budgetMb: 2,
      extraOverheadBytes: 256 * 1024,
    });
    assert.equal(res.stats.budgetBytes, 0);
    assert.equal(res.stats.keptImages, 0);
    assert.equal(res.stats.omittedImages, 1);
  });

  it("counts mixed PNG/WebP/JPEG inline images and infers JPEG mimeType from /9j/", async () => {
    const jpegRaw = "/9j/" + "A".repeat(400_000);
    const pngRaw = "iVBORw0KGgo=" + "B".repeat(400_000);
    const webpRaw = "UklGR" + "C".repeat(400_000);
    const messages = [
      { role: "user", content: [{ type: "image", data: jpegRaw }, { type: "image", data: pngRaw }, { type: "image", data: webpRaw }] },
    ];
    const seenMimes: string[] = [];
    const res = await applyImageBudget(messages, {
      budgetMb: 4,
      compressImage: async (b64, mimeType) => {
        seenMimes.push(mimeType);
        return { data: b64.slice(0, 120_000), mimeType };
      },
    });
    assert.equal(res.stats.totalImages, 3);
    assert.deepEqual(seenMimes, ["image/jpeg", "image/png", "image/webp"]);
  });

  it("deduplicates repeated 502s inside one attempt, escalates smoothly to zero images even on unlimited, and recovers next turn", async () => {
    let clock = 1_000;
    const recovery = new ImagePayloadRecoveryState({ now: () => clock });
    const makeImg = (tag: string, size: number) => ({ type: "image" as const, data: "/9j/" + tag.padEnd(size - 4, "A"), mimeType: "image/jpeg" });
    const turn0 = [
      { role: "user", content: [makeImg("u1", 1_000_000), makeImg("u2", 1_000_000), makeImg("u3", 1_000_000), makeImg("u4", 1_000_000)] },
    ];
    // Simulate compressor that shrinks to targetMaxBytes down to a realistic floor of 150 KB.
    const shrink = async (b64: string, mimeType: string, opts: { targetMaxBytes: number }) => ({
      data: b64.slice(0, Math.min(b64.length, Math.max(150_000, opts.targetMaxBytes))),
      mimeType,
    });

    assert.equal(isPayloadFailureStatus(413), true);
    assert.equal(isPayloadFailureStatus(502), true);
    assert.equal(isPayloadFailureStatus(429), false);
    assert.deepEqual(isPayloadFailureErrorMessage("502 Bad Gateway"), { matched: true, status: 502 });
    assert.deepEqual(isPayloadFailureErrorMessage("413 Request Entity Too Large"), { matched: true, status: 413 });
    assert.deepEqual(isPayloadFailureErrorMessage("rate limit 429"), { matched: false });

    // Attempt 1 under unlimited (null)
    recovery.syncConfig("null");
    let ov = recovery.getContextOverrides(0, null);
    let applied = await applyImageBudget(turn0, { budgetMb: null, ...ov });
    assert.equal(applied.stats.keptImages, 4);
    recovery.beginAttempt({ configKey: "null", configuredBudgetMb: null, stats: applied.stats, lastTurn: 0 });
    // Repeated 502s from internal retry + message_end must only escalate ONCE.
    assert.equal(recovery.recordProviderResponse(502).escalated, true);
    assert.equal(recovery.getBackoffLevel(), 1);
    assert.equal(recovery.recordProviderResponse(502).escalated, false);
    assert.equal(recovery.recordProviderResponse(502).escalated, false);
    assert.equal(recovery.recordAssistantMessageEnd({ role: "assistant", stopReason: "error", errorMessage: "502 Bad Gateway" }).escalated, false);
    assert.equal(recovery.getBackoffLevel(), 1);

    // Attempt 2: backoff level 1 (budget 2 MB / 2 imgs) with realistic wire size -> 413 escalates to level 2
    clock += 500;
    ov = recovery.getContextOverrides(0, null);
    assert.equal(ov.degradedMode, "backoff");
    applied = await applyImageBudget(turn0, { budgetMb: null, ...ov });
    assert.ok(applied.stats.keptImages === 2);
    assert.equal(formatImageBudgetStatus(applied.stats).includes("已降载"), true);
    recovery.beginAttempt({ configKey: "null", configuredBudgetMb: null, stats: applied.stats, lastTurn: 0 });
    assert.equal(recovery.recordProviderResponse(413).escalated, true);
    assert.equal(recovery.getBackoffLevel(), 2);

    // Attempt 3: backoff level 2 (budget 800 KB / 1 img) -> compresses cleanly, still keeps 1 image, then 502 escalates to level 3
    ov = recovery.getContextOverrides(0, null);
    applied = await applyImageBudget(turn0, { budgetMb: null, compressImage: shrink, ...ov });
    assert.ok(applied.stats.keptBytes <= ov.overrideBudgetBytes!);
    assert.equal(applied.stats.keptImages, 1);
    recovery.beginAttempt({ configKey: "null", configuredBudgetMb: null, stats: applied.stats, lastTurn: 0 });
    const emergency = recovery.recordProviderResponse(502);
    assert.equal(emergency.escalated, true);
    assert.equal(emergency.backoffLevel, 3);
    assert.match(emergency.notifyText ?? "", /下次请求将临时省略图片/);

    // Attempt 4: emergency strips all images even under unlimited budget
    ov = recovery.getContextOverrides(0, null);
    assert.equal(ov.overrideBudgetBytes, 0);
    assert.equal(ov.degradedMode, "emergency");
    applied = await applyImageBudget(turn0, { budgetMb: null, ...ov });
    assert.equal(applied.stats.keptImages, 0);
    assert.equal(applied.stats.omittedImages, 4);
    assert.equal(formatImageBudgetStatus(applied.stats), "已紧急省略 4 张图");
    recovery.beginAttempt({ configKey: "null", configuredBudgetMb: null, stats: applied.stats, lastTurn: 0 });
    recovery.recordProviderResponse(200);

    // Same turn stays zero-image so retry cannot bounce back into 502
    assert.equal(recovery.getContextOverrides(0, null).overrideBudgetBytes, 0);
    // Next user turn relaxes to conservative ceiling
    const nextTurnOv = recovery.getContextOverrides(1, null);
    assert.ok(nextTurnOv.overrideBudgetBytes && nextTurnOv.overrideBudgetBytes > 0);
    assert.equal(nextTurnOv.overrideMaxKeptImages, 2);

    // Config change resets ceiling completely
    assert.equal(recovery.syncConfig("8"), true);
    assert.equal(recovery.getContextOverrides(1, 8).overrideBudgetBytes, undefined);
  });

  it("locks safe ceiling after level-1 recovery and ignores 502 on text-only turns", async () => {
    const recovery = new ImagePayloadRecoveryState();
    const imgs = [{ role: "user", content: [fakeImage("a", 900_000), fakeImage("b", 900_000)] }];
    recovery.syncConfig("8");
    const first = await applyImageBudget(imgs, { budgetMb: 8, ...recovery.getContextOverrides(0, 8) });
    recovery.beginAttempt({ configKey: "8", configuredBudgetMb: 8, stats: first.stats, lastTurn: 0 });
    assert.equal(recovery.recordProviderResponse(502).escalated, true);

    const retry = await applyImageBudget(imgs, { budgetMb: 8, ...recovery.getContextOverrides(0, 8) });
    recovery.beginAttempt({ configKey: "8", configuredBudgetMb: 8, stats: retry.stats, lastTurn: 0 });
    recovery.recordProviderResponse(200);
    assert.ok(recovery.getSafeCeiling().bytes && recovery.getSafeCeiling().bytes! < 8 * 1024 * 1024);

    // Text-only turn getting 502 must not escalate or change image ceiling
    const beforeCeiling = recovery.getSafeCeiling();
    recovery.beginTextOnlyAttempt({ nonImageBytes: 200, lastTurn: 1 });
    assert.equal(recovery.recordProviderResponse(502).escalated, false);
    assert.deepEqual(recovery.getSafeCeiling(), beforeCeiling);
  });

  it("inspects OpenAI/Anthropic/Gemini payloads, learns overhead bytes, and writes redacted telemetry logs", async () => {
    const b64 = "/9j/" + "Z".repeat(400);
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    const payload = {
      model: "test-model",
      system: "S".repeat(400_000),
      messages: [
        { role: "user", content: [{ type: "image_url", image_url: { url: `data:image/jpeg;base64,${b64}` } }] },
        { role: "user", content: [{ type: "image", source: { type: "base64", data: b64 } }] },
        { role: "user", parts: [{ inlineData: { data: b64 } }, { inline_data: { data: b64 } }] },
        circular,
      ],
    };
    const inspected = inspectProviderPayload({
      messages: payload.messages.slice(0, 3),
      system: payload.system,
    });
    assert.equal(inspected.imageCount, 4);
    assert.equal(inspected.imageBase64Bytes, 4 * b64.length);
    assert.ok(inspected.payloadBytes > 400_000);
    assert.equal(inspectProviderPayload(payload).imageCount, 4);

    const dir = await makeTempDir("pi-img-telemetry-");
    const prevDir = process.env.PI_WEBUI_AGENT_DIR;
    const prevSid = process.env.PI_WEBUI_SESSION_ID;
    process.env.PI_WEBUI_AGENT_DIR = dir;
    process.env.PI_WEBUI_SESSION_ID = "sess-tel";
    try {
      const handlers = new Map<string, (event: any, ctx?: any) => any>();
      const notifications: string[] = [];
      const ctx = {
        ui: {
          setStatus: () => {},
          notify: (msg: string) => notifications.push(msg),
        },
      };
      registerWebUiImageBudget({
        on: (name: string, handler: (event: any, ctx?: any) => any) => {
          handlers.set(name, handler);
        },
      } as Parameters<typeof registerWebUiImageBudget>[0]);

      const contextHandler = handlers.get("context")!;
      const reqHandler = handlers.get("before_provider_request")!;
      const resHandler = handlers.get("after_provider_response")!;

      const jpeg = "/9j/" + "Q".repeat(600_000);
      await contextHandler({ messages: [{ role: "user", content: [{ type: "image", data: jpeg, mimeType: "image/jpeg" }] }] }, ctx);
      assert.equal(reqHandler({ payload: { system: "H".repeat(500_000), messages: [{ type: "image_url", image_url: { url: `data:image/jpeg;base64,${jpeg}` } }] } }, ctx), undefined);
      resHandler({ status: 502 }, ctx);
      assert.equal(notifications.length, 1);

      await new Promise((r) => setTimeout(r, 80));
      const logText = await fs.readFile(path.join(dir, "cache", "image-budget.log"), "utf8");
      assert.equal(logText.includes("/9j/"), false);
      assert.equal(logText.includes("QQQQ"), false);
      const entries = logText.trim().split("\n").map((l) => JSON.parse(l));
      assert.ok(entries.some((e) => e.event === "request" && e.imageCount === 1 && e.payloadBytes > 1_000_000));
      assert.ok(entries.some((e) => e.event === "backoff" && e.upstreamStatus === 502 && e.backoffLevel === 1));
    } finally {
      if (prevDir === undefined) delete process.env.PI_WEBUI_AGENT_DIR;
      else process.env.PI_WEBUI_AGENT_DIR = prevDir;
      if (prevSid === undefined) delete process.env.PI_WEBUI_SESSION_ID;
      else process.env.PI_WEBUI_SESSION_ID = prevSid;
    }
  });

  it("recognizes OpenAI Responses input_image blocks so image bytes are not treated as text overhead", () => {
    const b64 = "/9j/" + "R".repeat(300_000);
    const payload = {
      model: "gpt-test",
      input: [
        {
          role: "user",
          content: [
            { type: "input_text", text: "inspect" },
            { type: "input_image", image_url: `data:image/jpeg;base64,${b64}` },
          ],
        },
      ],
    };
    const inspected = inspectProviderPayload(payload);
    assert.equal(inspected.imageCount, 1);
    assert.equal(inspected.imageBase64Bytes, b64.length);

    const recovery = new ImagePayloadRecoveryState();
    recovery.beginAttempt({
      configKey: "4",
      configuredBudgetMb: 4,
      stats: {
        totalImages: 1, keptImages: 1, omittedImages: 0, keptBytes: b64.length, originalBytes: b64.length,
        compressedCount: 0, budgetBytes: 4 * 1024 * 1024, nonImageBytes: 7, ephemeralOmitted: 0,
      },
      lastTurn: 0,
    });
    recovery.recordProviderPayload(payload);
    assert.equal(recovery.getObservedOverheadBytes(), DEFAULT_PROTOCOL_OVERHEAD_BYTES);
  });

  it("caps backoff and safe-ceiling overrides by remaining finite configured budget after non-image headroom", async () => {
    const messages = [
      { role: "user", content: [{ type: "text", text: "x".repeat(3 * 1024 * 1024) }, fakeImage("img", 1_200_000)] },
    ];
    const res = await applyImageBudget(messages, {
      budgetMb: 4,
      extraOverheadBytes: DEFAULT_PROTOCOL_OVERHEAD_BYTES,
      overrideBudgetBytes: 2 * 1024 * 1024,
      overrideMaxKeptImages: 2,
      degradedMode: "backoff",
    });
    // Remaining budget = 4 MB - ceil(3.25 MB / 128 KiB) * 128 KiB = 768 KiB < 2 MB override.
    assert.ok(res.stats.budgetBytes <= 768 * 1024, `expected <= 768 KiB, got ${res.stats.budgetBytes}`);
    assert.ok(res.stats.keptBytes <= res.stats.budgetBytes);
    assert.equal(res.stats.keptImages, 0);
  });

  it("clears emergency zero-image mode after compaction reduces user turn count or on a new user turn", async () => {
    const recovery = new ImagePayloadRecoveryState();
    recovery.syncConfig("null");
    recovery.beginAttempt({
      configKey: "null",
      configuredBudgetMb: null,
      stats: {
        totalImages: 1, keptImages: 1, omittedImages: 0, keptBytes: 128 * 1024, originalBytes: 128 * 1024,
        compressedCount: 0, budgetBytes: Infinity, nonImageBytes: 0, ephemeralOmitted: 0,
      },
      lastTurn: 20,
    });
    const emergency = recovery.recordProviderResponse(502);
    assert.equal(emergency.backoffLevel, 3);
    assert.match(emergency.notifyText ?? "", /下次请求将临时省略图片/);
    assert.doesNotMatch(emergency.notifyText ?? "", /后重试/);

    // Same turn count (20) without compaction stays in emergency zero-image mode.
    assert.equal(recovery.getContextOverrides(20, null).overrideBudgetBytes, 0);
    // After compaction drops user turn count from 20 to 2, emergency mode MUST relax.
    const afterCompact = recovery.getContextOverrides(2, null);
    assert.ok(afterCompact.overrideBudgetBytes && afterCompact.overrideBudgetBytes > 0);
    assert.equal(afterCompact.overrideMaxKeptImages, 2);
  });

  it("reports next-request reduction instead of claiming a retry already happened", () => {
    const recovery = new ImagePayloadRecoveryState();
    recovery.syncConfig("8");
    recovery.beginAttempt({
      configKey: "8",
      configuredBudgetMb: 8,
      stats: {
        totalImages: 2, keptImages: 2, omittedImages: 0, keptBytes: 2 * 1024 * 1024, originalBytes: 2 * 1024 * 1024,
        compressedCount: 0, budgetBytes: 8 * 1024 * 1024, nonImageBytes: 0, ephemeralOmitted: 0,
      },
      lastTurn: 1,
    });
    const fail = recovery.recordProviderResponse(413);
    assert.equal(fail.escalated, true);
    assert.match(fail.notifyText ?? "", /下次请求将自动压缩并缩减历史图片/);
    assert.doesNotMatch(fail.notifyText ?? "", /后重试/);
  });
});
