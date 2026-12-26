/**
 * 纯 Node.js RFC 6455 WebSocket 服务端实现（零外部运行时依赖）。
 * 支持帧解析/编码、掩码解码、7/16/64 位长度、分片消息重组、单 TCP 包多帧与 16MB 负载上限。
 */

import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";

export const WS_MAGIC_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
export const MAX_WS_PAYLOAD_BYTES = 16 * 1024 * 1024;

export const WS_OPCODE = {
  CONTINUATION: 0x0,
  TEXT: 0x1,
  BINARY: 0x2,
  CLOSE: 0x8,
  PING: 0x9,
  PONG: 0xa,
} as const;

export type WsMessageHandler = (
  conn: WsConnection,
  data: string | Buffer,
  isBinary: boolean,
) => void | Promise<void>;

export type WsCloseHandler = (code: number, reason: string) => void;

/**
 * 编码单帧服务端 -> 客户端 WebSocket 数据帧（按 RFC 6455 服务端帧不加掩码）。
 */
export function encodeWsFrame(opcode: number, payload: Buffer | string = Buffer.alloc(0)): Buffer {
  const data = typeof payload === "string" ? Buffer.from(payload, "utf8") : payload;
  const len = data.length;
  const firstByte = 0x80 | (opcode & 0x0f);

  let header: Buffer;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = firstByte;
    header[1] = len;
  } else if (len <= 0xffff) {
    header = Buffer.allocUnsafe(4);
    header[0] = firstByte;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = firstByte;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }

  return len === 0 ? header : Buffer.concat([header, data]);
}

function buildClosePayload(code: number, reason: string): Buffer {
  const safeCode = Number.isInteger(code) && code >= 1000 && code <= 4999 ? code : 1000;
  const reasonBuf = Buffer.from(reason, "utf8");
  const maxReasonLen = 123;
  const clippedReason = reasonBuf.length > maxReasonLen ? reasonBuf.subarray(0, maxReasonLen) : reasonBuf;
  const buf = Buffer.allocUnsafe(2 + clippedReason.length);
  buf.writeUInt16BE(safeCode, 0);
  clippedReason.copy(buf, 2);
  return buf;
}

export class WsConnection extends EventEmitter {
  readonly id: string;
  readonly subscribedSessions = new Set<string>();

  private readonly socket: Duplex;
  private recvBuffer: Buffer = Buffer.alloc(0);
  private fragmentOpcode: number | null = null;
  private fragmentChunks: Buffer[] = [];
  private fragmentBytes = 0;
  private closeSent = false;
  private closed = false;

  constructor(socket: Duplex, id: string = crypto.randomUUID()) {
    super();
    this.id = id;
    this.socket = socket;

    if ("setNoDelay" in socket && typeof socket.setNoDelay === "function") {
      socket.setNoDelay(true);
    }

    socket.on("data", (chunk: Buffer) => {
      this.handleChunk(chunk);
    });

    socket.on("end", () => {
      this.finalizeClose(1005, "");
    });

    socket.on("close", () => {
      this.finalizeClose(1006, "");
    });

    socket.on("error", () => {
      this.finalizeClose(1006, "socket error");
    });
  }

  get isOpen(): boolean {
    return !this.closed && !this.closeSent && !this.socket.destroyed && this.socket.writable;
  }

  /** 注册消息回调（同时支持 EventEmitter `.on("message", ...)`）。 */
  onMessage(handler: (data: string | Buffer, isBinary: boolean) => void): () => void {
    this.on("message", handler);
    return () => this.off("message", handler);
  }

  /** 注册关闭回调（同时支持 EventEmitter `.on("close", ...)`）。 */
  onClose(handler: WsCloseHandler): () => void {
    this.on("close", handler);
    return () => this.off("close", handler);
  }

