"use client";

import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
} from "react";

import {
  ORCHESTRATOR_MODEL_ID,
  type ImageAttachment,
  type MaskedProviderConfig,
  type ProviderModelConfig,
  type SlashCommandItem,
  type ThinkingLevel,
  type WorkspaceFileHint,
} from "@shared/index";

import { useApp, type PendingAttachment } from "../../state/AppProvider";
import "../../styles/composer.css";
import { IconChevronDown, IconPlus, IconSend, IconStop } from "../ui/Icons";
import { ProgressRing } from "../ui/ProgressRing";
import { AttachmentStrip } from "./AttachmentStrip";
import { CompactPopover } from "./CompactPopover";
import { MentionPopover } from "./MentionPopover";
import { ModelThinkingPopover } from "./ModelThinkingPopover";
import { getPermissionOption, PermissionPopover } from "./PermissionPopover";
import { PlusMenu } from "./PlusMenu";
import { QueueStrip } from "./QueueStrip";
import { BUILTIN_SLASH_COMMANDS, SlashCommandPopover } from "./SlashCommandPopover";
import {
  applyAtomicTokenDelete,
  extractKnownLeadingToken,
  insertSlashToken,
  reconcileSlashTokens,
  type SlashTokenRange,
} from "./slashToken";
import { formatUploadedFilesPrefix } from "./uploadedFiles";
import { compressImageForModel } from "./imageCompress";

export interface ComposerProps {
  onOpenModelManager: () => void;
  aboveWidgets?: string[][];
  belowWidgets?: string[][];
  statusItems?: Record<string, string>;
}

const MAX_UPLOAD_FILE_BYTES = 50 * 1024 * 1024;
const MAX_ATTACHMENTS = 10;
const MULTIMODAL_IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "image/bmp",
]);
const THINKING_LABEL: Record<ThinkingLevel, string> = {
  off: "关闭",
  low: "轻度",
  medium: "均衡",
  high: "深度",
};

let attachmentSeq = 0;

function normalizeThinkingLevel(value: string | null): ThinkingLevel {
  if (value === "off" || value === "low" || value === "medium" || value === "high") {
    return value;
  }
  return "medium";
}

function findModelDisplay(
  providers: MaskedProviderConfig[],
  modelId: string | null,
): ProviderModelConfig | null {
  for (const provider of providers) {
    const found = provider.models.find((item) => item.id === modelId);
    if (found) return found;
  }
  return providers[0]?.models[0] ?? null;
}

