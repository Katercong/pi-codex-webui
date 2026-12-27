"use client";

import { memo, useCallback, useMemo, type ReactNode } from "react";

import type { AssistantMessage, ChatMessage, ImageAttachment, UserMessage } from "@shared/index";

import { useApp, type LightboxImage } from "../../state/AppProvider";
import { parseUploadedFilesFromMessage } from "../composer/uploadedFiles";
import { getFileBadge } from "../composer/uploadedFiles";
import { ActionMenu } from "../ui/ActionMenu";
import { copyText } from "./MarkdownRenderer";
import { IconCopy, IconFork } from "../ui/Icons";
import { AgentImageCard } from "./AgentImageCard";
import { extractLocalImageAssets } from "./imagePaths";
import { MarkdownRenderer } from "./MarkdownRenderer";
import { ProcessPanel } from "./ProcessPanel";
import { TimelineMarker } from "./TimelineMarker";

export interface MessageBubbleProps {
  sessionId: string | null;
  message: ChatMessage;
  steps?: AssistantMessage[];
  turn?: number;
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
    selectUploadFile,
    openSessionLightbox,
    forkSessionAt,
    transport,
  } = useApp();

  const { files: uploadedFiles, bodyText } = useMemo(
    () => parseUploadedFilesFromMessage(message.text),
    [message.text],
  );

  const uploadedImages = useMemo(
    () => uploadedFiles.filter((f) => f.mimeType.startsWith("image/")),
    [uploadedFiles],
  );

  const handleOpenMention = useCallback(
    (relPath: string) => {
      setDrawerTab("files");
      setDrawerOpen(true);
      void selectFile(relPath);
    },
    [setDrawerTab, setDrawerOpen, selectFile],
  );

  const handleOpenUploadedFile = useCallback(
    (sessionId: string, uploadId: string) => {
      setDrawerTab("files");
      setDrawerOpen(true);
      void selectUploadFile(sessionId, uploadId);
    },
    [setDrawerTab, setDrawerOpen, selectUploadFile],
  );

  const lightboxItems = useMemo<LightboxImage[]>(
    () =>
      message.images.map((img, idx) => {
        const matchedOriginal =
          uploadedImages.length === message.images.length ? uploadedImages[idx] : undefined;
        if (matchedOriginal && transport) {
          return {
            src: transport.rawUploadUrl(matchedOriginal.sessionId, matchedOriginal.uploadId),
            title: matchedOriginal.name,
            path: matchedOriginal.path,
          };
        }
        return {
          src: toImageSrc(img),
          title: `附件图片 ${idx + 1}`,
          path: null,
        };
      }),
    [message.images, uploadedImages, transport],
  );

  const renderedText = useMemo<ReactNode[]>(() => {
    const nodes: ReactNode[] = [];
    let lastIndex = 0;
    MENTION_RE.lastIndex = 0;

    let match: RegExpExecArray | null;
    let keyIdx = 0;
    while ((match = MENTION_RE.exec(bodyText)) !== null) {
      if (match.index > lastIndex) {
        nodes.push(bodyText.slice(lastIndex, match.index));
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

    if (lastIndex < bodyText.length) {
      nodes.push(bodyText.slice(lastIndex));
    }
    return nodes;
  }, [bodyText, handleOpenMention]);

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
                  onClick={() => openSessionLightbox(lightboxItems[idx]?.src ?? toImageSrc(img), lightboxItems, idx)}
                >
                  <img src={toImageSrc(img)} alt={`用户附件 ${idx + 1}`} loading="lazy" />
                </button>
              ))}
            </div>
          )}
          {uploadedFiles.length > 0 && (
            <div className="user-files" role="list" aria-label="已上传文件">
              {uploadedFiles.map((file) => (
                <button
                  key={`${file.sessionId}/${file.uploadId}`}
                  type="button"
                  className="user-file-card"
                  title={`查看文件 ${file.name}`}
                  onClick={() => handleOpenUploadedFile(file.sessionId, file.uploadId)}
                >
                  <span className="user-file-ext mono">{getFileBadge(file.name)}</span>
                  <span className="user-file-info">
                    <span className="user-file-name">{file.name}</span>
                    <span className="user-file-meta tnum">{file.sizeLabel}</span>
                  </span>
                </button>
              ))}
            </div>
          )}
          {bodyText && <div className="user-text">{renderedText}</div>}
          {message.delivery && message.delivery !== "pending" && (
            <button
              type="button"
              className="user-delivery-retry"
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
  steps,
  turn,
  onOpenDiff,
}: {
  sessionId: string | null;
  message: AssistantMessage;
  steps?: AssistantMessage[];
  turn?: number;
  onOpenDiff?: (path: string) => void;
}) {
  const { activeSession, transport, forkSessionAt, isLiveReveal, messages, sendPrompt, streamingStatus } = useApp();
  const failedPrompt = message.failed
    ? messages
        .slice(0, messages.indexOf(message))
        .reverse()
        .find((m) => m.role === "user")
    : null;

  const galleryAssets = useMemo(() => {
    const parts = [...(steps ?? []), message];
    const direct: Array<{ asset: (typeof message.images)[number]; optional: boolean }> = [];
    const seenUrls = new Set<string>();
    const seenPaths = new Set<string>();

    for (const part of parts) {
      for (const asset of part.images) {
        if (seenUrls.has(asset.data)) continue;
        seenUrls.add(asset.data);
        if (asset.path) seenPaths.add(asset.path.replace(/\\/g, "/").toLowerCase());
        direct.push({ asset, optional: false });
      }
    }

    if (transport) {
      const texts = parts.map((part) => part.text).filter(Boolean);
      const toolArgs = parts.flatMap((part) => part.tools.map((t) => t.args));
      const toolOutputs = parts.flatMap((part) =>
        part.tools.map((t) => t.output ?? "").filter(Boolean),
      );
      const auto = extractLocalImageAssets(
        { texts, toolArgs, toolOutputs },
        {
          cwd: activeSession?.cwd ?? null,
          rawFileUrl: (cwd, rel) => transport.rawFileUrl(cwd, rel),
          rawUploadUrl: (sid, id) => transport.rawUploadUrl(sid, id),
          existingPaths: seenPaths,
          existingUrls: seenUrls,
        },
      );
      for (const asset of auto) {
        direct.push({ asset, optional: true });
      }
    }

    return direct;
  }, [steps, message, activeSession?.cwd, transport]);

  const galleryAllAssets = useMemo(() => galleryAssets.map((item) => item.asset), [galleryAssets]);
  const galleryCountAttr = galleryAssets.length <= 1 ? "1" : galleryAssets.length === 2 ? "2" : "many";

  const handleFork = useCallback(() => {
    if (!message.entryId) return;
    void forkSessionAt(message.entryId);
  }, [forkSessionAt, message.entryId]);

  const working = message.phase === "tools";
  const tokens = (steps ?? []).reduce((sum, m) => sum + (m.usageTokens ?? 0), message.usageTokens ?? 0);
  const tokenLabel = formatTokens(tokens || null);
  const durLabel = formatDurationSec(message.durationMs);
  const cost = (steps ?? []).reduce((sum, m) => sum + (m.costUsd ?? 0), message.costUsd ?? 0);
  const costLabel = cost > 0 ? `$${cost.toFixed(2)}` : null;
  const showFooter =
    !message.isStreaming &&
    (message.text.length > 0 || !message.tools.length || message.failed || message.phase === "aborted") &&
    (Boolean(message.model) || Boolean(tokenLabel) || Boolean(durLabel) || Boolean(message.entryId));

  return (
    <article data-message-id={message.entryId ?? message.id} className="msg-row is-assistant">
      <div className="assistant-col">
        <ProcessPanel
          preamble={false}
          steps={steps}
          turn={turn}
          sessionId={sessionId}
          message={message}
          onOpenDiff={onOpenDiff}
        />

        {!working && (
          <MarkdownRenderer
            paceOnMount={isLiveReveal(message.id)}
            text={message.text}
            codeBlocks={message.codeBlocks}
            isStreaming={message.isStreaming && message.phase === "answering"}
          />
        )}

        {galleryAssets.length > 0 && (
          <div className="agent-img-grid" data-count={galleryCountAttr}>
            {galleryAssets.map(({ asset, optional }, index) => (
              <AgentImageCard
                key={asset.id}
                asset={asset}
                allAssets={galleryAllAssets}
                index={index}
                optional={optional}
              />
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
  steps,
  turn,
  onOpenDiff,
}: MessageBubbleProps) {
  if (message.role === "compact" || message.role === "branchSummary") {
    return <TimelineMarker message={message} />;
  }
  if (message.role === "user") {
    return <UserBubble message={message} />;
  }
  return (
    <AssistantBubble
      steps={steps}
      turn={turn}
      sessionId={sessionId}
      message={message}
      onOpenDiff={onOpenDiff}
    />
  );
});