  /** 从 upgrade `head` 注入首个已预读数据块。 */
  feedInitialData(head: Buffer): void {
    if (head.length > 0 && !this.closed) {
      this.handleChunk(head);
    }
  }

  sendJson(obj: unknown): boolean {
    if (!this.isOpen) return false;
    try {
      const json = JSON.stringify(obj);
      return this.writeFrame(WS_OPCODE.TEXT, json);
    } catch {
      return false;
    }
  }

  sendText(text: string): boolean {
    if (!this.isOpen) return false;
    return this.writeFrame(WS_OPCODE.TEXT, text);
  }

  sendBinary(data: Buffer): boolean {
    if (!this.isOpen) return false;
    return this.writeFrame(WS_OPCODE.BINARY, data);
  }

  sendPing(payload: Buffer = Buffer.alloc(0)): boolean {
    if (!this.isOpen) return false;
    return this.writeFrame(WS_OPCODE.PING, payload.subarray(0, 125));
  }

  close(code = 1000, reason = ""): void {
    if (this.closed) {
      if (!this.socket.destroyed) {
        this.socket.destroy();
      }
      return;
    }
    if (!this.closeSent && !this.socket.destroyed && this.socket.writable) {
      this.closeSent = true;
      try {
        this.socket.write(encodeWsFrame(WS_OPCODE.CLOSE, buildClosePayload(code, reason)));
      } catch {
        // 忽略写关闭帧异常
      }
      try {
        this.socket.end(() => {
          if (!this.socket.destroyed) {
            this.socket.destroy();
          }
        });
      } catch {
        // 忽略端关闭异常
      }
      const destroyTimer = setTimeout(() => {
        if (!this.socket.destroyed) {
          this.socket.destroy();
        }
      }, 100);
      destroyTimer.unref();
    } else if (!this.socket.destroyed) {
      this.socket.destroy();
    }
    this.finalizeClose(code, reason);
  }

  private writeFrame(opcode: number, payload: Buffer | string): boolean {
    if (this.closed || this.socket.destroyed || !this.socket.writable) {
      return false;
    }
    try {
      this.socket.write(encodeWsFrame(opcode, payload));
      return true;
    } catch {
      this.finalizeClose(1006, "write error");
      return false;
    }
  }

