"use client";

import type { ChatMessage, AssistantMessage, UserMessage } from "@shared/index";
import { recall, remember } from "../../state/tabMemory";
import { useMemo, useLayoutEffect, useCallback, useEffect, useRef, useState, type ReactNode } from "react";

import { useApp, processKeyFor } from "../../state/AppProvider";
import { IconChevronDown } from "../ui/Icons";
import { AskQuestionCard } from "./AskQuestionCard";
import { ChatHeader } from "./ChatHeader";
import { EmptyState } from "./EmptyState";
import { MessageBubble } from "./MessageBubble";
import { LiveActivityBar } from "./RunStatusRow";
import { resolveRowSwarm } from "./swarmModel";
import { resolveRowPlans } from "./taskPlan";

export interface ChatPaneProps {
  onOpenModelManager: () => void;
  onOpenExtUi?: () => void;
  composerSlot?: ReactNode;
  bannerSlot?: ReactNode;
}

const NEAR_BOTTOM_PX = 24;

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
    retryState,
    connectionState,
    sessionLatestPlan,
    sessionSwarm,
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
  const lastReply = useRef("");
  const key = "reading." + activeSessionId;
  const scrollToBottom = useCallback(() => {
    const node = scrollRef.current;
    if (!node) return;
    following.current = true;
    restored.current = true;
    node.scrollTop = node.scrollHeight;
    setShowScrollBottom(false);
    setUnread(false);
    remember(key, "");
  }, [key]);
  const handleScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    setScrolled(el.scrollTop > 4);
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
  }, [messages, key]);
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const resize = new ResizeObserver(() => {
      if (restored.current && following.current) el.scrollTop = el.scrollHeight;
    });
    resize.observe(el);
    const thread = el.querySelector(".chat-thread");
    if (thread) resize.observe(thread);
    return () => resize.disconnect();
  }, [activeSessionId, !!messages.length]);

  const handleOpenDiff = useCallback(
    (path: string) => {
      setSelectedChangePath(path);
      setDrawerTab("changes");
      setDrawerOpen(true);
    },
    [setSelectedChangePath, setDrawerTab, setDrawerOpen],
  );

  const rows = useMemo(() => conversationRows(messages), [messages]);
  const plansByRow = useMemo(
    () => resolveRowPlans(rows, sessionLatestPlan),
    [rows, sessionLatestPlan],
  );
  const swarmMount = useMemo(
    () => resolveRowSwarm(rows, sessionSwarm),
    [rows, sessionSwarm],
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
  const busy =
    streamingStatus === "running" ||
    streamingStatus === "compacting" ||
    runStage !== null ||
    retryState !== null;
  const showLiveActivityBar = busy || connectionState !== "connected";

  return (
    <section className="chat-pane" data-scrolled={scrolled ? "true" : "false"} aria-label="主对话区">
      <ChatHeader />

      {bannerSlot}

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
                    steps={steps}
                    turn={start}
                    sessionId={activeSessionId}
                    message={message}
                    plans={plansByRow.get(start)}
                    swarm={swarmMount?.rowStart === start ? swarmMount.snapshot : undefined}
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

      {activeAskQuestion && <AskQuestionCard request={activeAskQuestion} />}

      {composerSlot}
    </section>
  );
}
