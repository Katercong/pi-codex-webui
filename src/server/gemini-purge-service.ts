import {
  PI_GEMINI_PURGE_SOURCE as source,
  PI_GEMINI_PURGE_REPO as repo,
  PI_GEMINI_PURGE_ALLOW_KEY as key,
  type GeminiPurgeStatus,
  type GeminiPurgeActionRequest,
  type GeminiPurgeActionResponse,
} from "../shared/system.js";
import { readSwarmConfig, writeSwarmConfig } from "./swarm-config.js";
import { ServerApiError } from "./path-guard.js";
import type { Resources } from "./resources.js";

export class GeminiPurgeService {
  private busy = false;
  constructor(
    private agentDir: string,
    private resources: Resources,
    private onChanged?: () => Promise<void>,
  ) {}
  private async config() {
    try {
      return await readSwarmConfig(this.agentDir);
    } catch {
      throw new ServerApiError(
        "INTERNAL_ERROR",
        "协同配置损坏或无法读取，请修复后重试",
        500,
      );
    }
  }
  async getStatus(): Promise<GeminiPurgeStatus> {
    const config = await this.config();
    const item = (await this.resources.list()).find(
      (x) =>
        x.group === "ext" &&
        typeof x.source === "string" &&
        (x.source.toLowerCase() === source.toLowerCase() ||
          x.source.toLowerCase().startsWith(source.toLowerCase() + "@")),
    );
    return {
      repo,
      installed: !!item,
      enabled: !!item?.enabled,
      inSwarmAllowlist: config.allowedExtensions.includes(key),
      itemId: item?.id ?? null,
      source: item?.source ?? null,
      description: item?.description ?? null,
    };
  }
  async applyAction(
    action: GeminiPurgeActionRequest["action"],
  ): Promise<GeminiPurgeActionResponse> {
    if (this.busy) throw new ServerApiError("CONFLICT", "扩展操作进行中", 409);
    this.busy = true;
    try {
      const before = await this.getStatus();
      const op =
        action === "mount"
          ? before.installed
            ? "enable"
            : "install"
          : action === "uninstall"
            ? "remove"
            : action;
      if (!before.installed && op !== "install")
        throw new ServerApiError("BAD_REQUEST", "请先挂载扩展", 400);
      if (
        op === "install" ||
        op === "remove" ||
        before.enabled !== (op === "enable")
      ) {
        const { ticket } = await this.resources.prepare({
          group: "ext",
          action: op,
          id: before.itemId ?? undefined,
          name: "",
          source,
        });
        await this.resources.apply(ticket);
        await this.onChanged?.();
      }
      if (action === "mount") {
        const { allowedExtensions } = await this.config();
        const next = [...new Set([...allowedExtensions, key])];
        if (
          next.length !== allowedExtensions.length ||
          !allowedExtensions.includes(key)
        )
          await writeSwarmConfig(this.agentDir, { allowedExtensions: next });
      }
      return {
        ok: true,
        status: await this.getStatus(),
        message: "扩展配置已更新",
      };
    } finally {
      this.busy = false;
    }
  }
}