  private handleChunk(chunk: Buffer): void {
    if (this.closed || chunk.length === 0) return;

    const buf = this.recvBuffer.length === 0 ? chunk : Buffer.concat([this.recvBuffer, chunk]);
    let offset = 0;

    while (offset + 2 <= buf.length) {
      const b0 = buf[offset]!;
      const b1 = buf[offset + 1]!;
      const fin = (b0 & 0x80) !== 0;
      const rsv = b0 & 0x70;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      const len7 = b1 & 0x7f;

      if (rsv !== 0) {
        this.close(1002, "Reserved bits must be 0");
        return;
      }

      if (!masked) {
        this.close(1002, "Client frames must be masked");
        return;
      }

      let headerLen = 2;
      let payloadLen = len7;

      if (len7 === 126) {
        if (offset + 4 > buf.length) break;
        payloadLen = buf.readUInt16BE(offset + 2);
        headerLen = 4;
      } else if (len7 === 127) {
        if (offset + 10 > buf.length) break;
        const bigLen = buf.readBigUInt64BE(offset + 2);
        if ((bigLen >> 63n) !== 0n) {
          this.close(1002, "Invalid 64-bit length");
          return;
        }
        if (bigLen > BigInt(MAX_WS_PAYLOAD_BYTES)) {
          this.close(1009, "Payload exceeds 16MB limit");
          return;
        }
        payloadLen = Number(bigLen);
        headerLen = 10;
      }

      if (payloadLen > MAX_WS_PAYLOAD_BYTES) {
        this.close(1009, "Payload exceeds 16MB limit");
        return;
      }

      const isControl = opcode >= 0x8;
      if (isControl) {
        if (!fin || payloadLen > 125) {
          this.close(1002, "Invalid control frame");
          return;
        }
        if (
          opcode !== WS_OPCODE.CLOSE &&
          opcode !== WS_OPCODE.PING &&
          opcode !== WS_OPCODE.PONG
        ) {
          this.close(1002, "Unsupported control opcode");
          return;
        }
      } else if (
        opcode !== WS_OPCODE.CONTINUATION &&
        opcode !== WS_OPCODE.TEXT &&
        opcode !== WS_OPCODE.BINARY
      ) {
        this.close(1002, "Unsupported data opcode");
        return;
      }

      const maskOffset = offset + headerLen;
      const dataStart = maskOffset + 4;
      const dataEnd = dataStart + payloadLen;
      if (dataEnd > buf.length) break;

      const payload = Buffer.allocUnsafe(payloadLen);
      if (payloadLen > 0) {
        buf.copy(payload, 0, dataStart, dataEnd);
        for (let i = 0; i < payloadLen; i += 1) {
          payload[i] = payload[i]! ^ buf[maskOffset + (i & 3)]!;
        }
      }

      offset = dataEnd;

      if (opcode === WS_OPCODE.CLOSE) {
        let closeCode = 1000;
        let closeReason = "";
        if (payload.length >= 2) {
          closeCode = payload.readUInt16BE(0);
          if (payload.length > 2) {
            closeReason = payload.subarray(2).toString("utf8");
          }
        }
        if (!this.closeSent && !this.socket.destroyed && this.socket.writable) {
          this.closeSent = true;
          try {
            this.socket.write(
              encodeWsFrame(
                WS_OPCODE.CLOSE,
                payload.length >= 2 ? buildClosePayload(closeCode, closeReason) : Buffer.alloc(0),
              ),
            );
            this.socket.end(() => {
              if (!this.socket.destroyed) {
                this.socket.destroy();
              }
            });
            const destroyTimer = setTimeout(() => {
              if (!this.socket.destroyed) {
                this.socket.destroy();
              }
            }, 100);
            destroyTimer.unref();
          } catch {
            // 忽略写关闭帧异常
          }
        }
        this.recvBuffer = Buffer.alloc(0);
        this.finalizeClose(closeCode, closeReason);
        return;
      }

      if (opcode === WS_OPCODE.PING) {
        this.writeFrame(WS_OPCODE.PONG, payload);
        continue;
      }

      if (opcode === WS_OPCODE.PONG) {
        this.emit("pong", payload);
        continue;
      }

      if (opcode === WS_OPCODE.TEXT || opcode === WS_OPCODE.BINARY) {
        if (this.fragmentOpcode !== null) {
          this.close(1002, "Unexpected data frame during fragmentation");
          return;
        }
        if (fin) {
          this.dispatchMessage(opcode, payload);
        } else {
          this.fragmentOpcode = opcode;
          this.fragmentChunks = [payload];
          this.fragmentBytes = payload.length;
        }
        continue;
      }

      // opcode === WS_OPCODE.CONTINUATION
      if (this.fragmentOpcode === null) {
        this.close(1002, "Unexpected continuation frame");
        return;
      }
      if (this.fragmentBytes + payload.length > MAX_WS_PAYLOAD_BYTES) {
        this.close(1009, "Fragmented message exceeds 16MB limit");
        return;
      }
      this.fragmentChunks.push(payload);
      this.fragmentBytes += payload.length;

      if (fin) {
        const combined = Buffer.concat(this.fragmentChunks, this.fragmentBytes);
        const msgOpcode = this.fragmentOpcode;
        this.fragmentOpcode = null;
        this.fragmentChunks = [];
        this.fragmentBytes = 0;
        this.dispatchMessage(msgOpcode, combined);
      }
    }

    if (offset === 0) {
      this.recvBuffer = buf;
    } else if (offset >= buf.length) {
      this.recvBuffer = Buffer.alloc(0);
    } else {
      this.recvBuffer = Buffer.from(buf.subarray(offset));
    }
  }

