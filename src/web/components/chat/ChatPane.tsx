"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";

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

const NEAR_BOTTOM_PX = 120;

export function ChatPane({
  onOpenModelManager,
  onOpenExtUi,
  composerSlot,
  bannerSlot,
}: ChatPaneProps) {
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
  const isNearBottomRef = useRef(true);
  const [showScrollBottom, setShowScrollBottom] = useState(false);

  const scrollToBottom = useCallback((behavior: ScrollBehavior = "auto") => {
    const el = scrollRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior });
    isNearBottomRef.current = true;
    setShowScrollBottom(false);
  }, []);

  const handleScroll = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    const nearBottom = distance <= NEAR_BOTTOM_PX;
    isNearBottomRef.current = nearBottom;
    setShowScrollBottom(!nearBottom && el.scrollHeight > el.clientHeight + 80);
  }, []);

  // 切换会话时重置贴底状态并滚至底部
  useEffect(() => {
    isNearBottomRef.current = true;
    const raf = requestAnimationFrame(() => scrollToBottom("auto"));
    return () => cancelAnimationFrame(raf);
  }, [activeSessionId, scrollToBottom]);

  // 消息或流式增量更新时，仅在贴底状态自动跟随
  useEffect(() => {
    if (!isNearBottomRef.current) return;
    const raf = requestAnimationFrame(() => scrollToBottom("auto"));
    return () => cancelAnimationFrame(raf);
  }, [messages, scrollToBottom]);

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

      {reconnectBanner && (
        <div className="chat-banner" role="status" aria-live="polite">
          <span className="chat-banner-dot" aria-hidden="true" />
          <span>{reconnectBanner}</span>
        </div>
      )}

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
        <div
          ref={scrollRef}
          className="chat-scroll scroll-thin"
          onScroll={handleScroll}
        >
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
            aria-label="回到底部"
            onClick={() => scrollToBottom("smooth")}
          >
            <IconChevronDown />
            <span>回到底部</span>
          </button>
        )}
      </div>

      {composerSlot}
    </section>
  );
}
