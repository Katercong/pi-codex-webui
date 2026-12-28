"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { AssistantMessage, SwarmAgentDetailResponse, ToolExecutionItem } from "@shared/index";

import { useApp } from "../../state/AppProvider";
import { MarkdownRenderer } from "../chat/MarkdownRenderer";
import { classifyTool, formatStageDuration, getToolTarget } from "../chat/stageModel";
import { getSwarmAgentStatusLabel, getSwarmPermissionLabel } from "../chat/swarmModel";
import { IconAborted, IconCheck, IconChevronDown, IconChevronRight } from "../ui/Icons";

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

/**
 * 右侧抽屉「子代理」详情标签页：自定义浮层切换、任务简报、思考与工具流、汇报及隔离区变更。
 */
export function SwarmAgentTab() {
  const {
    activeSessionId,
    sessionSwarm,
    selectedSwarmAgentId,
    setSelectedSwarmAgentId,
    abortSwarmAgent,
    transport,
  } = useApp();

  const agents = sessionSwarm?.agents ?? [];
  const effectiveAgentId =
    selectedSwarmAgentId && agents.some((a) => a.id === selectedSwarmAgentId)
      ? selectedSwarmAgentId
      : (agents[0]?.id ?? null);

  const selectedSummary = useMemo(
    () => agents.find((a) => a.id === effectiveAgentId) ?? null,
    [agents, effectiveAgentId],
  );

  const [menuOpen, setMenuOpen] = useState(false);
  const [detail, setDetail] = useState<SwarmAgentDetailResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [diffExpanded, setDiffExpanded] = useState(false);
  const switcherRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      if (switcherRef.current && !switcherRef.current.contains(event.target as Node)) {
        setMenuOpen(false);
      }
    };
    window.addEventListener("pointerdown", onPointerDown);
    return () => window.removeEventListener("pointerdown", onPointerDown);
  }, [menuOpen]);

  const loadDetail = useCallback(async () => {
    if (!transport || !activeSessionId || !effectiveAgentId) {
      setDetail(null);
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const next = await transport.getSwarmAgentDetail(activeSessionId, effectiveAgentId);
      setDetail(next);
    } catch (err) {
      setError(err instanceof Error ? err.message : "加载子代理详情失败");
    } finally {
      setLoading(false);
    }
  }, [activeSessionId, effectiveAgentId, transport]);

  useEffect(() => {
    setDetail(null);
  }, [activeSessionId, effectiveAgentId]);

  useEffect(() => {
    void loadDetail();
  }, [loadDetail, sessionSwarm?.revision]);

  if (!selectedSummary) {
    return (
      <div className="swarm-tab-empty">
        <p>当前会话暂无子代理记录</p>
      </div>
    );
  }

  const agent = detail?.agent ?? selectedSummary;
  const isRunning = agent.status === "starting" || agent.status === "running";
  const assistantMessages = (detail?.messages ?? []).filter(
    (msg): msg is AssistantMessage => msg.role === "assistant",
  );
  const allThinking = assistantMessages.map((m) => m.thinking).filter(Boolean).join("\n\n");
  const allTools = assistantMessages.flatMap((m) => m.tools);
  const finalReport =
    assistantMessages
      .slice()
      .reverse()
      .find((m) => m.text.trim().length > 0)?.text ??
    agent.summary ??
    "";

  return (
    <div className="swarm-tab">
      <div className="panel-toolbar">
        <div className="panel-switcher" ref={switcherRef}>
          <button
            type="button"
            className="panel-switcher-btn"
            aria-expanded={menuOpen}
            aria-haspopup="listbox"
            onClick={() => setMenuOpen((prev) => !prev)}
          >
            <span className="panel-switcher-title">
              {agent.role}（{agent.name}）
            </span>
            <IconChevronDown />
          </button>
          {menuOpen && (
            <div className="panel-switcher-menu" role="listbox" aria-label="切换子代理">
              {agents.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  role="option"
                  aria-selected={item.id === effectiveAgentId}
                  className={`panel-switcher-opt${item.id === effectiveAgentId ? " is-active" : ""}`}
                  onClick={() => {
                    setSelectedSwarmAgentId(item.id);
                    setMenuOpen(false);
                  }}
                >
                  <span className="swarm-opt-main">
                    <span className="swarm-opt-role">{item.role}</span>
                    <span className="swarm-opt-model mono">{item.modelId}</span>
                  </span>
                  <span className="swarm-opt-state">{getSwarmAgentStatusLabel(item.status)}</span>
                </button>
              ))}
            </div>
          )}
        </div>

        {isRunning && (
          <button
            type="button"
            className="text-btn danger"
            onClick={() => void abortSwarmAgent(agent.id)}
          >
            中止
          </button>
        )}
      </div>

      <div className="swarm-tab-scroll scroll-thin">
        <section className="swarm-meta-card" aria-label="子代理概览">
          <div className="swarm-meta-row">
            <span className="swarm-meta-label">状态</span>
            <span className="swarm-state-badge" data-state={agent.status === "error" ? "failed" : agent.status === "starting" ? "running" : agent.status}>
              {getSwarmAgentStatusLabel(agent.status)}
            </span>
          </div>
          <div className="swarm-meta-row">
            <span className="swarm-meta-label">模型</span>
            <span className="mono swarm-meta-val">{agent.model}</span>
          </div>
          <div className="swarm-meta-row">
            <span className="swarm-meta-label">权限</span>
            <span className="swarm-meta-val">
              {getSwarmPermissionLabel(agent.permission)}
              {agent.workspaceMode === "worktree" ? " · 独立隔离区" : " · 共享工作区"}
            </span>
          </div>
          <div className="swarm-meta-row">
            <span className="swarm-meta-label">进程</span>
            <span className="swarm-meta-val">{agent.processAlive ? "活跃中" : "已回收（记录保留）"}</span>
          </div>
          {agent.durationMs !== null && (
            <div className="swarm-meta-row">
              <span className="swarm-meta-label">耗时</span>
              <span className="swarm-meta-val tnum">{formatStageDuration(agent.durationMs)}</span>
            </div>
          )}
          {agent.currentActivity && (
            <div className="swarm-meta-row">
              <span className="swarm-meta-label">进度</span>
              <span className="swarm-meta-val">{agent.currentActivity}</span>
            </div>
          )}
        </section>

        {agent.errorMessage && (
          <div className="swarm-error-box" role="alert">
            {agent.errorMessage}
          </div>
        )}

        <section className="swarm-section">
          <h4 className="swarm-section-title">任务简报</h4>
          <p className="swarm-prompt-text">{agent.prompt}</p>
        </section>

        {loading && !detail && <div className="swarm-loading">正在加载子代理记录…</div>}
        {error && <div className="swarm-error-box">{error}</div>}

        {allThinking && (
          <section className="swarm-section">
            <h4 className="swarm-section-title">思考过程</h4>
            <div className="swarm-thinking-box">{allThinking}</div>
          </section>
        )}

        {allTools.length > 0 && (
          <section className="swarm-section">
            <h4 className="swarm-section-title tnum">工具调用（{allTools.length}）</h4>
            <div className="tool-group">
              {allTools.map((tool) => (
                <AgentToolRow key={tool.toolCallId} tool={tool} />
              ))}
            </div>
          </section>
        )}

        {finalReport && (
          <section className="swarm-section">
            <h4 className="swarm-section-title">汇报结果</h4>
            <div className="swarm-report-box">
              <MarkdownRenderer text={finalReport} codeBlocks={[]} isStreaming={isRunning} />
            </div>
          </section>
        )}

        {detail?.worktreeChangedFiles && detail.worktreeChangedFiles.length > 0 && (
          <section className="swarm-section">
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
    </div>
  );
}

export default SwarmAgentTab;
