import http from "node:http";
import type { UploadedFileItem } from "../src/shared/index.js";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import type { RpcResponse } from "../src/server/rpc-client.js";
import { createWebUiServer } from "../src/server/server.js";
import { WorkerPool, type PiRpcClientLike } from "../src/server/worker-pool.js";
import type {
  HealthResponse,
  SessionSummary,
  SystemMetrics,
  WorkspaceSummary,
} from "../src/shared/index.js";

const WS_MAGIC_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

class FakeRpcClient extends EventEmitter implements PiRpcClientLike {
  alive = false;

  start(): void {
    this.alive = true;
  }

  async sendCommand(command: string): Promise<RpcResponse> {
    if (command === "get_state") {
      return {
        type: "response",
        command,
        success: true,
        data: {
          isStreaming: false,
          isCompacting: false,
          thinkingLevel: "medium",
          model: { provider: "openai", id: "gpt-4o", name: "GPT-4o", contextWindow: 128000 },
        },
      };
    }
    if (command === "get_available_thinking_levels") {
      return {
        type: "response",
        command,
        success: true,
        data: { levels: ["off", "low", "medium", "high"] },
      };
    }
    return { type: "response", command, success: true, data: {} };
  }

  async sendRaw(): Promise<void> {}
  getStderrTail(): string {
    return "";
  }
  getPid(): number | null {
    return 99999;
  }
  isAlive(): boolean {
    return this.alive;
  }
  async gracefulClose(): Promise<void> {
    if (!this.alive) return;
    this.alive = false;
    this.emit("exit", { code: 0, signal: null, stderrTail: "" });
  }
}

interface DecodedWsFrame {
  fin: boolean;
  opcode: number;
  masked: boolean;
  payload: Buffer;
}

function encodeClientWsFrame(
  opcode: number,
  payload: Buffer | string,
  fin = true,
): Buffer {
  const data = typeof payload === "string" ? Buffer.from(payload, "utf8") : payload;
  const len = data.length;
  const firstByte = (fin ? 0x80 : 0x00) | (opcode & 0x0f);
  const maskKey = crypto.randomBytes(4);

  let header: Buffer;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = firstByte;
    header[1] = 0x80 | len;
  } else if (len <= 0xffff) {
    header = Buffer.allocUnsafe(4);
    header[0] = firstByte;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = firstByte;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }

  const maskedPayload = Buffer.allocUnsafe(len);
  for (let i = 0; i < len; i += 1) {
    maskedPayload[i] = data[i]! ^ maskKey[i & 3]!;
  }

  return Buffer.concat([header, maskKey, maskedPayload]);
}

function tryDecodeServerFrames(buffer: Buffer): {
  frames: DecodedWsFrame[];
  remaining: Buffer;
} {
  const frames: DecodedWsFrame[] = [];
  let offset = 0;

  while (offset + 2 <= buffer.length) {
    const b0 = buffer[offset]!;
    const b1 = buffer[offset + 1]!;
    const fin = (b0 & 0x80) !== 0;
    const opcode = b0 & 0x0f;
    const masked = (b1 & 0x80) !== 0;
    const len7 = b1 & 0x7f;

    let headerLen = 2;
    let payloadLen = len7;
    if (len7 === 126) {
      if (offset + 4 > buffer.length) break;
      payloadLen = buffer.readUInt16BE(offset + 2);
      headerLen = 4;
    } else if (len7 === 127) {
      if (offset + 10 > buffer.length) break;
      payloadLen = Number(buffer.readBigUInt64BE(offset + 2));
      headerLen = 10;
    }

    const maskLen = masked ? 4 : 0;
    const totalLen = headerLen + maskLen + payloadLen;
    if (offset + totalLen > buffer.length) break;

    const payload = Buffer.from(buffer.subarray(offset + headerLen + maskLen, offset + totalLen));
    frames.push({ fin, opcode, masked, payload });
    offset += totalLen;
  }

  return {
    frames,
    remaining: offset === 0 ? buffer : Buffer.from(buffer.subarray(offset)),
  };
}

