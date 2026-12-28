import type {
  AssistantMessage,
  ChatMessage,
  SwarmAgentPermission,
  SwarmAgentStatus,
  SwarmSessionSnapshot,
  UserMessage,
} from "../../../shared/index.js";

export interface SwarmRowLike {
  start: number;
  message: ChatMessage;
  steps?: AssistantMessage[];
  failedPrompt?: UserMessage | null;
}

export function swarmEqual(a?: SwarmSessionSnapshot | null, b?: SwarmSessionSnapshot | null): boolean {
  if (a === b) return true;
  if (!a || !b) return !a && !b;
  return (
    a.sessionId === b.sessionId &&
    a.revision === b.revision &&
    a.updatedAt === b.updatedAt &&
    a.agents.length === b.agents.length &&
    a.board.length === b.board.length
  );
}

export function getSwarmAgentStatusLabel(status: SwarmAgentStatus): string {
  switch (status) {
    case "starting":
      return "启动中";
    case "running":
      return "运行中";
    case "idle":
      return "空闲";
    case "done":
      return "已完成";
    case "error":
      return "失败";
    case "aborted":
      return "已中止";
    default:
      return status;
  }
}

export function getSwarmPermissionLabel(permission: SwarmAgentPermission): string {
  return permission === "workspace_write" ? "可写" : "只读";
}

export function getSwarmStateLabel(
  state: "running" | "done" | "failed" | "aborted" | "idle",
): string {
  switch (state) {
    case "running":
      return "运行中";
    case "done":
      return "已完成";
    case "failed":
      return "含失败项";
    case "aborted":
      return "已中止";
    default:
      return "待命";
  }
}

/**
 * 在对话行中定位最新 `SwarmSessionSnapshot` 的挂载行：
 * 优先挂接到最后一次调用 `swarm` 工具且携带快照的 assistant 行；
 * 若存在来自 WS/历史接口的更高版本 `fallbackSwarm`，原地更新到该行，
 * 若工具结果中尚未出现该快照，则兜底挂接到最后一条 assistant 或 compact 行。
 * 保证同一会话在对话流中只渲染一张原地刷新的协同卡片。
 */
export function resolveRowSwarm(
  rows: SwarmRowLike[],
  fallbackSwarm?: SwarmSessionSnapshot | null,
): { rowStart: number; snapshot: SwarmSessionSnapshot } | null {
  let latest: { rowStart: number; snapshot: SwarmSessionSnapshot; order: number } | null = null;
  let order = 0;

  for (const row of rows) {
    if (row.message.role !== "assistant") continue;
    const parts = row.steps ? [...row.steps, row.message] : [row.message];
    for (const part of parts) {
      for (const tool of part.tools) {
        const snap = tool.swarmSnapshot;
        if (!snap) continue;
        order += 1;
        if (
          !latest ||
          snap.revision > latest.snapshot.revision ||
          (snap.revision === latest.snapshot.revision && order > latest.order)
        ) {
          latest = { rowStart: row.start, snapshot: snap, order };
        }
      }
    }
  }

  if (fallbackSwarm && (fallbackSwarm.agents.length > 0 || fallbackSwarm.board.length > 0)) {
    if (!latest) {
      let anchorStart: number | null = null;
      for (let i = rows.length - 1; i >= 0; i -= 1) {
        const role = rows[i]!.message.role;
        if (role === "assistant" || role === "compact") {
          anchorStart = rows[i]!.start;
          break;
        }
      }
      if (anchorStart !== null) {
        return { rowStart: anchorStart, snapshot: fallbackSwarm };
      }
    } else if (fallbackSwarm.revision >= latest.snapshot.revision) {
      return { rowStart: latest.rowStart, snapshot: fallbackSwarm };
    }
  }

  if (latest && (latest.snapshot.agents.length > 0 || latest.snapshot.board.length > 0)) {
    return { rowStart: latest.rowStart, snapshot: latest.snapshot };
  }
  return null;
}