function formatTokenCount(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1)}K`;
  return String(tokens);
}

interface TriggerMatch {
  kind: "mention" | "slash";
  query: string;
  start: number;
  end: number;
}

function detectTrigger(text: string, caret: number): TriggerMatch | null {
  const before = text.slice(0, caret);
  const mentionMatch = /(?:^|\s)@([^\s@]*)$/.exec(before);
  if (mentionMatch) {
    const token = `@${mentionMatch[1]}`;
    return {
      kind: "mention",
      query: mentionMatch[1],
      start: caret - token.length,
      end: caret,
    };
  }
  const slashMatch = /(?:^|\s)\/([^\s/]*)$/.exec(before);
  if (slashMatch) {
    const token = `/${slashMatch[1]}`;
    return {
      kind: "slash",
      query: slashMatch[1],
      start: caret - token.length,
      end: caret,
    };
  }
  return null;
}

export function Composer({ onOpenModelManager, aboveWidgets, belowWidgets, statusItems }: ComposerProps) {
  const {
    activeSession,
    streamingStatus,
    runStage,
    composerText,
    setComposerText,
    composerAttachments,
    addAttachment,
    updateAttachment,
    removeAttachment,
    transport,
    queue,
    sendPrompt,
    stopGeneration,
    clearQueue,
    compactContext,
    openRewindModal,
    sessionContextUsage,
    compactionConfig,
    updateCompactionConfig,
    handoffConfig,
    updateHandoffConfig,
    permissionMode,
    updatePermissionMode,
    providers,
    activeModelId,
    selectedModelId,
    activeThinkingLevel,
    orchestratorConfig,
    orchestratorState,
    activePhysicalModel,
    updateOrchestratorConfig,
    selectOrchestrator,
    setModel,
    setThinkingLevel,
    messages,
    pushToast,
  } = useApp();

  const rootRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const backdropRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const removedUploadIdsRef = useRef<Set<string>>(new Set());
  const prevTextRef = useRef(composerText);
  const knownSlashNamesRef = useRef<Set<string>>(
    new Set(BUILTIN_SLASH_COMMANDS.map((item) => item.name)),
  );

  const mobileQuery = "(max-width:560px), (pointer:coarse) and (max-width:960px)";
  const [mobile, setMobile] = useState(() => matchMedia(mobileQuery).matches);
  const [enterSends, setEnterSends] = useState(() => {
    try {
      return localStorage.getItem("pi.enterSends") === "true";
    } catch {
      return false;
    }
  });
  const [expanded, setExpanded] = useState(false);
  const [long, setLong] = useState(false);
  const [mode, setMode] = useState<"steer" | "followUp">("steer");
  useEffect(() => {
    const m = matchMedia(mobileQuery);
    const change = () => setMobile(m.matches);
    m.addEventListener("change", change);
    return () => m.removeEventListener("change", change);
  }, []);
  const [plusOpen, setPlusOpen] = useState(false);
  const [mtOpen, setMtOpen] = useState(false);
  const [compactOpen, setCompactOpen] = useState(false);
  const [permOpen, setPermOpen] = useState(false);
  const [isComposing, setIsComposing] = useState(false);
  const [isDragging, setIsDragging] = useState(false);
  const [caretPos, setCaretPos] = useState(0);
  const [popoverIndex, setPopoverIndex] = useState(0);
  const [mentionHits, setMentionHits] = useState<WorkspaceFileHint[]>([]);
  const [slashItems, setSlashItems] = useState<SlashCommandItem[]>([]);
  const [protectedTokens, setProtectedTokens] = useState<SlashTokenRange[]>([]);

  const isStreaming = streamingStatus === "running" || streamingStatus === "compacting";
  const isStopping = runStage === "stopping";
  const effectiveModelId = activeModelId ?? selectedModelId;
  const isOrchestratorActive = effectiveModelId === ORCHESTRATOR_MODEL_ID;
  const orchPlannerModel = useMemo(
    () =>
      orchestratorConfig.planner
        ? (providers
            .find((p) => p.id === orchestratorConfig.planner?.provider)
            ?.models.find((m) => m.id === orchestratorConfig.planner?.modelId) ?? null)
        : null,
    [providers, orchestratorConfig.planner],
  );
  const orchExecutorModel = useMemo(
    () =>
      orchestratorConfig.executor
        ? (providers
            .find((p) => p.id === orchestratorConfig.executor?.provider)
            ?.models.find((m) => m.id === orchestratorConfig.executor?.modelId) ?? null)
        : null,
    [providers, orchestratorConfig.executor],
  );
  const activeModel = useMemo(() => {
    if (isOrchestratorActive) {
      const physicalId = activePhysicalModel ?? orchestratorState?.activeModelId ?? null;
      if (physicalId) {
        const hit = findModelDisplay(providers, physicalId);
        if (hit && hit.id === physicalId) return hit;
      }
      return orchExecutorModel ?? orchPlannerModel ?? findModelDisplay(providers, effectiveModelId);
    }
    return findModelDisplay(providers, effectiveModelId);
  }, [
    isOrchestratorActive,
    activePhysicalModel,
    orchestratorState?.activeModelId,
    orchExecutorModel,
    orchPlannerModel,
    providers,
    effectiveModelId,
  ]);
  const pillLabel = useMemo(() => {
    if (!isOrchestratorActive) return activeModel?.name ?? effectiveModelId ?? "Model";
    const pName = orchPlannerModel?.name ?? orchestratorConfig.planner?.modelId;
    const eName = orchExecutorModel?.name ?? orchestratorConfig.executor?.modelId;
    if (pName && eName) return `编排 · ${pName} → ${eName}`;
    return "编排 · 待配置";
  }, [
    isOrchestratorActive,
    activeModel?.name,
    effectiveModelId,
    orchPlannerModel?.name,
    orchExecutorModel?.name,
    orchestratorConfig.planner?.modelId,
    orchestratorConfig.executor?.modelId,
  ]);
  const modelSupportsImage = useMemo(() => {
    if (isOrchestratorActive) {
      return Boolean(orchPlannerModel?.input.includes("image") || orchExecutorModel?.input.includes("image"));
    }
    return Boolean(activeModel?.input.includes("image"));
  }, [isOrchestratorActive, orchPlannerModel, orchExecutorModel, activeModel]);
  const thinkingLevel = normalizeThinkingLevel(activeThinkingLevel);
  const hasUploadingAttachment = composerAttachments.some(
    (item) =>
      (item.kind === "file" && item.status === "uploading") ||
      (item.kind === "image" && item.uploadStatus === "uploading"),
  );
  const hasFailedAttachment = composerAttachments.some(
    (item) =>
      (item.kind === "file" && item.status === "error") ||
      (item.kind === "image" && item.uploadStatus === "error"),
  );
  const hasPayload = composerText.trim().length > 0 || composerAttachments.length > 0;

  const trigger = useMemo(() => detectTrigger(composerText, caretPos), [composerText, caretPos]);

  useEffect(() => {
    setPopoverIndex(0);
  }, [trigger?.kind, trigger?.query]);

  useEffect(() => {
    setExpanded(false);
    setMode("steer");
    setPlusOpen(false);
    setMtOpen(false);
    setCompactOpen(false);
    setPermOpen(false);
    setCaretPos(-1);
    setProtectedTokens([]);
    prevTextRef.current = composerText;
  }, [activeSession?.id]);
  useEffect(() => {
    for (const item of slashItems) {
      knownSlashNamesRef.current.add(item.name);
    }
  }, [slashItems]);
  useEffect(() => {
    const prev = prevTextRef.current;
    if (composerText === prev) return;
    prevTextRef.current = composerText;
    if (!composerText) {
      setProtectedTokens([]);
    } else if (!prev) {
      setProtectedTokens(extractKnownLeadingToken(composerText, knownSlashNamesRef.current));
    } else {
      setProtectedTokens((tokens) => reconcileSlashTokens(prev, composerText, tokens));
    }
  }, [composerText]);
  useEffect(() => {
    if (!isStreaming) setMode("steer");
  }, [isStreaming]);
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    const measure = () => {
      const h = window.visualViewport?.height ?? innerHeight;
      const max = mobile ? Math.min(180, Math.max(72, h - 360)) : 180;
      const previous = el.scrollTop;
      el.style.height = "auto";
      setLong(el.scrollHeight > max);
      el.style.height =
        Math.min(
          expanded && mobile ? Math.min(h - 140, Math.max(max + 64, h - 200)) : max,
          Math.max(46, el.scrollHeight),
        ) + "px";
      el.scrollTop = previous;
      if (backdropRef.current) {
        backdropRef.current.scrollTop = el.scrollTop;
        backdropRef.current.scrollLeft = el.scrollLeft;
        backdropRef.current.style.width = `${el.clientWidth}px`;
      }
      if (!composerText) setExpanded(false);
    };
    measure();
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(measure) : null;
    ro?.observe(el);
    window.visualViewport?.addEventListener("resize", measure);
    window.addEventListener("resize", measure);
    return () => {
      ro?.disconnect();
      window.visualViewport?.removeEventListener("resize", measure);
      window.removeEventListener("resize", measure);
    };
  }, [composerText, mobile, expanded]);
  useEffect(() => {
    if (!plusOpen && !mtOpen && !compactOpen && !permOpen) return;
    function escape(e: globalThis.KeyboardEvent) {
      if (e.key !== "Escape" || e.isComposing || document.querySelector(".modal-backdrop.open")) return;
      e.stopPropagation();
      e.preventDefault();
      const el = rootRef.current;
      if (mtOpen && el?.querySelector(".mt-back-btn")) {
        el.querySelector<HTMLButtonElement>(".mt-back-btn")?.click();
        requestAnimationFrame(() => el.querySelector<HTMLButtonElement>(".mt-model-switch")?.focus());
        return;
      }
      setPlusOpen(false);
      setMtOpen(false);
      setCompactOpen(false);
      setPermOpen(false);
      const focusTarget = mtOpen
        ? ".mt-pill"
        : compactOpen
          ? ".composer-ctx-trigger"
          : permOpen
            ? ".composer-perm-trigger"
            : ".plus-btn";
      el?.querySelector<HTMLButtonElement>(focusTarget)?.focus({ preventScroll: true });
    }
    window.addEventListener("keydown", escape, true);
    return () => window.removeEventListener("keydown", escape, true);
  }, [plusOpen, mtOpen, compactOpen, permOpen]);

  /* 点击外部关闭 PlusMenu、CompactPopover、PermissionPopover 与 ModelThinkingPopover */
  useEffect(() => {
    if (!plusOpen && !mtOpen && !compactOpen && !permOpen) return;
    const handlePointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (
        rootRef.current &&
        target &&
        (!(target instanceof Element) || !target.closest(".composer-anchor"))
      ) {
        setPlusOpen(false);
        setMtOpen(false);
        setCompactOpen(false);
        setPermOpen(false);
      }
    };
    window.addEventListener("pointerdown", handlePointerDown);
    return () => window.removeEventListener("pointerdown", handlePointerDown);
  }, [plusOpen, mtOpen, compactOpen, permOpen]);

  /* 计算当前会话上下文 Token 与费用（忽略 error/aborted/0-token 覆写，切模型按新窗口重算百分比） */
  const { usedTokens, contextWindow, percent, totalCostUsd, isEstimated, lastCompact } = useMemo(() => {
    let lastCompactIndex = -1;
    let tokensAfterCompact = 0;
    let compactInfo: { tokensBefore: number | null; tokensAfter: number | null; auto: boolean } | null = null;
    let cost = 0;
    for (let i = 0; i < messages.length; i += 1) {
      const msg = messages[i];
      if (msg.role === "compact") {
        lastCompactIndex = i;
        compactInfo = {
          tokensBefore: msg.tokensBefore,
          tokensAfter: msg.tokensAfter,
          auto: msg.auto,
        };
        if (msg.tokensAfter !== null && Number.isFinite(msg.tokensAfter) && msg.tokensAfter > 0) {
          tokensAfterCompact = msg.tokensAfter;
        } else {
          tokensAfterCompact = 0;
        }
      } else if (msg.role === "assistant" && msg.costUsd != null && Number.isFinite(msg.costUsd)) {
        cost += msg.costUsd;
      }
    }
    let tokens = 0;
    let hasPostCompactUsage = false;
    for (let i = lastCompactIndex + 1; i < messages.length; i += 1) {
      const msg = messages[i];
      if (
        msg.role === "assistant" &&
        !msg.failed &&
        msg.phase !== "aborted" &&
        msg.usageTokens != null &&
        Number.isFinite(msg.usageTokens) &&
        msg.usageTokens > 0
      ) {
        tokens = msg.usageTokens;
        hasPostCompactUsage = true;
      }
    }
    let estimated = false;
    if (!hasPostCompactUsage) {
      if (tokensAfterCompact > 0) {
        tokens = tokensAfterCompact;
        estimated = true;
      } else if (
        sessionContextUsage?.tokens != null &&
        Number.isFinite(sessionContextUsage.tokens) &&
        sessionContextUsage.tokens > 0
      ) {
        tokens = sessionContextUsage.tokens;
        estimated = Boolean(sessionContextUsage.estimated);
      }
    } else if (
      sessionContextUsage?.tokens != null &&
      Number.isFinite(sessionContextUsage.tokens) &&
      sessionContextUsage.tokens > tokens
    ) {
      tokens = sessionContextUsage.tokens;
      estimated = Boolean(sessionContextUsage.estimated);
    }
    const win =
      activeModel?.contextWindow ??
      (sessionContextUsage?.contextWindow && sessionContextUsage.contextWindow > 0
        ? sessionContextUsage.contextWindow
        : 200_000);
    const pct = win > 0 ? Math.min(100, (tokens / win) * 100) : 0;
    return {
      usedTokens: tokens,
      contextWindow: win,
      percent: pct,
      totalCostUsd: cost,
      isEstimated: estimated,
      lastCompact: compactInfo,
    };
  }, [messages, activeModel, sessionContextUsage]);

  const contextTooltip = useMemo(() => {
    const estSuffix = isEstimated && usedTokens > 0 ? "（估算）" : "";
    const base = `上下文 ${formatTokenCount(usedTokens)} / ${formatTokenCount(contextWindow)} (${Math.round(percent)}%)${estSuffix}`;
    const costPart = totalCostUsd > 0 ? ` · 费用 $${totalCostUsd.toFixed(4)}` : "";
    return `${base}${costPart} · 点击查看或压缩上下文`;
  }, [usedTokens, contextWindow, percent, totalCostUsd, isEstimated]);
  const permOption = useMemo(() => getPermissionOption(permissionMode), [permissionMode]);

  const startFileUpload = useCallback(
    async (attId: string, sessionId: string, file: File, isImage = false) => {
      try {
        const uploaded = await transport.uploadFile(sessionId, file, (progress) => {
          if (isImage) updateAttachment(attId, { uploadProgress: progress });
          else updateAttachment(attId, { progress });
        });
        if (removedUploadIdsRef.current.has(attId)) {
          removedUploadIdsRef.current.delete(attId);
          void transport.deleteUpload(uploaded.sessionId, uploaded.id).catch(() => {});
          return;
        }
        if (isImage) {
          updateAttachment(attId, { uploadStatus: "ready", uploadProgress: 100, uploaded, uploadError: undefined });
        } else {
          updateAttachment(attId, { status: "ready", progress: 100, uploaded, error: undefined });
        }
      } catch (err) {
        if (removedUploadIdsRef.current.has(attId)) {
          removedUploadIdsRef.current.delete(attId);
          return;
        }
        const message = err instanceof Error ? err.message : "上传失败";
        if (isImage) {
          updateAttachment(attId, { uploadStatus: "error", uploadError: message });
        } else {
          updateAttachment(attId, { status: "error", error: message });
        }
        pushToast(`${file.name}：${message}`, "err");
      }
    },
    [transport, updateAttachment, pushToast],
  );

  const handleRemoveAttachment = useCallback(
    (id: string) => {
      const target = composerAttachments.find((item) => item.id === id);
      if (
        (target?.kind === "file" && target.status === "uploading") ||
        (target?.kind === "image" && target.uploadStatus === "uploading")
      ) {
        removedUploadIdsRef.current.add(id);
      }
      removeAttachment(id);
    },
    [composerAttachments, removeAttachment],
  );

  const handleRetryAttachment = useCallback(
    (item: PendingAttachment) => {
      if (!activeSession || !item.file) {
        pushToast("请先选择会话后重试", "warn");
        return;
      }
      if (item.kind === "image") {
        updateAttachment(item.id, { uploadStatus: "uploading", uploadProgress: 0, uploadError: undefined });
        void startFileUpload(item.id, activeSession.id, item.file, true);
        return;
      }
      updateAttachment(item.id, { status: "uploading", progress: 0, error: undefined });
      void startFileUpload(item.id, activeSession.id, item.file, false);
    },
    [activeSession, updateAttachment, startFileUpload, pushToast],
  );

  const processFiles = useCallback(
    async (files: FileList | File[]) => {
      const list = Array.from(files);
      if (list.length === 0) return;

      const remaining = MAX_ATTACHMENTS - composerAttachments.length;
      if (remaining <= 0) {
        pushToast("单次最多上传 10 个文件", "warn");
        return;
      }
      const batch = list.length > remaining ? list.slice(0, remaining) : list;
      if (list.length > remaining) {
        pushToast("单次最多上传 10 个文件，已自动截断", "warn");
      }

      const supportsImage = modelSupportsImage;
      for (const file of batch) {
        if (file.size > MAX_UPLOAD_FILE_BYTES) {
          pushToast(`单个文件不能超过 50 MB：${file.name}`, "warn");
          continue;
        }
        const canSendAsImage = supportsImage && MULTIMODAL_IMAGE_MIMES.has(file.type);
        if (canSendAsImage) {
          try {
            // 双通道：前端压缩轻量看图版给模型，同时无损原图落盘供 ComfyUI 读取与原图预览。
            const compressed = await compressImageForModel(file);
            attachmentSeq += 1;
            const attId = `att-${Date.now().toString(36)}-${attachmentSeq}`;
            const fileName = file.name || `image-${attachmentSeq}.png`;
            addAttachment({
              id: attId,
              kind: "image",
              name: fileName,
              sizeBytes: file.size,
              compressedSizeBytes: compressed.sizeBytes,
              file,
              attachment: {
                type: "image",
                data: compressed.data,
                mimeType: compressed.mimeType,
              },
              ...(activeSession ? { uploadStatus: "uploading" as const, uploadProgress: 0 } : {}),
            });
            if (activeSession) {
              void startFileUpload(attId, activeSession.id, file, true);
            }
          } catch {
            pushToast("图片读取失败", "err");
          }
          continue;
        }

        if (!activeSession) {
          pushToast("请先新建或选择会话", "warn");
          continue;
        }

        attachmentSeq += 1;
        const attId = `att-${Date.now().toString(36)}-${attachmentSeq}`;
        addAttachment({
          id: attId,
          kind: "file",
          name: file.name || `file-${attachmentSeq}`,
          sizeBytes: file.size,
          mimeType: file.type || "application/octet-stream",
          status: "uploading",
          progress: 0,
          file,
        });
        void startFileUpload(attId, activeSession.id, file, false);
      }
    },
    [
      composerAttachments.length,
      modelSupportsImage,
      activeSession,
      addAttachment,
      startFileUpload,
      pushToast,
    ],
  );

  const handleFileChange = (event: ChangeEvent<HTMLInputElement>) => {
    if (event.target.files && event.target.files.length > 0) {
      void processFiles(event.target.files);
    }
    event.target.value = "";
  };

  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    const files = event.clipboardData?.files;
    if (!files || files.length === 0) return;
    event.preventDefault();
    void processFiles(files);
  };

  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    if (event.dataTransfer?.types?.includes("Files")) {
      event.preventDefault();
      if (!isDragging) setIsDragging(true);
    }
  };

  const handleDragLeave = (event: DragEvent<HTMLDivElement>) => {
    const related = event.relatedTarget as Node | null;
    if (!related || !event.currentTarget.contains(related)) {
      setIsDragging(false);
    }
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setIsDragging(false);
    if (event.dataTransfer?.files && event.dataTransfer.files.length > 0) {
      void processFiles(event.dataTransfer.files);
    }
  };

  const replaceTriggerToken = useCallback(
    (replacement: string) => {
      if (!trigger) return;
      const before = composerText.slice(0, trigger.start);
      const after = composerText.slice(trigger.end);
      const nextText = `${before}${replacement}${after}`;
      const nextCaret = before.length + replacement.length;
      setComposerText(nextText);
      setCaretPos(nextCaret);
      requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (el) {
          el.focus();
          el.setSelectionRange(nextCaret, nextCaret);
        }
      });
    },
    [trigger, composerText, setComposerText],
  );

  const handleSelectMention = useCallback(
    (hit: WorkspaceFileHint) => {
      replaceTriggerToken(`@${hit.rel} `);
    },
    [replaceTriggerToken],
  );

  const handleSelectSlash = useCallback(
    (item: SlashCommandItem) => {
      if (!trigger) return;
      knownSlashNamesRef.current.add(item.name);
      const result = insertSlashToken(composerText, trigger.start, trigger.end, item.name, protectedTokens);
      prevTextRef.current = result.text;
      setProtectedTokens(result.tokens);
      setComposerText(result.text);
      setCaretPos(result.caret);
      requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (el) {
          el.focus();
          el.setSelectionRange(result.caret, result.caret);
        }
      });
    },
    [trigger, composerText, protectedTokens, setComposerText],
  );

  const insertTokenPrefix = useCallback(
    (char: "@" | "/") => {
      const el = textareaRef.current;
      const start = el?.selectionStart ?? composerText.length;
      const end = el?.selectionEnd ?? composerText.length;
      const before = composerText.slice(0, start);
      const after = composerText.slice(end);
      const needsSpace = before.length > 0 && !/\s$/.test(before);
      const inserted = `${needsSpace ? " " : ""}${char}`;
      const nextText = `${before}${inserted}${after}`;
      const nextCaret = before.length + inserted.length;
      setComposerText(nextText);
      setCaretPos(nextCaret);
      requestAnimationFrame(() => {
        if (el) {
          el.focus();
          el.setSelectionRange(nextCaret, nextCaret);
        }
      });
    },
    [composerText, setComposerText],
  );

  const dispatchSend = useCallback(
    (behavior?: "steer" | "followUp") => {
      if (!hasPayload) return;
      if (hasUploadingAttachment) {
        pushToast("文件仍在上传，请稍候", "warn");
        return;
      }
      if (hasFailedAttachment) {
        pushToast("存在上传失败的文件，请重试或移除", "warn");
        return;
      }
      const images: ImageAttachment[] = composerAttachments
        .filter((item): item is Extract<PendingAttachment, { kind: "image" }> => item.kind === "image")
        .map((item) => item.attachment);
      if (images.length && !modelSupportsImage) {
        pushToast("请换用支持图片的模型", "warn");
        return;
      }
      const readyFiles = composerAttachments
        .filter(
          (item) =>
            (item.kind === "file" && item.status === "ready" && Boolean(item.uploaded)) ||
            (item.kind === "image" && item.uploadStatus === "ready" && Boolean(item.uploaded)),
        )
        .map((item) => item.uploaded!);
      const trimmed = composerText.trim();
      if (trimmed === "/rewind" && composerAttachments.length === 0) {
        setComposerText("");
        setCaretPos(-1);
        openRewindModal(null);
        return;
      }
      const outgoingText =
        readyFiles.length > 0
          ? `${formatUploadedFilesPrefix(readyFiles)}\n\n${trimmed || "请查看以上已上传文件。"}`
          : composerText;
      void sendPrompt(outgoingText, images, behavior);
    },
    [
      hasPayload,
      hasUploadingAttachment,
      hasFailedAttachment,
      composerAttachments,
      composerText,
      sendPrompt,
      modelSupportsImage,
      pushToast,
      openRewindModal,
      setComposerText,
    ],
  );

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    const composing = isComposing || event.nativeEvent.isComposing || event.keyCode === 229;
    if (composing) return;

    if (trigger?.kind === "mention" && mentionHits.length > 0) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setPopoverIndex((prev) => (prev + 1) % mentionHits.length);
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setPopoverIndex((prev) => (prev - 1 + mentionHits.length) % mentionHits.length);
        return;
      }
      if ((event.key === "Enter" || event.key === "Tab") && !composing) {
        event.preventDefault();
        const target = mentionHits[popoverIndex] ?? mentionHits[0];
        if (target) handleSelectMention(target);
        return;
      }
    }

    if (trigger?.kind === "slash" && slashItems.length > 0) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        setPopoverIndex((prev) => (prev + 1) % slashItems.length);
        return;
      }
      if (event.key === "ArrowUp") {
        event.preventDefault();
        setPopoverIndex((prev) => (prev - 1 + slashItems.length) % slashItems.length);
        return;
      }
      if ((event.key === "Enter" || event.key === "Tab") && !composing) {
        event.preventDefault();
        const target = slashItems[popoverIndex] ?? slashItems[0];
        if (target) handleSelectSlash(target);
        return;
      }
    }

    if (event.key === "Backspace" || event.key === "Delete") {
      if (protectedTokens.length > 0) {
        const el = textareaRef.current;
        const selStart = el?.selectionStart ?? composerText.length;
        const selEnd = el?.selectionEnd ?? selStart;
        const deleted = applyAtomicTokenDelete(composerText, selStart, selEnd, event.key, protectedTokens);
        if (deleted) {
          event.preventDefault();
          prevTextRef.current = deleted.text;
          setProtectedTokens(deleted.tokens);
          setComposerText(deleted.text);
          setCaretPos(deleted.caret);
          requestAnimationFrame(() => {
            if (el) {
              el.focus();
              el.setSelectionRange(deleted.caret, deleted.caret);
            }
          });
          return;
        }
      }
    }

    if (event.key === "Escape") {
      if (plusOpen || mtOpen || trigger) {
        event.preventDefault();
        setPlusOpen(false);
        setMtOpen(false);
        setCaretPos(-1);
        return;
      }
      if (isStreaming) {
        event.preventDefault();
        void stopGeneration();
      }
      return;
    }

    if (event.key === "Enter" && !event.shiftKey && !composing) {
      if (mobile && !enterSends && !event.ctrlKey && !event.metaKey) return;
      event.preventDefault();
      if (!hasPayload) return;
      dispatchSend(isStreaming ? (mobile ? mode : "steer") : undefined);
    }
  };

  const syncCaret = () => {
    const pos = textareaRef.current?.selectionStart ?? composerText.length;
    setCaretPos(pos);
  };

  const syncBackdropScroll = () => {
    const el = textareaRef.current;
    const backdrop = backdropRef.current;
    if (!el || !backdrop) return;
    backdrop.scrollTop = el.scrollTop;
    backdrop.scrollLeft = el.scrollLeft;
    backdrop.style.width = `${el.clientWidth}px`;
  };

  const renderedBackdropNodes = useMemo(() => {
    if (protectedTokens.length === 0) return null;
    const nodes: React.ReactNode[] = [];
    let cursor = 0;
    for (const tok of protectedTokens) {
      if (tok.start > cursor) {
        nodes.push(composerText.slice(cursor, tok.start));
      }
      nodes.push(
        <mark key={`${tok.start}-${tok.name}`} className="composer-slash-token" data-command={tok.name}>
          {composerText.slice(tok.start, tok.end)}
        </mark>,
      );
      cursor = tok.end;
    }
    if (cursor < composerText.length) {
      nodes.push(composerText.slice(cursor));
    }
    if (composerText.endsWith("\n")) {
      nodes.push("\u200b");
    }
    return nodes;
  }, [composerText, protectedTokens]);

  const hasBelowStrip =
    (belowWidgets && belowWidgets.length > 0) || (statusItems && Object.keys(statusItems).length > 0);

  return (
    <div className="composer-area" ref={rootRef} data-compact={mobile}>
      {aboveWidgets && aboveWidgets.length > 0 && (
        <div className="composer-widgets is-above">
          {aboveWidgets.map((group, idx) => (
            <div key={idx} className="composer-widget-group">
              {group.map((line, lineIdx) => (
                <div key={lineIdx} className="composer-widget-line">
                  {line}
                </div>
              ))}
            </div>
          ))}
        </div>
      )}

      <QueueStrip items={queue} onClear={() => void clearQueue()} />

      <div
        className="composer-box"
        data-streaming={isStreaming ? "true" : "false"}
        data-dragging={isDragging ? "true" : "false"}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        {trigger?.kind === "mention" && activeSession && (
          <MentionPopover
            cwd={activeSession.cwd}
            query={trigger.query}
            activeIndex={popoverIndex}
            onActiveIndexChange={setPopoverIndex}
            onHitsChange={setMentionHits}
            onSelect={handleSelectMention}
            onClose={() => setCaretPos(-1)}
          />
        )}

        {trigger?.kind === "slash" && (
          <SlashCommandPopover
            query={trigger.query}
            activeIndex={popoverIndex}
            onActiveIndexChange={setPopoverIndex}
            onItemsChange={setSlashItems}
            onSelect={handleSelectSlash}
            onClose={() => setCaretPos(-1)}
          />
        )}

        <AttachmentStrip
          items={composerAttachments}
          onRemove={handleRemoveAttachment}
          onRetry={handleRetryAttachment}
        />

        <div className="composer-input-wrap" data-has-tokens={protectedTokens.length > 0 ? "true" : "false"}>
          {protectedTokens.length > 0 && (
            <div
              ref={backdropRef}
              className="composer-input-backdrop"
              data-long={mobile && long ? "true" : "false"}
              aria-hidden="true"
            >
              {renderedBackdropNodes}
            </div>
          )}
          <textarea
            ref={textareaRef}
            data-long={mobile && long ? "true" : "false"}
            enterKeyHint={mobile && !enterSends ? "enter" : "send"}
            className="composer-textarea scroll-thin"
            value={composerText}
            placeholder={
              isStreaming ? "输入插话引导或排队下一条消息…" : "输入消息，使用 @ 引用文件或 / 调用命令"
            }
            rows={1}
            aria-label="消息输入框"
            onChange={(event) => {
              const nextVal = event.target.value;
              const nextTokens = reconcileSlashTokens(composerText, nextVal, protectedTokens);
              prevTextRef.current = nextVal;
              setProtectedTokens(nextTokens);
              setComposerText(nextVal);
              setCaretPos(event.target.selectionStart ?? nextVal.length);
            }}
            onScroll={syncBackdropScroll}
            onClick={syncCaret}
            onKeyUp={syncCaret}
            onKeyDown={handleKeyDown}
            onPaste={handlePaste}
            onCompositionStart={() => setIsComposing(true)}
            onCompositionEnd={() => setIsComposing(false)}
          />
        </div>

        <input ref={fileInputRef} type="file" multiple hidden onChange={handleFileChange} />

        {mobile && long && (
          <button
            type="button"
            className="expand-input"
            aria-expanded={expanded}
            aria-label={expanded ? "收起输入框" : "展开输入框"}
            onClick={() => {
              setExpanded(!expanded);
              textareaRef.current?.focus({ preventScroll: true });
            }}
          >
            <IconChevronDown />
          </button>
        )}
        <div className="composer-bar">
          <div className="composer-bar-left">
            <div className="composer-anchor">
              <button
                type="button"
                className="plus-btn"
                data-open={plusOpen ? "true" : "false"}
                aria-expanded={plusOpen}
                aria-haspopup="menu"
                aria-label="打开插入菜单"
                onClick={() => {
                  setExpanded(false);
                  setPlusOpen((prev) => !prev);
                  setMtOpen(false);
                  setCompactOpen(false);
                  setPermOpen(false);
                }}
              >
                <IconPlus width={16} height={16} />
              </button>

              {plusOpen && (
                <PlusMenu
                  mobile={mobile}
                  enterSends={enterSends}
                  onChangeEnter={() => {
                    setEnterSends(!enterSends);
                    try {
                      localStorage.setItem("pi.enterSends", String(!enterSends));
                    } catch {}
                    setPlusOpen(false);
                    pushToast(enterSends ? "回车换行" : "回车发送");
                  }}
                  onUploadImage={() => fileInputRef.current?.click()}
                  onInsertMention={() => insertTokenPrefix("@")}
                  onInsertSlash={() => insertTokenPrefix("/")}
                  onClose={() => setPlusOpen(false)}
                />
              )}
            </div>

            <div className="composer-anchor">
              <button
                type="button"
                className="composer-ctx-trigger"
                data-open={compactOpen ? "true" : "false"}
                aria-expanded={compactOpen}
                aria-haspopup="dialog"
                title={contextTooltip}
                aria-label={contextTooltip}
                onClick={() => {
                  setExpanded(false);
                  setCompactOpen((prev) => !prev);
                  setPlusOpen(false);
                  setMtOpen(false);
                  setPermOpen(false);
                }}
              >
                <ProgressRing percent={percent} size={18} showLabel />
              </button>

              {compactOpen && (
                <CompactPopover
                  usedTokens={usedTokens}
                  contextWindow={contextWindow}
                  percent={percent}
                  isEstimated={isEstimated}
                  totalCostUsd={totalCostUsd}
                  lastCompact={lastCompact}
                  busy={isStreaming}
                  config={compactionConfig}
                  handoffConfig={handoffConfig}
                  onCompactNow={compactContext}
                  onSaveConfig={async (patch) => {
                    await updateCompactionConfig(patch);
                  }}
                  onSaveHandoffConfig={async (patch) => {
                    await updateHandoffConfig(patch);
                  }}
                  onManualHandoff={async () => {
                    await sendPrompt("/handoff", []);
                  }}
                  onClose={() => setCompactOpen(false)}
                />
              )}
            </div>

            <div className="composer-anchor">
              <button
                type="button"
                className="composer-perm-trigger"
                data-mode={permissionMode}
                data-open={permOpen ? "true" : "false"}
                aria-expanded={permOpen}
                aria-haspopup="dialog"
                title={`权限模式：${permOption.label}`}
                aria-label={`权限模式：${permOption.label}`}
                onClick={() => {
                  setExpanded(false);
                  setPermOpen((prev) => !prev);
                  setPlusOpen(false);
                  setMtOpen(false);
                  setCompactOpen(false);
                }}
              >
                <span className="perm-trigger-dot" aria-hidden="true" />
                <span>{permOption.shortLabel}</span>
              </button>

              {permOpen && (
                <PermissionPopover
                  mode={permissionMode}
                  onSelect={updatePermissionMode}
                  onClose={() => setPermOpen(false)}
                />
              )}
            </div>
          </div>

          <div className="composer-bar-right">
            {mobile && isStreaming && (
              <>
                <button
                  type="button"
                  className="stream-queue-btn mode-toggle"
                  title="切换发送方式"
                  aria-label="切换发送方式"
                  onClick={() => {
                    const next = mode === "steer" ? "followUp" : "steer";
                    setMode(next);
                    pushToast(next === "steer" ? "已切为插话引导" : "已切为排队下条");
                  }}
                >
                  {mode === "steer" ? "插话" : "排队"} ⇄
                </button>
                {hasPayload && (
                  <button
                    type="button"
                    className="composer-action-btn is-stop"
                    disabled={isStopping}
                    aria-label={isStopping ? "正在停止" : "停止生成"}
                    title={isStopping ? "正在停止" : "停止生成"}
                    onClick={() => void stopGeneration()}
                  >
                    <IconStop width={16} height={16} />
                  </button>
                )}
              </>
            )}
            {!mobile && isStreaming && (
              <div className="composer-stream-actions">
                <button
                  type="button"
                  className="stream-queue-btn is-steer"
                  disabled={!hasPayload}
                  onClick={() => dispatchSend("steer")}
                >
                  插话引导
                </button>
                <button
                  type="button"
                  className="stream-queue-btn"
                  disabled={!hasPayload}
                  onClick={() => dispatchSend("followUp")}
                >
                  排队下条
                </button>
              </div>
            )}

            <div className="composer-anchor">
              <button
                type="button"
                className="mt-pill"
                data-open={mtOpen ? "true" : "false"}
                aria-expanded={mtOpen}
                aria-haspopup="dialog"
                onClick={() => {
                  setExpanded(false);
                  setMtOpen((prev) => !prev);
                  setPlusOpen(false);
                  setCompactOpen(false);
                  setPermOpen(false);
                }}
              >
                <span className="mt-pill-model">{pillLabel}</span>
                {!isOrchestratorActive && (!activeModel || activeModel.reasoning) && (
                  <>
                    <span className="mt-pill-sep" aria-hidden="true">
                      ·
                    </span>
                    <span className="mt-pill-thinking">{THINKING_LABEL[thinkingLevel]}</span>
                  </>
                )}
                <IconChevronDown width={13} height={13} className="mt-pill-caret" />
              </button>

              {mtOpen && (
                <ModelThinkingPopover
                  providers={providers}
                  activeModelId={effectiveModelId}
                  activeThinkingLevel={thinkingLevel}
                  orchestratorConfig={orchestratorConfig}
                  onSelectModel={(providerId, modelId) => void setModel(providerId, modelId)}
                  onSelectThinking={(level) => void setThinkingLevel(level)}
                  onSaveOrchestrator={updateOrchestratorConfig}
                  onSelectOrchestrator={selectOrchestrator}
                  onOpenModelManager={onOpenModelManager}
                  onClose={() => setMtOpen(false)}
                />
              )}
            </div>

            {isStreaming && (!mobile || !hasPayload) ? (
              <button
                type="button"
                className="composer-action-btn is-stop"
                disabled={isStopping}
                aria-label={isStopping ? "正在停止" : "停止生成"}
                title={isStopping ? "正在停止" : "停止生成"}
                onClick={() => void stopGeneration()}
              >
                <IconStop width={16} height={16} />
              </button>
            ) : (
              <button
                type="button"
                className="composer-action-btn is-send"
                data-mode={isStreaming ? mode : "send"}
                disabled={!hasPayload}
                aria-label={
                  isStreaming ? (mobile && mode === "followUp" ? "排队下条" : "插话引导") : "发送消息"
                }
                title={isStreaming ? (mobile && mode === "followUp" ? "排队下条" : "插话引导") : "发送消息"}
                onClick={() => dispatchSend(isStreaming ? (mobile ? mode : "steer") : undefined)}
              >
                <IconSend width={16} height={16} />
              </button>
            )}
          </div>
        </div>
      </div>

      {hasBelowStrip && (
        <div className="composer-below-strip">
          {statusItems &&
            Object.entries(statusItems).map(([key, val]) => (
              <span key={key} className="composer-status-chip">
                <span className="composer-status-key">{key === "image-budget" ? "图片" : key}</span>
                <span className="composer-status-val tnum">{val}</span>
              </span>
            ))}
          {belowWidgets?.map((group, idx) =>
            group.map((line, lineIdx) => (
              <span key={`${idx}-${lineIdx}`} className="composer-widget-inline">
                {line}
              </span>
            )),
          )}
        </div>
      )}
    </div>
  );
}

export default Composer;
