"use client";

import type { ChatMessage, AssistantMessage, UserMessage } from "@shared/index";
import { recall, remember } from "../../state/tabMemory";
import { useMemo, useLayoutEffect, useCallback, useEffect, useRef, useState, type ReactNode } from "react";

import { useApp, processKeyFor } from "../../state/AppProvider";
import { IconChevronDown } from "../ui/Icons";
import { AskQuestionCard } from "./AskQuestionCard";
import { ChatHeader } from "./ChatHeader";
import { EmptyState } from "./EmptyState";
import { HandoffBanner, HandoffLinkBar } from "./HandoffBanner";
import { MessageBubble } from "./MessageBubble";
import { LiveActivityBar } from "./RunStatusRow";
import { hasTurnInlineLiveIndicator, shouldShowLiveActivityBar } from "./stageModel";
import { resolveRowSwarms } from "./swarmModel";
import { resolveRowPlans } from "./taskPlan";

export interface ChatPaneProps {
  onOpenModelManager: () => void;
  onOpenExtUi?: () => void;
  composerSlot?: ReactNode;
  bannerSlot?: ReactNode;
}

const NEAR_BOTTOM_PX = 24;

function checkInlineActivityVisible(scrollEl: HTMLElement | null): boolean {
  if (!scrollEl) return false;
  const containerRect = scrollEl.getBoundingClientRect();
  if (containerRect.height <= 0) return false;
  const indicators = scrollEl.querySelectorAll<HTMLElement>("[data-live-indicator]");
  for (const node of indicators) {
    const rect = node.getBoundingClientRect();
    if (rect.width <= 0 && rect.height <= 0) continue;
    let visTop = containerRect.top;
    let visBottom = containerRect.bottom;
    let parent = node.parentElement;
    while (parent && parent !== scrollEl) {
      const oy = getComputedStyle(parent).overflowY;
      if (oy === "auto" || oy === "scroll" || oy === "hidden" || oy === "clip") {
        const pr = parent.getBoundingClientRect();
        visTop = Math.max(visTop, pr.top);
        visBottom = Math.min(visBottom, pr.bottom);
      }
      parent = parent.parentElement;
    }
    if (visBottom - visTop > 2 && rect.bottom > visTop + 2 && rect.top < visBottom - 2) {
      return true;
    }
  }
  return false;
}

// Group only tool continuations. Keep the original history intact for retry, fork and replay.
function conversationRows(messages: ChatMessage[]) {
  let lastUser: UserMessage | null = null;
  const rows: {
    failedPrompt: UserMessage | null;
    start: number;
    message: ChatMessage;
    steps?: AssistantMessage[];
  }[] = [];
  messages.forEach((message, start) => {
    if (message.role === "user") lastUser = message;
    const failedPrompt = message.role === "assistant" && message.failed ? lastUser : null;
    const row = rows.at(-1);
    const prev = row?.message;
    if (
      row &&
      message.role === "assistant" &&
      prev?.role === "assistant" &&
      prev.tools.length &&
      !prev.failed &&
      prev.phase !== "aborted"
    ) {
      (row.steps ??= []).push(prev);
      row.message = message;
      row.failedPrompt = failedPrompt;
    } else rows.push({ start, message, failedPrompt });
  });
  return rows;
}

