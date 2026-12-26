"use client";

import { memo, useCallback, useMemo, type ReactNode } from "react";

import type { AssistantMessage, ChatMessage, ImageAttachment, UserMessage } from "@shared/index";

import { useApp, type LightboxImage } from "../../state/AppProvider";
import { ActionMenu } from "../ui/ActionMenu";
import { copyText } from "./MarkdownRenderer";
import { IconCopy, IconFork } from "../ui/Icons";
import { AgentImageCard } from "./AgentImageCard";
import { MarkdownRenderer } from "./MarkdownRenderer";
import { ProcessPanel } from "./ProcessPanel";
import { TimelineMarker } from "./TimelineMarker";

export interface MessageBubbleProps {
  sessionId: string | null;
  message: ChatMessage;
  onOpenDiff?: (path: string) => void;
}

function MessageActions({
  message,
  onFork,
  retry,
}: {
  message: UserMessage | AssistantMessage;
  onFork: () => void;
  retry?: () => void;
}) {
  const { pushToast, streamingStatus } = useApp();
  const busy = streamingStatus === "running" || streamingStatus === "compacting";
  if (!message.entryId || (message.role === "assistant" && message.isStreaming)) return null;
  return (
    <ActionMenu label="消息操作">
      {message.text && (
        <button
          onClick={async () => {
            const ok = await copyText(message.text).catch(() => false);
            pushToast(ok ? "已复制全文" : "复制失败", ok ? "ok" : "err");
          }}
        >
          <IconCopy />
          复制全文
        </button>
      )}
      <button disabled={busy} onClick={onFork}>
        <IconFork />
        从此处分叉
      </button>
      {retry && (
        <button disabled={busy} onClick={retry}>
          重试
        </button>
      )}
    </ActionMenu>
  );
}
const MENTION_RE = /@([A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.\-/]+|\.[A-Za-z0-9]+))/g;

function toImageSrc(image: ImageAttachment): string {
  if (
    image.data.startsWith("data:") ||
    image.data.startsWith("http://") ||
    image.data.startsWith("https://") ||
    image.data.startsWith("/")
  ) {
    return image.data;
  }
  return `data:${image.mimeType};base64,${image.data}`;
}

function formatDurationSec(ms: number | null): string | null {
  if (ms === null || ms < 0) return null;
  return `${(ms / 1000).toFixed(1)}s`;
}

function formatTokens(tokens: number | null): string | null {
  if (tokens === null) return null;
  if (tokens >= 1000) return `${(tokens / 1000).toFixed(tokens >= 10_000 ? 0 : 1)}k Token`;
  return `${tokens} Token`;
}

/* -------------------------------------------------------------------------- */
/* 用户消息气泡                                                                */
/* -------------------------------------------------------------------------- */

const UserBubble = memo(function UserBubble({ message }: { message: UserMessage }) {
  const {
    sendPrompt,
    streamingStatus,
    setDrawerTab,
    setDrawerOpen,
    selectFile,
    openLightbox,
    forkSessionAt,
  } = useApp();

  const handleOpenMention = useCallback(
    (relPath: string) => {
      setDrawerTab("files");
      setDrawerOpen(true);
      void selectFile(relPath);
    },
    [setDrawerTab, setDrawerOpen, selectFile],
  );

  const lightboxItems = useMemo<LightboxImage[]>(
    () =>
      message.images.map((img, idx) => ({
        src: toImageSrc(img),
        title: `附件图片 ${idx + 1}`,
        path: null,
      })),
    [message.images],
  );

  const renderedText = useMemo<ReactNode[]>(() => {
    const nodes: ReactNode[] = [];
    let lastIndex = 0;
    MENTION_RE.lastIndex = 0;

    let match: RegExpExecArray | null;
    let keyIdx = 0;
    while ((match = MENTION_RE.exec(message.text)) !== null) {
      if (match.index > lastIndex) {
        nodes.push(message.text.slice(lastIndex, match.index));
      }
      const filePath = match[1];
      nodes.push(
        <button
          key={`mention-${keyIdx++}`}
          type="button"
          className="mention-chip mono"
          title={`在右侧打开 ${filePath}`}
          onClick={() => handleOpenMention(filePath)}
        >
          @{filePath}
        </button>,
      );
      lastIndex = match.index + match[0].length;
    }

    if (lastIndex < message.text.length) {
      nodes.push(message.text.slice(lastIndex));
    }
    return nodes;
  }, [message.text, handleOpenMention]);

  const handleFork = useCallback(() => {
    if (!message.entryId) return;
    void forkSessionAt(message.entryId);
  }, [forkSessionAt, message.entryId]);

  return (
    <article data-message-id={message.entryId ?? message.id} className="msg-row is-user">
      <div className="user-msg-wrap">
        <div className="user-bubble">
          {message.images.length > 0 && (
            <div className="user-images">
              {message.images.map((img, idx) => (
                <button
                  key={idx}
                  type="button"
                  className="user-img-thumb"
                  title="放大查看图片"
                  aria-label={`放大查看附件图片 ${idx + 1}`}
                  onClick={() => openLightbox(lightboxItems, idx)}
                >
                  <img src={toImageSrc(img)} alt={`用户附件 ${idx + 1}`} loading="lazy" />
                </button>
              ))}
            </div>
          )}
          <div className="user-text">{renderedText}</div>
          {message.delivery === "pending" && <small>发送中…</small>}
          {message.delivery && message.delivery !== "pending" && (
            <button
              type="button"
              disabled={streamingStatus === "running" || streamingStatus === "compacting"}
              onClick={() => {
                if (
                  message.delivery === "failed" ||
                  window.confirm("发送结果未知，重新发送可能重复执行。继续吗？")
                )
                  void sendPrompt(message.text, message.images, "retry");
              }}
            >
              {message.delivery === "failed" ? "发送失败，重试" : "结果未知，核对后重试"}
            </button>
          )}
        </div>

        <MessageActions message={message} onFork={handleFork} />
      </div>
    </article>
  );
});

