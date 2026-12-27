"use client";

import { Fragment, memo, useState, useEffect, type ReactNode } from "react";

import type { AssistantMessage, ToolExecutionItem } from "@shared/index";

import { usePacedText } from "./usePacedText";
import { MarkdownRenderer } from "./MarkdownRenderer";
import { ElapsedTimer } from "./RunStatusRow";
import { stepsEqual } from "../../state/messageReconcile";
import { processKeyFor, useChatActions, type RunStage } from "../../state/AppProvider";
import { IconAborted, IconCheck, IconChevronRight, IconProcessChevron } from "../ui/Icons";

export interface ProcessPanelProps {
  sessionId: string | null;
  message: AssistantMessage;
  steps?: AssistantMessage[];
  turn?: number;
  preamble?: boolean;
  isOpen?: boolean;
  runStage?: RunStage | null;
  runStartedAt?: number | null;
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
  const candidate = args.path ?? args.file ?? args.command ?? args.query ?? args.pattern ?? args.url ?? "";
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

function Thinking({ text, live }: { text: string; live: boolean }) {
  const visible = usePacedText(text, live);
  return (
    <div className="process-thinking">
      {visible}
      {live && <span className="stream-caret is-subtle" aria-hidden="true" />}
    </div>
  );
}

// Keep the content during the closing transition only. Hidden logs can be very large.
function Disclosure({
  open,
  tool = false,
  children,
}: {
  open: boolean;
  tool?: boolean;
  children: () => ReactNode;
}) {
  const [mounted, setMounted] = useState(open);
  useEffect(() => {
    if (open) {
      setMounted(true);
      return;
    }
    if (!mounted) return;
    const timer = setTimeout(
      () => setMounted(false),
      matchMedia("(prefers-reduced-motion: reduce)").matches ? 0 : 280,
    );
    return () => clearTimeout(timer);
  }, [open, mounted]);
  return (
    <div className={tool ? "tool-body-wrap" : "process-body"} inert={!open}>
      <div className={tool ? "tool-body-inner" : "process-body-inner"}>{(open || mounted) && children()}</div>
    </div>
  );
}

function panelEqual(a: ProcessPanelProps, b: ProcessPanelProps) {
  if (
    !stepsEqual(a.steps, b.steps) ||
    a.sessionId !== b.sessionId ||
    a.turn !== b.turn ||
    a.preamble !== b.preamble ||
    a.onOpenDiff !== b.onOpenDiff ||
    a.isOpen !== b.isOpen ||
    a.runStage !== b.runStage ||
    a.runStartedAt !== b.runStartedAt
  )
    return false;
  const x = a.message,
    y = b.message;
  return (
    x === y ||
    (!a.preamble &&
      !b.preamble &&
      x.phase === "answering" &&
      y.phase === "answering" &&
      x.id === y.id &&
      x.isStreaming === y.isStreaming &&
      x.thinking === y.thinking &&
      x.thinkingDurationMs === y.thinkingDurationMs &&
      x.tools === y.tools)
  );
}

export const ProcessPanel = memo(function ProcessPanel({
  sessionId,
  message,
  steps = [],
  isOpen = false,
  runStage = null,
  runStartedAt = null,
  turn,
  preamble,
  onOpenDiff,
}: ProcessPanelProps) {
  const { toggleProcess, openToolUiPanel } = useChatActions();
  const [openTools, setOpenTools] = useState<Record<string, boolean>>({});
  const key = processKeyFor(sessionId, turn === undefined ? message.id : "turn-" + turn);

  const parts = [...steps, message];
  const tools = parts.flatMap((part) => part.tools);
  const hasThinking = parts.some((part) => part.thinking.length > 0);
  const hasPreamble = Boolean(preamble && message.text.length > 0);
  const active = tools.find((tool) => tool.status === "running");
  const activeTarget = active ? getToolTarget(active) : "";
  const aborted = message.phase === "aborted" || tools.some((tool) => tool.status === "aborted");
  const errors = tools.filter((tool) => tool.isError || tool.status === "error").length;
  const processRunning =
    !aborted &&
    message.isStreaming &&
    (hasPreamble ||
      Boolean(active) ||
      (hasThinking && message.phase === "thinking") ||
      (tools.length > 0 && message.phase === "tools"));
  if (!processRunning && !tools.length && !hasThinking && !hasPreamble) return null;
  const completed = tools.filter((tool) => tool.status !== "running").length;
  const progressText = processRunning && tools.length ? `${completed}/${tools.length}` : "";
  const duration = parts.reduce((sum, part) => sum + (part.thinkingDurationMs ?? 0), 0);
  const showActiveTarget =
    processRunning && Boolean(active) && Boolean(activeTarget) && runStage !== "stopping";
  const statusText = aborted
    ? "过程已中止"
    : processRunning && runStage === "stopping"
      ? "正在停止…"
      : active
        ? "正在" + getToolVerb(active.toolName)
        : processRunning
          ? tools.length
            ? "等待模型响应…"
            : hasThinking
              ? "思考中…"
              : "等待模型响应…"
          : tools.length
            ? `已调用 ${tools.length} 次工具`
            : duration
              ? `已思考 ${(duration / 1000).toFixed(1)} 秒`
              : "思考已完成";
  const toggleToolRow = (id: string, open: boolean) => setOpenTools((prev) => ({ ...prev, [id]: !open }));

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
        onClick={() => toggleProcess(key, false)}
      >
        <span className="process-indicator">
          {processRunning ? (
            <span className="proc-spin" aria-hidden="true" />
          ) : aborted || errors ? (
            <IconAborted className="proc-aborted" />
          ) : (
            <IconCheck className="proc-check" />
          )}
        </span>
        <span className={`process-label${processRunning ? " shimmer-text" : ""}`}>{statusText}</span>
        {showActiveTarget && (
          <span className="process-target mono" title={activeTarget}>
            {activeTarget}
          </span>
        )}
        {errors > 0 && <span className="process-errors">{errors} 项失败</span>}
        <span className="process-progress tnum">{progressText}</span>
        {processRunning && <ElapsedTimer startedAt={runStartedAt} className="process-timer" />}
        <IconProcessChevron className="process-chev" />
      </button>

      <Disclosure open={isOpen}>
        {() => (
          <div className="process-stream scroll-thin">
            {parts.map((part, index) => (
              <Fragment key={index}>
                {part.thinking && (
                  <Thinking text={part.thinking} live={part.phase === "thinking" && part.isStreaming} />
                )}
                {(part !== message || part.phase === "tools" || preamble) && (
                  <MarkdownRenderer
                    text={part.text}
                    codeBlocks={part.codeBlocks}
                    isStreaming={part.isStreaming && part.phase === "answering"}
                  />
                )}
                {part.tools.length > 0 && (
                  <div className="tool-group">
                    {part.tools.map((tool) => {
                      const target = getToolTarget(tool);
                      const diffStats = getToolDiffStats(tool);
                      const dur = formatDurationMs(tool.durationMs);
                      const hasMiniDiff = Boolean(tool.miniDiff && tool.miniDiff.length > 0);
                      const hasBody = hasMiniDiff || Boolean(tool.output);
                      const toolOpen = openTools[tool.toolCallId] === true;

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
                                  {diffStats.add > 0 && <span className="stat-add">+{diffStats.add}</span>}
                                  {diffStats.del > 0 && <span className="stat-del">-{diffStats.del}</span>}
                                </>
                              )}
                              {dur && <span className="tool-dur">{dur}</span>}
                            </span>
                            {hasBody && <IconChevronRight className="tool-chev" />}
                          </button>

                          {hasBody && (
                            <Disclosure open={toolOpen} tool>
                              {() => (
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

                                  {tool.output && <pre className="tool-pre scroll-thin">{tool.output}</pre>}

                                  {(hasMiniDiff && target && onOpenDiff) || tool.uiResource ? (
                                    <div className="tool-body-bar">
                                      {tool.uiResource && (
                                        <button
                                          type="button"
                                          className="text-btn"
                                          onClick={() => openToolUiPanel(tool)}
                                        >
                                          在侧栏打开
                                        </button>
                                      )}
                                      {hasMiniDiff && target && onOpenDiff && (
                                        <button
                                          type="button"
                                          className="text-btn"
                                          onClick={() => onOpenDiff(target)}
                                        >
                                          在右侧审查完整 Diff
                                        </button>
                                      )}
                                    </div>
                                  ) : null}
                                </div>
                              )}
                            </Disclosure>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </Fragment>
            ))}
          </div>
        )}
      </Disclosure>
    </section>
  );
}, panelEqual);
