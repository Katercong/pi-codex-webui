/**
 * `pi --mode rpc` 子进程客户端：严格 LF（0x0A）字节分帧、ID 关联、stdin 背压与优雅退出。
 * 严禁使用 `node:readline`（其会将 U+2028 / U+2029 视为分隔符而破坏 JSONL）。
 */

import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";

import { compareSemver, parseVersion } from "./webui-update-service.js";
import { PI_MIN_VERSION, type PiAvailabilityReason } from "../shared/system.js";

const DEFAULT_MAX_STDERR_LINES = 64;
const DEFAULT_MAX_STDERR_BYTES = 16 * 1024;
const DEFAULT_COMMAND_TIMEOUT_MS = 30_000;
const AVAILABILITY_TIMEOUT_MS = 3_000;
const DEFAULT_SIGTERM_MS = 5_000;
const DEFAULT_SIGKILL_MS = 2_000;

/**
 * 严格按 LF (`0x0A`) 分帧的纯 Buffer JSONL 解码器。
 * 剥离行尾可选 CR (`0x0D`)，保留字符串内 `U+2028`/`U+2029`，并安全处理跨 chunk 拆分的 UTF-8 多字节序列。
 */
export class LfJsonlDecoder {
  private remainder: Buffer = Buffer.alloc(0);

  push(chunk: Buffer): string[] {
    if (chunk.length === 0) return [];
    const combined = this.remainder.length > 0 ? Buffer.concat([this.remainder, chunk]) : chunk;
    const lines: string[] = [];
    let start = 0;

    while (start < combined.length) {
      const nlIdx = combined.indexOf(0x0a, start);
      if (nlIdx === -1) break;
      let end = nlIdx;
      if (end > start && combined[end - 1] === 0x0d) {
        end -= 1;
      }
      lines.push(combined.subarray(start, end).toString("utf8"));
      start = nlIdx + 1;
    }

    this.remainder = start < combined.length ? Buffer.from(combined.subarray(start)) : Buffer.alloc(0);
    return lines;
  }

  flush(): string[] {
    if (this.remainder.length === 0) return [];
    let end = this.remainder.length;
    if (end > 0 && this.remainder[end - 1] === 0x0d) {
      end -= 1;
    }
    const line = this.remainder.subarray(0, end).toString("utf8");
    this.remainder = Buffer.alloc(0);
    return line.length > 0 ? [line] : [];
  }

  reset(): void {
    this.remainder = Buffer.alloc(0);
  }
}

export interface PiLaunchSpec {
  command: string;
  args: string[];
  label: string;
}

export interface RpcResponse {
  type: "response";
  id?: string;
  command?: string;
  success: boolean;
  data?: unknown;
  error?: string;
}

export interface PiRpcClientOptions {
  cwd: string;
  sessionFile?: string;
  noSession?: boolean;
  extraArgs?: string[];
  extraEnv?: Record<string, string>;
  piBin?: string;
  spawnFn?: typeof spawn;
  maxStderrLines?: number;
  maxStderrBytes?: number;
}

interface PendingRequest {
  command: string;
  resolve: (res: RpcResponse) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

function isExistingFile(filePath: string): boolean {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isExecutableFile(filePath: string): boolean {
  try {
    if (!fs.statSync(filePath).isFile()) return false;
    if (process.platform === "win32") return true;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function extractJsTargetFromWrapper(wrapperPath: string): string | null {
  let content: string;
  try {
    content = fs.readFileSync(wrapperPath, "utf8");
  } catch {
    return null;
  }

  const baseDir = path.dirname(wrapperPath);
  const patterns = [
    /"([^"]*?cli\.(?:m?js|cjs))"/gi,
    /'([^']*?cli\.(?:m?js|cjs))'/gi,
    /([^\s"']+?cli\.(?:m?js|cjs))/gi,
    /"([^"]+?\.m?js)"/gi,
  ];

