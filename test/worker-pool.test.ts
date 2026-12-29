import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { afterEach, describe, it } from "node:test";
import fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createWebUiServer } from "../src/server/server.js";
import { McpClientPool } from "../src/server/mcp-client.js";
import { SwarmService } from "../src/server/swarm-service.js";
import type { RpcResponse } from "../src/server/rpc-client.js";
import {
  WorkerPool,
  resolveTierPolicy,
  type PiRpcClientLike,
} from "../src/server/worker-pool.js";

const GB = 1024 * 1024 * 1024;
const MB = 1024 * 1024;

class FakeRpcClient extends EventEmitter implements PiRpcClientLike {
  readonly sessionId: string;
  readonly commands: Array<{ command: string; payload?: Record<string, unknown> }> = [];
  readonly rawRecords: Array<Record<string, unknown>> = [];
  started = false;
  alive = false;
  closedCount = 0;
  commandHandler?: (
    command: string,
    payload?: Record<string, unknown>,
  ) => Promise<RpcResponse> | RpcResponse;

  constructor(sessionId: string) {
    super();
    this.sessionId = sessionId;
  }

  start(): void {
    this.started = true;
    this.alive = true;
  }

  async sendCommand(
    command: string,
    payload?: Record<string, unknown>,
  ): Promise<RpcResponse> {
    this.commands.push({ command, payload });
    if (this.commandHandler) {
      return await this.commandHandler(command, payload);
    }
    return { type: "response", command, success: true, data: {} };
  }

  async sendRaw(obj: Record<string, unknown>): Promise<void> {
    this.rawRecords.push(obj);
  }

  getStderrTail(): string {
    return "";
  }

  getPid(): number | null {
    return 1001;
  }

  isAlive(): boolean {
    return this.alive;
  }

  async gracefulClose(): Promise<void> {
    this.closedCount += 1;
    this.alive = false;
  }

  emitRpcEvent(event: Record<string, unknown>): void {
    this.emit("event", event);
  }
}

describe("resolveTierPolicy", () => {
  it("maps host memory thresholds to low, standard, and high tiers", () => {
    assert.deepEqual(resolveTierPolicy(1 * GB), {
      memoryTier: "low",
      maxWorkers: 2,
      idleTtlSec: 180,
      maxEvents: 512,
      maxEventBytes: 1 * MB,
    });

    assert.deepEqual(resolveTierPolicy(2 * GB), {
      memoryTier: "low",
      maxWorkers: 2,
      idleTtlSec: 180,
      maxEvents: 512,
      maxEventBytes: 1 * MB,
    });

    assert.deepEqual(resolveTierPolicy(4 * GB), {
      memoryTier: "standard",
      maxWorkers: 4,
      idleTtlSec: 420,
      maxEvents: 1024,
      maxEventBytes: 2 * MB,
    });

    assert.deepEqual(resolveTierPolicy(6 * GB), {
      memoryTier: "standard",
      maxWorkers: 4,
      idleTtlSec: 420,
      maxEvents: 1024,
      maxEventBytes: 2 * MB,
    });

    assert.deepEqual(resolveTierPolicy(16 * GB), {
      memoryTier: "high",
      maxWorkers: 6,
      idleTtlSec: 600,
      maxEvents: 2048,
      maxEventBytes: 4 * MB,
    });
  });

  it("applies explicit memoryTier, maxWorkers, and idleTtlSec overrides", () => {
    assert.deepEqual(
      resolveTierPolicy(16 * GB, {
        memoryTier: "low",
        maxWorkers: 5,
        idleTtlSec: 90,
      }),
      {
        memoryTier: "low",
        maxWorkers: 5,
        idleTtlSec: 90,
        maxEvents: 512,
        maxEventBytes: 1 * MB,
      },
    );

    assert.deepEqual(
      resolveTierPolicy(4 * GB, {
        maxWorkers: 0,
        idleTtlSec: -10,
      }),
      {
        memoryTier: "standard",
        maxWorkers: 4,
        idleTtlSec: 420,
        maxEvents: 1024,
        maxEventBytes: 2 * MB,
      },
    );
  });
});

