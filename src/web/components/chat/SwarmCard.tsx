"use client";

import { memo, useEffect, useMemo, useState } from "react";

import {
  summarizeSwarmProgress,
  type AssistantMessage,
  type SwarmAgentDetailResponse,
  type SwarmAgentSummary,
  type SwarmBoardTask,
  type SwarmSessionSnapshot,
  type ToolExecutionItem,
} from "@shared/index";

import { useChatActions } from "../../state/AppProvider";
import { IconAborted, IconCheck, IconChevronRight, IconSwarm } from "../ui/Icons";
import { MarkdownRenderer } from "./MarkdownRenderer";
import { classifyTool, formatStageDuration, getToolTarget } from "./stageModel";
import {
  getSwarmAgentStatusLabel,
  getSwarmPermissionLabel,
  getSwarmStateLabel,
} from "./swarmModel";

export interface SwarmCardProps {
  sessionId: string | null;
  snapshot: SwarmSessionSnapshot;
  defaultOpen?: boolean;
  isLiveTurn?: boolean;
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

function AgentToolRow({ tool }: { tool: ToolExecutionItem }) {
  const [open, setOpen] = useState(false);
  const cls = classifyTool(tool);
  const target = getToolTarget(tool);
  const dur = formatStageDuration(tool.durationMs);
  const hasMiniDiff = Boolean(tool.miniDiff && tool.miniDiff.length > 0);
  const hasBody = hasMiniDiff || Boolean(tool.output);

  return (
    <div className="tool-item" data-status={tool.status} data-open={String(open && hasBody)}>
      <button
        type="button"
        className="tool-head"
        aria-expanded={hasBody ? open : undefined}
        disabled={!hasBody}
        onClick={() => hasBody && setOpen((prev) => !prev)}
      >
        <span className="tool-state">
          {tool.status === "running" ? (
            <span className="proc-spin" aria-hidden="true" />
          ) : tool.status === "error" || tool.status === "aborted" || tool.isError ? (
            <IconAborted className="proc-aborted" />
          ) : (
            <IconCheck className="proc-check" />
          )}
        </span>
        <span className="tool-verb">{cls.verb}</span>
        {target && (
          <span className="tool-target mono" title={target}>
            {target}
          </span>
        )}
        <span className="tool-meta tnum">{dur && <span className="tool-dur">{dur}</span>}</span>
        {hasBody && <IconChevronRight className="tool-chev" />}
      </button>
      {hasBody && open && (
        <div className="tool-body">
          {hasMiniDiff && (
            <div className="mini-diff">
              {tool.miniDiff!.map((line, idx) => (
                <div key={idx} className={`mini-diff-line ${line.kind}`}>
                  <span>{line.kind === "add" ? "+" : line.kind === "del" ? "-" : " "}</span>
                  <span>{line.text}</span>
                </div>
              ))}
            </div>
          )}
          {tool.output && <pre className="tool-pre scroll-thin">{tool.output}</pre>}
        </div>
      )}
    </div>
  );
}

function SwarmAgentInlineDetail({
  sessionId,
  agent,
}: {
  sessionId: string | null;
  agent: SwarmAgentSummary;
}) {
  const { transport } = useChatActions();
  const [detail, setDetail] = useState<SwarmAgentDetailResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [diffExpanded, setDiffExpanded] = useState(false);

  useEffect(() => {
    setDetail(null);
    setError(null);
    setDiffExpanded(false);
  }, [sessionId, agent.id]);

  useEffect(() => {
    if (!transport || !sessionId) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    void transport
      .getSwarmAgentDetail(sessionId, agent.id)
      .then((next) => {
        if (!cancelled) setDetail(next);
      })
      .catch((err) => {
        if (!cancelled) setError(err instanceof Error ? err.message : "加载子代理详情失败");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [transport, sessionId, agent.id, agent.updatedAt, agent.toolCount, agent.status]);

  const effectiveAgent = detail?.agent ?? agent;
  const isRunning = effectiveAgent.status === "starting" || effectiveAgent.status === "running";
  const assistantMessages = useMemo(
    () =>
      (detail?.messages ?? []).filter(
        (msg): msg is AssistantMessage => msg.role === "assistant",
      ),
    [detail?.messages],
  );
  const allThinking = useMemo(
    () => assistantMessages.map((m) => m.thinking).filter(Boolean).join("\n\n"),
    [assistantMessages],
  );
  const allTools = useMemo(
    () => assistantMessages.flatMap((m) => m.tools),
    [assistantMessages],
  );
  const finalReport = useMemo(
    () =>
      assistantMessages
        .slice()
        .reverse()
        .find((m) => m.text.trim().length > 0)?.text ??
      effectiveAgent.summary ??
      "",
    [assistantMessages, effectiveAgent.summary],
  );

  return (
    <div className="swarm-agent-detail">
      <div className="swarm-detail-meta">
        <span className="swarm-detail-chip mono">{effectiveAgent.model}</span>
        <span className="swarm-detail-chip">
          {getSwarmPermissionLabel(effectiveAgent.permission)} ·{" "}
          {effectiveAgent.workspaceMode === "worktree" ? "独立隔离区" : "共享工作区"}
        </span>
        <span className="swarm-detail-chip">
          {effectiveAgent.processAlive ? "活跃中" : "已回收"}
        </span>
        {effectiveAgent.durationMs !== null && (
          <span className="swarm-detail-chip tnum">
            {formatStageDuration(effectiveAgent.durationMs)}
          </span>
        )}
        {effectiveAgent.loadedExtensions && effectiveAgent.loadedExtensions.length > 0 && (
          <span
            className="swarm-detail-chip mono"
            title={`已加载扩展：${effectiveAgent.loadedExtensions.join(", ")}`}
          >
            扩展：{effectiveAgent.loadedExtensions.join("、")}
          </span>
        )}
        {effectiveAgent.skippedExtensions && effectiveAgent.skippedExtensions.length > 0 && (
          <span
            className="swarm-detail-chip is-warn"
            title={effectiveAgent.skippedExtensions.map((s) => `${s.entry}: ${s.reason}`).join("\n")}
          >
            跳过 {effectiveAgent.skippedExtensions.length} 项扩展
          </span>
        )}
      </div>

      {effectiveAgent.errorMessage && (
        <div className="swarm-error-box" role="alert">
          {effectiveAgent.errorMessage}
        </div>
      )}

      <section className="swarm-detail-section">
        <h4 className="swarm-section-title">任务简报</h4>
        <p className="swarm-prompt-text">{effectiveAgent.prompt}</p>
      </section>

      {loading && !detail && <div className="swarm-loading">正在加载子代理记录…</div>}
      {error && <div className="swarm-error-box">{error}</div>}

      {allThinking && (
        <section className="swarm-detail-section">
          <h4 className="swarm-section-title">思考过程</h4>
          <div className="swarm-thinking-box scroll-thin">{allThinking}</div>
        </section>
      )}

      {allTools.length > 0 && (
        <section className="swarm-detail-section">
          <h4 className="swarm-section-title tnum">工具调用（{allTools.length}）</h4>
          <div className="tool-group">
            {allTools.map((tool) => (
              <AgentToolRow key={tool.toolCallId} tool={tool} />
            ))}
          </div>
        </section>
      )}

      {finalReport && (
        <section className="swarm-detail-section">
          <h4 className="swarm-section-title">汇报结果</h4>
          <div className="swarm-report-box">
            <MarkdownRenderer text={finalReport} codeBlocks={[]} isStreaming={isRunning} />
          </div>
        </section>
      )}

      {detail?.worktreeChangedFiles && detail.worktreeChangedFiles.length > 0 && (
        <section className="swarm-detail-section">
          <button
            type="button"
            className="swarm-board-trigger"
            aria-expanded={diffExpanded}
            onClick={() => setDiffExpanded((prev) => !prev)}
          >
            <span>隔离区变更文件</span>
            <span className="tnum swarm-board-count">{detail.worktreeChangedFiles.length}</span>
            <IconChevronRight className="swarm-board-chev" />
          </button>
          <ul className="swarm-diff-files mono" role="list">
            {detail.worktreeChangedFiles.map((file) => (
              <li key={file} role="listitem">
                {file}
              </li>
            ))}
          </ul>
          {diffExpanded && detail.worktreeDiff && (
            <pre className="tool-pre scroll-thin">{detail.worktreeDiff}</pre>
          )}
        </section>
      )}
    </div>
  );
}

/**
 * 对话流内联 Swarm 多代理协同卡片（不吸顶、不包含任何 `[role="timer"]`，支持单轮独立与原地手风琴详情）。
 */
export const SwarmCard = memo(function SwarmCard({
  sessionId,
  snapshot,
  defaultOpen = true,
  isLiveTurn = false,
}: SwarmCardProps) {
  const { abortSwarmAgent } = useChatActions();
  const [userOpen, setUserOpen] = useState<boolean | null>(null);
  const [boardOpen, setBoardOpen] = useState(false);
  const [expandedAgentId, setExpandedAgentId] = useState<string | null>(null);

  const cardOpen = userOpen ?? defaultOpen;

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
        data-live-indicator={isLiveTurn && progress.state === "running" ? "swarm-head" : undefined}
        onClick={() => setUserOpen(!cardOpen)}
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
                const isExpanded = expandedAgentId === agent.id;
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
                    data-expanded={String(isExpanded)}
                    role="listitem"
                  >
                    <div
                      className="swarm-agent-head"
                      data-live-indicator={isLiveTurn && isRunning ? "swarm-agent" : undefined}
                    >
                      <button
                        type="button"
                        className="swarm-agent-main"
                        aria-expanded={isExpanded}
                        aria-label={`查看子代理 ${agent.role}（${agent.name}）详情`}
                        onClick={() =>
                          setExpandedAgentId((prev) => (prev === agent.id ? null : agent.id))
                        }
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
                          {!isRunning && (
                            <span className={`swarm-status-text is-${agent.status}`}>{statusLabel}</span>
                          )}
                          <IconChevronRight className="swarm-agent-chev" />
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
                    {isExpanded && <SwarmAgentInlineDetail sessionId={sessionId} agent={agent} />}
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