/* -------------------------------------------------------------------------- */
/* Agent 消息列                                                                */
/* -------------------------------------------------------------------------- */

const AssistantBubble = memo(function AssistantBubble({
  sessionId,
  message,
  onOpenDiff,
}: {
  sessionId: string | null;
  message: AssistantMessage;
  onOpenDiff?: (path: string) => void;
}) {
  const { forkSessionAt, messages, sendPrompt, streamingStatus } = useApp();
  const failedPrompt = message.failed
    ? messages
        .slice(0, messages.indexOf(message))
        .reverse()
        .find((m) => m.role === "user")
    : null;

  const handleFork = useCallback(() => {
    if (!message.entryId) return;
    void forkSessionAt(message.entryId);
  }, [forkSessionAt, message.entryId]);

  const tokenLabel = formatTokens(message.usageTokens);
  const durLabel = formatDurationSec(message.durationMs);
  const costLabel = message.costUsd !== null && message.costUsd > 0 ? `$${message.costUsd.toFixed(2)}` : null;
  const showFooter =
    !message.isStreaming &&
    (Boolean(message.model) || Boolean(tokenLabel) || Boolean(durLabel) || Boolean(message.entryId));

  return (
    <article data-message-id={message.entryId ?? message.id} className="msg-row is-assistant">
      <div className="assistant-col">
        <ProcessPanel sessionId={sessionId} message={message} onOpenDiff={onOpenDiff} />

        <MarkdownRenderer
          text={message.text}
          codeBlocks={message.codeBlocks}
          isStreaming={message.isStreaming}
        />

        {message.images.length > 0 && (
          <div className="agent-img-grid">
            {message.images.map((asset, index) => (
              <AgentImageCard key={asset.id} asset={asset} allAssets={message.images} index={index} />
            ))}
          </div>
        )}

        {failedPrompt?.role === "user" && (
          <button
            className="text-btn bordered"
            disabled={streamingStatus === "running" || streamingStatus === "compacting"}
            onClick={() => void sendPrompt(failedPrompt.text, failedPrompt.images, "retry")}
          >
            重新发送
          </button>
        )}
        {showFooter && (
          <div className="assistant-foot">
            <div className="assistant-meta tnum">
              {message.model && <span className="mono">{message.model}</span>}
              {tokenLabel && <span>{tokenLabel}</span>}
              {durLabel && <span>{durLabel}</span>}
              {costLabel && <span>{costLabel}</span>}
            </div>
            <MessageActions
              message={message}
              onFork={handleFork}
              retry={
                failedPrompt?.role === "user"
                  ? () => void sendPrompt(failedPrompt.text, failedPrompt.images, "retry")
                  : undefined
              }
            />
          </div>
        )}
      </div>
    </article>
  );
});

/* -------------------------------------------------------------------------- */
/* 消息分发                                                                    */
/* -------------------------------------------------------------------------- */

export const MessageBubble = memo(function MessageBubble({
  sessionId,
  message,
  onOpenDiff,
}: MessageBubbleProps) {
  if (message.role === "compact" || message.role === "branchSummary") {
    return <TimelineMarker message={message} />;
  }
  if (message.role === "user") {
    return <UserBubble message={message} />;
  }
  return <AssistantBubble sessionId={sessionId} message={message} onOpenDiff={onOpenDiff} />;
});
