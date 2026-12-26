import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, it } from "node:test";
import {
  LfJsonlDecoder,
  PiRpcClient,
  resolvePiLaunch,
} from "../src/server/rpc-client.js";

class FakeChildProcess extends EventEmitter {
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly pid = 42424;
  readonly killSignals: Array<NodeJS.Signals | number | undefined> = [];
  closeOnStdinEnd = true;
  closeOnSignal: NodeJS.Signals | null = null;
  private closed = false;

  constructor(opts?: { closeOnStdinEnd?: boolean; closeOnSignal?: NodeJS.Signals | null }) {
    super();
    if (opts?.closeOnStdinEnd !== undefined) {
      this.closeOnStdinEnd = opts.closeOnStdinEnd;
    }
    if (opts?.closeOnSignal !== undefined) {
      this.closeOnSignal = opts.closeOnSignal;
    }
    this.stdin.on("finish", () => {
      if (this.closeOnStdinEnd) {
        this.emitClose(0, null);
      }
    });
  }

  kill(signal?: NodeJS.Signals | number): boolean {
    this.killSignals.push(signal);
    if (this.closeOnSignal && signal === this.closeOnSignal) {
      queueMicrotask(() => {
        this.emitClose(null, typeof signal === "string" ? signal : null);
      });
    }
    return true;
  }

  emitClose(code: number | null, signal: NodeJS.Signals | null = null): void {
    if (this.closed) return;
    this.closed = true;
    this.stdout.end();
    this.stderr.end();
    this.emit("close", code, signal);
  }
}

describe("LfJsonlDecoder", () => {
  it("preserves U+2028 and U+2029 intact inside JSON strings", () => {
    const decoder = new LfJsonlDecoder();
    const payload = {
      type: "message_update",
      text: "alpha\u2028beta\u2029gamma",
    };
    const raw = `${JSON.stringify(payload)}\n`;
    const lines = decoder.push(Buffer.from(raw, "utf8"));

    assert.equal(lines.length, 1);
    const parsed = JSON.parse(lines[0]) as typeof payload;
    assert.equal(parsed.text, "alpha\u2028beta\u2029gamma");
  });

  it("handles multi-byte UTF-8 characters split across chunk boundaries", () => {
    const decoder = new LfJsonlDecoder();
    const payload = { text: "你好🚀世界𝄞" };
    const buf = Buffer.from(`${JSON.stringify(payload)}\n`, "utf8");

    const collected: string[] = [];
    // Split every single byte to force multi-byte sequences across boundaries.
    for (let i = 0; i < buf.length; i += 1) {
      collected.push(...decoder.push(buf.subarray(i, i + 1)));
    }

    assert.equal(collected.length, 1);
    assert.equal(collected[0].includes("\uFFFD"), false);
    assert.deepEqual(JSON.parse(collected[0]), payload);
  });

  it("strips CRLF line endings and handles empty lines", () => {
    const decoder = new LfJsonlDecoder();
    const lines = decoder.push(Buffer.from('{"a":1}\r\n\r\n{"b":2}\n\n', "utf8"));

    assert.deepEqual(lines, ['{"a":1}', "", '{"b":2}', ""]);
  });

  it("flushes trailing partial line without LF and strips trailing CR", () => {
    const decoder = new LfJsonlDecoder();
    assert.deepEqual(decoder.push(Buffer.from('{"tail":true}\r', "utf8")), []);
    assert.deepEqual(decoder.flush(), ['{"tail":true}']);
    assert.deepEqual(decoder.flush(), []);
  });

  it("resets buffered partial bytes cleanly", () => {
    const decoder = new LfJsonlDecoder();
    assert.deepEqual(decoder.push(Buffer.from('{"stale":', "utf8")), []);
    decoder.reset();
    assert.deepEqual(decoder.flush(), []);
    assert.deepEqual(decoder.push(Buffer.from('{"fresh":1}\n', "utf8")), ['{"fresh":1}']);
  });
});

