"use client";

import { recall, remember } from "../../state/tabMemory";
import { useLayoutEffect, useCallback, useEffect, useRef, useState, type ReactNode } from "react";

import { useApp } from "../../state/AppProvider";
import { IconChevronDown } from "../ui/Icons";
import { ChatHeader } from "./ChatHeader";
import { EmptyState } from "./EmptyState";
import { MessageBubble } from "./MessageBubble";

export interface ChatPaneProps {
  onOpenModelManager: () => void;
  onOpenExtUi?: () => void;
  composerSlot?: ReactNode;
  bannerSlot?: ReactNode;
}

const NEAR_BOTTOM_PX = 24;

export function ChatPane({ onOpenModelManager, onOpenExtUi, composerSlot, bannerSlot }: ChatPaneProps) {
  const {
    activeSessionId,
    messages,
    pendingUi,
    reconnectBanner,
    setSelectedChangePath,
    setDrawerTab,
    setDrawerOpen,
  } = useApp();

  const scrollRef = useRef<HTMLDivElement | null>(null);
  const following = useRef(true);
  const restored = useRef(false);
  const [showScrollBottom, setShowScrollBottom] = useState(false);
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
    if (!el || !restored.current || !messages.length) return;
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
    setUnread(false);
    const outgoing = (e: Event) => {
      if ((e as CustomEvent).detail === activeSessionId) scrollToBottom();
    };
    window.addEventListener("pi:outgoing", outgoing);
    return () => window.removeEventListener("pi:outgoing", outgoing);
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

  const firstUi = pendingUi[0] ?? null;

  return (
    <section className="chat-pane" aria-label="主对话区">
      <ChatHeader />

      {bannerSlot}

      {firstUi && (
        <div className="ext-ui-banner" role="region" aria-label="待处理扩展请求">
          <div className="ext-ui-banner-info">
            <span className="status-dot waitingUi" aria-hidden="true" />
            <span className="ext-ui-banner-title">{firstUi.title}</span>
            {pendingUi.length > 1 && (
              <span className="ext-ui-banner-count tnum">+{pendingUi.length - 1}</span>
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
        <div ref={scrollRef} className="chat-scroll scroll-thin" onScroll={handleScroll}>
          {messages.length === 0 ? (
            <EmptyState onOpenModelManager={onOpenModelManager} />
          ) : (
            <div className="chat-thread">
              {messages.map((message) => (
                <MessageBubble
                  key={message.id}
                  sessionId={activeSessionId}
                  message={message}
                  onOpenDiff={handleOpenDiff}
                />
              ))}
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

      {composerSlot}
    </section>
  );
}