class RawWsClient {
  private readonly socket: net.Socket;
  private rxBuffer: Buffer = Buffer.alloc(0);
  private readonly frameQueue: DecodedWsFrame[] = [];
  private readonly waiters: Array<(frame: DecodedWsFrame) => void> = [];
  private closed = false;
  readonly closePromise: Promise<void>;

  private constructor(socket: net.Socket, leftover: Buffer) {
    this.socket = socket;
    this.closePromise = new Promise<void>((resolve) => {
      socket.once("close", () => {
        this.closed = true;
        resolve();
      });
    });

    if (leftover.length > 0) {
      this.ingest(leftover);
    }

    socket.on("data", (chunk: Buffer) => {
      this.ingest(chunk);
    });
  }

  static async rawUpgrade(
    host: string,
    port: number,
    pathName: string,
    headers: Record<string, string> = {},
  ): Promise<{ statusLine: string; headersRaw: string; body: string; socket: net.Socket; leftover: Buffer }> {
    return new Promise((resolve, reject) => {
      const socket = net.connect({ host, port });
      let received = Buffer.alloc(0);

      const onError = (err: Error) => {
        socket.destroy();
        reject(err);
      };

      const onData = (chunk: Buffer) => {
        received = Buffer.concat([received, chunk]);
        const sepIdx = received.indexOf("\r\n\r\n");
        if (sepIdx === -1) return;

        socket.off("data", onData);
        socket.off("error", onError);

        const headBuf = received.subarray(0, sepIdx).toString("utf8");
        const leftover = Buffer.from(received.subarray(sepIdx + 4));
        const lines = headBuf.split("\r\n");
        const statusLine = lines[0] ?? "";

        if (statusLine.includes("101")) {
          resolve({ statusLine, headersRaw: headBuf, body: "", socket, leftover });
          return;
        }

        // For non-101 responses (e.g., 401), read remaining body until socket closes.
        const bodyChunks: Buffer[] = [leftover];
        socket.on("data", (b: Buffer) => bodyChunks.push(b));
        socket.once("end", () => {
          resolve({
            statusLine,
            headersRaw: headBuf,
            body: Buffer.concat(bodyChunks).toString("utf8"),
            socket,
            leftover: Buffer.alloc(0),
          });
        });
        socket.once("close", () => {
          resolve({
            statusLine,
            headersRaw: headBuf,
            body: Buffer.concat(bodyChunks).toString("utf8"),
            socket,
            leftover: Buffer.alloc(0),
          });
        });
      };

      socket.on("error", onError);
      socket.on("data", onData);
      socket.once("connect", () => {
        const extraHeaders = Object.entries(headers)
          .map(([k, v]) => `${k}: ${v}\r\n`)
          .join("");
        const reqText =
          `GET ${pathName} HTTP/1.1\r\n` +
          `Host: ${host}:${port}\r\n` +
          "Upgrade: websocket\r\n" +
          "Connection: Upgrade\r\n" +
          "Sec-WebSocket-Version: 13\r\n" +
          extraHeaders +
          "\r\n";
        socket.write(reqText);
      });
    });
  }

  static async connect(
    host: string,
    port: number,
    pathName = "/ws",
    extraHeaders: Record<string, string> = {},
  ): Promise<RawWsClient> {
    const wsKey = crypto.randomBytes(16).toString("base64");
    const expectedAccept = crypto
      .createHash("sha1")
      .update(`${wsKey}${WS_MAGIC_GUID}`)
      .digest("base64");

    const res = await RawWsClient.rawUpgrade(host, port, pathName, {
      "Sec-WebSocket-Key": wsKey,
      ...extraHeaders,
    });

    assert.ok(res.statusLine.startsWith("HTTP/1.1 101"), `Expected 101, got: ${res.statusLine}`);
    const acceptMatch = /sec-websocket-accept:\s*([^\r\n]+)/i.exec(res.headersRaw);
    assert.equal(acceptMatch?.[1]?.trim(), expectedAccept);

    return new RawWsClient(res.socket, res.leftover);
  }

  private ingest(chunk: Buffer): void {
    this.rxBuffer = this.rxBuffer.length === 0 ? chunk : Buffer.concat([this.rxBuffer, chunk]);
    const { frames, remaining } = tryDecodeServerFrames(this.rxBuffer);
    this.rxBuffer = remaining;

    for (const frame of frames) {
      const waiter = this.waiters.shift();
      if (waiter) {
        waiter(frame);
      } else {
        this.frameQueue.push(frame);
      }
    }
  }