export function ChatPane({ onOpenModelManager, onOpenExtUi, composerSlot, bannerSlot }: ChatPaneProps) {
  const {
    activeSessionId,
    messages,
    pendingUi,
    streamingStatus,
    runStage,
    runStartedAt,
    stageStartedAt,
    preparingToolName,
    preparingToolTarget,
    preparingToolBytes,
    thinkingChars,
    turnCount,
    activePhysicalModel,
    orchestratorState,
    retryState,
    connectionState,
    sessionLatestPlan,
    sessionSwarm,
    sessionHandoff,
    handoffIncoming,
    handoffOutgoing,
    cancelHandoff,
    proceedHandoff,
    selectSession,
    processUi,
    setSelectedChangePath,
    setDrawerTab,
    setDrawerOpen,
  } = useApp();

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const following = useRef(true);
  const restored = useRef(false);
  const disclosureTimer = useRef<number | undefined>(undefined);
  const [showScrollBottom, setShowScrollBottom] = useState(false);
  const [scrolled, setScrolled] = useState(false);
  const [unread, setUnread] = useState(false);
  const [inlineActivityVisible, setInlineActivityVisible] = useState(true);
  const lastReply = useRef("");
  const key = "reading." + activeSessionId;

  const busy =
    streamingStatus === "running" ||
    streamingStatus === "compacting" ||
    runStage !== null ||
    retryState !== null;

  const rows = useMemo(() => conversationRows(messages), [messages]);
  const plansByRow = useMemo(
    () => resolveRowPlans(rows, sessionLatestPlan),
    [rows, sessionLatestPlan],
  );
  const swarmsByRow = useMemo(
    () => resolveRowSwarms(rows, sessionSwarm),
    [rows, sessionSwarm],
  );
  const latestAssistantStart = useMemo(() => {
    for (let i = rows.length - 1; i >= 0; i -= 1) {
      if (rows[i]!.message.role === "assistant") return rows[i]!.start;
    }
    return -1;
  }, [rows]);
  const hasInlineIndicator = useMemo(
    () => hasTurnInlineLiveIndicator(rows, swarmsByRow),
    [rows, swarmsByRow],
  );

  const updateInlineVisibility = useCallback(() => {
    if (!busy || !hasInlineIndicator) {
      setInlineActivityVisible(false);
      return;
    }
    setInlineActivityVisible(checkInlineActivityVisible(scrollRef.current));
  }, [busy, hasInlineIndicator]);

  const scrollToBottom = useCallback(() => {
    const node = scrollRef.current;
    if (!node) return;
    following.current = true;
    restored.current = true;
    node.scrollTop = node.scrollHeight;
    setShowScrollBottom(false);
    setUnread(false);
    remember(key, "");
    updateInlineVisibility();
  }, [key, updateInlineVisibility]);
  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    setScrolled(el.scrollTop > 4);
    updateInlineVisibility();
    if (!restored.current || !messages.length) return;
    const near = el.scrollHeight - el.clientHeight - el.scrollTop <= NEAR_BOTTOM_PX;
    following.current = near;
    setShowScrollBottom(!near);
    if (near) {
      setUnread(false);
      remember(key, "");
      return;
    }
    const y = el.getBoundingClientRect().top;
    const anchor = Array.from(el.querySelectorAll<HTMLElement>("[data-message-id]")).find(
      (node) => node.getBoundingClientRect().bottom > y,
    );
    remember(
      key,
      JSON.stringify({
        id: anchor?.dataset.messageId,
        offset: anchor ? anchor.getBoundingClientRect().top - y : 0,
        scroll: el.scrollTop,
      }),
    );
  };
  useLayoutEffect(() => {
    restored.current = false;
    following.current = true;
    lastReply.current = "";
    setShowScrollBottom(false);
    setScrolled(false);
    setUnread(false);
    const outgoing = (e: Event) => {
      if ((e as CustomEvent).detail === activeSessionId) scrollToBottom();
    };
    window.addEventListener("pi:outgoing", outgoing);
    return () => {
      window.removeEventListener("pi:outgoing", outgoing);
      clearTimeout(disclosureTimer.current);
    };
  }, [activeSessionId, scrollToBottom]);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    const last = messages.at(-1);
    if (!el || !last) return;
    const signature = last.role === "assistant" ? messages.length + ":" + last.text.length : "";
    const changed = signature && signature !== lastReply.current;
    lastReply.current = signature;
    if (!restored.current) {
      restored.current = true;
      try {
        const position = JSON.parse(recall(key) || "null");
        if (position && Number.isFinite(position.scroll)) {
          const anchor = Array.from(el.querySelectorAll<HTMLElement>("[data-message-id]")).find(
            (node) => node.dataset.messageId === position.id,
          );
          el.scrollTop = anchor
            ? el.scrollTop +
              anchor.getBoundingClientRect().top -
              el.getBoundingClientRect().top -
              position.offset
            : position.scroll;
          following.current = false;
          setShowScrollBottom(true);
          return;
        }
      } catch {
        /* A missing or stale anchor falls back to the latest turn. */
      }
    }
    if (following.current) el.scrollTop = el.scrollHeight;
    else if (changed) setUnread(true);
    updateInlineVisibility();
  }, [messages, key, updateInlineVisibility]);
  useLayoutEffect(() => {
    updateInlineVisibility();
  }, [messages, sessionSwarm, runStage, busy, hasInlineIndicator, processUi, key, updateInlineVisibility]);
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const resize = new ResizeObserver(() => {
      if (restored.current && following.current) el.scrollTop = el.scrollHeight;
      updateInlineVisibility();
    });
    resize.observe(el);
    const thread = el.querySelector(".chat-thread");
    if (thread) resize.observe(thread);
    return () => resize.disconnect();
  }, [activeSessionId, !!messages.length, updateInlineVisibility]);

  const handleOpenDiff = useCallback(
    (path: string) => {
      setSelectedChangePath(path);
      setDrawerTab("changes");
      setDrawerOpen(true);
    },
    [setSelectedChangePath, setDrawerTab, setDrawerOpen],
  );

  const activeAskQuestion = useMemo(
    () => pendingUi.find((item) => item.kind === "askQuestion" && item.askQuestion) ?? null,
    [pendingUi],
  );
  const standardPendingUi = useMemo(
    () => pendingUi.filter((item) => item.kind !== "askQuestion"),
    [pendingUi],
  );
  const firstUi = standardPendingUi[0] ?? null;
  const showLiveActivityBar = shouldShowLiveActivityBar({
    connectionState,
    runStage,
    streamingStatus,
    retryState,
    hasInlineIndicator,
    inlineIndicatorVisible: inlineActivityVisible,
  });

  return (
    <section className="chat-pane" data-scrolled={scrolled ? "true" : "false"} aria-label="主对话区">
      <ChatHeader />

      {bannerSlot}

      <HandoffLinkBar
        incoming={handoffIncoming}
        outgoing={handoffOutgoing}
        onJump={(targetId) => selectSession(targetId)}
      />

      {firstUi && (
        <div className="ext-ui-banner" role="region" aria-label="待处理扩展请求">
          <div className="ext-ui-banner-info">
            <span className="status-dot waitingUi" aria-hidden="true" />
            <span className="ext-ui-banner-title">{firstUi.title}</span>
            {standardPendingUi.length > 1 && (
              <span className="ext-ui-banner-count tnum">+{standardPendingUi.length - 1}</span>
            )}
          </div>
          {onOpenExtUi && (
            <button type="button" className="text-btn primary" onClick={onOpenExtUi}>
              立即处理
            </button>
          )}
        </div>
      )}

      <div className="chat-scroll-wrap">
        <div
          ref={scrollRef}
          className="chat-scroll scroll-thin"
          onScroll={handleScroll}
          onClickCapture={(e) => {
            if (!(e.target instanceof Element) || !e.target.closest(".process-trigger, .tool-head")) return;
            // Keep the chosen step under the pointer instead of pulling the reader to the end.
            following.current = false;
            clearTimeout(disclosureTimer.current);
            disclosureTimer.current = window.setTimeout(handleScroll, 300);
          }}
        >
          {messages.length === 0 && !busy ? (
            <EmptyState onOpenModelManager={onOpenModelManager} />
          ) : (
            <div className="chat-thread">
              {rows.map(({ start, message, steps, failedPrompt }) => {
                const isStreamingAssistant = message.role === "assistant" && message.isStreaming;
                const processOpen =
                  message.role === "assistant"
                    ? (processUi[processKeyFor(activeSessionId, "turn-" + start)]?.open ?? false)
                    : false;
                const processUserToggled =
                  message.role === "assistant"
                    ? (processUi[processKeyFor(activeSessionId, "turn-" + start)]?.userToggled ?? false)
                    : false;
                return (
                  <MessageBubble
                    key={message.role === "assistant" ? activeSessionId + ":turn:" + start : message.id}
                    failedPrompt={failedPrompt}
                    processOpen={processOpen}
                    processUserToggled={processUserToggled}
                    runStage={isStreamingAssistant ? runStage : null}
                    runStartedAt={isStreamingAssistant ? runStartedAt : null}
                    stageStartedAt={isStreamingAssistant ? stageStartedAt : null}
                    retryState={isStreamingAssistant ? retryState : null}
                    preparingToolName={isStreamingAssistant ? preparingToolName : null}
                    preparingToolTarget={isStreamingAssistant ? preparingToolTarget : null}
                    preparingToolBytes={isStreamingAssistant ? preparingToolBytes : 0}
                    thinkingChars={isStreamingAssistant ? thinkingChars : 0}
                    turnCount={isStreamingAssistant ? turnCount : 0}
                    activePhysicalModel={isStreamingAssistant ? activePhysicalModel : null}
                    orchestratorState={isStreamingAssistant ? orchestratorState : null}
                    promoteTimerRole={isStreamingAssistant && !showLiveActivityBar}
                    isLiveTurn={isStreamingAssistant || (busy && start === latestAssistantStart)}
                    steps={steps}
                    turn={start}
                    sessionId={activeSessionId}
                    message={message}
                    plans={plansByRow.get(start)}
                    swarm={swarmsByRow.get(start)}
                    onOpenDiff={handleOpenDiff}
                  />
                );
              })}
            </div>
          )}
        </div>

        {showScrollBottom && messages.length > 0 && (
          <button
            type="button"
            className="scroll-bottom-btn"
            aria-label={unread ? "有新回复" : "回到底部"}
            onClick={scrollToBottom}
          >
            <IconChevronDown />
            <span>{unread ? "有新回复" : "回到底部"}</span>
          </button>
        )}
      </div>

      {showLiveActivityBar && <LiveActivityBar onJumpToActive={scrollToBottom} />}

      <HandoffBanner
        state={sessionHandoff}
        onProceed={proceedHandoff}
        onCancel={cancelHandoff}
        onJump={(targetId) => selectSession(targetId)}
      />

      {activeAskQuestion && <AskQuestionCard request={activeAskQuestion} />}

      {composerSlot}
    </section>
  );
}