describe("PiRpcClient", () => {
  const clientsToClose: PiRpcClient[] = [];

  afterEach(async () => {
    while (clientsToClose.length > 0) {
      const client = clientsToClose.pop();
      if (client) {
        await client.gracefulClose(10, 10);
      }
    }
  });

  it("correlates request ids when responses arrive out of order", async () => {
    const child = new FakeChildProcess();
    const sentRecords: Array<Record<string, unknown>> = [];
    const stdinDecoder = new LfJsonlDecoder();

    child.stdin.on("data", (chunk: Buffer) => {
      for (const line of stdinDecoder.push(chunk)) {
        if (line.trim()) {
          sentRecords.push(JSON.parse(line) as Record<string, unknown>);
        }
      }
    });

    const client = new PiRpcClient({
      cwd: process.cwd(),
      piBin: "pi",
      spawnFn: (() => child) as unknown as typeof import("node:child_process").spawn,
    });
    clientsToClose.push(client);
    client.start();

    const p1 = client.sendCommand("get_state", { extra: 1 });
    const p2 = client.sendCommand("get_messages", { extra: 2 });

    // Wait one tick for writeChain to flush both lines to child.stdin
    await new Promise((resolve) => setTimeout(resolve, 10));
    assert.equal(sentRecords.length, 2);

    const id1 = String(sentRecords[0].id);
    const id2 = String(sentRecords[1].id);
    assert.equal(sentRecords[0].type, "get_state");
    assert.equal(sentRecords[1].type, "get_messages");

    // Respond to r2 first, then r1
    child.stdout.write(
      `${JSON.stringify({ type: "response", id: id2, command: "get_messages", success: true, data: { count: 2 } })}\n`,
    );
    child.stdout.write(
      `${JSON.stringify({ type: "response", id: id1, command: "get_state", success: true, data: { count: 1 } })}\n`,
    );

    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.id, id1);
    assert.equal(r1.command, "get_state");
    assert.deepEqual(r1.data, { count: 1 });

    assert.equal(r2.id, id2);
    assert.equal(r2.command, "get_messages");
    assert.deepEqual(r2.data, { count: 2 });
  });

  it("keeps bounded stderr ring buffer and rejects pending requests on crash/exit", async () => {
    const child = new FakeChildProcess({ closeOnStdinEnd: false });
    const client = new PiRpcClient({
      cwd: process.cwd(),
      piBin: "pi",
      maxStderrLines: 3,
      maxStderrBytes: 64,
      spawnFn: (() => child) as unknown as typeof import("node:child_process").spawn,
    });
    clientsToClose.push(client);
    client.start();

    const exitEvents: Array<{ code: number | null; signal: NodeJS.Signals | null; stderrTail: string }> = [];
    client.on("exit", (info) => exitEvents.push(info));

    const pendingPromise = client.sendCommand("prompt", { message: "hi" });
    await new Promise((resolve) => setTimeout(resolve, 10));

    child.stderr.write("line-1\nline-2\nline-3\nline-4\npartial-5");
    await new Promise((resolve) => setTimeout(resolve, 10));
    child.emitClose(1, null);

    await assert.rejects(pendingPromise, /exited \(code=1, signal=null\)/);
    assert.equal(client.isAlive(), false);
    assert.equal(exitEvents.length, 1);
    assert.equal(exitEvents[0].code, 1);
    assert.equal(exitEvents[0].stderrTail, "line-3\nline-4\npartial-5");
    assert.equal(client.getStderrTail(), "line-3\nline-4\npartial-5");
  });

  it("gracefully closes child via stdin EOF and escalates to SIGTERM/SIGKILL if hung", async () => {
    // 1. Clean shutdown on stdin end
    const gracefulChild = new FakeChildProcess({ closeOnStdinEnd: true });
    const client1 = new PiRpcClient({
      cwd: process.cwd(),
      piBin: "pi",
      spawnFn: (() => gracefulChild) as unknown as typeof import("node:child_process").spawn,
    });
    clientsToClose.push(client1);
    client1.start();
    assert.equal(client1.isAlive(), true);
    assert.equal(client1.getPid(), 42424);

    await client1.gracefulClose(100, 100);
    assert.equal(client1.isAlive(), false);
    assert.deepEqual(gracefulChild.killSignals, []);

    // 2. Escalation to SIGTERM -> SIGKILL when child ignores stdin.end and SIGTERM
    const hungChild = new FakeChildProcess({
      closeOnStdinEnd: false,
      closeOnSignal: "SIGKILL",
    });
    const client2 = new PiRpcClient({
      cwd: process.cwd(),
      piBin: "pi",
      spawnFn: (() => hungChild) as unknown as typeof import("node:child_process").spawn,
    });
    clientsToClose.push(client2);
    client2.start();

    await client2.gracefulClose(15, 15);
    assert.equal(client2.isAlive(), false);
    assert.deepEqual(hungChild.killSignals, ["SIGTERM", "SIGKILL"]);
  });
});

describe("resolvePiLaunch", () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("resolves JS script override to node execution spec and returns null for missing path", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-rpc-launch-"));
    tempDirs.push(tmpDir);

    const cliPath = path.join(tmpDir, "fake-cli.mjs");
    fs.writeFileSync(cliPath, "console.log('ok');\n", "utf8");

    const spec = resolvePiLaunch(cliPath);
    assert.ok(spec);
    assert.equal(spec.command, process.execPath);
    assert.deepEqual(spec.args, [path.resolve(cliPath)]);
    assert.equal(spec.label, `node ${path.resolve(cliPath)}`);

    const missing = resolvePiLaunch(path.join(tmpDir, "does-not-exist.mjs"));
    assert.equal(missing, null);
  });

  it("returns either null or a well-formed PiLaunchSpec with default lookup", () => {
    const spec = resolvePiLaunch();
    if (spec !== null) {
      assert.equal(typeof spec.command, "string");
      assert.ok(spec.command.length > 0);
      assert.ok(Array.isArray(spec.args));
      assert.equal(typeof spec.label, "string");
    }
  });
});
