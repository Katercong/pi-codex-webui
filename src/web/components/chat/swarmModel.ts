import type {
  AssistantMessage,
  ChatMessage,
  SwarmAgentPermission,
  SwarmAgentStatus,
  SwarmAgentSummary,
  SwarmBoardTask,
  SwarmSessionSnapshot,
  UserMessage,
} from "../../../shared/index.js";

export interface SwarmRowLike {
  start: number;
  message: ChatMessage;
  steps?: AssistantMessage[];
  failedPrompt?: UserMessage | null;
}

export interface RowSwarmMount {
  snapshot: SwarmSessionSnapshot;
  defaultOpen: boolean;
}

function isAgentRunning(status: SwarmAgentStatus): boolean {
  return status === "starting" || status === "running";
}

function parseIsoMs(value?: string | null): number | null {
  if (!value) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function collectExplicitAgentIds(args: Record<string, unknown> | undefined): string[] {
  if (!args || typeof args !== "object") return [];
  const ids: string[] = [];
  if (typeof args.agentId === "string" && args.agentId.trim()) {
    ids.push(args.agentId.trim());
  }
  if (Array.isArray(args.agentIds)) {
    for (const item of args.agentIds) {
      if (typeof item === "string" && item.trim()) ids.push(item.trim());
    }
  }
  return ids;
}

function boardTaskChanged(prev: SwarmBoardTask | undefined, next: SwarmBoardTask): boolean {
  if (!prev) return true;
  return (
    next.updatedAt !== prev.updatedAt ||
    next.status !== prev.status ||
    next.title !== prev.title ||
    next.note !== prev.note
  );
}

function hasNewOrRestartedItems(
  base: SwarmSessionSnapshot,
  candidate: SwarmSessionSnapshot,
): boolean {
  const baseAgents = new Map(base.agents.map((a) => [a.id, a]));
  for (const agent of candidate.agents) {
    const prev = baseAgents.get(agent.id);
    if (!prev) return true;
    if (agent.startedAt !== prev.startedAt) return true;
    if (!isAgentRunning(prev.status) && isAgentRunning(agent.status)) return true;
  }
  const baseBoard = new Map(base.board.map((t) => [t.id, t]));
  for (const task of candidate.board) {
    if (boardTaskChanged(baseBoard.get(task.id), task)) return true;
  }
  return false;
}

export function swarmEqual(a?: SwarmSessionSnapshot | null, b?: SwarmSessionSnapshot | null): boolean {
  if (a === b) return true;
  if (!a || !b) return !a && !b;
  if (
    a.sessionId !== b.sessionId ||
    a.revision !== b.revision ||
    a.updatedAt !== b.updatedAt ||
    a.agents.length !== b.agents.length ||
    a.board.length !== b.board.length
  ) {
    return false;
  }
  for (let i = 0; i < a.agents.length; i += 1) {
    const x = a.agents[i]!;
    const y = b.agents[i]!;
    if (
      x !== y &&
      (x.id !== y.id ||
        x.status !== y.status ||
        x.updatedAt !== y.updatedAt ||
        x.toolCount !== y.toolCount ||
        x.currentActivity !== y.currentActivity)
    ) {
      return false;
    }
  }
  for (let i = 0; i < a.board.length; i += 1) {
    const x = a.board[i]!;
    const y = b.board[i]!;
    if (x !== y && (x.id !== y.id || x.status !== y.status || x.updatedAt !== y.updatedAt)) {
      return false;
    }
  }
  return true;
}

export function swarmMountEqual(a?: RowSwarmMount | null, b?: RowSwarmMount | null): boolean {
  if (a === b) return true;
  if (!a || !b) return !a && !b;
  return a.defaultOpen === b.defaultOpen && swarmEqual(a.snapshot, b.snapshot);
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

interface RowMeta {
  rowIdx: number;
  rowStart: number;
  role: ChatMessage["role"];
  timestampMs: number | null;
  hasSwarmTool: boolean;
  rowLatestSnap: SwarmSessionSnapshot | null;
  explicitAgentIds: Set<string>;
  prevUserTsMs: number | null;
  hasCompactBefore: boolean;
}

interface RawMount {
  rowIdx: number;
  rowStart: number;
  snapshot: SwarmSessionSnapshot;
  explicitAgentIds: Set<string>;
  prevUserTsMs: number | null;
  hasCompactBefore: boolean;
}

/**
 * 按对话轮次拆分并隔离 `SwarmSessionSnapshot`：
 * - 后端 `state.json` 仍保留会话全量代理以支持跨轮 `send` 追问或 worktree 合并；
 * - 前端通过各轮工具快照增量差集、显式 `agentId` 引用与时间戳过滤，
 *   确保每轮仅显示本轮新建/唤醒的子代理与本轮新增/变更的共享任务板；
 * - 已完成的历史轮次卡片默认折叠（`defaultOpen: false`），
 *   当前最新轮或仍含运行中代理的轮次默认展开（`defaultOpen: true`）。
 */
export function resolveRowSwarms(
  rows: SwarmRowLike[],
  fallbackSwarm?: SwarmSessionSnapshot | null,
): Map<number, RowSwarmMount> {
  const metas: RowMeta[] = [];
  let lastUserTsMs: number | null = null;
  let seenCompact = false;
  let latestGlobalSnap: SwarmSessionSnapshot | null =
    fallbackSwarm && (fallbackSwarm.agents.length > 0 || fallbackSwarm.board.length > 0)
      ? fallbackSwarm
      : null;

  for (let rowIdx = 0; rowIdx < rows.length; rowIdx += 1) {
    const row = rows[rowIdx]!;
    const msg = row.message;
    const timestampMs = parseIsoMs(msg.timestamp);
    if (msg.role === "user") {
      if (timestampMs !== null) lastUserTsMs = timestampMs;
      metas.push({
        rowIdx,
        rowStart: row.start,
        role: msg.role,
        timestampMs,
        hasSwarmTool: false,
        rowLatestSnap: null,
        explicitAgentIds: new Set(),
        prevUserTsMs: lastUserTsMs,
        hasCompactBefore: seenCompact,
      });
      continue;
    }
    if (msg.role === "compact" || msg.role === "branchSummary") {
      seenCompact = true;
      metas.push({
        rowIdx,
        rowStart: row.start,
        role: msg.role,
        timestampMs,
        hasSwarmTool: false,
        rowLatestSnap: null,
        explicitAgentIds: new Set(),
        prevUserTsMs: lastUserTsMs,
        hasCompactBefore: true,
      });
      continue;
    }

    const parts = row.steps ? [...row.steps, msg] : [msg];
    let hasSwarmTool = false;
    let rowLatestSnap: SwarmSessionSnapshot | null = null;
    const explicitAgentIds = new Set<string>();

    for (const part of parts) {
      for (const tool of part.tools) {
        if (tool.toolName === "swarm") {
          hasSwarmTool = true;
          for (const id of collectExplicitAgentIds(tool.args)) {
            explicitAgentIds.add(id);
          }
        }
        const snap = tool.swarmSnapshot;
        if (!snap) continue;
        if (!rowLatestSnap || snap.revision >= rowLatestSnap.revision) {
          rowLatestSnap = snap;
        }
        if (!latestGlobalSnap || snap.revision > latestGlobalSnap.revision) {
          latestGlobalSnap = snap;
        }
      }
    }

    metas.push({
      rowIdx,
      rowStart: row.start,
      role: msg.role,
      timestampMs,
      hasSwarmTool,
      rowLatestSnap,
      explicitAgentIds,
      prevUserTsMs: lastUserTsMs,
      hasCompactBefore: seenCompact,
    });
  }

  // Step 2: collect raw snapshot mounts
  const rawMounts: RawMount[] = [];
  for (const meta of metas) {
    if (meta.rowLatestSnap) {
      rawMounts.push({
        rowIdx: meta.rowIdx,
        rowStart: meta.rowStart,
        snapshot: meta.rowLatestSnap,
        explicitAgentIds: meta.explicitAgentIds,
        prevUserTsMs: meta.prevUserTsMs,
        hasCompactBefore: meta.hasCompactBefore,
      });
    }
  }

  const hasFallback = Boolean(
    fallbackSwarm && (fallbackSwarm.agents.length > 0 || fallbackSwarm.board.length > 0),
  );
  if (hasFallback && fallbackSwarm) {
    if (rawMounts.length === 0) {
      let target: RowMeta | undefined;
      for (let i = metas.length - 1; i >= 0; i -= 1) {
        if (metas[i]!.hasSwarmTool) {
          target = metas[i];
          break;
        }
      }
      if (!target && seenCompact) {
        let lastCompactIdx = -1;
        for (let i = metas.length - 1; i >= 0; i -= 1) {
          if (metas[i]!.role === "compact" || metas[i]!.role === "branchSummary") {
            lastCompactIdx = i;
            break;
          }
        }
        if (lastCompactIdx >= 0) {
          const laterUser = metas.find((m) => m.rowIdx > lastCompactIdx && m.role === "user");
          const laterUserTs = laterUser?.timestampMs ?? null;
          const allOldAndTerminal =
            laterUserTs !== null &&
            fallbackSwarm.agents.every((a) => {
              if (isAgentRunning(a.status)) return false;
              const updatedMs = parseIsoMs(a.updatedAt);
              return updatedMs !== null && updatedMs < laterUserTs - 5000;
            });
          if (allOldAndTerminal) {
            target = metas[lastCompactIdx];
          }
        }
      }
      if (!target) {
        for (let i = metas.length - 1; i >= 0; i -= 1) {
          const r = metas[i]!.role;
          if (r === "assistant" || r === "compact" || r === "branchSummary") {
            target = metas[i];
            break;
          }
        }
      }
      if (target) {
        rawMounts.push({
          rowIdx: target.rowIdx,
          rowStart: target.rowStart,
          snapshot: fallbackSwarm,
          explicitAgentIds: target.explicitAgentIds,
          prevUserTsMs: target.prevUserTsMs,
          hasCompactBefore: target.hasCompactBefore,
        });
      }
    } else {
      const lastRaw = rawMounts[rawMounts.length - 1]!;
      if (fallbackSwarm.revision >= lastRaw.snapshot.revision) {
        let laterAssistant: RowMeta | undefined;
        for (let i = metas.length - 1; i > lastRaw.rowIdx; i -= 1) {
          if (metas[i]!.role === "assistant" && metas[i]!.hasSwarmTool) {
            laterAssistant = metas[i];
            break;
          }
        }
        if (!laterAssistant) {
          for (let i = metas.length - 1; i > lastRaw.rowIdx; i -= 1) {
            if (metas[i]!.role === "assistant") {
              laterAssistant = metas[i];
              break;
            }
          }
        }
        const hasNewItems = hasNewOrRestartedItems(lastRaw.snapshot, fallbackSwarm);
        if (laterAssistant && (laterAssistant.hasSwarmTool || hasNewItems)) {
          rawMounts.push({
            rowIdx: laterAssistant.rowIdx,
            rowStart: laterAssistant.rowStart,
            snapshot: fallbackSwarm,
            explicitAgentIds: laterAssistant.explicitAgentIds,
            prevUserTsMs: laterAssistant.prevUserTsMs,
            hasCompactBefore: laterAssistant.hasCompactBefore,
          });
        } else {
          lastRaw.snapshot = fallbackSwarm;
        }
      }
    }
  }

  // Step 3: decompose cumulative snapshots into per-turn deltas
  const prevAgentsById = new Map<string, SwarmAgentSummary>();
  const prevBoardById = new Map<string, SwarmBoardTask>();
  const computed: Array<{
    rowStart: number;
    snapshot: SwarmSessionSnapshot;
    agents: SwarmAgentSummary[];
    board: SwarmBoardTask[];
  }> = [];

  for (let k = 0; k < rawMounts.length; k += 1) {
    const entry = rawMounts[k]!;
    let turnAgents: SwarmAgentSummary[];
    let turnBoard: SwarmBoardTask[];

    if (k === 0) {
      if (entry.hasCompactBefore && entry.prevUserTsMs !== null) {
        const cutoff = entry.prevUserTsMs - 5000;
        turnAgents = entry.snapshot.agents.filter((a) => {
          if (isAgentRunning(a.status) || entry.explicitAgentIds.has(a.id)) return true;
          const updatedMs = parseIsoMs(a.updatedAt);
          return updatedMs === null || updatedMs >= cutoff;
        });
        turnBoard = entry.snapshot.board.filter((t) => {
          const updatedMs = parseIsoMs(t.updatedAt);
          return updatedMs === null || updatedMs >= cutoff;
        });
      } else {
        turnAgents = entry.snapshot.agents.slice();
        turnBoard = entry.snapshot.board.slice();
      }
    } else {
      turnAgents = entry.snapshot.agents.filter((a) => {
        const prev = prevAgentsById.get(a.id);
        if (!prev) return true;
        if (entry.explicitAgentIds.has(a.id)) return true;
        if (a.startedAt !== prev.startedAt) return true;
        if (!isAgentRunning(prev.status) && isAgentRunning(a.status)) return true;
        return false;
      });
      turnBoard = entry.snapshot.board.filter((t) => boardTaskChanged(prevBoardById.get(t.id), t));
    }

    for (const a of entry.snapshot.agents) prevAgentsById.set(a.id, a);
    for (const t of entry.snapshot.board) prevBoardById.set(t.id, t);

    if (turnAgents.length === 0 && turnBoard.length === 0) {
      continue;
    }

    computed.push({
      rowStart: entry.rowStart,
      snapshot: entry.snapshot,
      agents: turnAgents,
      board: turnBoard,
    });
  }

  // Step 4: refresh final statuses for wait:false background agents from latestGlobalSnap
  const globalAgentsById = latestGlobalSnap
    ? new Map(latestGlobalSnap.agents.map((a) => [a.id, a]))
    : null;

  const result = new Map<number, RowSwarmMount>();
  for (let i = 0; i < computed.length; i += 1) {
    const item = computed[i]!;
    const isHistory = i < computed.length - 1;
    const agents = item.agents.map((agent) => {
      if (!isHistory || !isAgentRunning(agent.status) || !globalAgentsById) return agent;
      const latest = globalAgentsById.get(agent.id);
      if (!latest || latest.startedAt !== agent.startedAt) return agent;
      const agentUpdated = parseIsoMs(agent.updatedAt) ?? 0;
      const latestUpdated = parseIsoMs(latest.updatedAt) ?? 0;
      return latestUpdated > agentUpdated ? latest : agent;
    });

    const activeCount = agents.filter((a) => isAgentRunning(a.status)).length;
    const hasLaterTurn = rows.some(
      (r) => r.start > item.rowStart && (r.message.role === "user" || r.message.role === "assistant"),
    );
    const defaultOpen = activeCount > 0 || !hasLaterTurn;

    result.set(item.rowStart, {
      snapshot: {
        ...item.snapshot,
        agents,
        board: item.board,
        activeCount,
      },
      defaultOpen,
    });
  }

  // Step 5: trail still-running background agents from earlier turns onto the latest assistant turn
  let latestAssistantStart: number | null = null;
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    if (rows[i]!.message.role === "assistant") {
      latestAssistantStart = rows[i]!.start;
      break;
    }
  }
  if (latestAssistantStart !== null) {
    const trailingAgents: SwarmAgentSummary[] = [];
    let fallbackMeta: SwarmSessionSnapshot | null = latestGlobalSnap;
    for (const [rowStart, mount] of Array.from(result.entries())) {
      if (rowStart >= latestAssistantStart) continue;
      const runningAgents = mount.snapshot.agents.filter((a) => isAgentRunning(a.status));
      if (runningAgents.length === 0) continue;
      const settledAgents = mount.snapshot.agents.filter((a) => !isAgentRunning(a.status));
      if (!fallbackMeta) fallbackMeta = mount.snapshot;
      trailingAgents.push(...runningAgents);
      if (settledAgents.length === 0 && mount.snapshot.board.length === 0) {
        result.delete(rowStart);
      } else {
        result.set(rowStart, {
          snapshot: {
            ...mount.snapshot,
            agents: settledAgents,
            activeCount: 0,
          },
          defaultOpen: false,
        });
      }
    }

    if (trailingAgents.length > 0 && fallbackMeta) {
      const existing = result.get(latestAssistantStart);
      const baseAgents = existing ? existing.snapshot.agents.slice() : [];
      const seenIds = new Set(baseAgents.map((a) => a.id));
      for (const agent of trailingAgents) {
        if (seenIds.has(agent.id)) continue;
        seenIds.add(agent.id);
        baseAgents.push(agent);
      }
      const activeCount = baseAgents.filter((a) => isAgentRunning(a.status)).length;
      result.set(latestAssistantStart, {
        snapshot: {
          ...(existing?.snapshot ?? { ...fallbackMeta, board: [] }),
          agents: baseAgents,
          activeCount,
        },
        defaultOpen: true,
      });
    }
  }

  return result;
}