  sendRawFrame(buf: Buffer): void {
    this.socket.write(buf);
  }

  sendText(text: string): void {
    this.socket.write(encodeClientWsFrame(0x1, text, true));
  }

  sendPing(payload: Buffer | string): void {
    this.socket.write(encodeClientWsFrame(0x9, payload, true));
  }

  sendClose(code = 1000, reason = ""): void {
    const reasonBuf = Buffer.from(reason, "utf8");
    const payload = Buffer.allocUnsafe(2 + reasonBuf.length);
    payload.writeUInt16BE(code, 0);
    reasonBuf.copy(payload, 2);
    this.socket.write(encodeClientWsFrame(0x8, payload, true));
  }

  async nextFrame(timeoutMs = 5000): Promise<DecodedWsFrame> {
    if (this.frameQueue.length > 0) {
      return this.frameQueue.shift()!;
    }
    if (this.closed) {
      throw new Error("WebSocket closed before nextFrame arrived");
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.waiters.indexOf(onFrame);
        if (idx !== -1) this.waiters.splice(idx, 1);
        reject(new Error(`Timed out waiting for WS frame after ${timeoutMs}ms`));
      }, timeoutMs);

      const onFrame = (frame: DecodedWsFrame) => {
        clearTimeout(timer);
        resolve(frame);
      };
      this.waiters.push(onFrame);
    });
  }

  destroy(): void {
    if (!this.socket.destroyed) {
      this.socket.destroy();
    }
  }
}

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

