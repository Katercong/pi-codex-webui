#!/usr/bin/env node
/**
 * pi-codex-webui 独立 CLI 入口。
 * 用法：
 *   pi-codex-webui [--port 5174] [--host 127.0.0.1] [--token <secret>]
 *                  [--max-workers <n>] [--idle-timeout <sec>]
 *                  [--agent-dir <path>] [--no-open]
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, "..");
const serverEntry = path.join(rootDir, "dist", "src", "server", "index.js");
const staticDir = path.join(rootDir, "dist", "web");

function printHelp() {
  process.stdout.write(`pi-codex-webui - 面向原生 pi 的轻量 Codex 风格 WebUI

用法:
  pi-codex-webui [选项]

选项:
  --port <port>           监听端口（默认 5174）
  --host <host>           监听地址（默认 127.0.0.1）
  --token <secret>        鉴权令牌（非回环地址未指定时自动生成）
  --max-workers <n>       最大并发 Worker 数（覆盖内存档位默认值）
  --idle-timeout <sec>    Worker 空闲自动回收时间，单位秒
  --agent-dir <path>      pi 配置与会话目录（默认 ~/.pi/agent）
  --install-pi            缺少 pi 或版本过低时自动安装最新版
  --skip-pi-check         跳过启动前的 pi 检查
  --no-open               不自动打开系统浏览器
  -h, --help              显示帮助信息
`);
}

function parseArgs(argv) {
  const opts = {
    port: 5174,
    host: "127.0.0.1",
    token: undefined,
    maxWorkers: undefined,
    idleTimeoutSec: undefined,
    agentDir: undefined,
    noOpen: false,
    help: false,
  };

  const readValue = (idx, flag) => {
    const val = argv[idx + 1];
    if (val === undefined || val.startsWith("--")) {
      throw new Error(`参数 ${flag} 缺少取值`);
    }
    return val;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-h" || arg === "--help") {
      opts.help = true;
    } else if (arg === "--install-pi") {
      opts.installPi = true;
    } else if (arg === "--skip-pi-check") {
      opts.skipPiCheck = true;
    } else if (arg === "--no-open") {
      opts.noOpen = true;
    } else if (arg === "--port") {
      const raw = Number(readValue(i, arg));
      i += 1;
      if (!Number.isInteger(raw) || raw < 0 || raw > 65535) {
        throw new Error("--port 必须是 0 到 65535 之间的整数");
      }
      opts.port = raw;
    } else if (arg === "--host") {
      opts.host = readValue(i, arg);
      i += 1;
    } else if (arg === "--token") {
      opts.token = readValue(i, arg);
      i += 1;
    } else if (arg === "--max-workers") {
      const raw = Number(readValue(i, arg));
      i += 1;
      if (!Number.isInteger(raw) || raw < 1 || raw > 64) {
        throw new Error("--max-workers 必须是 1 到 64 之间的整数");
      }
      opts.maxWorkers = raw;
    } else if (arg === "--idle-timeout") {
      const raw = Number(readValue(i, arg));
      i += 1;
      if (!Number.isFinite(raw) || raw < 10) {
        throw new Error("--idle-timeout 必须 >= 10 秒");
      }
      opts.idleTimeoutSec = Math.round(raw);
    } else if (arg === "--agent-dir") {
      opts.agentDir = path.resolve(readValue(i, arg));
      i += 1;
    } else {
      throw new Error(`未知参数: ${arg}`);
    }
  }
  return opts;
}

function isHeadlessLinux() {
  return process.platform === "linux" && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY;
}

async function checkRuntime(server, install) {
  const probe = async () => server.evaluatePiCompatibility(await server.checkPiAvailability());
  const current = await probe();
  if (current.piCompatible) return;
  const reason = current.reason === "missing" ? "未检测到 pi" :
    current.reason === "outdated" ? "pi 版本低于 1.12.0" : "无法识别 pi 版本";
  console.warn(reason);
  if (!install && process.stdin.isTTY && process.stdout.isTTY) {
    const { createInterface } = await import("node:readline/promises");
    const prompt = createInterface({ input: process.stdin, output: process.stdout });
    try {
      install = /^(y|yes)$/i.test((await prompt.question("是否立即安装或升级 pi？[y/N] ")).trim());
    } finally {
      prompt.close();
    }
  }
  if (install) {
    try {
      await server.installPi("latest");
      if ((await probe()).piCompatible) return;
      console.warn("安装后仍未检测到兼容版本，请检查 PI_BIN 和 PATH");
    } catch (error) {
      console.warn(server.formatPiInstallError(error));
    }
  }
  console.warn("将继续启动 WebUI。可手动执行 npm install -g @earendil-works/pi-coding-agent@latest --no-audit --no-fund");
}

function openBrowser(url) {
  try {
    if (process.platform === "win32") {
      const child = spawn("cmd", ["/c", "start", "", url], { detached: true, stdio: "ignore", windowsHide: true });
      child.unref();
    } else if (process.platform === "darwin") {
      const child = spawn("open", [url], { detached: true, stdio: "ignore" });
      child.unref();
    } else {
      const child = spawn("xdg-open", [url], { detached: true, stdio: "ignore" });
      child.unref();
    }
  } catch {
    /* 忽略打开浏览器失败 */
  }
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`参数错误：${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
    return;
  }

  if (opts.help) {
    printHelp();
    return;
  }

  if (!existsSync(serverEntry)) {
    process.stderr.write("未找到服务端构建产物，请先运行 pnpm build。\n");
    process.exit(1);
    return;
  }

  const server = await import(pathToFileURL(serverEntry).href);
  const { createWebUiServer } = server;
  if (!opts.skipPiCheck) await checkRuntime(server, opts.installPi);
  const started = await createWebUiServer({
    host: opts.host,
    port: opts.port,
    ...(opts.token ? { token: opts.token } : {}),
    ...(opts.maxWorkers !== undefined ? { maxWorkers: opts.maxWorkers } : {}),
    ...(opts.idleTimeoutSec !== undefined ? { idleTimeoutSec: opts.idleTimeoutSec } : {}),
    ...(opts.agentDir ? { agentDir: opts.agentDir } : {}),
    staticDir,
  });

  const displayUrl = started.authRequired && started.token
    ? `${started.url}/?token=${encodeURIComponent(started.token)}`
    : `${started.url}/`;

  process.stdout.write(`pi-codex-webui 已启动: ${displayUrl}\n`);
  if (started.authRequired) {
    process.stdout.write(`已启用访问鉴权（非回环地址或显式传入 --token）。\n`);
  }

  if (!opts.noOpen && !isHeadlessLinux()) {
    openBrowser(displayUrl);
  }

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    process.stdout.write("\n正在关闭 pi-codex-webui...\n");
    try {
      await started.close();
    } finally {
      process.exit(0);
    }
  };

  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());
}

main().catch((err) => {
  process.stderr.write(`启动失败：${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
});