  for (const regex of patterns) {
    let match: RegExpExecArray | null;
    while ((match = regex.exec(content)) !== null) {
      let rawTarget = match[1];
      rawTarget = rawTarget
        .replace(/%~dp0\\?/gi, `${baseDir}${path.sep}`)
        .replace(/%dp0%\\?/gi, `${baseDir}${path.sep}`)
        .replace(/\$basedir[\\/]?/gi, `${baseDir}${path.sep}`)
        .replace(/\$PSScriptRoot[\\/]?/gi, `${baseDir}${path.sep}`);
      const resolved = path.resolve(baseDir, rawTarget);
      if (isExistingFile(resolved)) {
        return resolved;
      }
    }
  }

  const siblingCli = path.join(
    baseDir,
    "node_modules",
    "@earendil-works",
    "pi-coding-agent",
    "dist",
    "bundle",
    "cli.js",
  );
  return isExistingFile(siblingCli) ? siblingCli : null;
}

function resolveCandidateFile(candidatePath: string): PiLaunchSpec | null {
  const resolved = path.resolve(candidatePath);
  if (!isExistingFile(resolved)) return null;

  const ext = path.extname(resolved).toLowerCase();
  if (ext === ".js" || ext === ".mjs" || ext === ".cjs") {
    return {
      command: process.execPath,
      args: [resolved],
      label: `node ${resolved}`,
    };
  }

  if (process.platform === "win32" && (ext === ".cmd" || ext === ".bat" || ext === ".ps1")) {
    const jsTarget = extractJsTargetFromWrapper(resolved);
    if (jsTarget) {
      return {
        command: process.execPath,
        args: [jsTarget],
        label: `node ${jsTarget}`,
      };
    }
    return null;
  }

  if (!isExecutableFile(resolved)) return null;
  return {
    command: resolved,
    args: [],
    label: resolved,
  };
}

function searchPathForCommand(cmdName: string): PiLaunchSpec | null {
  const pathEnv = process.env.PATH ?? "";
  const dirs = pathEnv.split(path.delimiter).filter((dir) => dir.length > 0);

  if (process.platform === "win32") {
    const hasExt = path.extname(cmdName).length > 0;
    const candidates = hasExt ? [cmdName] : [`${cmdName}.exe`, `${cmdName}.cmd`, `${cmdName}.ps1`, cmdName];
    for (const dir of dirs) {
      for (const name of candidates) {
        const spec = resolveCandidateFile(path.join(dir, name));
        if (spec) return spec;
      }
    }
    return null;
  }

  for (const dir of dirs) {
    const spec = resolveCandidateFile(path.join(dir, cmdName));
    if (spec) return spec;
  }
  return null;
}

/**
 * 解析当前平台下可用的 `pi` CLI 启动方式。
 * 优先检查 `piBinOverride ?? process.env.PI_BIN`；Windows 下优先提取 JS 入口并通过 `node` 无 shell 启动。
 */
export function resolvePiLaunch(piBinOverride?: string): PiLaunchSpec | null {
  const rawOverride = (piBinOverride ?? process.env.PI_BIN)?.trim();

  if (rawOverride) {
    const hasSeparator = rawOverride.includes("/") || rawOverride.includes("\\");
    if (hasSeparator || path.isAbsolute(rawOverride)) {
      return resolveCandidateFile(rawOverride);
    }
    const fromPath = searchPathForCommand(rawOverride);
    if (fromPath) return fromPath;
    return resolveCandidateFile(rawOverride);
  }

  if (process.platform === "win32") {
    const appData = process.env.APPDATA;
    if (appData) {
      const npmCliJs = path.join(
        appData,
        "npm",
        "node_modules",
        "@earendil-works",
        "pi-coding-agent",
        "dist",
        "bundle",
        "cli.js",
      );
      if (isExistingFile(npmCliJs)) {
        return {
          command: process.execPath,
          args: [npmCliJs],
          label: `node ${npmCliJs}`,
        };
      }
    }
    return searchPathForCommand("pi");
  }

  return searchPathForCommand("pi");
}

/**
 * 探测 `pi --version` 是否可执行并返回版本号（超时 3000ms）。
 */
