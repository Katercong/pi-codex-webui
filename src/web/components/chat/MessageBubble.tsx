"use client";

import { memo, useRef, useCallback, useMemo, useState, type ReactNode } from "react";

import type {
  AssistantMessage,
  ChatMessage,
  GeneratedImageAsset,
  ImageAttachment,
  OrchestratorRuntimeState,
  RetryNotice,
  TaskPlanSnapshot,
  UserMessage,
} from "@shared/index";

import { stepsEqual } from "../../state/messageReconcile";
import { type RunStage, useChatActions, type LightboxImage } from "../../state/AppProvider";
import { detectLeadingSlashCommand } from "../composer/slashToken";
import { parseUploadedFilesFromMessage } from "../composer/uploadedFiles";
import { getFileBadge } from "../composer/uploadedFiles";
import { ActionMenu } from "../ui/ActionMenu";
import { copyText } from "./MarkdownRenderer";
import { IconCopy, IconFork, IconRotateCcw } from "../ui/Icons";
import { useVerifiedAutoAssets } from "./useVerifiedAssets";
import { AgentImageCard } from "./AgentImageCard";
import { extractLocalImageAssets, imageSources, withImagePreviewWidth } from "./imagePaths";
import { isReadToolName } from "./stageModel";
import { MarkdownRenderer } from "./MarkdownRenderer";
import { ProcessPanel } from "./ProcessPanel";
import { SwarmCard } from "./SwarmCard";
import { swarmMountEqual, type RowSwarmMount } from "./swarmModel";
import { TaskPlanCard } from "./TaskPlanCard";
import { plansEqual } from "./taskPlan";
import { TimelineMarker } from "./TimelineMarker";

export interface MessageBubbleProps {
  sessionId: string | null;
  message: ChatMessage;
  steps?: AssistantMessage[];
  processOpen?: boolean;
  processUserToggled?: boolean;
  failedPrompt?: UserMessage | null;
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
  isLiveTurn?: boolean;
  turn?: number;
  plans?: TaskPlanSnapshot[];
  swarm?: RowSwarmMount;
  onOpenDiff?: (path: string) => void;
}

const MAX_INLINE_GALLERY_VISIBLE = 6;

function ImageGalleryGrid({
  items,
  allAssets,
}: {
  items: Array<{ asset: GeneratedImageAsset; optional: boolean }>;
  allAssets: GeneratedImageAsset[];
}) {
  const [expanded, setExpanded] = useState(false);
  if (items.length === 0) return null;
  const shouldFold = items.length > MAX_INLINE_GALLERY_VISIBLE;
  const visible = shouldFold && !expanded ? items.slice(0, MAX_INLINE_GALLERY_VISIBLE) : items;
  const countAttr = visible.length <= 1 ? "1" : visible.length === 2 ? "2" : "many";
  const indexMap = new Map<string, number>();
  allAssets.forEach((a, i) => indexMap.set(a.id, i));

  return (
    <div className="agent-img-section">
      <div className="agent-img-grid" data-count={countAttr}>
        {visible.map(({ asset, optional }, idx) => (
          <AgentImageCard
            key={asset.id}
            asset={asset}
            allAssets={allAssets}
            index={indexMap.get(asset.id) ?? idx}
            optional={optional}
          />
        ))}
      </div>
      {shouldFold && (
        <button
          type="button"
          className="text-btn bordered agent-img-fold-btn tnum"
          aria-expanded={expanded}
          onClick={() => setExpanded((prev) => !prev)}
        >
          {expanded ? "收起多余图片" : `展开全部 ${items.length} 张图片`}
        </button>
      )}
    </div>
  );
}

