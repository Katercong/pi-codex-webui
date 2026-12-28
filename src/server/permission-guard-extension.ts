import { homedir } from "node:os";
import { join } from "node:path";
import { evaluateToolCallPermission, readPermissionConfigCached } from "./permission-guard.js";

export default function registerPermissionGuardExtension(pi: {
  on(
    name: "tool_call",
    handler: (
      event: { toolName: string; input?: Record<string, unknown> },
      ctx: { cwd?: string },
    ) => { block: true; reason: string } | undefined,
  ): void;
}): void {
  pi.on("tool_call", (event, ctx) => {
    const agentDir = process.env.PI_WEBUI_AGENT_DIR || join(homedir(), ".pi", "agent");
    const res = evaluateToolCallPermission({
      mode: readPermissionConfigCached(agentDir).mode,
      cwd: ctx.cwd || process.cwd(),
      toolName: event.toolName,
      args: event.input ?? {},
      agentDir,
      interactive: false,
    });
    if (res.decision !== "allow") return { block: true, reason: res.reason || "当前权限模式禁止此操作" };
  });
}