export async function checkPiAvailability(
  piBinOverride?: string,
): Promise<{ piAvailable: boolean; piVersion: string | null }> {
  const spec = resolvePiLaunch(piBinOverride);
  if (!spec) {
    return { piAvailable: false, piVersion: null };
  }

  return new Promise((resolve) => {
    let settled = false;
    let stdoutText = "";
    let child: ChildProcess;

    try {
      child = spawn(spec.command, [...spec.args, "--version"], {
        stdio: ["ignore", "pipe", "pipe"],
        shell: false,
        windowsHide: true,
      });
    } catch {
      resolve({ piAvailable: false, piVersion: null });
      return;
    }

    const finish = (piAvailable: boolean, piVersion: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ piAvailable, piVersion });
    };

    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // 忽略超时清理异常
      }
      finish(false, null);
    }, AVAILABILITY_TIMEOUT_MS);
    timer.unref();

    child.stdout?.on("data", (chunk: Buffer) => {
      if (stdoutText.length < 1024) {
        stdoutText += chunk.toString("utf8");
      }
    });

    child.on("error", () => {
      finish(false, null);
    });

    child.on("close", (code) => {
      if (code === 0) {
        const firstLine = stdoutText
          .split(/\r?\n/)
          .map((line) => line.trim())
          .find((line) => line.length > 0);
        finish(true, firstLine ?? null);
      } else {
        finish(false, null);
      }
    });
  });
}

/**
 * 封装单个 `pi --mode rpc` 子进程的双向 JSONL 通信生命周期。
 */
export class PiRpcClient extends EventEmitter {
  private readonly options: PiRpcClientOptions;
  private readonly maxStderrLines: number;
  private readonly maxStderrBytes: number;
  private readonly decoder = new LfJsonlDecoder();
  private readonly pending = new Map<string, PendingRequest>();
  private readonly stderrLines: string[] = [];
  private stderrTotalBytes = 0;
  private stderrPartial = "";
  private child: ChildProcess | null = null;
  private alive = false;
  private started = false;
  private closingPromise: Promise<void> | null = null;
  private writeChain: Promise<void> = Promise.resolve();
  private commandCounter = 0;

  constructor(options: PiRpcClientOptions) {
    super();
    this.options = options;
    this.maxStderrLines = options.maxStderrLines ?? DEFAULT_MAX_STDERR_LINES;
    this.maxStderrBytes = options.maxStderrBytes ?? DEFAULT_MAX_STDERR_BYTES;
  }

  start(): void {
    if (this.started) {
      throw new Error("PiRpcClient has already been started");
    }
    this.started = true;

    const resolvedSpec = resolvePiLaunch(this.options.piBin);
    const spec: PiLaunchSpec | null =
      resolvedSpec ??
      (this.options.spawnFn
        ? {
            command: this.options.piBin ?? "pi",
            args: [],
            label: this.options.piBin ?? "pi",
          }
        : null);

    if (!spec) {
      const err = new Error("pi CLI is not available") as Error & { code?: string };
      err.code = "PI_NOT_AVAILABLE";
      throw err;
    }

    const args = [...spec.args, "--mode", "rpc"];
    if (this.options.noSession) {
      args.push("--no-session");
    } else if (this.options.sessionFile) {
      args.push("--session", this.options.sessionFile);
    }
    if (this.options.extraArgs?.length) {
      args.push(...this.options.extraArgs);
    }

    const spawnImpl = this.options.spawnFn ?? spawn;
    const child = spawnImpl(spec.command, args, {
      cwd: this.options.cwd,
      ...(this.options.extraEnv ? { env: { ...process.env, ...this.options.extraEnv } } : {}),
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      windowsHide: true,
    });

    this.child = child;
    this.alive = true;

    child.stdout?.on("data", (chunk: Buffer) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      const lines = this.decoder.push(buf);
      this.handleDecodedLines(lines);
    });

    child.stderr?.on("data", (chunk: Buffer) => {
      const text = Buffer.isBuffer(chunk) ? chunk.toString("utf8") : String(chunk);
      this.appendStderr(text);
    });

    child.on("error", (err: Error) => {
      this.alive = false;
      this.rejectAllPending(err);
      this.emitErrorSafe(err);
    });