describe("WorkerPool", () => {
  const pools: WorkerPool[] = [];

  it("reserves starting slots without blocking other handshakes and ignores late state", { timeout: 5000 }, async () => {
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    let signal!: () => void;
    const entered = new Promise<void>((resolve) => { signal = resolve; });
    const clients = new Map<string, FakeRpcClient>();
    const pool = new WorkerPool({
      initialStateHandshake: true, maxWorkers: 2, reaperIntervalMs: 0,
      clientFactory: ({ sessionId }) => {
        const client = new FakeRpcClient(sessionId);
        clients.set(sessionId, client);
        if (sessionId === "s1") client.commandHandler = async (command) => {
          if (command === "get_state") {
            signal();
            await blocked;
          }
          return { type: "response", command, success: true, data: { isStreaming: true } };
        };
        return client;
      },
    });
    pools.push(pool);
    const start = (id: string) => pool.ensureWorker(id, "/tmp", id, id);
    const first = start("s1");
    try {
      await entered;
      await start("s2");
      clients.get("s2")!.emitRpcEvent({ type: "agent_start" });
      assert.equal(pool.getWorkerStatus("s2"), "running");
      await assert.rejects(start("s3"), { statusCode: 429, code: "WORKER_LIMIT_REACHED" });
      assert.equal(pool.getWorkerStatus("s1"), "starting");
      assert.equal(clients.get("s1")!.closedCount, 0);
      await pool.stopWorker("s1");
      const late: string[] = [];
      for (const event of ["workerStateChanged", "metricsChanged"]) pool.on(event, () => late.push(event));
      release();
      await assert.rejects(first, { code: "INTERNAL_ERROR" });
      assert.equal(pool.hasWorker("s1"), false);
      assert.deepEqual(late, []);
    } finally {
      release();
      await first.catch(() => undefined);
    }
  });

  function createTestPool(opts?: {
    maxWorkers?: number;
    idleTtlSec?: number;
    memoryTier?: "low" | "standard" | "high";
  }) {
    const clients = new Map<string, FakeRpcClient>();
    let factoryCalls = 0;

    const pool = new WorkerPool({
      maxWorkers: opts?.maxWorkers ?? 2,
      idleTtlSec: opts?.idleTtlSec ?? 180,
      memoryTier: opts?.memoryTier ?? "low",
      reaperIntervalMs: 0,
      clientFactory: ({ sessionId }) => {
        factoryCalls += 1;
        const client = new FakeRpcClient(sessionId);
        clients.set(sessionId, client);
        return client;
      },
    });
    pools.push(pool);
    return {
      pool,
      clients,
      getFactoryCalls: () => factoryCalls,
    };
  }

  afterEach(async () => {
    while (pools.length > 0) {
      const pool = pools.pop();
      if (pool) {
        await pool.disposeAll();
      }
    }
  });

  it("performs strict lazy spawn (0 workers on construction)", async () => {
    const { pool, getFactoryCalls } = createTestPool();
    assert.equal(getFactoryCalls(), 0);
    assert.equal(pool.getSystemMetrics().activeWorkerCount, 0);

    await pool.ensureWorker("s1", "/repo", "/repo/s1.jsonl", "Session 1");
    assert.equal(getFactoryCalls(), 1);
    assert.equal(pool.getSystemMetrics().activeWorkerCount, 1);
    assert.equal(pool.getWorkerStatus("s1"), "idle");
  });

  it("evicts least-recently-used idle worker when maxWorkers is reached", async () => {
    let fakeNow = 1_000_000;
    const origDateNow = Date.now;
    Date.now = () => (fakeNow += 100);

    try {
      const { pool, clients } = createTestPool({ maxWorkers: 2 });
      const stateChanges: Array<{ sessionId: string; status: string | null; reason?: string }> = [];
      pool.on("workerStateChanged", (evt) => stateChanges.push(evt));

      await pool.ensureWorker("s1", "/repo", "/repo/s1.jsonl", "S1");
      await pool.ensureWorker("s2", "/repo", "/repo/s2.jsonl", "S2");

      // Touch s1 so s2 becomes the least-recently-used idle worker
      await pool.sendCommand("s1", "get_state");

      await pool.ensureWorker("s3", "/repo", "/repo/s3.jsonl", "S3");

      assert.equal(pool.hasWorker("s1"), true);
      assert.equal(pool.hasWorker("s2"), false);
      assert.equal(pool.hasWorker("s3"), true);
      assert.equal(clients.get("s2")?.closedCount, 1);
      assert.ok(
        stateChanges.some(
          (e) => e.sessionId === "s2" && e.status === null && e.reason === "evicted_lru",
        ),
      );
    } finally {
      Date.now = origDateNow;
    }
  });

  it("throws WORKER_LIMIT_REACHED (429) when all workers are streaming or waitingUi", async () => {
    const { pool, clients } = createTestPool({ maxWorkers: 2 });

    await pool.ensureWorker("s1", "/repo", "/repo/s1.jsonl", "S1");
    await pool.ensureWorker("s2", "/repo", "/repo/s2.jsonl", "S2");

    // s1 becomes busy (streaming)
    clients.get("s1")!.emitRpcEvent({ type: "agent_start" });
    assert.equal(pool.getWorkerStatus("s1"), "running");

    // s2 becomes waitingUi
    clients.get("s2")!.emitRpcEvent({
      type: "extension_ui_request",
      id: "ui-1",
      method: "select",
      title: "Pick one",
    });
    assert.equal(pool.getWorkerStatus("s2"), "waitingUi");

    await assert.rejects(
      pool.ensureWorker("s3", "/repo", "/repo/s3.jsonl", "S3"),
      (err: unknown) => {
        const e = err as { code?: string; statusCode?: number };
        assert.equal(e.code, "WORKER_LIMIT_REACHED");
        assert.equal(e.statusCode, 429);
        return true;
      },
    );
  });

  it("keeps streaming on agent_end and transitions to idle only on agent_settled", async () => {
    const { pool, clients } = createTestPool();
    await pool.ensureWorker("s1", "/repo", "/repo/s1.jsonl", "S1");
    const client = clients.get("s1")!;

    client.emitRpcEvent({ type: "agent_start" });
    client.emitRpcEvent({
      type: "message_update",
      assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "hello" },
    });
    client.emitRpcEvent({
      type: "tool_execution_start",
      toolCallId: "tc-1",
      toolName: "read",
      args: { path: "a.ts" },
    });

    assert.equal(pool.getWorkerStatus("s1"), "running");

    // agent_end must NOT end streaming
    client.emitRpcEvent({ type: "agent_end" });
    assert.equal(pool.getWorkerStatus("s1"), "running");
    const midSnapshot = pool.getSnapshot("s1");
    assert.ok(midSnapshot);
    assert.equal(midSnapshot.isStreaming, true);
    assert.ok(midSnapshot.partialAssistant);
    assert.ok(midSnapshot.activeTools["tc-1"]);

    // agent_settled transitions back to idle and clears transient streaming state
    client.emitRpcEvent({ type: "agent_settled" });
    assert.equal(pool.getWorkerStatus("s1"), "idle");
    const settledSnapshot = pool.getSnapshot("s1");
    assert.ok(settledSnapshot);
    assert.equal(settledSnapshot.isStreaming, false);
    assert.equal(settledSnapshot.partialAssistant, null);
    assert.deepEqual(settledSnapshot.activeTools, {});
  });

  it("stopInteractive sends clear_queue first, captures recovered queues, then sends abort", async () => {
    const { pool, clients } = createTestPool();
    await pool.ensureWorker("s1", "/repo", "/repo/s1.jsonl", "S1");
    const client = clients.get("s1")!;

    client.commandHandler = async (command) => {
      if (command === "clear_queue") {
        return {
          type: "response",
          command,
          success: true,
          data: { steering: ["steer-1"], followUp: ["follow-1", "follow-2"] },
        };
      }
      return { type: "response", command, success: true, data: {} };
    };

    const recovered = await pool.stopInteractive("s1");
    assert.deepEqual(recovered, {
      steering: ["steer-1"],
      followUp: ["follow-1", "follow-2"],
    });
    assert.deepEqual(
      client.commands.map((c) => c.command),
      ["clear_queue", "abort"],
    );
  });

  it("subscribe returns replay inside ring buffer window and snapshot when evicted or missing", async () => {
    // memoryTier "low" has maxEvents: 512, maxEventBytes: 1MB
    const { pool, clients } = createTestPool({ memoryTier: "low" });
    await pool.ensureWorker("s1", "/repo", "/repo/s1.jsonl", "S1");
    const client = clients.get("s1")!;

    // Emit 5 events (seq 1..5)
    for (let i = 1; i <= 5; i += 1) {
      client.emitRpcEvent({ type: "queue_update", steering: [`m${i}`], followUp: [] });
    }

    // lastSeq within window -> replay
    const replay = pool.subscribe("s1", 2);
    assert.ok(replay);
    assert.equal(replay.mode, "replay");
    assert.deepEqual(
      replay.events?.map((e) => e.seq),
      [3, 4, 5],
    );

    // lastSeq omitted -> snapshot
    const noSeq = pool.subscribe("s1");
    assert.ok(noSeq);
    assert.equal(noSeq.mode, "snapshot");
    assert.equal(noSeq.snapshot?.seq, 5);

    // Push 520 more events to overflow maxEvents (512) and evict early sequences
    for (let i = 6; i <= 525; i += 1) {
      client.emitRpcEvent({ type: "queue_update", steering: [`m${i}`], followUp: [] });
    }

    // seq 2 is now evicted -> snapshot
    const evicted = pool.subscribe("s1", 2);
    assert.ok(evicted);
    assert.equal(evicted.mode, "snapshot");
    assert.equal(evicted.snapshot?.seq, 525);

    // Earliest seq in window is 525 - 512 + 1 = 14; lastSeq 13 (earliestSeq - 1) is still replayable
    const boundaryReplay = pool.subscribe("s1", 13);
    assert.ok(boundaryReplay);
    assert.equal(boundaryReplay.mode, "replay");
    assert.equal(boundaryReplay.events?.length, 512);
    assert.equal(boundaryReplay.events?.[0].seq, 14);
  });

  it("tracks auto_retry, summarization retry, compaction reason, and willRetry in snapshots", async () => {
    const client = new FakeRpcClient("s-retry");
    const pool = new WorkerPool({
      maxWorkers: 2,
      reaperIntervalMs: 0,
      clientFactory: () => client,
    });
    await pool.ensureWorker("s-retry", "/tmp", "/tmp/s-retry.jsonl", "Retry Session");

    client.emitRpcEvent({
      type: "auto_retry_start",
      attempt: 2,
      maxAttempts: 3,
      delayMs: 4000,
      errorMessage: "502 Bad Gateway",
    });
    let snap = pool.getSnapshot("s-retry");
    assert.equal(snap?.isStreaming, true);
    assert.equal(snap?.retryState?.kind, "model");
    assert.equal(snap?.retryState?.attempt, 2);
    assert.equal(snap?.retryState?.errorMessage, "502 Bad Gateway");

    client.emitRpcEvent({ type: "auto_retry_end", success: true, attempt: 2 });
    assert.equal(pool.getSnapshot("s-retry")?.retryState, null);

    client.emitRpcEvent({ type: "compaction_start", reason: "overflow" });
    snap = pool.getSnapshot("s-retry");
    assert.equal(snap?.isCompacting, true);
    assert.equal(snap?.compactionReason, "overflow");

    client.emitRpcEvent({ type: "compaction_end", reason: "overflow", aborted: false, willRetry: true });
    snap = pool.getSnapshot("s-retry");
    assert.equal(snap?.isCompacting, false);
    assert.equal(snap?.compactionReason, null);
    assert.equal(snap?.isStreaming, true);

    client.emitRpcEvent({ type: "agent_settled", aborted: false });
    snap = pool.getSnapshot("s-retry");
    assert.equal(snap?.isStreaming, false);
    assert.equal(snap?.retryState, null);
    assert.equal(snap?.liveActivity, null);
  });

  it("tracks fine-grained liveActivity across turn, thinking, toolcall_delta, and submitting_tools", async () => {
    const client = new FakeRpcClient("s-live");
    const pool = new WorkerPool({
      maxWorkers: 2,
      reaperIntervalMs: 0,
      clientFactory: () => client,
    });
    await pool.ensureWorker("s-live", "/tmp", "/tmp/s-live.jsonl", "Live Session");

    client.emitRpcEvent({ type: "agent_start" });
    assert.equal(pool.getSnapshot("s-live")?.liveActivity?.stage, "waiting");

    client.emitRpcEvent({ type: "turn_start" });
    assert.equal(pool.getSnapshot("s-live")?.liveActivity?.turnCount, 1);

    client.emitRpcEvent({
      type: "message_start",
      message: { role: "assistant", model: "claude-sonnet-4-5", provider: "anthropic" },
    });
    let live = pool.getSnapshot("s-live")?.liveActivity;
    assert.equal(live?.stage, "model_connected");
    assert.equal(live?.activeModel, "claude-sonnet-4-5");

    client.emitRpcEvent({
      type: "message_update",
      assistantMessageEvent: { type: "thinking_start", contentIndex: 0 },
    });
    live = pool.getSnapshot("s-live")?.liveActivity;
    assert.equal(live?.stage, "thinking");
    assert.equal(live?.thinkingChars, 0);

    client.emitRpcEvent({
      type: "message_update",
      assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "分析代码结构" },
    });
    assert.equal(pool.getSnapshot("s-live")?.liveActivity?.thinkingChars, 6);

    // pi-ai carries tool name & args inside partial.content[contentIndex]
    client.emitRpcEvent({
      type: "message_update",
      assistantMessageEvent: {
        type: "toolcall_start",
        contentIndex: 1,
        partial: { content: [{ type: "thinking", thinking: "分析代码结构" }, { type: "toolCall", id: "tc-1", name: "write", arguments: {} }] },
      },
    });
    live = pool.getSnapshot("s-live")?.liveActivity;
    assert.equal(live?.stage, "tool_preparing");
    assert.equal(live?.toolName, "write");

    client.emitRpcEvent({
      type: "message_update",
      assistantMessageEvent: {
        type: "toolcall_delta",
        contentIndex: 1,
        delta: '{"path":"src/big.ts","content":"' + "x".repeat(600) + '"}',
        partial: {
          content: [
            { type: "thinking", thinking: "分析代码结构" },
            { type: "toolCall", id: "tc-1", name: "write", arguments: { path: "src/big.ts" } },
          ],
        },
      },
    });
    live = pool.getSnapshot("s-live")?.liveActivity;
    assert.equal(live?.stage, "tool_preparing");
    assert.equal(live?.toolName, "write");
    assert.equal(live?.toolTarget, "src/big.ts");
    assert.ok((live?.toolArgBytes ?? 0) >= 600);

    client.emitRpcEvent({ type: "tool_execution_start", toolCallId: "tc-1", toolName: "write", args: { path: "src/big.ts" } });
    assert.equal(pool.getSnapshot("s-live")?.liveActivity?.stage, "tools");

    client.emitRpcEvent({ type: "tool_execution_end", toolCallId: "tc-1", toolName: "write", isError: false, result: "ok" });
    assert.equal(pool.getSnapshot("s-live")?.liveActivity?.stage, "submitting_tools");

    client.emitRpcEvent({ type: "turn_start" });
    live = pool.getSnapshot("s-live")?.liveActivity;
    assert.equal(live?.stage, "submitting_tools");
    assert.equal(live?.turnCount, 2);

    client.emitRpcEvent({ type: "agent_settled", aborted: false });
    assert.equal(pool.getSnapshot("s-live")?.liveActivity, null);
  });
});

