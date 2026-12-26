"use client";

import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { AssistantMessage, ProcessPhase, ToolExecutionItem } from "@shared/index";

import { processKeyFor, useApp } from "../../state/AppProvider";
import { IconAborted, IconCheck, IconChevronRight, IconProcessChevron } from "../ui/Icons";

export interface ProcessPanelProps {
  sessionId: string | null;
  message: AssistantMessage;
  onOpenDiff?: (path: string) => void;
}

const TOOL_VERB_MAP: Record<string, string> = {
  read: "读取",
  read_file: "读取",
  edit: "修改",
  edit_file: "修改",
  write: "写入",
  write_file: "写入",
  bash: "执行",
  exec: "执行",
  run: "执行",
  search: "检索",
  grep: "检索",
  glob: "检索",
};

function getToolVerb(toolName: string): string {
  return TOOL_VERB_MAP[toolName.toLowerCase()] ?? toolName;
}

function getToolTarget(tool: ToolExecutionItem): string {
  const { args } = tool;
  const candidate =
    args.path ?? args.file ?? args.command ?? args.query ?? args.pattern ?? args.url ?? "";
  return typeof candidate === "string" ? candidate : "";
}

function getToolDiffStats(tool: ToolExecutionItem): { add: number; del: number } | null {
  if (typeof tool.args.additions === "number" || typeof tool.args.deletions === "number") {
    return {
      add: typeof tool.args.additions === "number" ? tool.args.additions : 0,
      del: typeof tool.args.deletions === "number" ? tool.args.deletions : 0,
    };
  }
  if (tool.miniDiff && tool.miniDiff.length > 0) {
    let add = 0;
    let del = 0;
    for (const line of tool.miniDiff) {
      if (line.kind === "add") add += 1;
      else if (line.kind === "del") del += 1;
    }
    if (add > 0 || del > 0) return { add, del };
  }
  return null;
}