    child.on("close", (code, signal) => {
      const flushed = this.decoder.flush();
      if (flushed.length > 0) {
        this.handleDecodedLines(flushed);
      }
      if (this.stderrPartial.length > 0) {
        this.pushStderrLine(this.stderrPartial);
        this.stderrPartial = "";
      }

      this.alive = false;
      const exitErr = new Error(
        `pi rpc process exited (code=${code ?? "null"}, signal=${signal ?? "null"})`,
      );
      this.rejectAllPending(exitErr);
      this.emit("exit", {
        code,
        signal,
        stderrTail: this.getStderrTail(),
      });
    });
  }

  async sendCommand(
    command: string,
    payload?: Record<string, unknown>,
    timeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
  ): Promise<RpcResponse> {
    if (!this.child || !this.alive) {
      throw new Error(`Cannot send command "${command}": process is not alive`);
    }

    const id = `req-${++this.commandCounter}-${randomUUID().slice(0, 8)}`;
    const record: Record<string, unknown> = {
      ...(payload ?? {}),
      id,
      type: command,
    };

    const responsePromise = new Promise<RpcResponse>((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.pending.delete(id);
              reject(new Error(`RPC command "${command}" timed out after ${timeoutMs}ms`));
            }, timeoutMs)
          : null;
      timer?.unref();

      this.pending.set(id, {
        command,
        resolve,
        reject,
        timer,
      });
    });

    try {
      await this.writeJsonLine(record);
    } catch (err) {
      const entry = this.pending.get(id);
      if (entry) {
        if (entry.timer) clearTimeout(entry.timer);
        this.pending.delete(id);
      }
      throw err;
    }

    return responsePromise;
  }

  async sendRaw(obj: Record<string, unknown>): Promise<void> {
    if (!this.child || !this.alive) {
      throw new Error("Cannot send raw record: process is not alive");
    }
    await this.writeJsonLine(obj);
  }

  getStderrTail(): string {
    if (this.stderrPartial.length > 0) {
      return [...this.stderrLines, this.stderrPartial].join("\n");
    }
    return this.stderrLines.join("\n");
  }

  getPid(): number | null {
    return this.child?.pid ?? null;
  }

  isAlive(): boolean {
    return this.alive;
  }

  async gracefulClose(
    sigtermMs = DEFAULT_SIGTERM_MS,
    sigkillMs = DEFAULT_SIGKILL_MS,
  ): Promise<void> {
    if (!this.child || !this.alive) return;
    if (this.closingPromise) return this.closingPromise;

    this.closingPromise = this.performGracefulClose(sigtermMs, sigkillMs);
    try {
      await this.closingPromise;
    } finally {
      this.closingPromise = null;
    }
  }

  private async performGracefulClose(sigtermMs: number, sigkillMs: number): Promise<void> {
    const child = this.child;
    if (!child || !this.alive) return;

    const exitPromise = new Promise<void>((resolve) => {
      if (!this.alive) {
        resolve();
        return;
      }
      const onExit = () => resolve();
      this.once("exit", onExit);
    });

    try {
      if (child.stdin && !child.stdin.destroyed && child.stdin.writable) {
        child.stdin.end();
      }
    } catch {
      // 忽略关闭 stdin 时的异常
    }

    const closedGracefully = await this.waitWithTimeout(exitPromise, sigtermMs);
    if (closedGracefully || !this.alive) return;

    try {
      child.kill("SIGTERM");
    } catch {
      // 进程可能已退出
    }

    const closedAfterSigterm = await this.waitWithTimeout(exitPromise, sigkillMs);
    if (closedAfterSigterm || !this.alive) return;

    try {
      child.kill("SIGKILL");
    } catch {
      // 进程可能已退出
    }

    await this.waitWithTimeout(exitPromise, 1_000);
  }

  private waitWithTimeout(promise: Promise<void>, timeoutMs: number): Promise<boolean> {
    if (timeoutMs <= 0) return Promise.resolve(false);
    return new Promise((resolve) => {
      let done = false;
      const timer = setTimeout(() => {
        if (!done) {
          done = true;
          resolve(false);
        }
      }, timeoutMs);

      promise.then(
        () => {
          if (!done) {
            done = true;
            clearTimeout(timer);
            resolve(true);
          }
        },
        () => {
          if (!done) {
            done = true;
            clearTimeout(timer);
            resolve(true);
          }
        },
      );
    });
  }

  private writeJsonLine(obj: Record<string, unknown>): Promise<void> {
    const serialized = `${JSON.stringify(obj)}\n`;
    const nextWrite = this.writeChain.then(() => this.writeSingleLine(serialized));
    // 保证队列不因单次失败而永久卡死
    this.writeChain = nextWrite.catch(() => undefined);
    return nextWrite;
  }

  private writeSingleLine(line: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const child = this.child;
      const stdin = child?.stdin;
      if (!child || !this.alive || !stdin || stdin.destroyed || !stdin.writable) {
        reject(new Error("RPC stdin is not writable"));
        return;
      }

      let settled = false;
      const cleanup = () => {
        stdin.off("drain", onDrain);
        stdin.off("error", onError);
        stdin.off("close", onClose);
      };

      const onDrain = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      };

      const onError = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      const onClose = () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error("RPC stdin closed before drain"));
      };

      try {
        const ok = stdin.write(line, "utf8");
        if (ok) {
          settled = true;
          resolve();
          return;
        }
        stdin.once("drain", onDrain);
        stdin.once("error", onError);
        stdin.once("close", onClose);
      } catch (err) {
        settled = true;
        cleanup();
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private handleDecodedLines(lines: string[]): void {
    for (const line of lines) {
      if (line.trim().length === 0) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch (err) {
        const parseErr = new Error(
          `Failed to parse RPC JSONL line: ${err instanceof Error ? err.message : String(err)}`,
        );
        this.emitErrorSafe(parseErr);
        continue;
      }

      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        continue;
      }

      const record = parsed as Record<string, unknown>;
      if (record.type === "response" && typeof record.id === "string") {
        const pendingReq = this.pending.get(record.id);
        if (pendingReq) {
          this.pending.delete(record.id);
          if (pendingReq.timer) clearTimeout(pendingReq.timer);
          pendingReq.resolve({
            type: "response",
            id: record.id,
            command: typeof record.command === "string" ? record.command : pendingReq.command,
            success: Boolean(record.success),
            data: record.data,
            error: typeof record.error === "string" ? record.error : undefined,
          });
          continue;
        }
      }

      this.emit("event", record);
    }
  }

  private appendStderr(chunkText: string): void {
    const combined = this.stderrPartial + chunkText;
    const parts = combined.split(/\r?\n/);
    this.stderrPartial = parts.pop() ?? "";
    for (const part of parts) {
      this.pushStderrLine(part);
    }
  }

  private pushStderrLine(line: string): void {
    const lineBytes = Buffer.byteLength(line, "utf8");
    this.stderrLines.push(line);
    this.stderrTotalBytes += lineBytes;

    while (
      this.stderrLines.length > this.maxStderrLines ||
      (this.stderrLines.length > 1 && this.stderrTotalBytes > this.maxStderrBytes)
    ) {
      const removed = this.stderrLines.shift();
      if (removed !== undefined) {
        this.stderrTotalBytes -= Buffer.byteLength(removed, "utf8");
      }
    }
  }

  private rejectAllPending(err: Error): void {
    for (const [id, req] of this.pending) {
      if (req.timer) clearTimeout(req.timer);
      this.pending.delete(id);
      req.reject(err);
    }
  }

  private emitErrorSafe(err: Error): void {
    if (this.listenerCount("error") > 0) {
      this.emit("error", err);
    }
  }
}

export function extractSemver(raw: string | null | undefined): string | null {
  for (const token of raw?.split(/[\s/]+/) ?? []) {
    if (parseVersion(token)) return token.replace(/^v/, "");
  }
  return null;
}

export function evaluatePiCompatibility(
  availability: { piAvailable: boolean; piVersion: string | null },
  minVersion = PI_MIN_VERSION,
) {
  const { piAvailable } = availability;
  const piVersion = piAvailable ? extractSemver(availability.piVersion) : null;
  const reason: PiAvailabilityReason = !piAvailable ? "missing" : !piVersion ? "error"
    : compareSemver(piVersion, minVersion) < 0 ? "outdated" : "ok";
  return { piAvailable, piCompatible: reason === "ok", piVersion, reason };
}