after(async () => {
  for (const dir of tempDirs.splice(0, tempDirs.length)) {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("HTTP & WebSocket Server", () => {
  it("serves loopback REST APIs, idle RSS metrics, static assets, and SPA fallback", async (t) => {
    const agentDir = await makeTempDir("pi-webui-srv-agent-");
    const staticDir = await makeTempDir("pi-webui-srv-static-");
    const workspaceDir = await makeTempDir("pi-webui-srv-ws-");

    await fs.mkdir(path.join(staticDir, "assets"), { recursive: true });
    await fs.writeFile(path.join(staticDir, "index.html"), "<!doctype html><html><body>SPA</body></html>", "utf8");
    await fs.writeFile(path.join(staticDir, "assets", "app.js"), "console.log('ok');", "utf8");
    await fs.writeFile(
      path.join(staticDir, "logo.svg"),
      '<svg xmlns="http://www.w3.org/2000/svg"><rect width="4" height="4"/></svg>',
      "utf8",
    );

    const server = await createWebUiServer({
      host: "127.0.0.1",
      port: 0,
      agentDir,
      staticDir,
      version: "0.1.0-test",
    });

    try {
      assert.equal(server.authRequired, false);
      assert.equal(server.token, null);

      const healthRes = await fetch(`${server.url}/api/health`);
      assert.equal(healthRes.status, 200);
      const health = (await healthRes.json()) as HealthResponse;
      assert.equal(health.version, "0.1.0-test");
      assert.equal(health.authRequired, false);
      assert.equal(typeof health.piAvailable, "boolean");

      const metricsRes = await fetch(`${server.url}/api/system/metrics`);
      assert.equal(metricsRes.status, 200);
      const metrics = (await metricsRes.json()) as SystemMetrics;
      assert.ok(metrics.serverRssBytes > 0);
      assert.ok(metrics.serverHeapUsedBytes > 0);
      assert.equal(metrics.activeWorkerCount, 0);
      const rssMiB = (metrics.serverRssBytes / (1024 * 1024)).toFixed(2);
      t.diagnostic(`Idle server RSS: ${rssMiB} MiB (${metrics.serverRssBytes} bytes)`);

      const wsCreateRes = await fetch(`${server.url}/api/workspaces`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: workspaceDir }),
      });
      assert.equal(wsCreateRes.status, 201);
      const workspace = (await wsCreateRes.json()) as WorkspaceSummary;
      assert.equal(workspace.path, await fs.realpath(workspaceDir));

      const sessionCreateRes = await fetch(`${server.url}/api/sessions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          cwd: workspaceDir,
          title: "HTTP Created Session",
          thinkingLevel: "medium",
        }),
      });
      assert.equal(sessionCreateRes.status, 201);
      const createdSession = (await sessionCreateRes.json()) as SessionSummary;
      assert.equal(createdSession.title, "HTTP Created Session");

      const text = "长对话测试".repeat(2000);
      await fs.appendFile(createdSession.filePath, JSON.stringify({
        type: "message", id: "longtext", parentId: null, timestamp: new Date().toISOString(),
        message: { role: "user", content: text, timestamp: Date.now() },
      }) + "\n");
      const historyUrl = `${server.url}/api/sessions/${createdSession.id}/history`;
      const zipped = await fetch(historyUrl, { headers: { "Accept-Encoding": "gzip" } });
      const plain = await fetch(historyUrl, { headers: { "Accept-Encoding": "identity" } });
      assert.equal(zipped.headers.get("content-encoding"), "gzip");
      assert.equal(plain.headers.get("content-encoding"), null);
      const body = await zipped.text();
      assert.equal(JSON.parse(body).messages[0].text, text);
      assert.equal(body, await plain.text());

      // Static asset serving
      const jsRes = await fetch(`${server.url}/assets/app.js`);
      assert.equal(jsRes.status, 200);
      assert.equal(jsRes.headers.get("cache-control"), "public, max-age=31536000, immutable");
      assert.equal(await jsRes.text(), "console.log('ok');");

      const svgRes = await fetch(`${server.url}/logo.svg`);
      assert.equal(svgRes.status, 200);
      assert.equal(svgRes.headers.get("content-security-policy"), "sandbox");
      assert.equal(svgRes.headers.get("x-content-type-options"), "nosniff");

      // SPA fallback
      const spaRes = await fetch(`${server.url}/sessions/nonexistent/view`);
      assert.equal(spaRes.status, 200);
      assert.ok(spaRes.headers.get("content-type")?.includes("text/html"));
      assert.equal(spaRes.headers.get("cache-control"), "no-cache");
      assert.ok((await spaRes.text()).includes("<body>SPA</body>"));
    } finally {
      await server.close();
    }
  });

  it("enforces Bearer auth on non-loopback host (0.0.0.0) and explicit --token", async () => {
    const agentDir = await makeTempDir("pi-webui-auth-agent-");
    const staticDir = await makeTempDir("pi-webui-auth-static-");
    await fs.writeFile(path.join(staticDir, "index.html"), "<html></html>", "utf8");

    const nonLoopback = await createWebUiServer({
      host: "0.0.0.0",
      port: 0,
      agentDir,
      staticDir,
    });

    try {
      assert.equal(nonLoopback.authRequired, true);
      assert.ok(nonLoopback.token && nonLoopback.token.length > 0);
      const baseUrl = `http://127.0.0.1:${nonLoopback.port}`;

      const unauthMetrics = await fetch(`${baseUrl}/api/system/metrics`);
      assert.equal(unauthMetrics.status, 401);
      const unauthBody = (await unauthMetrics.json()) as { code: string };
      assert.equal(unauthBody.code, "UNAUTHORIZED");

      const authMetrics = await fetch(`${baseUrl}/api/system/metrics`, {
        headers: { Authorization: `Bearer ${nonLoopback.token}` },
      });
      assert.equal(authMetrics.status, 200);

      const unauthWs = await RawWsClient.rawUpgrade("127.0.0.1", nonLoopback.port, "/ws", {
        "Sec-WebSocket-Key": crypto.randomBytes(16).toString("base64"),
      });
      assert.ok(unauthWs.statusLine.includes("401"));
      assert.equal(JSON.parse(unauthWs.body).code, "UNAUTHORIZED");
      unauthWs.socket.destroy();

      const authedWs = await RawWsClient.connect("127.0.0.1", nonLoopback.port, "/ws", {
        Authorization: `Bearer ${nonLoopback.token}`,
      });
      authedWs.sendClose(1000, "done");
      const closeReply = await authedWs.nextFrame();
      assert.equal(closeReply.opcode, 0x8);
      await authedWs.closePromise;
    } finally {
      await nonLoopback.close();
    }

    const explicitSrv = await createWebUiServer({
      host: "127.0.0.1",
      port: 0,
      token: "custom-cli-token-42",
      agentDir,
      staticDir,
    });

    try {
      assert.equal(explicitSrv.authRequired, true);
      assert.equal(explicitSrv.token, "custom-cli-token-42");

      const denied = await fetch(`${explicitSrv.url}/api/system/metrics`);
      assert.equal(denied.status, 401);

      const allowed = await fetch(`${explicitSrv.url}/api/system/metrics`, {
        headers: { Authorization: "Bearer custom-cli-token-42" },
      });
      assert.equal(allowed.status, 200);
    } finally {
      await explicitSrv.close();
    }
  });

  it("completes RFC 6455 WS roundtrip: masked ping->pong, subscribe, fragmented frames, and clean close", async () => {
    const agentDir = await makeTempDir("pi-webui-ws-agent-");
    const staticDir = await makeTempDir("pi-webui-ws-static-");
    const workspaceDir = await makeTempDir("pi-webui-ws-cwd-");
    await fs.writeFile(path.join(staticDir, "index.html"), "<html></html>", "utf8");

    const clientsBySession = new Map<string, FakeRpcClient>();
    const workerPool = new WorkerPool({
      reaperIntervalMs: 0,
      clientFactory: ({ sessionId }) => {
        const fake = new FakeRpcClient();
        clientsBySession.set(sessionId, fake);
        return fake;
      },
    });

    const server = await createWebUiServer({
      host: "127.0.0.1",
      port: 0,
      agentDir,
      staticDir,
      workerPool,
    });

    try {
      const sessionRes = await fetch(`${server.url}/api/sessions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd: workspaceDir, title: "WS Roundtrip" }),
      });
      assert.equal(sessionRes.status, 201);
      const session = (await sessionRes.json()) as SessionSummary;
      await workerPool.ensureWorker(session.id, workspaceDir, session.filePath, session.title);

      const ws = await RawWsClient.connect("127.0.0.1", server.port, "/ws");
      try {
        // 1. Masked RFC 6455 PING control frame -> unmasked PONG control frame
        ws.sendPing("rfc-ping-payload");
        const pongControl = await ws.nextFrame();
        assert.equal(pongControl.opcode, 0xa);
        assert.equal(pongControl.masked, false);
        assert.equal(pongControl.payload.toString("utf8"), "rfc-ping-payload");

        // 2. Fragmented multi-frame JSON message (FIN=0 text + FIN=0 cont + FIN=1 cont)
        const pingPayload = JSON.stringify({ type: "ping", ts: 123456 });
        const part1 = pingPayload.slice(0, 8);
        const part2 = pingPayload.slice(8, 18);
        const part3 = pingPayload.slice(18);
        ws.sendRawFrame(encodeClientWsFrame(0x1, part1, false));
        ws.sendRawFrame(encodeClientWsFrame(0x0, part2, false));
        ws.sendRawFrame(encodeClientWsFrame(0x0, part3, true));

        const jsonPongFrame = await ws.nextFrame();
        assert.equal(jsonPongFrame.opcode, 0x1);
        assert.equal(jsonPongFrame.masked, false);
        assert.deepEqual(JSON.parse(jsonPongFrame.payload.toString("utf8")), {
          type: "pong",
          ts: 123456,
        });

        // 3. Subscribe -> threadSnapshot + live rpcEvent broadcast
        ws.sendText(JSON.stringify({ type: "subscribe", sessionId: "non-existent-no-worker" }));
        const absentAck = JSON.parse((await ws.nextFrame()).payload.toString("utf8"));
        assert.equal(absentAck.type, "subscribed");
        assert.equal(absentAck.sessionId, "non-existent-no-worker");
        assert.equal(absentAck.hasWorker, false);

        ws.sendText(JSON.stringify({ type: "subscribe", sessionId: session.id }));
        const ack = JSON.parse((await ws.nextFrame()).payload.toString("utf8"));
        assert.equal(ack.type, "subscribed");
        assert.equal(ack.sessionId, session.id);
        assert.equal(ack.hasWorker, true);
        const snapshotFrame = await ws.nextFrame();
        assert.equal(snapshotFrame.opcode, 0x1);
        const snapshotMsg = JSON.parse(snapshotFrame.payload.toString("utf8")) as {
          type: string;
          sessionId: string;
        };
        assert.equal(snapshotMsg.type, "threadSnapshot");
        assert.equal(snapshotMsg.sessionId, session.id);

        const fakeClient = clientsBySession.get(session.id)!;
        fakeClient.emit("event", { type: "agent_start" });
        let eventMsg: {
          type: string;
          sessionId: string;
          event?: { type: string };
        } | null = null;
        for (let i = 0; i < 4; i += 1) {
          const frame = await ws.nextFrame();
          assert.equal(frame.opcode, 0x1);
          const parsed = JSON.parse(frame.payload.toString("utf8")) as {
            type: string;
            sessionId: string;
            event?: { type: string };
          };
          if (parsed.type === "rpcEvent") {
            eventMsg = parsed;
            break;
          }
        }
        assert.ok(eventMsg !== null);
        assert.equal(eventMsg.type, "rpcEvent");
        assert.equal(eventMsg.sessionId, session.id);
        assert.equal(eventMsg.event?.type, "agent_start");

        // 4. Clean close handshake
        ws.sendClose(1000, "test complete");
        const closeFrame = await ws.nextFrame();
        assert.equal(closeFrame.opcode, 0x8);
        assert.equal(closeFrame.payload.readUInt16BE(0), 1000);
        await ws.closePromise;
      } finally {
        ws.destroy();
      }
    } finally {
      await server.close();
    }
  });

  it("handles GET/POST /api/trust, structured untrusted prepare 403, and extension rename over HTTP", async () => {
    const agentDir = await makeTempDir("pi-webui-trust-agent-");
    const workspaceDir = await makeTempDir("pi-webui-trust-ws-");
    const pkgSrc = "git:github.com/Katercong/pi-gemini-purge@78258d7da18918e9f636a3ab988456db2b58cfe2";
    await fs.writeFile(path.join(agentDir, "settings.json"), JSON.stringify({ packages: [pkgSrc] }));
    const server = await createWebUiServer({ host: "127.0.0.1", port: 0, agentDir });
    try {
      const wsRes = await fetch(`${server.url}/api/workspaces`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ path: workspaceDir }),
      });
      assert.equal(wsRes.status, 201);
      const realWs = ((await wsRes.json()) as WorkspaceSummary).path;

      // Initially untrusted
      const getUntrusted = await fetch(`${server.url}/api/trust?cwd=${encodeURIComponent(realWs)}`);
      assert.equal(getUntrusted.status, 200);
      assert.deepEqual(await getUntrusted.json(), {
        cwd: realWs,
        trusted: false,
        decision: null,
        inherited: false,
      });

      // Prepare on untrusted project returns 403 with details.reason === "untrusted"
      const prepUntrusted = await fetch(`${server.url}/api/extensions/prepare`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Webui-Action": "confirm" },
        body: JSON.stringify({
          cwd: realWs,
          group: "mcp",
          action: "install",
          name: "demo",
          source: "https://example.invalid/mcp",
        }),
      });
      assert.equal(prepUntrusted.status, 403);
      const untrustedErr = (await prepUntrusted.json()) as {
        message: string;
        details?: { reason?: string; cwd?: string };
      };
      assert.equal(untrustedErr.details?.reason, "untrusted");
      assert.equal(untrustedErr.details?.cwd, realWs);

      // POST /api/trust requires X-Webui-Action: confirm
      const missingConfirm = await fetch(`${server.url}/api/trust`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd: realWs, trusted: true }),
      });
      assert.equal(missingConfirm.status, 400);

      // Trust the project
      const trustOk = await fetch(`${server.url}/api/trust`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Webui-Action": "confirm" },
        body: JSON.stringify({ cwd: realWs, trusted: true }),
      });
      assert.equal(trustOk.status, 200);
      assert.equal(((await trustOk.json()) as { trusted: boolean }).trusted, true);

      // Now prepare succeeds
      const prepOk = await fetch(`${server.url}/api/extensions/prepare`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Webui-Action": "confirm" },
        body: JSON.stringify({
          cwd: realWs,
          group: "mcp",
          action: "install",
          name: "demo",
          source: "https://example.invalid/mcp",
        }),
      });
      assert.equal(prepOk.status, 200);

      // Global extension rename over HTTP
      const globalList = (await (await fetch(`${server.url}/api/extensions`)).json()) as Array<{
        id: string;
        name: string;
        source?: string;
      }>;
      assert.equal(globalList[0]?.name, pkgSrc);
      const renamePrep = await fetch(`${server.url}/api/extensions/prepare`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Webui-Action": "confirm" },
        body: JSON.stringify({
          group: "ext",
          action: "rename",
          id: globalList[0]!.id,
          name: "pi-gemini-purge",
          source: "",
        }),
      });
      assert.equal(renamePrep.status, 200);
      const { ticket } = (await renamePrep.json()) as { ticket: string };
      const renameApply = await fetch(`${server.url}/api/extensions/apply`, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Webui-Action": "confirm" },
        body: JSON.stringify({ ticket }),
      });
      assert.equal(renameApply.status, 200);
      const afterList = (await (await fetch(`${server.url}/api/extensions`)).json()) as Array<{
        name: string;
        source?: string;
      }>;
      assert.equal(afterList[0]?.name, "pi-gemini-purge");
      assert.equal(afterList[0]?.source, pkgSrc);
    } finally {
      await server.close();
    }
  });
});

it("serves session uploads and removes them with their session", async () => {
  const agentDir = await makeTempDir("upload-agent-");
  const cwd = await makeTempDir("upload-workspace-");
  const server = await createWebUiServer({ host: "127.0.0.1", port: 0, agentDir });
  try {
    const sessions = server.url + "/api/sessions";
    const created = await fetch(sessions, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ cwd }),
    });
    assert.equal(created.status, 201);
    const { id } = await created.json() as SessionSummary;
    const uploads = server.url + "/api/uploads";
    const post = uploads + "?sessionId=" + id;
    const list = uploads + "/" + id;
    assert.equal((await fetch(uploads, { method: "POST" })).status, 400);
    assert.equal((await fetch(uploads + "/missing")).status, 404);
    for (const name of ["图.svg", "page.html"]) {
      const result = await fetch(post, {
        method: "POST", body: "<test/>",
        headers: { "X-Upload-Name": encodeURIComponent(name), "X-Upload-Mime": "Text/Plain" },
      });
      assert.equal(result.status, 201);
      const file = await result.json() as UploadedFileItem;
      assert.equal(file.name, name);
      assert.equal(file.mimeType, "text/plain");
      assert.equal((await (await fetch(list)).json() as UploadedFileItem[])[0]?.id, file.id);
      const url = list + "/" + encodeURIComponent(file.id);
      const preview = await fetch(url + "/preview");
      assert.equal(preview.status, 200);
      assert.deepEqual((await preview.json()).uploadRef, { sessionId: id, id: file.id });
      const raw = await fetch(url + "/raw");
      assert.equal(raw.status, 200);
      assert.equal(raw.headers.get("content-security-policy"), "sandbox");
      assert.equal(raw.headers.get("x-content-type-options"), "nosniff");
      assert.equal(await raw.text(), "<test/>");
      if (name.endsWith(".svg")) {
        assert.equal((await fetch(url, { method: "DELETE" })).status, 204);
        assert.equal((await fetch(url, { method: "DELETE" })).status, 404);
      }
    }
    const status = await new Promise<number | undefined>((resolve, reject) => {
      const req = http.request(post, { method: "POST", headers: { "Content-Length": 52428801 } }, res => {
        res.resume();
        resolve(res.statusCode);
        req.destroy();
      });
      req.on("error", reject);
      req.flushHeaders();
    });
    assert.equal(status, 413);
    assert.equal((await fetch(sessions + "/" + id, { method: "DELETE" })).status, 204);
    await assert.rejects(fs.stat(path.join(agentDir, "uploads", id)), { code: "ENOENT" });
  } finally {
    await server.close();
  }
});
