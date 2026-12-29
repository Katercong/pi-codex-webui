"use client";

import { memo, useEffect, useMemo, useState, type ReactNode } from "react";

import type { AssistantMessage, GeneratedImageAsset, ToolExecutionItem } from "@shared/index";

import { usePacedText } from "./usePacedText";
import { MarkdownRenderer } from "./MarkdownRenderer";
import { resolveImageSrc } from "./AgentImageCard";
import { imageSources, withImagePreviewWidth } from "./imagePaths";
import {
  buildTurnStages,
  classifyTool,
  describeProcessHeaderStatus,
  formatStageDuration,
  getToolTarget,
  summarizeTurnProcess,
  type TurnStage,
} from "./stageModel";
import { stepsEqual } from "../../state/messageReconcile";
import { processKeyFor, useChatActions, type LightboxImage, type RunStage } from "../../state/AppProvider";
import type { OrchestratorRuntimeState, RetryNotice } from "@shared/index";
import { IconAborted, IconCheck, IconChevronRight, IconProcessChevron } from "../ui/Icons";

export interface ProcessPanelProps {
  sessionId: string | null;
  message: AssistantMessage;
  steps?: AssistantMessage[];
  turn?: number;
  preamble?: boolean;
  isOpen?: boolean;
  userToggled?: boolean;
  runStage?: RunStage | null;
  runStartedAt?: number | null;
  stageStartedAt?: number | null;
  retryState?: RetryNotice | null;
  preparingToolName?: string | null;
  preparingToolTarget?: string | null;
  preparingToolBytes?: number;
  thinkingChars?: number;
  turnCount?: number;
  activePhysicalModel?: string | null;
  orchestratorState?: OrchestratorRuntimeState | null;
  promoteTimerRole?: boolean;
  verifiedStageAssets?: GeneratedImageAsset[];
  onOpenDiff?: (path: string) => void;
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

function Thinking({ text, live, compact }: { text: string; live: boolean; compact?: boolean }) {
  const visible = usePacedText(text, live);
  return (
    <div
      className={compact ? "process-thinking stage-thinking-excerpt" : "process-thinking"}
      data-live-indicator={live ? "thinking" : undefined}
    >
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

function StageThumbStrip({
  images,
  onOpenImage,
}: {
  images: GeneratedImageAsset[];
  onOpenImage: (asset: GeneratedImageAsset, idx: number, all: GeneratedImageAsset[]) => void;
}) {
  if (!images.length) return null;
  const visible = images.slice(0, 8);
  const extra = images.length - visible.length;
  return (
    <div className="stage-thumb-strip" role="list" aria-label="阶段预览图片">
      {visible.map((img, idx) => {
        const src = resolveImageSrc(img.data, img.mimeType);
        const thumb = withImagePreviewWidth(src, 160);
        const label = img.alt ?? img.path ?? `图片 ${idx + 1}`;
        return (
          <button
            key={img.id}
            type="button"
            role="listitem"
            className="stage-thumb-btn"
            title={label}
            aria-label={`查看 ${label}`}
            onClick={() => onOpenImage(img, idx, images)}
          >
            <img src={thumb} decoding="async" loading="lazy" alt={label} />
          </button>
        );
      })}
      {extra > 0 && (
        <button
          type="button"
          className="stage-thumb-more tnum"
          onClick={() => onOpenImage(images[8]!, 8, images)}
        >
          +{extra}
        </button>
      )}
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
    a.userToggled !== b.userToggled ||
    a.runStage !== b.runStage ||
    a.runStartedAt !== b.runStartedAt ||
    a.stageStartedAt !== b.stageStartedAt ||
    a.retryState !== b.retryState ||
    a.preparingToolName !== b.preparingToolName ||
    a.preparingToolTarget !== b.preparingToolTarget ||
    a.preparingToolBytes !== b.preparingToolBytes ||
    a.thinkingChars !== b.thinkingChars ||
    a.turnCount !== b.turnCount ||
    a.activePhysicalModel !== b.activePhysicalModel ||
    a.orchestratorState !== b.orchestratorState ||
    a.promoteTimerRole !== b.promoteTimerRole ||
    a.verifiedStageAssets !== b.verifiedStageAssets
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
      x.tools === y.tools &&
      x.images === y.images)
  );
}

function isFinalPart(part: AssistantMessage, index: number, parts: AssistantMessage[]) {
  return index === parts.length - 1;
}

export const ProcessPanel = memo(function ProcessPanel({
  sessionId,
  message,
  steps = [],
  isOpen = false,
  userToggled = false,
  runStage = null,
  runStartedAt = null,
  stageStartedAt = null,
  retryState = null,
  preparingToolName = null,
  preparingToolTarget = null,
  preparingToolBytes = 0,
  thinkingChars = 0,
  turnCount = 0,
  activePhysicalModel = null,
  orchestratorState = null,
  promoteTimerRole = false,
  verifiedStageAssets = [],
  turn,
  preamble,
  onOpenDiff,
}: ProcessPanelProps) {
  const { toggleProcess, openToolUiPanel, openSessionLightbox } = useChatActions();
  const [openTools, setOpenTools] = useState<Record<string, boolean>>({});
  const [openStages, setOpenStages] = useState<Record<string, boolean>>({});
  const [stageNow, setStageNow] = useState(() => performance.now());
  const key = processKeyFor(sessionId, turn === undefined ? message.id : "turn-" + turn);

  const parts = useMemo(() => [...steps, message], [steps, message]);
  const tools = useMemo(() => parts.flatMap((part) => part.tools), [parts]);
  const hasThinking = parts.some((part) => part.thinking.length > 0);
  const hasPreamble = Boolean(preamble && message.text.length > 0);
  const active = tools.find((tool) => tool.status === "running");
  const aborted = message.phase === "aborted" || tools.some((tool) => tool.status === "aborted");
  const errors = tools.filter((tool) => tool.isError || tool.status === "error").length;
  const processRunning =
    !aborted &&
    message.isStreaming &&
    (hasPreamble ||
      Boolean(active) ||
      (hasThinking && message.phase === "thinking") ||
      (tools.length > 0 && message.phase === "tools") ||
      (tools.length > 0 &&
        (runStage === "thinking" ||
          runStage === "model_connected" ||
          runStage === "submitting_tools" ||
          runStage === "retrying")) ||
      runStage === "tool_preparing");

  const trackSilentTick =
    processRunning &&
    !active &&
    (runStage === "model_connected" ||
      runStage === "submitting_tools" ||
      runStage === "waiting" ||
      (runStage === "thinking" && thinkingChars === 0));
  useEffect(() => {
    if (!trackSilentTick) return;
    setStageNow(performance.now());
    const id = window.setInterval(() => setStageNow(performance.now()), 1000);
    return () => window.clearInterval(id);
  }, [trackSilentTick, stageStartedAt]);

  const stageAssetByPath = useMemo(() => {
    const map = new Map<string, GeneratedImageAsset>();
    for (const asset of verifiedStageAssets) {
      if (asset.path) map.set(asset.path.replace(/\\/g, "/").toLowerCase(), asset);
    }
    return map;
  }, [verifiedStageAssets]);

  const stages = useMemo<TurnStage[]>(
    () =>
      buildTurnStages(parts, processRunning, {
        isFinalMessage: (part, index) => isFinalPart(part, index, parts) && !preamble,
        resolveToolPathAssets: (partTools) => {
          if (stageAssetByPath.size === 0) return [];
          const matched: GeneratedImageAsset[] = [];
          for (const tool of partTools) {
            const target = getToolTarget(tool);
            if (!target) continue;
            const norm = target.replace(/\\/g, "/").toLowerCase();
            const found =
              stageAssetByPath.get(norm) ??
              Array.from(stageAssetByPath.entries()).find(
                ([k]) => norm.endsWith(`/${k}`) || k.endsWith(`/${norm}`),
              )?.[1];
            if (found) matched.push(found);
          }
          return matched;
        },
      }),
    [parts, processRunning, preamble, stageAssetByPath],
  );

  if (!processRunning && !tools.length && !hasThinking && !hasPreamble && stages.length === 0) {
    return null;
  }

  const completed = tools.filter((tool) => tool.status !== "running").length;
  const progressText = processRunning && tools.length ? `${completed}/${tools.length}` : "";
  const turnSummary = summarizeTurnProcess(stages);
  const stageElapsedMs = stageStartedAt !== null ? Math.max(0, stageNow - stageStartedAt) : 0;
  const headerInfo = describeProcessHeaderStatus({
    aborted,
    processRunning,
    runStage,
    retryState,
    activeTool: active ?? null,
    preparingToolName,
    preparingToolTarget,
    preparingToolBytes,
    thinkingChars,
    stageElapsedMs,
    turnCount,
    hasThinking,
    hasTools: tools.length > 0,
    turnSummaryLabel: turnSummary.label,
    orchestratorState,
    activePhysicalModel,
  });
  const statusText = headerInfo.label;
  const activeDisplayTarget = headerInfo.target ?? "";
  const activeDisplayDetail = headerInfo.detail ?? "";
  const showActiveTarget = processRunning && Boolean(activeDisplayTarget);

  const panelExpanded = processRunning ? (userToggled ? isOpen : true) : isOpen;

  const toggleToolRow = (id: string, open: boolean) => setOpenTools((prev) => ({ ...prev, [id]: !open }));
  const toggleStageRow = (id: string, open: boolean) => setOpenStages((prev) => ({ ...prev, [id]: !open }));

  const handleOpenStageImage = (asset: GeneratedImageAsset, idx: number, all: GeneratedImageAsset[]) => {
    const items: LightboxImage[] = all.map((item) => ({
      ...imageSources(resolveImageSrc(item.data, item.mimeType)),
      title: item.alt ?? item.path ?? "预览图片",
      path: item.path,
    }));
    openSessionLightbox(resolveImageSrc(asset.data, asset.mimeType), items, idx);
  };

  const renderToolItem = (tool: ToolExecutionItem) => {
    const cls = classifyTool(tool);
    const target = getToolTarget(tool);
    const diffStats = getToolDiffStats(tool);
    const dur = formatStageDuration(tool.durationMs);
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
          data-live-indicator={tool.status === "running" ? "tool" : undefined}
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
          <span className="tool-verb">{cls.verb}</span>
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
                        <span>{line.kind === "add" ? "+" : line.kind === "del" ? "-" : " "}</span>
                        <span>{line.text}</span>
                      </div>
                    ))}
                  </div>
                )}

                {tool.output && <pre className="tool-pre scroll-thin">{tool.output}</pre>}

                {(hasMiniDiff && target && onOpenDiff) || tool.uiResource ? (
                  <div className="tool-body-bar">
                    {tool.uiResource && (
                      <button type="button" className="text-btn" onClick={() => openToolUiPanel(tool)}>
                        在侧栏打开
                      </button>
                    )}
                    {hasMiniDiff && target && onOpenDiff && (
                      <button type="button" className="text-btn" onClick={() => onOpenDiff(target)}>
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
  };

  return (
    <section
      className="process-shell"
      data-open={String(panelExpanded)}
      data-running={String(processRunning)}
      aria-label="推理与工具过程"
    >
      <button
        type="button"
        className="process-trigger"
        aria-expanded={panelExpanded}
        data-live-indicator={processRunning ? "process-head" : undefined}
        onClick={() => toggleProcess(key, processRunning)}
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
          <span className="process-target mono" title={activeDisplayTarget}>
            {activeDisplayTarget}
          </span>
        )}
        {processRunning && activeDisplayDetail && (
          <span className="process-detail tnum">{activeDisplayDetail}</span>
        )}
        {errors > 0 && <span className="process-errors">{errors} 项失败</span>}
        <span className="process-progress tnum">{progressText}</span>
        {processRunning && <ElapsedTimerQuiet startedAt={runStartedAt} asTimerRole={promoteTimerRole} />}
        <IconProcessChevron className="process-chev" />
      </button>

      <Disclosure open={panelExpanded}>
        {() => (
          <div className="process-stream process-stages scroll-thin">
            {stages.map((stage) => {
              const stageAutoOpen = processRunning && stage.isActive && !userToggled;
              const stageExpanded =
                openStages[stage.id] !== undefined
                  ? openStages[stage.id]!
                  : !processRunning || stageAutoOpen;
              const stageDur = formatStageDuration(stage.durationMs);

              if (processRunning && !stage.isActive && openStages[stage.id] !== true) {
                return (
                  <div key={stage.id} className="stage-row is-done" data-error={stage.errorCount > 0}>
                    <button
                      type="button"
                      className="stage-row-trigger"
                      aria-expanded="false"
                      onClick={() => toggleStageRow(stage.id, false)}
                    >
                      <span className="tool-state">
                        {stage.errorCount > 0 ? (
                          <IconAborted className="proc-aborted" />
                        ) : (
                          <IconCheck className="proc-check" />
                        )}
                      </span>
                      <span className="stage-row-summary">{stage.summary}</span>
                      {stage.images.length > 0 && (
                        <span className="stage-img-badge tnum">{stage.images.length} 张图</span>
                      )}
                      {stageDur && <span className="stage-row-dur tnum">{stageDur}</span>}
                      <IconChevronRight className="tool-chev" />
                    </button>
                  </div>
                );
              }

              return (
                <div
                  key={stage.id}
                  className={`stage-block${stage.isActive ? " is-active" : ""}`}
                  data-open={String(stageExpanded)}
                >
                  {processRunning && !stage.isActive && (
                    <button
                      type="button"
                      className="stage-row-trigger is-expanded"
                      aria-expanded="true"
                      onClick={() => toggleStageRow(stage.id, true)}
                    >
                      <span className="tool-state">
                        {stage.errorCount > 0 ? (
                          <IconAborted className="proc-aborted" />
                        ) : (
                          <IconCheck className="proc-check" />
                        )}
                      </span>
                      <span className="stage-row-summary">{stage.summary}</span>
                      {stage.images.length > 0 && (
                        <span className="stage-img-badge tnum">{stage.images.length} 张图</span>
                      )}
                      {stageDur && <span className="stage-row-dur tnum">{stageDur}</span>}
                      <IconChevronRight className="tool-chev" />
                    </button>
                  )}

                  {stage.thinking && (
                    <Thinking
                      text={stage.thinking}
                      live={stage.isActive && message.phase === "thinking" && message.isStreaming}
                      compact={stage.isActive}
                    />
                  )}
                  {stage.preambleText && (
                    <div className="stage-preamble">
                      <MarkdownRenderer
                        text={stage.preambleText}
                        codeBlocks={stage.preambleCodeBlocks}
                        isStreaming={stage.isActive && message.isStreaming && message.phase === "answering"}
                      />
                    </div>
                  )}
                  {stage.tools.length > 0 && (
                    <div className="tool-group">{stage.tools.map(renderToolItem)}</div>
                  )}
                  {stage.images.length > 0 && (
                    <StageThumbStrip images={stage.images} onOpenImage={handleOpenStageImage} />
                  )}
                </div>
              );
            })}
          </div>
        )}
      </Disclosure>
    </section>
  );
}, panelEqual);