describe("persistent memory policy", () => {
  const policy = { memoryTier: "custom", maxWorkers: 5, idleTtlSec: 123 } as const;
  const bad = { code: "BAD_REQUEST", statusCode: 400 };

  it("maps custom event buffers independently of host defaults", () => {
    for (const [maxWorkers, maxEvents, maxEventBytes] of [
      [1, 512, MB], [2, 512, MB], [3, 1024, 2 * MB], [4, 1024, 2 * MB], [5, 2048, 4 * MB],
    ]) {
      assert.deepEqual(resolveTierPolicy(GB, { ...policy, maxWorkers }), {
        ...policy, maxWorkers, maxEvents, maxEventBytes,
      });
    }
    assert.deepEqual(resolveTierPolicy(GB, { memoryTier: "custom", maxWorkers: 1.5, idleTtlSec: -1 }),
      { ...resolveTierPolicy(GB), memoryTier: "custom" });
  });

  it("validates exact policy shapes and replaces files atomically", async (t) => {
    const { validateMemoryPolicyInput, writeMemoryPolicyConfig, readMemoryPolicyConfigStrict,
      readMemoryPolicyConfigSync } = await import("../src/server/memory-policy-config.js");
    const dir = await fs.mkdtemp(join(tmpdir(), "policy-"));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const file = join(dir, "webui-memory-policy.json");
    assert.equal(readMemoryPolicyConfigStrict(dir), null);
    for (const input of [null, [], {}, new Date(), { memoryTier: "unknown" }, { memoryTier: "custom" },
      { memoryTier: "low", idleTtlSec: 10 }, { memoryTier: "high", maxWorkers: 4 }, { ...policy, extra: 1 },
      ...[0, 65, 2.5, "4", undefined, NaN].map(maxWorkers => ({ ...policy, maxWorkers })),
      ...[9, 86401, 20.5, Infinity, undefined].map(idleTtlSec => ({ ...policy, idleTtlSec })),
    ]) assert.throws(() => validateMemoryPolicyInput(input), bad);
    for (const [maxWorkers, idleTtlSec] of [[1, 10], [64, 86400]]) {
      const input = { ...policy, maxWorkers, idleTtlSec };
      assert.deepEqual(validateMemoryPolicyInput(input), input);
    }
    await writeMemoryPolicyConfig(dir, policy);
    const before = await fs.stat(file);
    assert.equal(before.mode & 0o777, 0o600);
    assert.deepEqual(readMemoryPolicyConfigSync(dir), policy);
    await writeMemoryPolicyConfig(dir, { memoryTier: "low" });
    assert.notEqual((await fs.stat(file)).ino, before.ino);
    assert.deepEqual(readMemoryPolicyConfigStrict(dir), { memoryTier: "low" });
    for (const broken of ["{", '{"memoryTier":"custom"}']) {
      await fs.writeFile(file, broken);
      assert.equal(readMemoryPolicyConfigSync(dir), null);
      await assert.rejects(writeMemoryPolicyConfig(dir, {}), {
        ...bad, message: "内存策略配置文件损坏，拒绝覆盖",
      });
      assert.equal(await fs.readFile(file, "utf8"), broken);
    }
  });

  it("persists POST before applying, reloads on restart and gives either CLI flag priority", async (t) => {
    const agentDir = await fs.mkdtemp(join(tmpdir(), "tier-"));
    t.after(() => fs.rm(agentDir, { recursive: true, force: true }));
    const assertPolicy = ({ memoryTier, maxWorkers, idleTtlSec }: import("../src/shared/system.js").SystemMetrics) =>
      assert.deepEqual({ memoryTier, maxWorkers, idleTtlSec }, policy);
    const start = (flags: { maxWorkers?: number; idleTimeoutSec?: number } = {}) => createWebUiServer({ agentDir, host: "127.0.0.1", port: 0, ...flags });
    const server = await start();
    const post = (body: unknown) => fetch(server.url + "/api/system/tier", {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
    });
    try {
      assert.equal((await post({ ...policy, maxWorkers: 0 })).status, 400);
      const response = await post(policy);
      assert.equal(response.status, 200);
      assertPolicy(await response.json());
    } finally { await server.close(); }
    for (const flags of [{}, { maxWorkers: 11 }, { idleTimeoutSec: 32 }]) {
      const restarted = await start(flags);
      try {
        const metrics = await (await fetch(restarted.url + "/api/system/metrics")).json();
        if (flags.maxWorkers || flags.idleTimeoutSec) {
          assert.notEqual(metrics.memoryTier, "custom");
          if (flags.maxWorkers) assert.equal(metrics.maxWorkers, 11);
          else assert.equal(metrics.idleTtlSec, 32);
        } else assertPolicy(metrics);
      } finally { await restarted.close(); }
    }
    await fs.writeFile(join(agentDir, "webui-memory-policy.json"), "{");
    const fallback = await start();
    try {
      const response = await fetch(fallback.url + "/api/system/tier", {
        method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(policy),
      });
      assert.equal(response.status, 400);
      assert.notEqual((await (await fetch(fallback.url + "/api/system/metrics")).json()).memoryTier, "custom");
    } finally { await fallback.close(); }
  });

  it("uses standard Swarm and MCP limits when custom lacks a worker count", async (t) => {
    const agentDir = await fs.mkdtemp(join(tmpdir(), "custom-pools-"));
    t.after(() => fs.rm(agentDir, { recursive: true, force: true }));
    const options = { agentDir, getMemoryTier: () => "custom" as const };
    const swarm = new SwarmService(options);
    t.after(() => swarm.disposeAll());
    assert.equal(swarm["limit"], 3);
    const pool = new McpClientPool(options);
    t.after(() => pool.disposeAll());
    const script = `
      require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
        const { id } = JSON.parse(line);
        if (id) console.log(JSON.stringify({ jsonrpc: "2.0", id, result: { content: [] } }));
      });
    `;
    const names = ["a", "b", "c", "d", "e"];
    const mcpServers = Object.fromEntries(names.map(name => [name, { command: process.execPath, args: ["-e", script] }]));
    await fs.writeFile(join(agentDir, "mcp.json"), JSON.stringify({ mcpServers }));
    for (const serverName of names) {
      await pool.callTool({ serverName, trusted: true }, "test");
    }
    assert.equal(pool["clients"].size, 4);
  });
});