function MessageActions({
  message,
  onFork,
  onRewind,
  retry,
}: {
  message: UserMessage | AssistantMessage;
  onFork: () => void;
  onRewind?: () => void;
  retry?: () => void;
}) {
  const { pushToast, isBusy } = useChatActions();
  const busy = isBusy;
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
      {onRewind && message.role === "user" && (
        <button onClick={onRewind}>
          <IconRotateCcw />
          回滚到此处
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
    isBusy,
    setDrawerTab,
    setDrawerOpen,
    selectFile,
    selectUploadFile,
    openSessionLightbox,
    forkSessionAt,
    openRewindModal,
    transport,
  } = useChatActions();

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
            ...imageSources(transport.rawUploadUrl(matchedOriginal.sessionId, matchedOriginal.uploadId)),
            title: matchedOriginal.name,
            path: matchedOriginal.path,
          };
        }
        return {
          ...imageSources(toImageSrc(img)),
          title: `附件图片 ${idx + 1}`,
          path: null,
        };
      }),
    [message.images, uploadedImages, transport],
  );

  const renderedText = useMemo<ReactNode[]>(() => {
    const nodes: ReactNode[] = [];
    const leading = detectLeadingSlashCommand(bodyText);
    const content = leading ? leading.rest : bodyText;
    if (leading) {
      if (leading.prefix) nodes.push(leading.prefix);
      nodes.push(
        <span key="slash-cmd" className="slash-cmd-chip mono">
          {leading.command}
        </span>,
      );
    }

    let lastIndex = 0;
    MENTION_RE.lastIndex = 0;

    let match: RegExpExecArray | null;
    let keyIdx = 0;
    while ((match = MENTION_RE.exec(content)) !== null) {
      if (match.index > lastIndex) {
        nodes.push(content.slice(lastIndex, match.index));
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

    if (lastIndex < content.length) {
      nodes.push(content.slice(lastIndex));
    }
    return nodes;
  }, [bodyText, handleOpenMention]);

  const handleFork = useCallback(() => {
    if (!message.entryId) return;
    void forkSessionAt(message.entryId);
  }, [forkSessionAt, message.entryId]);

  const handleRewind = useCallback(() => {
    if (!message.entryId) return;
    openRewindModal(message.entryId);
  }, [openRewindModal, message.entryId]);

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
                  onClick={() =>
                    openSessionLightbox(lightboxItems[idx]?.src ?? toImageSrc(img), lightboxItems, idx)
                  }
                >
                  <img src={withImagePreviewWidth(toImageSrc(img), 480)} decoding="async" alt={`用户附件 ${idx + 1}`} loading="lazy" />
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
              disabled={isBusy}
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

        <MessageActions message={message} onFork={handleFork} onRewind={handleRewind} />
      </div>
    </article>
  );
});

/* -------------------------------------------------------------------------- */
/* Agent 消息列                                                                */
/* -------------------------------------------------------------------------- */

