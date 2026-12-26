/**
 * pi 扩展入口（支持 `pi install npm:pi-codex-webui` 后通过 `pi --web` 或 `/web` 启动）。
 */

import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createWebUiServer, type StartedWebUiServer } from "./src/server/index.js";

interface PiFlagConfig {
  description?: string;
  type: "boolean" | "string";
  default?: boolean | string;
}

interface PiCommandContext {
  ui?: {
    notify?: (message: string, level?: "info" | "warning" | "error") => void;
  };
}

interface PiExtensionApi {
  registerFlag(name: string, options: PiFlagConfig): void;
  getFlag(name: string): unknown;
  registerCommand(
    name: string,
    options: {
      description?: string;
      handler: (args: string, ctx: PiCommandContext) => Promise<void> | void;
    },
  ): void;
  on(event: string, handler: (event: unknown, ctx: PiCommandContext) => Promise<void> | void): void;
}

const currentDir = path.dirname(fileURLToPath(import.meta.url));
const defaultStaticDir = existsSync(path.join(currentDir, "web"))
  ? path.join(currentDir, "web")
  : path.join(currentDir, "dist", "web");

let activeServer: StartedWebUiServer | null = null;

async function ensureStarted(pi: PiExtensionApi, ctx?: PiCommandContext): Promise<StartedWebUiServer> {
  if (activeServer) return activeServer;
  const host = typeof pi.getFlag("web-host") === "string" ? String(pi.getFlag("web-host")) : "127.0.0.1";
  const rawPort = typeof pi.getFlag("web-port") === "string" ? Number(pi.getFlag("web-port")) : 5174;
  const port = Number.isInteger(rawPort) && rawPort >= 0 && rawPort <= 65535 ? rawPort : 5174;

  const started = await createWebUiServer({
    host,
    port,
    staticDir: defaultStaticDir,
  });
  activeServer = started;

  const url =
    started.authRequired && started.token
      ? `${started.url}/?token=${encodeURIComponent(started.token)}`
      : `${started.url}/`;
  ctx?.ui?.notify?.(`pi-codex-webui 已启动: ${url}`, "info");
  return started;
}

export default function registerPiCodexWebUi(pi: PiExtensionApi): void {
  pi.registerFlag("web", {
    description: "启动 pi-codex-webui 本地服务",
    type: "boolean",
    default: false,
  });
  pi.registerFlag("web-port", {
    description: "pi-codex-webui 监听端口",
    type: "string",
    default: "5174",
  });
  pi.registerFlag("web-host", {
    description: "pi-codex-webui 监听地址",
    type: "string",
    default: "127.0.0.1",
  });

  pi.registerCommand("web", {
    description: "启动或查看 pi-codex-webui 地址（传 stop 关闭）",
    handler: async (args, ctx) => {
      if (args.trim().toLowerCase() === "stop") {
        if (!activeServer) {
          ctx.ui?.notify?.("pi-codex-webui 当前未运行", "info");
          return;
        }
        await activeServer.close();
        activeServer = null;
        ctx.ui?.notify?.("pi-codex-webui 已停止", "info");
        return;
      }
      const started = await ensureStarted(pi, ctx);
      const url =
        started.authRequired && started.token
          ? `${started.url}/?token=${encodeURIComponent(started.token)}`
          : `${started.url}/`;
      ctx.ui?.notify?.(`pi-codex-webui 运行中: ${url}`, "info");
    },
  });

  pi.on("session_start", async (_event, ctx) => {
    if (pi.getFlag("web") === true) {
      await ensureStarted(pi, ctx);
    }
  });

  pi.on("session_shutdown", async () => {
    if (activeServer) {
      const server = activeServer;
      activeServer = null;
      await server.close();
    }
  });
}