function formatDurationMs(ms: number | null): string | null {
  if (ms === null || ms < 0) return null;
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function isRunningPhase(phase: ProcessPhase): boolean {
  return phase === "thinking" || phase === "tools";
}

export const ProcessPanel = memo(function ProcessPanel({
  sessionId,
  message,
  onOpenDiff,
}: ProcessPanelProps) {
  const { processUi, toggleProcess, setProcessOpen } = useApp();
  const [openTools, setOpenTools] = useState<Record<string, boolean>>({});
  const prevPhaseRef = useRef<ProcessPhase>(message.phase);

  const key = processKeyFor(sessionId, message.id);
  const uiState = processUi[key];

  const hasRunningTool = useMemo(
    () => message.tools.some((tool) => tool.status === "running"),
    [message.tools],
  );
  const processRunning = isRunningPhase(message.phase) || hasRunningTool;
  const defaultOpen = processRunning;
  const isOpen = uiState?.open ?? defaultOpen;

  // 仅当阶段从 thinking/tools 自动过渡到 answering/done 且用户未手动切换时自动收起
  useEffect(() => {
    const prevPhase = prevPhaseRef.current;
    prevPhaseRef.current = message.phase;

    if (
      isRunningPhase(prevPhase) &&
      (message.phase === "answering" || message.phase === "done") &&
      !uiState?.userToggled
    ) {
      setProcessOpen(key, false, false);
    }
  }, [message.phase, uiState?.userToggled, key, setProcessOpen]);

  const handleTogglePanel = useCallback(() => {
    toggleProcess(key, defaultOpen);
  }, [toggleProcess, key, defaultOpen]);

  const toggleToolRow = useCallback((toolCallId: string, currentOpen: boolean) => {
    setOpenTools((prev) => ({ ...prev, [toolCallId]: !currentOpen }));
  }, []);

  const hasContent = Boolean(message.thinking) || message.tools.length > 0 || processRunning;
  if (!hasContent) return null;

  const totalTools = message.tools.length;
  const doneTools = message.tools.filter((tool) => tool.status !== "running").length;
  const progressText = totalTools > 0 ? `${doneTools}/${totalTools}` : "";

  const statusText = (() => {
    if (message.phase === "aborted") return "过程已中止";
    if (processRunning) {
      if (message.phase === "thinking") return "正在思考...";
      const activeTool = message.tools.find((tool) => tool.status === "running");
      if (activeTool) return `正在${getToolVerb(activeTool.toolName)}...`;
      return "正在调用工具...";
    }
    const secMs = message.thinkingDurationMs ?? message.durationMs;
    const secText = secMs !== null ? `${(secMs / 1000).toFixed(1)} 秒` : null;
    if (secText && totalTools > 0) return `已思考 ${secText} · 完成 ${totalTools} 项工具调用`;
    if (secText) return `已思考 ${secText}`;
    if (totalTools > 0) return `完成 ${totalTools} 项工具调用`;
    return "思考已完成";
  })();

  return (
    <section
      className="process-shell"
      data-open={String(isOpen)}
      data-running={String(processRunning)}
      aria-label="推理与工具过程"
    >
      <button
        type="button"
        className="process-trigger"
        aria-expanded={isOpen}
        onClick={handleTogglePanel}
      >
        <span className="process-indicator">
          {processRunning ? (
            <span className="proc-spin" aria-hidden="true" />
          ) : message.phase === "aborted" ? (
            <IconAborted className="proc-aborted" />
          ) : (
            <IconCheck className="proc-check" />
          )}
        </span>
        <span className={`process-label${processRunning ? " shimmer-text" : ""}`}>
          {statusText}
        </span>
        <span className="process-progress tnum">{progressText}</span>
        <IconProcessChevron className="process-chev" />
      </button>

      <div className="process-body">
        <div className="process-body-inner">
          <div className="process-stream">
            {message.thinking && (
              <div className="process-thinking">
                {message.thinking}
                {message.phase === "thinking" && message.isStreaming && (
                  <span className="stream-caret is-subtle" aria-hidden="true" />
                )}
              </div>
            )}

            {totalTools > 0 && (
              <div className="tool-group">
                {message.tools.map((tool) => {
                  const target = getToolTarget(tool);
                  const diffStats = getToolDiffStats(tool);
                  const dur = formatDurationMs(tool.durationMs);
                  const hasMiniDiff = Boolean(tool.miniDiff && tool.miniDiff.length > 0);
                  const hasBody = hasMiniDiff || Boolean(tool.output);
                  const toolOpen =
                    openTools[tool.toolCallId] ??
                    (tool.status === "running" || tool.isError || hasMiniDiff);

                  return (
                    <div
                      key={tool.toolCallId}
                      className="tool-item"
                      data-status={tool.status}
                      data-open={String(toolOpen && hasBody)}
                    >
                      <button
                        type="button"
                        className="tool-head"
                        aria-expanded={hasBody ? toolOpen : undefined}
                        disabled={!hasBody}
                        onClick={() => hasBody && toggleToolRow(tool.toolCallId, toolOpen)}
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
                        <span className="tool-verb">{getToolVerb(tool.toolName)}</span>
                        {target && (
                          <span className="tool-target mono" title={target}>
                            {target}
                          </span>
                        )}
                        <span className="tool-meta tnum">
                          {diffStats && (
                            <>
                              {diffStats.add > 0 && (
                                <span className="stat-add">+{diffStats.add}</span>
                              )}
                              {diffStats.del > 0 && (
                                <span className="stat-del">-{diffStats.del}</span>
                              )}
                            </>
                          )}
                          {dur && <span className="tool-dur">{dur}</span>}
                        </span>
                        {hasBody && <IconChevronRight className="tool-chev" />}
                      </button>

                      {hasBody && (
                        <div className="tool-body-wrap">
                          <div className="tool-body-inner">
                            <div className="tool-body">
                              {hasMiniDiff && (
                                <div className="mini-diff">
                                  {tool.miniDiff!.map((line, idx) => (
                                    <div key={idx} className={`mini-diff-line ${line.kind}`}>
                                      <span>
                                        {line.kind === "add" ? "+" : line.kind === "del" ? "-" : " "}
                                      </span>
                                      <span>{line.text}</span>
                                    </div>
                                  ))}
                                </div>
                              )}

                              {tool.output && (
                                <pre className="tool-pre scroll-thin">{tool.output}</pre>
                              )}

                              {hasMiniDiff && target && onOpenDiff && (
                                <div className="tool-body-bar">
                                  <button
                                    type="button"
                                    className="text-btn"
                                    onClick={() => onOpenDiff(target)}
                                  >
                                    在右侧审查完整 Diff
                                  </button>
                                </div>
                              )}
                            </div>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      </div>
    </section>
  );
});