function bubbleEqual(a: MessageBubbleProps, b: MessageBubbleProps) {
  return (
    stepsEqual(a.steps, b.steps) &&
    plansEqual(a.plans, b.plans) &&
    swarmMountEqual(a.swarm, b.swarm) &&
    a.message === b.message &&
    a.turn === b.turn &&
    a.sessionId === b.sessionId &&
    a.onOpenDiff === b.onOpenDiff &&
    a.processOpen === b.processOpen &&
    a.processUserToggled === b.processUserToggled &&
    a.failedPrompt === b.failedPrompt &&
    a.runStage === b.runStage &&
    a.runStartedAt === b.runStartedAt &&
    a.stageStartedAt === b.stageStartedAt &&
    a.retryState === b.retryState &&
    a.preparingToolName === b.preparingToolName &&
    a.preparingToolTarget === b.preparingToolTarget &&
    a.preparingToolBytes === b.preparingToolBytes &&
    a.thinkingChars === b.thinkingChars &&
    a.turnCount === b.turnCount &&
    a.activePhysicalModel === b.activePhysicalModel &&
    a.orchestratorState === b.orchestratorState &&
    a.promoteTimerRole === b.promoteTimerRole &&
    a.isLiveTurn === b.isLiveTurn
  );
}
const AssistantBubble = memo(function AssistantBubble({
  sessionId,
  message,
  steps: incoming,
  turn,
  onOpenDiff,
  processOpen,
  processUserToggled,
  failedPrompt,
  runStage,
  runStartedAt,
  stageStartedAt,
  retryState,
  preparingToolName,
  preparingToolTarget,
  preparingToolBytes,
  thinkingChars,
  turnCount,
  activePhysicalModel,
  orchestratorState,
  promoteTimerRole,
  isLiveTurn,
  plans,
  swarm,
}: MessageBubbleProps & { message: AssistantMessage }) {
  const { activeCwd, transport, markImageFailed, forkSessionAt, isLiveReveal, sendPrompt, isBusy } = useChatActions();
  const stepsRef = useRef(incoming);
  if (!stepsEqual(stepsRef.current, incoming)) stepsRef.current = incoming;
  const steps = stepsRef.current;

  const directAll = useMemo(
    () => [...(steps ?? []).flatMap((p) => p.images), ...message.images],
    [steps, message.images],
  );
  const options = useMemo(
    () =>
      transport
        ? {
            cwd: activeCwd,
            rawFileUrl: (cwd: string, rel: string) => transport.rawFileUrl(cwd, rel),
            rawUploadUrl: (sid: string, id: string) => transport.rawUploadUrl(sid, id),
          }
        : null,
    [activeCwd, transport],
  );

  // Extract tool-referenced image paths for stage thumbnails & non-read output fallbacks
  const { allToolPathAssets, nonReadToolPathAssets } = useMemo(() => {
    if (!options) return { allToolPathAssets: [] as GeneratedImageAsset[], nonReadToolPathAssets: [] as GeneratedImageAsset[] };
    const tools = [...(steps ?? []).flatMap((p) => p.tools), ...message.tools].filter(
      (t) => t.status !== "running",
    );
    const nonReadTools = tools.filter((t) => !isReadToolName(t.toolName));
    return {
      allToolPathAssets: extractLocalImageAssets(
        { texts: [], toolArgs: tools.map((t) => t.args), toolOutputs: tools.map((t) => t.output ?? "") },
        options,
      ),
      nonReadToolPathAssets: extractLocalImageAssets(
        {
          texts: [],
          toolArgs: nonReadTools.map((t) => t.args),
          toolOutputs: nonReadTools.map((t) => t.output ?? ""),
        },
        options,
      ),
    };
  }, [options, steps, message.tools]);

  const settledText = message.isStreaming ? "" : message.text;
  const textCandidates = useMemo(
    () => (options && !message.isStreaming ? extractLocalImageAssets({ texts: [settledText] }, options) : []),
    [options, settledText, message.isStreaming],
  );

  const verifiedStageAssets = useVerifiedAutoAssets(activeCwd, allToolPathAssets, transport, markImageFailed);
  const verifiedTextAssets = useVerifiedAutoAssets(activeCwd, textCandidates, transport, markImageFailed);
  const verifiedNonReadToolAssets = useVerifiedAutoAssets(
    activeCwd,
    nonReadToolPathAssets,
    transport,
    markImageFailed,
  );

  const directOptionalMap = useMemo(() => {
    const map = new Map<string, boolean>();
    for (const img of directAll) map.set(img.data, false);
    return map;
  }, [directAll]);

  // Decide conclusion images strictly AFTER streaming settles
  const { inlineConclusionAssets, trailingConclusionItems, allConclusionAssets } = useMemo(() => {
    if (message.isStreaming) {
      return {
        inlineConclusionAssets: [] as GeneratedImageAsset[],
        trailingConclusionItems: [] as Array<{ asset: GeneratedImageAsset; optional: boolean }>,
        allConclusionAssets: [] as GeneratedImageAsset[],
      };
    }

    const dedupe = (items: Array<{ asset: GeneratedImageAsset; optional: boolean }>) => {
      const seenUrls = new Set<string>();
      const seenPaths = new Set<string>();
      const out: Array<{ asset: GeneratedImageAsset; optional: boolean }> = [];
      for (const item of items) {
        const path = item.asset.path?.replace(/\\/g, "/").toLowerCase();
        if (seenUrls.has(item.asset.data) || (path && seenPaths.has(path))) continue;
        seenUrls.add(item.asset.data);
        if (path) seenPaths.add(path);
        out.push(item);
      }
      return out;
    };

    // Priority 1: images explicitly mentioned in final text (strict text appearance order)
    if (verifiedTextAssets.length > 0) {
      // If a direct asset matches the same path/url, prefer the direct asset so it doesn't show optional probe
      const directByPath = new Map<string, GeneratedImageAsset>();
      const directByUrl = new Map<string, GeneratedImageAsset>();
      for (const d of directAll) {
        directByUrl.set(d.data, d);
        if (d.path) directByPath.set(d.path.replace(/\\/g, "/").toLowerCase(), d);
      }
      const ordered = dedupe(
        verifiedTextAssets.map((v) => {
          const pKey = v.path?.replace(/\\/g, "/").toLowerCase();
          const matched = directByUrl.get(v.data) ?? (pKey ? directByPath.get(pKey) : undefined);
          return matched ? { asset: matched, optional: false } : { asset: v, optional: true };
        }),
      );
      const assetsOnly = ordered.map((item) => item.asset);
      return {
        inlineConclusionAssets: assetsOnly,
        trailingConclusionItems: [] as Array<{ asset: GeneratedImageAsset; optional: boolean }>,
        allConclusionAssets: assetsOnly,
      };
    }

    // Priority 2: non-read generated direct images + verified non-read tool output paths
    const nonReadDirect = directAll.filter((img) => !isReadToolName(img.sourceToolName));
    const generatedFallback = dedupe([
      ...nonReadDirect.map((asset) => ({ asset, optional: false })),
      ...verifiedNonReadToolAssets.map((asset) => ({ asset, optional: true })),
    ]);
    if (generatedFallback.length > 0) {
      return {
        inlineConclusionAssets: [] as GeneratedImageAsset[],
        trailingConclusionItems: generatedFallback,
        allConclusionAssets: generatedFallback.map((item) => item.asset),
      };
    }

    // Priority 3: tool-only turn with no conclusion text (keep direct images visible)
    if (!message.text.trim() && directAll.length > 0) {
      const toolOnlyItems = dedupe(directAll.map((asset) => ({ asset, optional: false })));
      return {
        inlineConclusionAssets: [] as GeneratedImageAsset[],
        trailingConclusionItems: toolOnlyItems,
        allConclusionAssets: toolOnlyItems.map((item) => item.asset),
      };
    }

    // Otherwise: final text exists without image references and only read-tool old images were viewed.
    // Those stay cleanly in the collapsed ProcessPanel stage and Lightbox filmstrip.
    return {
      inlineConclusionAssets: [] as GeneratedImageAsset[],
      trailingConclusionItems: [] as Array<{ asset: GeneratedImageAsset; optional: boolean }>,
      allConclusionAssets: [] as GeneratedImageAsset[],
    };
  }, [message.isStreaming, message.text, directAll, verifiedTextAssets, verifiedNonReadToolAssets]);

  const renderInlineGallery = useCallback(
    (items: GeneratedImageAsset[], fullAssets: GeneratedImageAsset[], galleryKey: string) => (
      <ImageGalleryGrid
        key={galleryKey}
        items={items.map((asset) => ({
          asset,
          optional: directOptionalMap.has(asset.data) ? false : true,
        }))}
        allAssets={fullAssets}
      />
    ),
    [directOptionalMap],
  );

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
          isOpen={processOpen}
          userToggled={processUserToggled}
          runStage={runStage}
          runStartedAt={runStartedAt}
          stageStartedAt={stageStartedAt}
          retryState={retryState}
          preparingToolName={preparingToolName}
          preparingToolTarget={preparingToolTarget}
          preparingToolBytes={preparingToolBytes}
          thinkingChars={thinkingChars}
          turnCount={turnCount}
          activePhysicalModel={activePhysicalModel}
          orchestratorState={orchestratorState}
          promoteTimerRole={promoteTimerRole}
          verifiedStageAssets={verifiedStageAssets}
          preamble={false}
          steps={steps}
          turn={turn}
          sessionId={sessionId}
          message={message}
          onOpenDiff={onOpenDiff}
        />

        {plans && plans.length > 0 && (
          <div className="plan-card-list">
            {plans.map((plan) => (
              <TaskPlanCard key={plan.planId} plan={plan} isStreaming={message.isStreaming} />
            ))}
          </div>
        )}

        {swarm && (
          <SwarmCard
            sessionId={sessionId}
            snapshot={swarm.snapshot}
            defaultOpen={swarm.defaultOpen}
            isLiveTurn={isLiveTurn}
          />
        )}

        {!working && (
          <MarkdownRenderer
            paceOnMount={isLiveReveal(message.id)}
            text={message.text}
            codeBlocks={message.codeBlocks}
            isStreaming={message.isStreaming && message.phase === "answering"}
            liveIndicator={message.isStreaming && message.phase === "answering" && message.text.trim().length > 0}
            inlineImages={inlineConclusionAssets.length > 0 ? inlineConclusionAssets : undefined}
            allGalleryAssets={allConclusionAssets.length > 0 ? allConclusionAssets : undefined}
            renderGallery={inlineConclusionAssets.length > 0 ? renderInlineGallery : undefined}
          />
        )}

        {trailingConclusionItems.length > 0 && (
          <ImageGalleryGrid items={trailingConclusionItems} allAssets={allConclusionAssets} />
        )}

        {failedPrompt?.role === "user" && (
          <button
            className="text-btn bordered"
            disabled={isBusy}
            onClick={() => void sendPrompt(failedPrompt.text, failedPrompt.images, "retry")}
          >
            重新发送
          </button>
        )}
        {showFooter && (
          <div className="assistant-foot">
            <div className="assistant-meta tnum">
              {message.orchestratorRole && (
                <span className={`orch-role-badge is-${message.orchestratorRole}`}>
                  {message.orchestratorRole === "planner" ? "主模" : "底模"}
                </span>
              )}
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
}, bubbleEqual);

/* -------------------------------------------------------------------------- */
/* 消息分发                                                                    */
/* -------------------------------------------------------------------------- */

export const MessageBubble = memo(function MessageBubble({
  sessionId,
  message,
  steps,
  processOpen,
  processUserToggled,
  failedPrompt,
  runStage,
  runStartedAt,
  stageStartedAt,
  retryState,
  preparingToolName,
  preparingToolTarget,
  preparingToolBytes,
  thinkingChars,
  turnCount,
  activePhysicalModel,
  orchestratorState,
  promoteTimerRole,
  isLiveTurn,
  turn,
  plans,
  swarm,
  onOpenDiff,
}: MessageBubbleProps) {
  if (message.role === "compact" || message.role === "branchSummary") {
    return (
      <>
        <TimelineMarker message={message} />
        {((plans && plans.length > 0) || swarm) && (
          <div className="msg-row is-assistant">
            <div className="assistant-col">
              {plans && plans.length > 0 && (
                <div className="plan-card-list">
                  {plans.map((plan) => (
                    <TaskPlanCard key={plan.planId} plan={plan} />
                  ))}
                </div>
              )}
              {swarm && (
                <SwarmCard
                  sessionId={sessionId}
                  snapshot={swarm.snapshot}
                  defaultOpen={swarm.defaultOpen}
                  isLiveTurn={isLiveTurn}
                />
              )}
            </div>
          </div>
        )}
      </>
    );
  }
  if (message.role === "user") {
    return <UserBubble message={message} />;
  }
  return (
    <AssistantBubble
      processOpen={processOpen}
      processUserToggled={processUserToggled}
      failedPrompt={failedPrompt}
      runStage={runStage}
      runStartedAt={runStartedAt}
      stageStartedAt={stageStartedAt}
      retryState={retryState}
      preparingToolName={preparingToolName}
      preparingToolTarget={preparingToolTarget}
      preparingToolBytes={preparingToolBytes}
      thinkingChars={thinkingChars}
      turnCount={turnCount}
      activePhysicalModel={activePhysicalModel}
      orchestratorState={orchestratorState}
      promoteTimerRole={promoteTimerRole}
      isLiveTurn={isLiveTurn}
      steps={steps}
      turn={turn}
      plans={plans}
      swarm={swarm}
      sessionId={sessionId}
      message={message}
      onOpenDiff={onOpenDiff}
    />
  );
}, bubbleEqual);