  private dispatchMessage(opcode: number, payload: Buffer): void {
    const isBinary = opcode === WS_OPCODE.BINARY;
    const data = isBinary ? payload : payload.toString("utf8");
    this.emit("message", data, isBinary);
  }

  private finalizeClose(code: number, reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.recvBuffer = Buffer.alloc(0);
    this.fragmentChunks = [];
    this.fragmentBytes = 0;
    this.fragmentOpcode = null;
    this.subscribedSessions.clear();
    this.emit("close", code, reason);
  }
}

export class WsHub extends EventEmitter {
  private readonly connections = new Map<string, WsConnection>();

  get clientCount(): number {
    return this.connections.size;
  }

  handleUpgrade(
    req: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    onMessage?: WsMessageHandler,
  ): WsConnection | null {
    const upgradeHeader = req.headers.upgrade;
    if (typeof upgradeHeader !== "string" || upgradeHeader.toLowerCase() !== "websocket") {
      this.rejectUpgrade(socket, 400, "Bad Request");
      return null;
    }

    const rawKey = req.headers["sec-websocket-key"];
    if (typeof rawKey !== "string" || rawKey.trim() === "") {
      this.rejectUpgrade(socket, 400, "Missing Sec-WebSocket-Key");
      return null;
    }

    const accept = crypto
      .createHash("sha1")
      .update(`${rawKey.trim()}${WS_MAGIC_GUID}`)
      .digest("base64");

    const responseHead =
      "HTTP/1.1 101 Switching Protocols\r\n" +
      "Upgrade: websocket\r\n" +
      "Connection: Upgrade\r\n" +
      `Sec-WebSocket-Accept: ${accept}\r\n` +
      "\r\n";

    try {
      socket.write(responseHead);
    } catch {
      socket.destroy();
      return null;
    }

    const conn = new WsConnection(socket);
    this.connections.set(conn.id, conn);

    if (onMessage) {
      conn.on("message", (data: string | Buffer, isBinary: boolean) => {
        try {
          const result = onMessage(conn, data, isBinary);
          if (result && typeof (result as Promise<void>).catch === "function") {
            void (result as Promise<void>).catch(() => {
              /* 防止异步消息处理器未捕获异常崩溃 */
            });
          }
        } catch {
          /* 防止同步消息处理器异常崩溃 */
        }
      });
    }

    conn.once("close", () => {
      if (this.connections.delete(conn.id)) {
        this.emit("disconnect", conn);
      }
    });

    this.emit("connect", conn);

    if (head.length > 0) {
      conn.feedInitialData(head);
    }

    return conn;
  }

  broadcastToSession(sessionId: string, obj: unknown): void {
    let serialized: string | null = null;
    for (const conn of this.connections.values()) {
      if (!conn.subscribedSessions.has(sessionId) || !conn.isOpen) {
        continue;
      }
      if (serialized === null) {
        serialized = JSON.stringify(obj);
      }
      conn.sendText(serialized);
    }
  }

  broadcastAll(obj: unknown): void {
    if (this.connections.size === 0) return;
    const serialized = JSON.stringify(obj);
    for (const conn of this.connections.values()) {
      if (conn.isOpen) {
        conn.sendText(serialized);
      }
    }
  }

  closeAll(): void {
    for (const conn of [...this.connections.values()]) {
      conn.close(1001, "Server shutting down");
    }
    this.connections.clear();
  }

  private rejectUpgrade(socket: Duplex, statusCode: number, statusText: string): void {
    try {
      if (!socket.destroyed && socket.writable) {
        socket.write(`HTTP/1.1 ${statusCode} ${statusText}\r\nConnection: close\r\n\r\n`);
      }
    } catch {
      // 忽略拒绝响应写入异常
    } finally {
      socket.destroy();
    }
  }
}
