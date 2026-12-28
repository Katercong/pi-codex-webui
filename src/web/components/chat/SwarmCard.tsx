"use client";

import { memo, useMemo, useState } from "react";

import {
  summarizeSwarmProgress,
  type SwarmAgentSummary,
  type SwarmBoardTask,
  type SwarmSessionSnapshot,
} from "@shared/index";

import { useChatActions } from "../../state/AppProvider";
import { IconAborted, IconCheck, IconChevronRight, IconSwarm } from "../ui/Icons";
import {
  getSwarmAgentStatusLabel,
  getSwarmPermissionLabel,
  getSwarmStateLabel,
} from "./swarmModel";

export interface SwarmCardProps {
  snapshot: SwarmSessionSnapshot;
}

function AgentStatusIcon({ status }: { status: SwarmAgentSummary["status"] }) {
  switch (status) {
    case "starting":
    case "running":
      return <span className="proc-spin" aria-hidden="true" />;
    case "done":
      return <IconCheck className="plan-icon-done" />;
    case "error":
    case "aborted":
      return <IconAborted className="plan-icon-failed" />;
    default:
      return <span className="plan-dot-pending" aria-hidden="true" />;
  }
}

function BoardStatusIcon({ status }: { status: SwarmBoardTask["status"] }) {
  switch (status) {
    case "in_progress":
      return <span className="proc-spin" aria-hidden="true" />;
    case "done":
      return <IconCheck className="plan-icon-done" />;
    case "failed":
      return <IconAborted className="plan-icon-failed" />;
    default:
      return <span className="plan-dot-pending" aria-hidden="true" />;
  }
}

/**
 * 对话流内联 Swarm 多代理协同卡片（不吸顶、不包含任何 `[role="timer"]`）。
 */
export const SwarmCard = memo(function SwarmCard({ snapshot }: SwarmCardProps) {
  const { openSwarmAgent, abortSwarmAgent } = useChatActions();
  const [cardOpen, setCardOpen] = useState(true);
  const [boardOpen, setBoardOpen] = useState(false);

  const progress = useMemo(() => summarizeSwarmProgress(snapshot), [snapshot]);
  const finishedCount = progress.done + progress.failed + progress.aborted;
  const pct = progress.total > 0 ? Math.round((finishedCount / progress.total) * 100) : 0;

  return (
    <section
      className="swarm-card"
      data-state={progress.state}
      data-open={String(cardOpen)}
      aria-label="多代理协同"
    >
      <button
        type="button"
        className="swarm-card-head"
        aria-expanded={cardOpen}
        onClick={() => setCardOpen((prev) => !prev)}
      >
        <span className="swarm-card-icon" aria-hidden="true">
          <IconSwarm />
        </span>
        <span className="swarm-card-title">多代理协同</span>
        <span className="swarm-state-badge" data-state={progress.state}>
          {getSwarmStateLabel(progress.state)}
        </span>
        <span className="swarm-card-count tnum">
          {progress.done}/{progress.total}
        </span>
        <IconChevronRight className="swarm-card-chev" />
      </button>

      <div className="plan-progress-track" aria-hidden="true">
        <div
          className="plan-progress-fill"
          data-state={
            progress.state === "running"
              ? "in_progress"
              : progress.state === "done"
                ? "done"
                : progress.state === "failed"
                  ? "failed"
                  : "pending"
          }
          style={{ width: `${Math.max(0, Math.min(100, pct))}%` }}
        />
      </div>

      {cardOpen && (
        <div className="swarm-card-body">
          {snapshot.agents.length > 0 && (
            <div className="swarm-agent-list" role="list" aria-label="协同子代理列表">
              {snapshot.agents.map((agent) => {
                const isRunning = agent.status === "starting" || agent.status === "running";
                const statusLabel = getSwarmAgentStatusLabel(agent.status);
                const subText =
                  agent.currentActivity ??
                  (agent.status === "error"
                    ? agent.errorMessage ?? "执行失败"
                    : agent.summary
                      ? agent.summary.split(/\r?\n/)[0]!.slice(0, 68)
                      : statusLabel);

                return (
                  <div
                    key={agent.id}
                    className="swarm-agent-row"
                    data-status={agent.status}
                    role="listitem"
                  >
                    <button
                      type="button"
                      className="swarm-agent-main"
                      onClick={() => openSwarmAgent(agent.id)}
                      aria-label={`查看子代理 ${agent.role}（${agent.name}）详情`}
                    >
                      <span className="swarm-agent-state">
                        <AgentStatusIcon status={agent.status} />
                      </span>
                      <span className="swarm-agent-copy">
                        <span className="swarm-agent-top">
                          <span className="swarm-agent-role">{agent.role}</span>
                          <span className="swarm-agent-model mono">{agent.modelId}</span>
                          <span className="swarm-tag">{getSwarmPermissionLabel(agent.permission)}</span>
                          {agent.workspaceMode === "worktree" && (
                            <span className="swarm-tag is-worktree">隔离区</span>
                          )}
                        </span>
                        <span className="swarm-agent-activity">{subText}</span>
                      </span>
                      <span className="swarm-agent-meta tnum">
                        {agent.toolCount > 0 && <span>{agent.toolCount} 工具</span>}
                        {!isRunning && <span className={`swarm-status-text is-${agent.status}`}>{statusLabel}</span>}
                      </span>
                    </button>
                    {isRunning && (
                      <button
                        type="button"
                        className="text-btn danger swarm-abort-btn"
                        aria-label={`中止子代理 ${agent.name}`}
                        onClick={(event) => {
                          event.stopPropagation();
                          void abortSwarmAgent(agent.id);
                        }}
                      >
                        中止
                      </button>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {snapshot.board.length > 0 && (
            <div className="swarm-board">
              <button
                type="button"
                className="swarm-board-trigger"
                aria-expanded={boardOpen}
                onClick={() => setBoardOpen((prev) => !prev)}
              >
                <span>共享任务板</span>
                <span className="tnum swarm-board-count">{snapshot.board.length}</span>
                <IconChevronRight className="swarm-board-chev" />
              </button>
              {boardOpen && (
                <ul className="swarm-board-list" role="list">
                  {snapshot.board.map((task) => (
                    <li key={task.id} className="swarm-board-item" data-status={task.status} role="listitem">
                      <span className="plan-step-icon">
                        <BoardStatusIcon status={task.status} />
                      </span>
                      <div className="swarm-board-copy">
                        <span className="swarm-board-title">{task.title}</span>
                        {task.note && <span className="swarm-board-note">{task.note}</span>}
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>
      )}
    </section>
  );
});