/** 过程面板内的轻量耗时显示；仅当底部活动条隐藏时承接全局唯一 role="timer"。 */
function ElapsedTimerQuiet({ startedAt, asTimerRole = false }: { startedAt: number | null; asTimerRole?: boolean }) {
  return (
    <span className="process-timer-quiet" aria-hidden={asTimerRole ? undefined : "true"}>
      <ElapsedTimerNoRole startedAt={startedAt} asTimerRole={asTimerRole} />
    </span>
  );
}

function ElapsedTimerNoRole({ startedAt, asTimerRole = false }: { startedAt: number | null; asTimerRole?: boolean }) {
  const [fallback] = useState(() => performance.now());
  const origin = startedAt ?? fallback;
  const [elapsedMs, setElapsedMs] = useState(() => Math.max(0, performance.now() - origin));

  useEffect(() => {
    setElapsedMs(Math.max(0, performance.now() - origin));
    const timer = window.setInterval(() => {
      setElapsedMs(Math.max(0, performance.now() - origin));
    }, 500);
    return () => window.clearInterval(timer);
  }, [origin]);

  const totalSec = Math.max(0, Math.floor(elapsedMs / 1000));
  const text = totalSec < 60 ? `${totalSec}s` : `${Math.floor(totalSec / 60)}m ${totalSec % 60}s`;
  return (
    <span className="run-timer tnum process-timer" role={asTimerRole ? "timer" : undefined}>
      {text}
    </span>
  );
}
