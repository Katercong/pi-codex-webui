"use client";

import { reuseUnchangedMessages } from "./messageReconcile";
import { recall, remember } from "./tabMemory";
import { resolveImageSrc } from "../components/chat/AgentImageCard";
import { imageSources, extractLiveToolImages, extractLocalImageAssets } from "../components/chat/imagePaths";
import {
  reconcileRunStateFromWorkers,
  reconcileSessionWorkerStatus,
  shouldApplyMetricsSnapshot,
} from "../components/chat/stageModel";
import { parseUploadedFilesFromMessage } from "../components/composer/uploadedFiles";
import {
  ORCHESTRATOR_MODEL_ID,
  ORCHESTRATOR_PROVIDER_ID,
  extractPlanSnapshotFromToolResult,
  extractSwarmSnapshotFromToolResult,
  parseHandoffLinkInfo,
  parseOrchestratorRuntimeState,
  parseSwarmSessionSnapshot,
  parseTaskPlanSnapshot,
  sanitizeSecretText,
} from "@shared/index";
import type { WidgetPayload } from "@shared/index";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

import type {
  AgentPermissionMode,
  ArtifactBatchSummary,
  ArtifactDetail,
  ArtifactDiscoverResponse,
  ArtifactDiscoveredDir,
  ArtifactImportDirResponse,
  ArtifactItem,
  ArtifactReviewRequest,
  ArtifactReworkDispatchRequest,
  ArtifactReworkDispatchResponse,
  AutoHandoffConfigResponse,
  AutoHandoffConfigUpdateRequest,
  BackgroundJobDetail,
  BackgroundJobSummary,
  ChatMessage,
  CompactionConfigResponse,
  CompactionConfigUpdateRequest,
  ComputeProbeCandidate,
  ComputeProbeConfigUpdateRequest,
  ComputeProbeSnapshot,
  ConnectionState,
  ContextUsage,
  ExtensionItem,
  ExtensionUiRequest,
  FsFilePreviewResponse,
  GitChangedFile,
  HandoffLinkInfo,
  HandoffRuntimeState,
  ImageAttachment,
  MaskedProviderConfig,
  MemoryPolicyUpdateRequest,
  MemoryTier,
  OrchestratorConfig,
  OrchestratorConfigUpdateRequest,
  OrchestratorRuntimeState,
  PiAvailabilityReason,
  PanelDescriptor,
  RetryNotice,
  RewindMode,
  RewindPreviewResponse,
  RewindResponse,
  ScheduledTask,
  ServerWsMessage,
  SessionSummary,
  SwarmSessionSnapshot,
  SystemMetrics,
  TaskPlanSnapshot,
  ThinkingLevel,
  ToolExecutionItem,
  ToolUiResourceRef,
  WebUiReleaseNote,
  UploadedFileItem,
  WorkerStatus,
  WorkspaceSummary,
} from "@shared/index";

import { createLiveTransport } from "../api/liveTransport";
import type { CodexTransport } from "../api/transport";
import { useTheme, type ResolvedTheme, type ThemePreference } from "./useTheme";

/* -------------------------------------------------------------------------- */
/* 基础类型                                                                    */
/* -------------------------------------------------------------------------- */

export type ToastKind = "ok" | "warn" | "err";

export type RunStage =
  | "connecting"
  | "starting"
  | "waiting"
  | "submitting_tools"
  | "model_connected"
  | "thinking"
  | "tool_preparing"
  | "tools"
  | "retrying"
  | "answering"
  | "stopping"
  | "compacting"
  | "waiting_ui";

export interface ToastItem {
  id: string;
  message: string;
  kind: ToastKind;
  undo?: () => void;
}

export type DrawerTab = "changes" | "files" | "jobs" | "artifacts" | "panel";
export type DiffMode = "unified" | "split";

export interface AdHocPanelState {
  id: string;
  title: string;
  mcpServer: string;
  resourceUri: string;
  toolInput?: Record<string, unknown>;
  toolResult?: string | null;
  cwd?: string;
}

export interface LightboxImage {
  previewSrc?: string;
  thumbSrc?: string;
  src: string;
  title: string;
  path: string | null;
}

export interface LightboxState {
  open: boolean;
  items: LightboxImage[];
  index: number;
}

export interface ProcessUiState {
  open: boolean;
  userToggled: boolean;
}

function resultText(result: unknown) {
  const r = result as { content?: Array<{ text?: string }> };
  return typeof result === "string"
    ? result
    : Array.isArray(r?.content)
      ? r.content.map((c) => c.text ?? "").join("\n")
      : "";
}
function assistantIndex(ms: ChatMessage[], targetId: string | null, toolCallId?: string) {
  let last = -1;
  for (let i = ms.length - 1; i >= 0; i--) {
    const m = ms[i];
    if (m.role !== "assistant") continue;
    if (last < 0) last = i;
    if (m.id === targetId || (toolCallId && m.tools.some((t) => t.toolCallId === toolCallId))) return i;
  }
  return last;
}

function emptyReply(): Extract<ChatMessage, { role: "assistant" }> {
  return {
    id: crypto.randomUUID(),
    role: "assistant",
    entryId: null,
    timestamp: new Date().toISOString(),
    model: null,
    provider: null,
    thinking: "",
    thinkingDurationMs: null,
    tools: [],
    phase: "thinking",
    text: "",
    codeBlocks: [],
    images: [],
    usageTokens: null,
    costUsd: null,
    durationMs: null,
    isStreaming: true,
  };
}

export type PendingAttachment =
  | {
      id: string;
      kind: "image";
      name: string;
      sizeBytes: number;
      compressedSizeBytes?: number;
      attachment: ImageAttachment;
      file?: File;
      uploaded?: UploadedFileItem;
      uploadStatus?: "uploading" | "ready" | "error";
      uploadProgress?: number;
      uploadError?: string;
    }
  | {
      id: string;
      kind: "file";
      name: string;
      sizeBytes: number;
      mimeType: string;
      status: "uploading" | "ready" | "error";
      progress: number;
      error?: string;
      file?: File;
      uploaded?: UploadedFileItem;
    };

export interface QueueEntry {
  id: string;
  kind: "steer" | "followUp";
  text: string;
}

/** 通过 会话 + 消息 id 键控，保持展开/收起状态与用户手动切换保护。 */
export type ProcessUiMap = Record<string, ProcessUiState>;

export interface AppState {
  /* 主题与外观 */
  theme: ResolvedTheme;
  themePreference: ThemePreference;
  setThemePreference: (next: ThemePreference) => void;
  toggleTheme: () => void;

  /* 布局 */
  sidebarOpen: boolean;
  drawerOpen: boolean;
  drawerWidth: number;
  setDrawerWidth: (width: number) => void;
  toggleSidebar: () => void;
  setSidebarOpen: (open: boolean) => void;
  toggleDrawer: () => void;
  setDrawerOpen: (open: boolean) => void;
  drawerTab: DrawerTab;
  setDrawerTab: (tab: DrawerTab) => void;
  diffMode: DiffMode;
  setDiffMode: (mode: DiffMode) => void;

  /* 传输与连接 */
  subscribedId: string | null;
  connectionState: ConnectionState;
  reconnectBanner: string | null;
  health: {
    piAvailable: boolean;
    piVersion: string | null;
    piMinVersion?: string;
    piCompatible?: boolean;
    piReason?: PiAvailabilityReason;
    version: string;
  } | null;
  refreshHealth: () => Promise<void>;

  /* 更新说明与评测看板 */
  releaseNoteModal: { open: boolean; note: WebUiReleaseNote | null; needsReload: boolean };
  openReleaseNotesModal: () => Promise<void>;
  dismissReleaseNotesModal: () => void;
  analyticsOpen: boolean;
  openAnalyticsModal: () => void;
  closeAnalyticsModal: () => void;

  /* 系统 */
  metrics: SystemMetrics | null;
  setTier: (input: MemoryTier | MemoryPolicyUpdateRequest) => Promise<void>;

  /* 工作区与会话 */
  workspaces: WorkspaceSummary[];
  sessions: SessionSummary[];
  activeSessionId: string | null;
  activeSession: SessionSummary | null;
  selectSession: (id: string, summary?: SessionSummary) => void;
  loadMoreSessions: (cwd: string) => Promise<void>;
  createSession: (cwd: string) => Promise<boolean>;
  forkSessionAt: (entryId: string | null) => Promise<void>;
  cloneSession: (sessionId: string) => Promise<void>;
  renameSession: (sessionId: string, title: string) => Promise<boolean>;
  deleteSession: (sessionId: string) => Promise<void>;
  removeWorkspace: (path: string) => Promise<void>;
  addWorkspace: (path: string) => Promise<string>;
  renameWorkspace: (path: string, name: string) => Promise<boolean>;

  /* 消息与流式状态 */
  messages: ChatMessage[];
  isLiveReveal: (id: string) => boolean;
  setMessages: (updater: (prev: ChatMessage[]) => ChatMessage[]) => void;
  patchStreamingMessage: (messageId: string, patch: (message: ChatMessage) => ChatMessage) => void;
  processUi: ProcessUiMap;
  toggleProcess: (key: string, defaultOpen: boolean) => void;
  setProcessOpen: (key: string, open: boolean, userToggled?: boolean) => void;
  streamingStatus: WorkerStatus | null;
  runStage: RunStage | null;
  runStartedAt: number | null;
  stageStartedAt: number | null;
  retryState: RetryNotice | null;
  preparingToolName: string | null;
  preparingToolTarget: string | null;
  preparingToolBytes: number;
  thinkingChars: number;
  turnCount: number;
  activePhysicalModel: string | null;
  compactionReason: "manual" | "threshold" | "overflow" | null;
  sessionContextUsage: ContextUsage | null;
  compactionConfig: CompactionConfigResponse | null;
  handoffConfig: AutoHandoffConfigResponse | null;
  sessionHandoff: HandoffRuntimeState | null;
  handoffIncoming: HandoffLinkInfo | null;
  handoffOutgoing: HandoffLinkInfo | null;
  permissionMode: AgentPermissionMode;
  recentError: string | null;
  activeThinkingLevel: string | null;
  activeModelId: string | null;
  orchestratorConfig: OrchestratorConfig;
  orchestratorState: OrchestratorRuntimeState | null;
  sessionLatestPlan: TaskPlanSnapshot | null;
  sessionSwarm: SwarmSessionSnapshot | null;
  abortSwarmAgent: (agentId: string) => Promise<void>;
  checkpointEntryIds: string[];
  rewindModalState: { open: boolean; entryId: string | null };
  openRewindModal: (entryId?: string | null) => void;
  closeRewindModal: () => void;
  previewRewind: (sessionId: string, entryId: string) => Promise<RewindPreviewResponse>;
  executeRewind: (sessionId: string, entryId: string, mode: RewindMode) => Promise<RewindResponse>;
  undoRewind: (sessionId: string, undoToken: string) => Promise<void>;

  widgets: Record<string, WidgetPayload>;
  statusItems: Record<string, string>;
  /* Composer */
  composerText: string;
  setComposerText: (text: string) => void;
  composerAttachments: PendingAttachment[];
  addAttachment: (item: PendingAttachment) => void;
  updateAttachment: (
    id: string,
    patch:
      | Partial<Extract<PendingAttachment, { kind: "file" }>>
      | Partial<Extract<PendingAttachment, { kind: "image" }>>,
  ) => void;
  removeAttachment: (id: string) => void;
  draftBySession: Record<string, string>;
  queue: QueueEntry[];
  sendPrompt: (
    text: string,
    images: ImageAttachment[],
    behavior?: "steer" | "followUp" | "retry",
  ) => Promise<void>;
  stopGeneration: () => Promise<void>;
  clearQueue: () => Promise<void>;
  compactContext: (customInstructions?: string) => Promise<void>;
  updateCompactionConfig: (patch: CompactionConfigUpdateRequest) => Promise<CompactionConfigResponse>;
  updateHandoffConfig: (patch: AutoHandoffConfigUpdateRequest) => Promise<AutoHandoffConfigResponse>;
  cancelHandoff: () => Promise<void>;
  proceedHandoff: () => Promise<void>;
  updatePermissionMode: (mode: AgentPermissionMode) => Promise<void>;
  updateOrchestratorConfig: (patch: OrchestratorConfigUpdateRequest) => Promise<OrchestratorConfig>;
  selectOrchestrator: () => Promise<void>;
  setModel: (providerId: string, modelId: string) => Promise<void>;
  setThinkingLevel: (level: ThinkingLevel) => Promise<void>;

  /* Git 与文件 */
  changes: GitChangedFile[];
  selectedChangePath: string | null;
  setSelectedChangePath: (path: string) => void;
  refreshGit: (cwd: string) => Promise<void>;
  discardChange: (path: string) => Promise<void>;
  filePreview: FsFilePreviewResponse | null;
  selectFile: (rel: string) => Promise<void>;
  selectUploadFile: (sessionId: string, id: string) => Promise<void>;

  /* 后台长任务与算力探针 */
  jobs: BackgroundJobSummary[];
  activeJobDetail: BackgroundJobDetail | null;
  selectedJobId: string | null;
  computeProbe: ComputeProbeSnapshot | null;
  computeProbeCandidates: ComputeProbeCandidate[];
  computeProbeDiscovering: boolean;
  jobsLoading: boolean;
  computeProbeBusy: boolean;
  refreshJobs: () => Promise<void>;
  selectJob: (id: string | null) => Promise<void>;
  cancelJob: (id: string) => Promise<void>;
  retryJob: (id: string, failedOnly?: boolean) => Promise<void>;
  notifyJobToSession: (id: string) => Promise<void>;
  refreshComputeProbe: () => Promise<ComputeProbeSnapshot | null>;
  discoverComputeProbes: (expectedCwd?: string) => Promise<ComputeProbeCandidate[]>;
  connectComputeCandidate: (candidate: ComputeProbeCandidate, expectedCwd?: string) => Promise<boolean>;
  saveComputeProbeConfig: (
    body: Omit<ComputeProbeConfigUpdateRequest, "cwd">,
    expectedCwd?: string,
  ) => Promise<boolean>;
  checkComputeProbe: (expectedCwd?: string, options?: { silent?: boolean }) => Promise<void>;
  stopComputeProbe: (expectedCwd?: string) => Promise<void>;
  openJobsDrawer: (jobId?: string) => void;

  /* 多模态产物评审台 */
  artifacts: ArtifactItem[];
  artifactBatches: ArtifactBatchSummary[];
  discoveredArtifactDirs: ArtifactDiscoveredDir[];
  artifactDiscoverSummary: { totalUnregistered: number; totalUpdated: number; truncated: boolean };
  artifactDiscovering: boolean;
  artifactDiscoverDismissed: boolean;
  dismissArtifactDiscover: () => void;
  discoverArtifacts: (expectedCwd?: string) => Promise<ArtifactDiscoverResponse | null>;
  selectedArtifactBatchId: string | null;
  activeArtifactId: string | null;
  activeArtifactDetail: ArtifactDetail | null;
  artifactStudioOpen: boolean;
  artifactsLoading: boolean;
  artifactsBusy: boolean;
  refreshArtifacts: (batchId?: string | null) => Promise<void>;
  selectArtifactBatch: (batchId: string | null) => Promise<void>;
  selectArtifact: (id: string | null) => Promise<void>;
  reviewArtifact: (
    id: string,
    body: ArtifactReviewRequest,
    expectedCwd?: string,
  ) => Promise<ArtifactDetail | null>;
  pinArtifact: (id: string, pinned: boolean, expectedCwd?: string) => Promise<ArtifactDetail | null>;
  deleteArtifact: (id: string, expectedCwd?: string) => Promise<boolean>;
  importArtifactsDir: (
    dir: string,
    options?: { batchId?: string; batchTitle?: string; expectedCwd?: string },
  ) => Promise<ArtifactImportDirResponse | null>;
  dispatchArtifactRework: (
    body: Omit<ArtifactReworkDispatchRequest, "cwd" | "sessionId"> & {
      cwd?: string;
      sessionId?: string;
    },
    expectedCwd?: string,
  ) => Promise<ArtifactReworkDispatchResponse | null>;
  openArtifactsDrawer: (batchId?: string | null) => void;
  openArtifactStudio: (artifactId?: string | null, batchId?: string | null) => void;
  closeArtifactStudio: () => void;

  /* Lightbox */
  lightbox: LightboxState;
  sessionImages: LightboxImage[];
  markImageFailed: (src: string) => void;
  openLightbox: (items: LightboxImage[], index: number) => void;
  openSessionLightbox: (
    targetSrc: string,
    fallbackItems?: LightboxImage[],
    fallbackIndex?: number,
  ) => void;
  setLightboxIndex: (index: number) => void;
  closeLightbox: () => void;
  shiftLightbox: (delta: number) => void;

  /* 管理面 */
  providers: MaskedProviderConfig[];
  selectedModelId: string | null;
  extensions: ExtensionItem[];
  scheduleItems: ScheduledTask[];
  panels: PanelDescriptor[];
  activePanelId: string | null;
  adHocPanel: AdHocPanelState | null;
  refreshProviders: () => Promise<void>;
  refreshExtensions: () => Promise<void>;
  refreshSchedules: () => Promise<void>;
  refreshPanels: () => Promise<void>;
  openPanel: (panelId: string) => void;
  openToolUiPanel: (tool: ToolExecutionItem) => void;
  setActivePanelId: (panelId: string | null) => void;
  clearAdHocPanel: () => void;
  prefillComposer: (text: string) => void;

  /* 扩展 UI 弹窗 */
  pendingUi: ExtensionUiRequest[];
  respondUi: (
    request: ExtensionUiRequest,
    response: { value?: string; confirmed?: boolean; cancelled?: boolean },
  ) => Promise<void>;

  /* Toast */
  toasts: ToastItem[];
  pushToast: (message: string, kind?: ToastKind, undo?: () => void) => void;
  dismissToast: (id: string) => void;

  /* 传输实例（供组件发起底层指令） */
  transport: CodexTransport;
}

export type ChatActionsState = Pick<
  AppState,
  | "transport"
  | "isLiveReveal"
  | "sendPrompt"
  | "forkSessionAt"
  | "pushToast"
  | "setDrawerTab"
  | "setDrawerOpen"
  | "selectFile"
  | "selectUploadFile"
  | "openSessionLightbox"
  | "markImageFailed"
  | "toggleProcess"
  | "openToolUiPanel"
  | "abortSwarmAgent"
  | "openRewindModal"
> & { activeCwd: string | null; isBusy: boolean };
const ChatActionsContext = createContext<ChatActionsState | null>(null);
export function useChatActions() {
  const actions = useContext(ChatActionsContext);
  if (!actions) throw new Error("useChatActions 必须在 AppProvider 内使用");
  return actions;
}
function collectSessionImages(
  messages: ChatMessage[],
  cwd: string | null,
  transport: CodexTransport | null,
  failedUrls: ReadonlySet<string>,
) {
  const out: LightboxImage[] = [];
  const seenSrcs = new Set<string>();
  const add = (item: LightboxImage) => {
    if (!item.src || seenSrcs.has(item.src) || failedUrls.has(item.src)) return;
    seenSrcs.add(item.src);
    out.push({ ...item, ...imageSources(item.src) });
  };

  for (const msg of messages) {
    if (msg.role === "user") {
      const { files } = parseUploadedFilesFromMessage(msg.text);
      const uploadedImgs = files.filter((f) => f.mimeType.startsWith("image/"));
      msg.images.forEach((img, idx) => {
        const matched = uploadedImgs.length === msg.images.length ? uploadedImgs[idx] : undefined;
        if (matched && transport) {
          add({
            src: transport.rawUploadUrl(matched.sessionId, matched.uploadId),
            title: matched.name,
            path: matched.path,
          });
        } else {
          add({
            src: resolveImageSrc(img.data, img.mimeType),
            title: `参考图 ${out.length + 1}`,
            path: null,
          });
        }
      });
    } else if (msg.role === "assistant") {
      const existingPaths = new Set<string>();
      const existingUrls = new Set<string>();
      for (const asset of msg.images) {
        const src = resolveImageSrc(asset.data, asset.mimeType);
        existingUrls.add(src);
        if (asset.path) existingPaths.add(asset.path.replace(/\\/g, "/").toLowerCase());
        add({
          src,
          title: asset.alt ?? asset.path ?? "生成图片",
          path: asset.path,
        });
      }
      if (transport) {
        const auto = extractLocalImageAssets(
          {
            texts: msg.text ? [msg.text] : [],
            toolArgs: msg.tools.map((t) => t.args),
            toolOutputs: msg.tools.map((t) => t.output ?? "").filter(Boolean),
          },
          {
            cwd,
            rawFileUrl: (cwd, rel) => transport.rawFileUrl(cwd, rel),
            rawUploadUrl: (sid, id) => transport.rawUploadUrl(sid, id),
            existingPaths,
            existingUrls,
          },
        );
        for (const asset of auto) {
          add({
            src: asset.data,
            title: asset.alt ?? asset.path ?? "工作区图片",
            path: asset.path,
          });
        }
      }
    }
  }
  return out;
}

const AppContext = createContext<AppState | null>(null);

/* -------------------------------------------------------------------------- */
/* 工具函数                                                                    */
/* -------------------------------------------------------------------------- */

let toastSeq = 0;
let requestSeq = 0;

function nextRequestId(): string {
  requestSeq += 1;
  return `req-${Date.now().toString(36)}-${requestSeq}`;
}

export function processKeyFor(sessionId: string | null, messageId: string): string {
  return `${sessionId ?? "local"}::${messageId}`;
}

function mergeQueueState(steering: string[], followUp: string[]): QueueEntry[] {
  return [
    ...steering.map((text, index) => ({ id: `steer-${index}`, kind: "steer" as const, text })),
    ...followUp.map((text, index) => ({ id: `follow-${index}`, kind: "followUp" as const, text })),
  ];
}

/* -------------------------------------------------------------------------- */

/* -------------------------------------------------------------------------- */
/* Provider                                                                   */
/* -------------------------------------------------------------------------- */

const DIALOG_UI_METHOD_SET = new Set(["select", "confirm", "input", "editor"]);
function normalizeClientUiRequests(raw: unknown): ExtensionUiRequest[] {
  if (!Array.isArray(raw)) return [];
  const out: ExtensionUiRequest[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const id = typeof rec.id === "string" ? rec.id : "";
    const method = typeof rec.method === "string" && DIALOG_UI_METHOD_SET.has(rec.method)
      ? (rec.method as ExtensionUiRequest["method"])
      : "input";
    if (!id) continue;
    const askQuestion =
      rec.askQuestion && typeof rec.askQuestion === "object"
        ? (rec.askQuestion as ExtensionUiRequest["askQuestion"])
        : null;
    const kind: ExtensionUiRequest["kind"] =
      rec.kind === "askQuestion" && askQuestion ? "askQuestion" : "standard";
    out.push({
      id,
      method,
      title: typeof rec.title === "string" && rec.title.trim() ? rec.title : "扩展确认",
      message: typeof rec.message === "string" ? rec.message : null,
      options: Array.isArray(rec.options) ? rec.options.map(String) : null,
      placeholder: kind === "askQuestion" ? null : typeof rec.placeholder === "string" ? rec.placeholder : null,
      prefill: typeof rec.prefill === "string" ? rec.prefill : null,
      timeoutMs:
        typeof rec.timeoutMs === "number" && Number.isFinite(rec.timeoutMs)
          ? rec.timeoutMs
          : typeof rec.timeout === "number" && Number.isFinite(rec.timeout)
            ? rec.timeout
            : null,
      receivedAt: typeof rec.receivedAt === "string" ? rec.receivedAt : new Date().toISOString(),
      kind,
      askQuestion,
    });
  }
  return out;
}

export function AppProvider({ children }: { children: ReactNode }) {
  const { preference: themePreference, theme, setPreference, toggleTheme } = useTheme();

  /* ------------------------------ 布局状态 ------------------------------ */

  const [sidebarOpen, setSidebarOpen] = useState<boolean>(() =>
    typeof window === "undefined" ? true : window.innerWidth > 960,
  );
  const [drawerOpen, setDrawerOpen] = useState<boolean>(false);
  const [drawerWidth, setDrawerWidthState] = useState(488);
  const [drawerTab, setDrawerTab] = useState<DrawerTab>("changes");
  const [diffMode, setDiffMode] = useState<DiffMode>("unified");

  const setDrawerWidth = useCallback((width: number) => {
    setDrawerWidthState(Math.max(380, Math.min(680, Math.round(width))));
  }, []);

  /* ------------------------------ 传输与系统 ------------------------------ */

  const [transport, setTransport] = useState<CodexTransport | null>(null);
  const [subscribedId, setSubscribedId] = useState<string | null>(null);
  const [connectionState, setConnectionState] = useState<ConnectionState>("disconnected");
  const [reconnectBanner, setReconnectBanner] = useState<string | null>(null);
  const [health, setHealth] = useState<{
    piAvailable: boolean;
    piVersion: string | null;
    piMinVersion?: string;
    piCompatible?: boolean;
    piReason?: PiAvailabilityReason;
    version: string;
  } | null>(null);
  const [metrics, setMetrics] = useState<SystemMetrics | null>(null);
  const [releaseNoteModal, setReleaseNoteModal] = useState<{
    open: boolean;
    note: WebUiReleaseNote | null;
    needsReload: boolean;
  }>({ open: false, note: null, needsReload: false });
  const [analyticsOpen, setAnalyticsOpen] = useState(false);
  const seenSessionVersionRef = useRef<string | null>(null);
  const releaseNotePromptedVersionRef = useRef<string | null>(null);
  const initialReleaseCheckPendingRef = useRef(false);

  /* ------------------------------ 数据状态 ------------------------------ */

  const [workspaces, setWorkspaces] = useState<WorkspaceSummary[]>([]);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [messages, publishMessages] = useState<ChatMessage[]>([]);
  // WebSocket events can arrive in the same React batch. Keep their order before rendering.
  const messagesRef = useRef(messages);
  const setMessagesState = useCallback((update: ChatMessage[] | ((ms: ChatMessage[]) => ChatMessage[])) => {
    const next = typeof update === "function" ? update(messagesRef.current) : update;
    messagesRef.current = next;
    publishMessages(next);
  }, []);
  const liveRevealIdsRef = useRef(new Set<string>());
  const isLiveReveal = useCallback((id: string) => liveRevealIdsRef.current.has(id), []);
  const [processUi, setProcessUi] = useState<ProcessUiMap>({});
  const [streamingStatus, setStreamingStatus] = useState<WorkerStatus | null>(null);
  const [runStage, setRunStage] = useState<RunStage | null>(null);
  const [runStartedAt, setRunStartedAt] = useState<number | null>(null);
  const [stageStartedAt, setStageStartedAt] = useState<number | null>(null);
  const [retryState, setRetryState] = useState<RetryNotice | null>(null);
  const [preparingToolName, setPreparingToolName] = useState<string | null>(null);
  const [preparingToolTarget, setPreparingToolTarget] = useState<string | null>(null);
  const [preparingToolBytes, setPreparingToolBytes] = useState<number>(0);
  const [thinkingChars, setThinkingChars] = useState<number>(0);
  const [turnCount, setTurnCount] = useState<number>(0);
  const [activePhysicalModel, setActivePhysicalModel] = useState<string | null>(null);
  const [compactionReason, setCompactionReason] = useState<"manual" | "threshold" | "overflow" | null>(null);
  const [sessionContextUsage, setSessionContextUsage] = useState<ContextUsage | null>(null);
  const [compactionConfig, setCompactionConfig] = useState<CompactionConfigResponse | null>(null);
  const [handoffConfig, setHandoffConfig] = useState<AutoHandoffConfigResponse | null>(null);
  const [sessionHandoff, setSessionHandoff] = useState<HandoffRuntimeState | null>(null);
  const [handoffIncoming, setHandoffIncoming] = useState<HandoffLinkInfo | null>(null);
  const [handoffOutgoing, setHandoffOutgoing] = useState<HandoffLinkInfo | null>(null);
  const [permissionMode, setPermissionMode] = useState<AgentPermissionMode>("unrestricted");
  const [recentError, setRecentError] = useState<string | null>(null);
  const [activeThinkingLevel, setActiveThinkingLevel] = useState<string | null>("medium");
  const [activeModelId, setActiveModelId] = useState<string | null>(null);
  const [orchestratorConfig, setOrchestratorConfig] = useState<OrchestratorConfig>({
    planner: null,
    executor: null,
  });
  const [orchestratorState, setOrchestratorState] = useState<OrchestratorRuntimeState | null>(null);
  const [sessionLatestPlan, setSessionLatestPlan] = useState<TaskPlanSnapshot | null>(null);
  const livePlanEpochRef = useRef(0);
  const [sessionSwarm, setSessionSwarm] = useState<SwarmSessionSnapshot | null>(null);
  const liveSwarmEpochRef = useRef(0);
  const [checkpointEntryIds, setCheckpointEntryIds] = useState<string[]>([]);
  const [rewindModalState, setRewindModalState] = useState<{ open: boolean; entryId: string | null }>({
    open: false,
    entryId: null,
  });

  const runStageBySessionRef = useRef(new Map<string, RunStage>());
  const runStartBySessionRef = useRef(new Map<string, number>());
  const stageStartBySessionRef = useRef(new Map<string, number>());
  const retryBySessionRef = useRef(new Map<string, RetryNotice>());
  const preparingToolBySessionRef = useRef(new Map<string, string>());
  const preparingToolTargetBySessionRef = useRef(new Map<string, string>());
  const preparingToolBytesBySessionRef = useRef(new Map<string, number>());
  const preparingToolPublishedBytesRef = useRef(new Map<string, number>());
  const thinkingCharsBySessionRef = useRef(new Map<string, number>());
  const thinkingPublishedCharsRef = useRef(new Map<string, number>());
  const turnCountBySessionRef = useRef(new Map<string, number>());
  const activePhysicalModelBySessionRef = useRef(new Map<string, string>());
  const compactionReasonBySessionRef = useRef(new Map<string, "manual" | "threshold" | "overflow">());

  const setSessionRetry = useCallback((sessionId: string, next: RetryNotice | null) => {
    if (next) retryBySessionRef.current.set(sessionId, next);
    else retryBySessionRef.current.delete(sessionId);
    if (activeSessionRef.current?.id === sessionId) setRetryState(next);
  }, []);

  const setSessionPreparingTool = useCallback(
    (sessionId: string, toolName: string | null, toolTarget?: string | null, bytes?: number) => {
      if (toolName) preparingToolBySessionRef.current.set(sessionId, toolName);
      else {
        preparingToolBySessionRef.current.delete(sessionId);
        preparingToolTargetBySessionRef.current.delete(sessionId);
        preparingToolBytesBySessionRef.current.delete(sessionId);
        preparingToolPublishedBytesRef.current.delete(sessionId);
      }
      if (toolTarget !== undefined) {
        if (toolTarget) preparingToolTargetBySessionRef.current.set(sessionId, toolTarget);
        else preparingToolTargetBySessionRef.current.delete(sessionId);
      }
      if (bytes !== undefined) {
        preparingToolBytesBySessionRef.current.set(sessionId, bytes);
        preparingToolPublishedBytesRef.current.set(sessionId, bytes);
      }
      if (activeSessionRef.current?.id === sessionId) {
        setPreparingToolName(toolName);
        if (toolName === null) {
          setPreparingToolTarget(null);
          setPreparingToolBytes(0);
        } else {
          if (toolTarget !== undefined) setPreparingToolTarget(toolTarget ?? null);
          if (bytes !== undefined) setPreparingToolBytes(bytes);
        }
      }
    },
    [],
  );

  const bumpSessionPreparingBytes = useCallback((sessionId: string, deltaBytes: number, toolTarget?: string | null) => {
    const next = (preparingToolBytesBySessionRef.current.get(sessionId) ?? 0) + deltaBytes;
    preparingToolBytesBySessionRef.current.set(sessionId, next);
    let targetChanged = false;
    if (toolTarget && preparingToolTargetBySessionRef.current.get(sessionId) !== toolTarget) {
      preparingToolTargetBySessionRef.current.set(sessionId, toolTarget);
      targetChanged = true;
    }
    const published = preparingToolPublishedBytesRef.current.get(sessionId) ?? 0;
    if (activeSessionRef.current?.id === sessionId && (targetChanged || next - published >= 256 || (published === 0 && next >= 512))) {
      preparingToolPublishedBytesRef.current.set(sessionId, next);
      if (targetChanged && toolTarget) setPreparingToolTarget(toolTarget);
      setPreparingToolBytes(next);
    }
  }, []);

  const setSessionThinkingChars = useCallback((sessionId: string, next: number, force = false) => {
    thinkingCharsBySessionRef.current.set(sessionId, next);
    const published = thinkingPublishedCharsRef.current.get(sessionId) ?? 0;
    if (activeSessionRef.current?.id === sessionId && (force || next === 0 || next - published >= 80)) {
      thinkingPublishedCharsRef.current.set(sessionId, next);
      setThinkingChars(next);
    }
  }, []);

  const setSessionTurnCount = useCallback((sessionId: string, next: number) => {
    turnCountBySessionRef.current.set(sessionId, next);
    if (activeSessionRef.current?.id === sessionId) setTurnCount(next);
  }, []);

  const setSessionActivePhysicalModel = useCallback((sessionId: string, next: string | null) => {
    if (next) activePhysicalModelBySessionRef.current.set(sessionId, next);
    else activePhysicalModelBySessionRef.current.delete(sessionId);
    if (activeSessionRef.current?.id === sessionId) setActivePhysicalModel(next);
  }, []);

  const setSessionCompactionReason = useCallback(
    (sessionId: string, reason: "manual" | "threshold" | "overflow" | null) => {
      if (reason) compactionReasonBySessionRef.current.set(sessionId, reason);
      else compactionReasonBySessionRef.current.delete(sessionId);
      if (activeSessionRef.current?.id === sessionId) setCompactionReason(reason);
    },
    [],
  );

  const runStateEpochRef = useRef(0);
  const lastMetricsUpdatedAtMsRef = useRef(0);

  const setSessionRun = useCallback((sessionId: string, stage: RunStage, ensureStart = true) => {
    runStateEpochRef.current += 1;
    const prevStage = runStageBySessionRef.current.get(sessionId);
    if (
      stage === prevStage &&
      activeSessionRef.current?.id === sessionId &&
      runStartBySessionRef.current.has(sessionId) &&
      stageStartBySessionRef.current.has(sessionId)
    ) return;
    runStageBySessionRef.current.set(sessionId, stage);
    const nowPerf = performance.now();
    if (stage !== prevStage || !stageStartBySessionRef.current.has(sessionId)) {
      stageStartBySessionRef.current.set(sessionId, nowPerf);
    }
    if (ensureStart && !runStartBySessionRef.current.has(sessionId)) {
      runStartBySessionRef.current.set(sessionId, nowPerf);
    }
    if (activeSessionRef.current?.id === sessionId) {
      setRunStage(stage);
      const started = runStartBySessionRef.current.get(sessionId) ?? null;
      if (started !== null) setRunStartedAt(started);
      setStageStartedAt(stageStartBySessionRef.current.get(sessionId) ?? null);
    }
  }, []);

  const clearSessionRun = useCallback((sessionId: string) => {
    runStateEpochRef.current += 1;
    runStageBySessionRef.current.delete(sessionId);
    runStartBySessionRef.current.delete(sessionId);
    stageStartBySessionRef.current.delete(sessionId);
    retryBySessionRef.current.delete(sessionId);
    preparingToolBySessionRef.current.delete(sessionId);
    preparingToolTargetBySessionRef.current.delete(sessionId);
    preparingToolBytesBySessionRef.current.delete(sessionId);
    preparingToolPublishedBytesRef.current.delete(sessionId);
    thinkingCharsBySessionRef.current.delete(sessionId);
    thinkingPublishedCharsRef.current.delete(sessionId);
    turnCountBySessionRef.current.delete(sessionId);
    activePhysicalModelBySessionRef.current.delete(sessionId);
    compactionReasonBySessionRef.current.delete(sessionId);
    if (activeSessionRef.current?.id === sessionId) {
      setRunStage(null);
      setRunStartedAt(null);
      setStageStartedAt(null);
      setRetryState(null);
      setPreparingToolName(null);
      setPreparingToolTarget(null);
      setPreparingToolBytes(0);
      setThinkingChars(0);
      setTurnCount(0);
      setActivePhysicalModel(null);
      setCompactionReason(null);
    }
  }, []);

  const [widgets, setWidgets] = useState<Record<string, WidgetPayload>>({});
  const [statusItems, setStatusItems] = useState<Record<string, string>>({});
  const [composerText, setComposerText] = useState("");
  const [composerAttachments, setComposerAttachments] = useState<PendingAttachment[]>([]);
  const [draftBySession, setDraftBySession] = useState<Record<string, string>>({});
  const [queue, setQueue] = useState<QueueEntry[]>([]);

  const [changes, setChanges] = useState<GitChangedFile[]>([]);
  const [jobs, setJobs] = useState<BackgroundJobSummary[]>([]);
  const [activeJobDetail, setActiveJobDetail] = useState<BackgroundJobDetail | null>(null);
  const [selectedJobId, setSelectedJobId] = useState<string | null>(null);
  const [computeProbe, setComputeProbe] = useState<ComputeProbeSnapshot | null>(null);
  const [computeProbeCandidates, setComputeProbeCandidates] = useState<ComputeProbeCandidate[]>([]);
  const [computeProbeDiscovering, setComputeProbeDiscovering] = useState(false);
  const [jobsLoading, setJobsLoading] = useState(false);
  const [computeProbeBusy, setComputeProbeBusy] = useState(false);
  const computeProbeRef = useRef<ComputeProbeSnapshot | null>(null);
  const computeProbeDiscoverSeqRef = useRef(0);
  const computeProbeBusySeqRef = useRef(0);
  const computeProbeAutoCheckAtRef = useRef(new Map<string, number>());
  computeProbeRef.current = computeProbe;
  const selectedJobIdRef = useRef<string | null>(null);
  const activeCwdRef = useRef<string | null>(null);
  const jobWsTouchRef = useRef(new Map<string, number>());
  const jobsTickRef = useRef(0);
  selectedJobIdRef.current = selectedJobId;
  const [artifacts, setArtifacts] = useState<ArtifactItem[]>([]);
  const [artifactBatches, setArtifactBatches] = useState<ArtifactBatchSummary[]>([]);
  const [discoveredArtifactDirs, setDiscoveredArtifactDirs] = useState<ArtifactDiscoveredDir[]>([]);
  const [artifactDiscoverSummary, setArtifactDiscoverSummary] = useState<{
    totalUnregistered: number;
    totalUpdated: number;
    truncated: boolean;
  }>({ totalUnregistered: 0, totalUpdated: 0, truncated: false });
  const [artifactDiscovering, setArtifactDiscovering] = useState(false);
  const [artifactDiscoverDismissed, setArtifactDiscoverDismissed] = useState(false);
  const artifactDiscoverSeqRef = useRef(0);
  const [selectedArtifactBatchId, setSelectedArtifactBatchId] = useState<string | null>(null);
  const [activeArtifactId, setActiveArtifactId] = useState<string | null>(null);
  const [activeArtifactDetail, setActiveArtifactDetail] = useState<ArtifactDetail | null>(null);
  const [artifactStudioOpen, setArtifactStudioOpen] = useState(false);
  const [artifactsLoading, setArtifactsLoading] = useState(false);
  const [artifactsBusy, setArtifactsBusy] = useState(false);
  const selectedArtifactBatchIdRef = useRef<string | null>(null);
  const activeArtifactIdRef = useRef<string | null>(null);
  const artifactDetailReqSeqRef = useRef(0);
  const artifactsListReqSeqRef = useRef(0);
  const artifactBatchesReqSeqRef = useRef(0);
  const artifactBatchesRefreshRef = useRef<{ inFlight: boolean; pending: boolean; cwd: string | null }>({
    inFlight: false,
    pending: false,
    cwd: null,
  });
  const deletedArtifactIdsRef = useRef(new Set<string>());
  const artifactsTickRef = useRef(0);
  const artifactWsTouchRef = useRef(new Map<string, number>());
  selectedArtifactBatchIdRef.current = selectedArtifactBatchId;
  const [selectedChangePath, setSelectedChangePath] = useState<string | null>(null);
  const [filePreview, setFilePreview] = useState<FsFilePreviewResponse | null>(null);

  const [lightbox, setLightbox] = useState<LightboxState>({ open: false, items: [], index: 0 });
  const failedImageUrlsRef = useRef(new Set<string>());

  const [providers, setProviders] = useState<MaskedProviderConfig[]>([]);
  const [selectedModelId, setSelectedModelId] = useState<string | null>(null);
  const [extensions, setExtensions] = useState<ExtensionItem[]>([]);
  const [scheduleItems, setScheduleItems] = useState<ScheduledTask[]>([]);
  const [panels, setPanels] = useState<PanelDescriptor[]>([]);
  const [activePanelId, setActivePanelId] = useState<string | null>(null);
  const [adHocPanel, setAdHocPanel] = useState<AdHocPanelState | null>(null);
  const [pendingUi, setPendingUi] = useState<ExtensionUiRequest[]>([]);
  const [toasts, setToasts] = useState<ToastItem[]>([]);

  const activeSession = useMemo(
    () => sessions.find((session) => session.id === activeSessionId) ?? null,
    [sessions, activeSessionId],
  );
  const activeSessionRef = useRef<SessionSummary | null>(null);
  activeSessionRef.current = activeSession;
  const artifactPanelVisibleRef = useRef(false);
  artifactPanelVisibleRef.current = artifactStudioOpen || (drawerOpen && drawerTab === "artifacts");
  const sessionsRef = useRef(sessions);
  sessionsRef.current = sessions;
  const activeSessionIdRef = useRef(activeSessionId);
  activeSessionIdRef.current = activeSessionId;
  const composerAttachmentsRef = useRef(composerAttachments);
  composerAttachmentsRef.current = composerAttachments;
  const streamingStatusRef = useRef(streamingStatus);
  streamingStatusRef.current = streamingStatus;
  const connectionStateRef = useRef(connectionState);
  connectionStateRef.current = connectionState;
  const panelsRef = useRef(panels);
  panelsRef.current = panels;
  const lightboxRef = useRef(lightbox);
  lightboxRef.current = lightbox;

  /* ------------------------------ Toast ------------------------------ */

  const dismissToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((item) => item.id !== id));
  }, []);

  const pushToast = useCallback((message: string, kind: ToastKind = "ok", undo?: () => void) => {
    if (kind === "err") setRecentError(sanitizeSecretText(message).slice(0, 400));
    const id = `toast-${++toastSeq}`;
    setToasts((prev) => {
      const next = [...prev, { id, message, kind, undo }];
      return next.length > 3 ? next.slice(next.length - 3) : next;
    });
    setTimeout(() => {
      setToasts((prev) => prev.filter((item) => item.id !== id));
    }, 4200);
  }, []);

  /* ------------------------------ 连接初始化 ------------------------------ */

  useEffect(() => {
    const instance = createLiveTransport();
    setTransport(instance);

    const disposeConnection = instance.onConnectionChange((state) => {
      runStateEpochRef.current += 1;
      socketReady.current = state === "connected";
      setConnectionState(state);
      if (state !== "connected") setSubscribedId(null);
      if (state === "reconnecting") {
        setReconnectBanner("连接中断，正在重连并补发增量事件");
      } else if (state === "connected") {
        setReconnectBanner((prev) => (prev ? "已恢复连接，正在同步" : prev));
        const timer = setTimeout(() => setReconnectBanner(null), 1700);
        return () => clearTimeout(timer);
      }
      return undefined;
    });

    instance.connect();

    let cancelled = false;
    void (async () => {
      try {
        const sessions = instance.listSessions();
        const workspaces = instance.listWorkspaces();
        // A slow model catalog or schedule must not block the current conversation.
        void instance.listProviders().then((result) => {
          if (cancelled) return;
          setProviders(result.providers);
          setSelectedModelId(result.defaultModelId ?? result.providers[0]?.models[0]?.id ?? null);
        }).catch(() => { if (!cancelled) pushToast("模型列表加载失败", "err"); });
        void instance.listExtensions().then((items) => { if (!cancelled) setExtensions(items); }).catch(() => {});
        void instance.listSchedules().then((items) => { if (!cancelled) setScheduleItems(items); }).catch(() => {});
        void instance.getCompactionConfig().then((cfg) => { if (!cancelled) setCompactionConfig(cfg); }).catch(() => {});
        void instance.getHandoffConfig().then((cfg) => { if (!cancelled) setHandoffConfig(cfg); }).catch(() => {});
        void instance.getPermissionConfig().then((st) => { if (!cancelled) setPermissionMode(st.mode); }).catch(() => {});
        void instance.getOrchestratorConfig().then((cfg) => { if (!cancelled) setOrchestratorConfig(cfg); }).catch(() => {});
        const [nextSessions, nextWorkspaces] = await Promise.all([sessions, workspaces]);
        if (cancelled) return;
        const last = recall("active");
        if (last && !nextSessions.some((s) => s.id === last)) {
          const older = await instance.listSessions({ id: last }).catch(() => []);
          if (cancelled) return;
          const target = older.find((row) => row.id === last);
          if (target) nextSessions.unshift(target);
        }
        setWorkspaces(nextWorkspaces);
        setSessions(nextSessions);
        setActiveSessionId(
          (prev) => prev ?? nextSessions.find((s) => s.id === last)?.id ?? nextSessions[0]?.id ?? null,
        );
      } catch {
        if (!cancelled) pushToast("加载初始数据失败", "err");
      }
    })();

    return () => {
      cancelled = true;
      disposeConnection();
      instance.disconnect();
    };
  }, [pushToast]);

  const queued = useRef(new Map<string, { sessionId: string; text: string; files: PendingAttachment[] }>());
  const latestLevel = useRef(new Map<string, string>());
  const modelRequests = useRef(new Map<string, { model?: string; level?: ThinkingLevel }>());
  const drafts = useRef(new Map<string, { text: string; files: PendingAttachment[] }>());
  const removed = useRef(new Set<string>());
  const socketReady = useRef(false);
  const previousId = useRef<string | null>(null);
  const revision = useRef(0);
  const pending = useRef(
    new Map<
      string,
      { sessionId: string; bubble: Extract<ChatMessage, { role: "user" }>; baseline: number }
    >(),
  );
  function clearPending(id: string, key: string) {
    try {
      if (JSON.parse(recall("pending." + id) || "null")?.key === key) remember("pending." + id, "");
    } catch {
      remember("pending." + id, "");
    }
  }
  function restoreQueued(item: { sessionId: string; text: string; files: PendingAttachment[] }) {
    const id = item.sessionId;
    if (activeSessionRef.current?.id === id) {
      setComposerText((prev) => [prev, item.text].filter(Boolean).join("\n"));
      setComposerAttachments((prev) => [...prev, ...item.files]);
    } else if (!removed.current.has(id)) {
      const old = drafts.current.get(id);
      const text = [old?.text, item.text].filter(Boolean).join("\n");
      drafts.current.set(id, { text, files: [...(old?.files ?? []), ...item.files] });
      remember("draft." + id, text);
      setDraftBySession((prev) => ({ ...prev, [id]: text || "图片" }));
    }
  }
  const refreshActiveHistory = useCallback(
    async (id: string) => {
      if (!transport) return;
      const version = ++revision.current;
      const planEpochAtStart = livePlanEpochRef.current;
      const swarmEpochAtStart = liveSwarmEpochRef.current;
      try {
        const h = await transport.getSessionHistory(id);
        if (revision.current !== version || activeSessionRef.current?.id !== id) return;
        const restored = [...h.messages];
        // A reload can interrupt the command acknowledgement. Recover text only, never send it.
        const uncertain = recall("pending." + id);
        if (uncertain) {
          try {
            const { key, text, baseline, files } = JSON.parse(uncertain);
            if (!pending.current.has(key) && typeof text === "string") {
              if (!h.messages.slice(baseline).some((m) => m.role === "user" && m.text === text)) {
                setComposerText((prev) => [prev, text].filter(Boolean).join("\n"));
                pushToast(
                  files ? "发送结果未知，请核对历史并重新添加附件" : "发送结果未知，已恢复文字，请先核对历史",
                  "warn",
                );
              }
              remember("pending." + id, "");
            }
          } catch {
            remember("pending." + id, "");
          }
        }
        for (const [key, item] of pending.current) {
          if (item.sessionId !== id) continue;
          if (h.messages.slice(item.baseline).some((m) => m.role === "user" && m.text === item.bubble.text)) {
            pending.current.delete(key);
            clearPending(id, key);
          } else restored.push(item.bubble);
        }
        setMessagesState((ms) => {
          // Match the final reply within each user turn, even if history folds tool steps.
          const localTurns = new Map<number, ChatMessage>();
          const prompts: string[] = [];
          for (const m of ms) {
            if (m.role === "user") prompts.push(m.text);
            if (m.role === "assistant") localTurns.set(prompts.length, m);
          }
          let turn = 0;
          let samePrompt = true;
          const matched = new Set<string>();
          const merged = restored.map((m, i) => {
            if (m.role === "user") samePrompt = prompts[turn++] === m.text;
            if (!samePrompt || m.role !== "assistant" || restored[i + 1]?.role === "assistant") return m;
            const local = localTurns.get(turn);
            if (local?.role !== "assistant" || !isLiveReveal(local.id) || !local.text ||
                !m.text.startsWith(local.text)) return m;
            matched.add(local.id);
            return { ...m, id: local.id, isStreaming: local.isStreaming, phase: local.phase };
          });
          const partial = ms.filter((m) => m.role === "assistant" && m.isStreaming && !matched.has(m.id));
          if (!partial.length) return reuseUnchangedMessages(ms, merged);
          return reuseUnchangedMessages(ms, [
            ...merged,
            ...partial.filter(
              (p) =>
                p.role === "assistant" &&
                !p.tools.some((t) =>
                  restored.some(
                    (m) => m.role === "assistant" && m.tools.some((u) => u.toolCallId === t.toolCallId),
                  ),
                ),
            ),
          ]);
        });
        if (h.thinkingLevel && !latestLevel.current.has(id)) setActiveThinkingLevel(h.thinkingLevel);
        if (h.model) setActiveModelId(h.model);
        setOrchestratorState(parseOrchestratorRuntimeState(h.orchestratorState) ?? null);
        setSessionContextUsage((prev) => {
          const next = h.contextUsage ?? null;
          if (next && typeof next.tokens === "number" && Number.isFinite(next.tokens) && next.tokens > 0) {
            return next;
          }
          if (prev && typeof prev.tokens === "number" && prev.tokens > 0 && previousId.current === id) {
            return next && next.contextWindow > 0 ? { ...prev, contextWindow: next.contextWindow } : prev;
          }
          return next;
        });
        const historyPlan = parseTaskPlanSnapshot(h.latestPlan) ?? null;
        setSessionLatestPlan((prev) => {
          if (livePlanEpochRef.current !== planEpochAtStart) {
            if (!historyPlan) return prev;
            if (prev && prev.planId === historyPlan.planId && historyPlan.revision < prev.revision) return prev;
            return prev ?? historyPlan;
          }
          if (prev && historyPlan && prev.planId === historyPlan.planId && historyPlan.revision < prev.revision) {
            return prev;
          }
          return historyPlan;
        });
        const historySwarm = parseSwarmSessionSnapshot(h.swarm) ?? null;
        setSessionSwarm((prev) => {
          if (!historySwarm) {
            return liveSwarmEpochRef.current !== swarmEpochAtStart ? prev : null;
          }
          if (prev && historySwarm.revision < prev.revision) return prev;
          return historySwarm;
        });
        setCheckpointEntryIds(Array.isArray(h.checkpointEntryIds) ? h.checkpointEntryIds : []);
        setHandoffIncoming(parseHandoffLinkInfo(h.handoffIncoming) ?? null);
        setHandoffOutgoing(parseHandoffLinkInfo(h.handoffOutgoing) ?? null);
        if (h.handoffState !== undefined) setSessionHandoff(h.handoffState ?? null);
        setPendingUi(normalizeClientUiRequests((h as typeof h & { pendingUiRequests?: unknown }).pendingUiRequests));
      } catch {
        if (activeSessionRef.current?.id === id) pushToast("历史加载失败，可重新连接", "err");
      }
    },
    [transport, pushToast],
  );

  useEffect(() => {
    if (!activeSessionId || activeSessionId !== previousId.current || removed.current.has(activeSessionId))
      return;
    remember("draft." + activeSessionId, composerText);
    drafts.current.set(activeSessionId, { text: composerText, files: composerAttachments });
    setDraftBySession((prev) => {
      const mark = composerText || (composerAttachments.length ? "附件" : "");
      if (prev[activeSessionId] === mark) return prev;
      return { ...prev, [activeSessionId]: mark };
    });
  }, [activeSessionId, composerText, composerAttachments]);
  useEffect(() => {
    function warn(e: BeforeUnloadEvent) {
      if (
        [...drafts.current.values(), ...queued.current.values()].some((d) => d.files.length > 0) ||
        [...pending.current.values()].some((p) => p.bubble.images.length)
      ) {
        e.preventDefault();
        e.returnValue = true;
      }
    }
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, []);
  useEffect(() => {
    liveRevealIdsRef.current.clear();
    failedImageUrlsRef.current.clear();
    setMessagesState([]);
    setQueue([]);
    setPendingUi([]);
    setWidgets({});
    setStatusItems({});
    livePlanEpochRef.current = 0;
    setSessionLatestPlan(null);
    liveSwarmEpochRef.current = 0;
    setSessionSwarm(null);
    setCheckpointEntryIds([]);
    setHandoffIncoming(null);
    setHandoffOutgoing(null);
    setSessionHandoff(null);
    setRewindModalState({ open: false, entryId: null });
    if (activeSessionId) remember("active", activeSessionId);
    previousId.current = activeSessionId;
    const draft = activeSessionId ? drafts.current.get(activeSessionId) : null;
    setComposerText(draft?.text ?? (activeSessionId ? recall("draft." + activeSessionId) : ""));
    setComposerAttachments(draft?.files ?? []);
    setActiveThinkingLevel(activeSessionRef.current?.lastThinkingLevel ?? "medium");
    setActiveModelId(activeSessionRef.current?.lastModel ?? null);
    setOrchestratorState(null);
    setSessionContextUsage(null);
    setStreamingStatus(activeSessionRef.current?.workerStatus ?? null);
    if (activeSessionId) {
      const savedStage = runStageBySessionRef.current.get(activeSessionId) ?? null;
      const savedStart = runStartBySessionRef.current.get(activeSessionId) ?? null;
      setRunStage(savedStage);
      setRunStartedAt(savedStart);
      setStageStartedAt(stageStartBySessionRef.current.get(activeSessionId) ?? null);
      setRetryState(retryBySessionRef.current.get(activeSessionId) ?? null);
      setPreparingToolName(preparingToolBySessionRef.current.get(activeSessionId) ?? null);
      setPreparingToolTarget(preparingToolTargetBySessionRef.current.get(activeSessionId) ?? null);
      setPreparingToolBytes(preparingToolBytesBySessionRef.current.get(activeSessionId) ?? 0);
      setThinkingChars(thinkingCharsBySessionRef.current.get(activeSessionId) ?? 0);
      setTurnCount(turnCountBySessionRef.current.get(activeSessionId) ?? 0);
      setActivePhysicalModel(activePhysicalModelBySessionRef.current.get(activeSessionId) ?? null);
      setCompactionReason(compactionReasonBySessionRef.current.get(activeSessionId) ?? null);
    } else {
      setRunStage(null);
      setRunStartedAt(null);
      setStageStartedAt(null);
      setRetryState(null);
      setPreparingToolName(null);
      setPreparingToolTarget(null);
      setPreparingToolBytes(0);
      setThinkingChars(0);
      setTurnCount(0);
      setActivePhysicalModel(null);
      setCompactionReason(null);
    }
    if (!transport || !activeSessionId) return;
    transport.subscribe(activeSessionId);
    // HTTP may be available even while the socket is down.
    if (!socketReady.current) void refreshActiveHistory(activeSessionId);
    return () => {
      revision.current++;
      transport.unsubscribe(activeSessionId);
    };
  }, [transport, activeSessionId, refreshActiveHistory]);

  useEffect(() => {
    if (connectionState === "connected") {
      if (activeSessionId) void refreshActiveHistory(activeSessionId);
    } else {
      for (const [key, value] of queued.current) {
        restoreQueued(value);
        pushToast("队列结果未知，已保留输入，请核对后再发送", "warn");
        queued.current.delete(key);
      }
      latestLevel.current.clear();
      modelRequests.current.clear();
      for (const item of pending.current.values())
        if (item.bubble.delivery === "pending") item.bubble = { ...item.bubble, delivery: "unknown" };
      setMessagesState((ms) =>
        ms.map((m) => (m.role === "user" && m.delivery === "pending" ? { ...m, delivery: "unknown" } : m)),
      );
    }
  }, [connectionState, activeSessionId, refreshActiveHistory]);

  /* ------------------------------ 实时事件订阅 ------------------------------ */

  const settleStaleSessionRun = useCallback(
    (sessionId: string, nextStatus: WorkerStatus | null, refreshHistory: boolean) => {
      clearSessionRun(sessionId);
      setSessions((prev) => {
        let changed = false;
        const next = prev.map((session) => {
          if (session.id !== sessionId || session.workerStatus === nextStatus) return session;
          changed = true;
          return { ...session, workerStatus: nextStatus };
        });
        return changed ? next : prev;
      });
      if (activeSessionRef.current?.id === sessionId) {
        setStreamingStatus(nextStatus);
        if (nextStatus !== "waitingUi") {
          setPendingUi([]);
        }
        const hasStreamingMsg = messagesRef.current.some(
          (m) => m.role === "assistant" && m.isStreaming,
        );
        if (hasStreamingMsg) {
          setMessagesState((ms) =>
            ms.map((m) =>
              m.role === "assistant" && m.isStreaming
                ? { ...m, isStreaming: false, phase: "done" }
                : m,
            ),
          );
        }
        if (refreshHistory) {
          void refreshActiveHistory(sessionId);
        }
      }
    },
    [clearSessionRun, refreshActiveHistory, setMessagesState],
  );

  const reconcileWithMetrics = useCallback(
    (
      nextMetrics: SystemMetrics,
      guard?: { requestEpoch: number; requestSessionId: string | null },
    ): boolean => {
      if (
        !shouldApplyMetricsSnapshot({
          updatedAt: nextMetrics.updatedAt,
          lastUpdatedAtMs: lastMetricsUpdatedAtMsRef.current,
          requestEpoch: guard?.requestEpoch,
          currentEpoch: guard ? runStateEpochRef.current : undefined,
          requestSessionId: guard?.requestSessionId,
          currentSessionId: guard ? activeSessionIdRef.current : undefined,
        })
      ) {
        return false;
      }
      const parsedAt = Date.parse(nextMetrics.updatedAt);
      if (Number.isFinite(parsedAt) && parsedAt > lastMetricsUpdatedAtMsRef.current) {
        lastMetricsUpdatedAtMsRef.current = parsedAt;
      }

      const activeId = activeSessionRef.current?.id ?? null;
      const pendingBySession = new Set<string>();
      for (const item of pending.current.values()) {
        if (item.bubble.delivery === "pending") pendingBySession.add(item.sessionId);
      }
      const candidates = new Set<string>(runStageBySessionRef.current.keys());
      if (activeId) candidates.add(activeId);

      for (const sid of candidates) {
        const isActive = sid === activeId;
        const result = reconcileRunStateFromWorkers({
          sessionId: sid,
          workers: nextMetrics.workers,
          currentStage: runStageBySessionRef.current.get(sid) ?? null,
          streamingStatus: isActive ? streamingStatusRef.current : null,
          hasStreamingAssistant:
            isActive && messagesRef.current.some((m) => m.role === "assistant" && m.isStreaming),
          hasPendingPrompt: pendingBySession.has(sid),
        });
        if (result.shouldSettle) {
          settleStaleSessionRun(sid, result.nextStatus, isActive);
        }
      }

      const workerMap = new Map(nextMetrics.workers.map((w) => [w.sessionId, w.status]));
      if (activeId && workerMap.get(activeId) !== "waitingUi") {
        setPendingUi((prev) => (prev.length > 0 ? [] : prev));
      }

      setSessions((prev) => {
        let changed = false;
        const next = prev.map((session) => {
          const nextStatus = reconcileSessionWorkerStatus({
            sessionId: session.id,
            currentStatus: session.workerStatus,
            liveStatus: workerMap.get(session.id),
            currentStage: runStageBySessionRef.current.get(session.id) ?? null,
            hasPendingPrompt: pendingBySession.has(session.id),
          });
          if (nextStatus === session.workerStatus) return session;
          changed = true;
          return { ...session, workerStatus: nextStatus };
        });
        return changed ? next : prev;
      });
      return true;
    },
    [settleStaleSessionRun],
  );

  useEffect(() => {
    if (!transport) return;
    const onVisibilityChange = () => {
      if (document.visibilityState !== "visible") return;
      if (connectionStateRef.current !== "connected") {
        transport.reconnect();
        return;
      }
      const sid = activeSessionIdRef.current;
      if (!sid) return;
      transport.subscribe(sid);
      const hasPendingForActive = Array.from(pending.current.values()).some(
        (item) => item.sessionId === sid && item.bubble.delivery === "pending",
      );
      const locallyActive =
        runStageBySessionRef.current.has(sid) ||
        streamingStatusRef.current === "running" ||
        streamingStatusRef.current === "compacting" ||
        streamingStatusRef.current === "starting" ||
        streamingStatusRef.current === "waitingUi" ||
        hasPendingForActive ||
        messagesRef.current.some((m) => m.role === "assistant" && m.isStreaming);
      if (locallyActive) {
        const requestEpoch = runStateEpochRef.current;
        void transport
          .getSystemMetrics()
          .then((nextMetrics) => {
            if (reconcileWithMetrics(nextMetrics, { requestEpoch, requestSessionId: sid })) {
              setMetrics(nextMetrics);
            }
          })
          .catch(() => {});
      }
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => document.removeEventListener("visibilitychange", onVisibilityChange);
  }, [transport, reconcileWithMetrics]);

  useEffect(() => {
    if (!transport) return;
    // Combine adjacent deltas per frame, never across message/tool boundaries.
    let pendingDelta: { targetId: string | null; field: string; delta: string } | null = null;
    let frame = 0;
    const flush = () => {
      cancelAnimationFrame(frame);
      frame = 0;
      if (!pendingDelta) return;
      const { field, targetId, delta } = pendingDelta;
      pendingDelta = null;
      const stage =
        field === "thinking_delta"
          ? "thinking"
          : field === "text_delta"
            ? "answering"
            : field === "toolcall_start"
              ? "tool_preparing"
              : "tools";
      if (activeSessionId && runStageBySessionRef.current.get(activeSessionId) !== stage) {
        setSessionRun(activeSessionId, stage);
      }
      setMessagesState((prev) => {
        const idx = assistantIndex(prev, targetId);
        if (idx === -1) return prev;
        const current = prev[idx];
        if (current.role !== "assistant") return prev;
        const next =
          field === "thinking_delta"
            ? {
                ...current,
                thinking: current.thinking + delta,
                phase: current.phase === "answering" ? current.phase : ("thinking" as const),
                isStreaming: true,
              }
            : field === "text_delta"
              ? { ...current, text: current.text + delta, phase: "answering" as const, isStreaming: true }
              : { ...current, phase: "tools" as const, isStreaming: true };
        const copy = prev.slice();
        copy[idx] = next;
        return copy;
      });
    };
    const unsubscribe = transport.onMessage((message: ServerWsMessage) => {
      if (pendingDelta && (message.type !== "rpcEvent" || message.event.type !== "message_update")) flush();
      if (message.type === "subscribed" && message.sessionId === activeSessionId) {
        setSubscribedId(activeSessionId);
        if (message.hasWorker === false) {
          const hasPending = Array.from(pending.current.values()).some(
            (item) => item.sessionId === message.sessionId && item.bubble.delivery === "pending",
          );
          const curStage = runStageBySessionRef.current.get(message.sessionId) ?? null;
          const isColdStart = hasPending && (curStage === "connecting" || curStage === "starting");
          const hasStreamingMsg = messagesRef.current.some(
            (m) => m.role === "assistant" && m.isStreaming,
          );
          const locallyActive =
            Boolean(curStage) ||
            streamingStatusRef.current === "running" ||
            streamingStatusRef.current === "compacting" ||
            streamingStatusRef.current === "starting" ||
            streamingStatusRef.current === "waitingUi" ||
            hasStreamingMsg;
          if (!isColdStart) {
            setPendingUi((prev) => (prev.length > 0 ? [] : prev));
            if (locallyActive) {
              settleStaleSessionRun(message.sessionId, null, false);
            }
          }
        }
      }
      if (message.type === "systemMetrics") {
        if (reconcileWithMetrics(message.metrics)) {
          setMetrics(message.metrics);
        }
        return;
      }
      if (message.type === "swarmUpdated") {
        if (message.sessionId !== activeSessionId) return;
        const parsedSwarm = parseSwarmSessionSnapshot(message.snapshot);
        if (parsedSwarm) {
          liveSwarmEpochRef.current += 1;
          setSessionSwarm((prev) =>
            prev && parsedSwarm.revision < prev.revision ? prev : parsedSwarm,
          );
        }
        return;
      }
      if (message.type === "jobUpdated") {
        const incoming = message.job;
        jobWsTouchRef.current.set(incoming.id, ++jobsTickRef.current);
        const currentCwd = activeCwdRef.current;
        if (!currentCwd || incoming.cwd === currentCwd) {
          setJobs((prev) => {
            const existing = prev.find((j) => j.id === incoming.id);
            if (existing && incoming.revision < existing.revision) return prev;
            const next = [incoming, ...prev.filter((j) => j.id !== incoming.id)];
            next.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
            return next;
          });
        }
        if (
          currentCwd &&
          incoming.cwd === currentCwd &&
          (incoming.status === "succeeded" || incoming.status === "partial" || incoming.status === "failed")
        ) {
          const probe = computeProbeRef.current;
          if (probe && probe.cwd === currentCwd && probe.config.enabled && probe.config.statusCommand.trim()) {
            const lastAuto = computeProbeAutoCheckAtRef.current.get(currentCwd) ?? 0;
            if (Date.now() - lastAuto > 5000) {
              computeProbeAutoCheckAtRef.current.set(currentCwd, Date.now());
              void transport
                .checkComputeProbe(currentCwd)
                .then((res) => {
                  if (activeCwdRef.current === currentCwd) setComputeProbe(res.snapshot);
                })
                .catch(() => {});
            }
          }
        }
        if (selectedJobIdRef.current === incoming.id) {
          void transport
            .getJob(incoming.id)
            .then((detail) => {
              if (selectedJobIdRef.current !== detail.id) return;
              setActiveJobDetail((prev) => mergeJobDetail(prev, detail));
            })
            .catch(() => {});
        }
        return;
      }
      if (message.type === "computeProbeUpdated") {
        const currentCwd = activeCwdRef.current;
        if (currentCwd && message.probe.cwd === currentCwd) {
          setComputeProbe(message.probe);
        }
        return;
      }
      if (message.type === "jobPreview") {
        if (selectedJobIdRef.current !== message.jobId) return;
        setActiveJobDetail((prev) => {
          if (!prev || prev.id !== message.jobId) return prev;
          return { ...prev, preview: message.preview };
        });
        return;
      }
      if (message.type === "jobLogChunk") {
        if (selectedJobIdRef.current !== message.jobId || !message.lines.length) return;
        setActiveJobDetail((prev) => {
          if (!prev || prev.id !== message.jobId) return prev;
          const delta = message.totalLines - prev.logTotalLines;
          if (delta <= 0) return prev;
          const fresh = delta < message.lines.length ? message.lines.slice(message.lines.length - delta) : message.lines;
          const merged = [...prev.logTail, ...fresh];
          const logTail = merged.length > 200 ? merged.slice(merged.length - 200) : merged;
          return {
            ...prev,
            logTail,
            logTotalLines: message.totalLines,
          };
        });
        return;
      }
      if (message.type === "artifactUpdated") {
        const incoming = message.artifact;
        const currentCwd = activeCwdRef.current;
        if (!currentCwd || incoming.cwd !== currentCwd) return;
        if (deletedArtifactIdsRef.current.has(incoming.id)) return;
        artifactWsTouchRef.current.set(incoming.id, ++artifactsTickRef.current);
        setArtifacts((prev) => {
          const existing = prev.find((a) => a.id === incoming.id);
          if (existing && incoming.revision < existing.revision) return prev;
          const next = [incoming, ...prev.filter((a) => a.id !== incoming.id)];
          next.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
          return next;
        });
        if (activeArtifactIdRef.current === incoming.id) {
          const reqSeq = ++artifactDetailReqSeqRef.current;
          void transport
            .getArtifact(incoming.id)
            .then((detail) => {
              if (activeCwdRef.current !== currentCwd) return;
              if (activeArtifactIdRef.current !== detail.id || reqSeq !== artifactDetailReqSeqRef.current) return;
              setActiveArtifactDetail((prev) =>
                prev && prev.id === detail.id && detail.revision < prev.revision ? prev : detail,
              );
            })
            .catch(() => {});
        }
        // 合并同工作区的批次统计刷新（最多 1 个在途 + 1 次尾随刷新）
        const state = artifactBatchesRefreshRef.current;
        if (state.inFlight && state.cwd === currentCwd) {
          state.pending = true;
        } else {
          const runBatchSummaryRefresh = (targetCwd: string) => {
            state.inFlight = true;
            state.pending = false;
            state.cwd = targetCwd;
            const seq = ++artifactBatchesReqSeqRef.current;
            void transport
              .listArtifacts({ cwd: targetCwd, limit: 1 })
              .then((res) => {
                if (activeCwdRef.current !== targetCwd || seq !== artifactBatchesReqSeqRef.current) return;
                setArtifactBatches(res.batches);
              })
              .catch(() => {})
              .finally(() => {
                state.inFlight = false;
                if (state.pending && activeCwdRef.current === targetCwd) {
                  runBatchSummaryRefresh(targetCwd);
                }
              });
          };
          runBatchSummaryRefresh(currentCwd);
        }
        return;
      }
      if (message.type === "artifactsBatchImported") {
        const currentCwd = activeCwdRef.current;
        if (!currentCwd || message.cwd !== currentCwd) return;
        const reqCwd = currentCwd;
        const reqTick = artifactsTickRef.current;
        const listSeq = ++artifactsListReqSeqRef.current;
        const batchesSeq = ++artifactBatchesReqSeqRef.current;
        const targetBatchId = selectedArtifactBatchIdRef.current ?? message.batchId;
        void transport
          .listArtifacts({ cwd: reqCwd, ...(targetBatchId ? { batchId: targetBatchId, limit: 500 } : { limit: 200 }) })
          .then((res) => {
            if (activeCwdRef.current !== reqCwd || listSeq !== artifactsListReqSeqRef.current) return;
            if (batchesSeq === artifactBatchesReqSeqRef.current) {
              setArtifactBatches(res.batches);
            }
            setArtifacts((prev) => {
              const byId = new Map(prev.map((a) => [a.id, a]));
              const next: ArtifactItem[] = [];
              for (const item of res.items) {
                if (deletedArtifactIdsRef.current.has(item.id)) continue;
                const existing = byId.get(item.id);
                next.push(existing && existing.revision > item.revision ? existing : item);
                byId.delete(item.id);
              }
              for (const leftover of byId.values()) {
                if (leftover.cwd !== reqCwd || deletedArtifactIdsRef.current.has(leftover.id)) continue;
                if ((artifactWsTouchRef.current.get(leftover.id) ?? 0) > reqTick) {
                  next.push(leftover);
                }
              }
              next.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
              return next;
            });
            if (artifactPanelVisibleRef.current) {
              const dSeq = ++artifactDiscoverSeqRef.current;
              void transport
                .discoverArtifacts(reqCwd)
                .then((disc) => {
                  if (activeCwdRef.current !== reqCwd || dSeq !== artifactDiscoverSeqRef.current) return;
                  setDiscoveredArtifactDirs(disc.dirs);
                  setArtifactDiscoverSummary({
                    totalUnregistered: disc.totalUnregistered,
                    totalUpdated: disc.totalUpdated,
                    truncated: disc.truncated,
                  });
                })
                .catch(() => {});
            }
          })
          .catch(() => {});
        return;
      }
      if (message.type === "artifactDeleted") {
        const currentCwd = activeCwdRef.current;
        if (!currentCwd || message.cwd !== currentCwd) return;
        deletedArtifactIdsRef.current.add(message.id);
        artifactsListReqSeqRef.current += 1;
        artifactBatchesReqSeqRef.current += 1;
        setArtifacts((prev) => prev.filter((a) => a.id !== message.id));
        if (activeArtifactIdRef.current === message.id) {
          activeArtifactIdRef.current = null;
          setActiveArtifactId(null);
          setActiveArtifactDetail(null);
        }
        const seq = artifactBatchesReqSeqRef.current;
        void transport
          .listArtifacts({ cwd: currentCwd, limit: 1 })
          .then((res) => {
            if (activeCwdRef.current !== currentCwd || seq !== artifactBatchesReqSeqRef.current) return;
            setArtifactBatches(res.batches);
          })
          .catch(() => {});
        return;
      }
      if (message.type === "handoffUpdated") {
        const nextHandoff = message.handoff;
        if (nextHandoff.status === "completed" && nextHandoff.targetSessionId) {
          const targetId = nextHandoff.targetSessionId;
          void transport
            .listSessions()
            .then((nextList) => setSessions(nextList))
            .catch(() => {});
          if (message.sessionId === activeSessionRef.current?.id) {
            setSessionHandoff(nextHandoff);
            setActiveSessionId(targetId);
            pushToast("已自动切换至接力新会话", "ok");
          }
          return;
        }
        if (message.sessionId === activeSessionId) {
          setSessionHandoff(nextHandoff);
        }
        return;
      }
      if (message.type === "sessionUpdated") {
        setSessions((prev) => [message.session, ...prev.filter((s) => s.id !== message.session.id)]);
        void transport
          .listWorkspaces()
          .then(setWorkspaces)
          .catch(() => {});
        return;
      }
      if (message.type === "workerStateChanged") {
        runStateEpochRef.current += 1;
        setSessions((prev) =>
          prev.map((session) =>
            session.id === message.sessionId
              ? { ...session, workerStatus: message.status, updatedAt: new Date().toISOString() }
              : session,
          ),
        );
        // Cold workers report starting and idle before acknowledging the initial prompt.
        // Do not move the stop / queue controls under the user's pointer during that window.
        const curStage = runStageBySessionRef.current.get(message.sessionId);
        const inColdStartWindow = curStage === "connecting" || curStage === "starting";
        const startingPrompt =
          inColdStartWindow &&
          (message.status === "starting" || message.status === "idle") &&
          Array.from(pending.current.values()).some(
            (item) => item.sessionId === message.sessionId && item.bubble.delivery === "pending",
          );
        if (message.status === "starting") {
          setSessionRun(message.sessionId, "starting", true);
        } else if (message.status === "compacting") {
          setSessionRun(message.sessionId, "compacting", true);
        } else if (message.status === "running") {
          const cur = runStageBySessionRef.current.get(message.sessionId);
          if (!cur || cur === "connecting" || cur === "starting") {
            setSessionRun(message.sessionId, "waiting", true);
          }
        } else if (
          (message.status === "idle" || message.status === null || message.status === "error") &&
          !startingPrompt
        ) {
          clearSessionRun(message.sessionId);
          if (message.sessionId === activeSessionId) {
            if (message.status === null || message.status === "error") {
              setPendingUi((prev) => (prev.length > 0 ? [] : prev));
            }
            const hasStreamingMsg = messagesRef.current.some(
              (m) => m.role === "assistant" && m.isStreaming,
            );
            if (hasStreamingMsg) {
              setMessagesState((ms) =>
                ms.map((m) =>
                  m.role === "assistant" && m.isStreaming
                    ? { ...m, isStreaming: false, phase: "done" }
                    : m,
                ),
              );
              void refreshActiveHistory(message.sessionId);
            }
          }
        }
        if (message.sessionId === activeSessionId) {
          if (!startingPrompt) setStreamingStatus(message.status);
        }
        return;
      }
      if (message.type === "commandResult") {
        const q = queued.current.get(message.requestId);
        queued.current.delete(message.requestId);
        if (q && !message.success) restoreQueued(q);
        if (message.error?.code === "WORKER_LIMIT_REACHED") window.dispatchEvent(new Event("workerLimit"));
        const change = modelRequests.current.get(message.requestId);
        modelRequests.current.delete(message.requestId);
        if (change?.level) {
          if (latestLevel.current.get(message.sessionId) !== message.requestId) return;
          latestLevel.current.delete(message.sessionId);
          if (!message.success && message.sessionId === activeSessionId) {
            setActiveThinkingLevel(activeSessionRef.current?.lastThinkingLevel ?? "medium");
            void refreshActiveHistory(message.sessionId);
          }
        }
        if (change && message.success && message.sessionId === activeSessionId) {
          if (change.model) {
            setActiveModelId(change.model);
            if (change.model !== ORCHESTRATOR_MODEL_ID) {
              setOrchestratorState(null);
            }
            pushToast(change.model === ORCHESTRATOR_MODEL_ID ? "已启用 Orchestrator 编排" : "已切换模型");
          }
          const respUsage = (message.data as { contextUsage?: ContextUsage | null } | undefined)?.contextUsage;
          if (respUsage && typeof respUsage.tokens === "number" && Number.isFinite(respUsage.tokens) && respUsage.tokens > 0) {
            setSessionContextUsage(respUsage);
          } else if (respUsage && respUsage.contextWindow > 0) {
            setSessionContextUsage((prev) =>
              prev && typeof prev.tokens === "number" && prev.tokens > 0
                ? {
                    ...prev,
                    contextWindow: respUsage.contextWindow,
                    percent: Math.min(100, Math.round((prev.tokens / respUsage.contextWindow) * 1000) / 10),
                  }
                : prev,
            );
          }
          const actual = (message.data as { thinkingLevel?: string } | undefined)?.thinkingLevel;
          if (actual && !latestLevel.current.has(message.sessionId)) {
            setActiveThinkingLevel(actual);
            if (change.level && actual !== change.level) pushToast("模型已自动调整思考强度", "warn");
          }
        }
        const item = pending.current.get(message.requestId);
        if (item) {
          if (message.success) {
            pending.current.delete(message.requestId);
            clearPending(message.sessionId, message.requestId);
          } else item.bubble = { ...item.bubble, delivery: "failed" };
        }
        if (message.sessionId !== activeSessionId) return;
        if (!message.success) {
          pushToast(
            message.error?.message?.includes("Nothing to compact")
              ? "当前会话太短，无需压缩"
              : "操作失败，请检查连接和模型设置",
            "err",
          );
          if (item) {
            clearSessionRun(message.sessionId);
            setStreamingStatus("idle");
            setMessagesState((ms) =>
              ms.map((m) =>
                m.role === "assistant" && m.isStreaming
                  ? { ...m, isStreaming: false, failed: true, phase: "done" }
                  : m,
              ),
            );
          } else if (runStageBySessionRef.current.get(message.sessionId) === "compacting") {
            clearSessionRun(message.sessionId);
            setStreamingStatus("idle");
          }
        }
        if (item && message.success) {
          const disposition = (message.data as { disposition?: string } | undefined)?.disposition;
          const curStage = runStageBySessionRef.current.get(message.sessionId);
          if (disposition === "handled") {
            if (curStage === "connecting" || curStage === "starting" || !curStage) {
              if (!messagesRef.current.some((m) => m.role === "assistant" && m.isStreaming)) {
                clearSessionRun(message.sessionId);
                setStreamingStatus("idle");
              }
            }
          } else if (curStage === "connecting" || curStage === "starting") {
            setSessionRun(message.sessionId, "waiting", true);
          }
        }
        if (item)
          setMessagesState((ms) =>
            ms.map((m) =>
              m.role === "user" && m.id === message.requestId
                ? { ...m, delivery: message.success ? undefined : "failed" }
                : m,
            ),
          );
        const data = message.data as { steering?: string[]; followUp?: string[] } | undefined;
        if (data && Array.isArray(data.steering) && Array.isArray(data.followUp)) {
          const restored = [...data.steering, ...data.followUp];
          if (restored.length) {
            setComposerText((prev) => (prev ? `${prev}\n${restored.join("\n")}` : restored.join("\n")));
          }
        }
        return;
      }
      if (message.type === "threadSnapshot") {
        if (message.sessionId !== activeSessionId) return;
        setWidgets(message.widgets);
        setStatusItems(message.statusMap);
        setPendingUi(normalizeClientUiRequests(message.pendingUiRequests));
        setSessionRetry(message.sessionId, message.retryState ?? null);
        setSessionCompactionReason(message.sessionId, message.compactionReason ?? null);
        if (message.latestPlan !== undefined) {
          const parsedSnapPlan = parseTaskPlanSnapshot(message.latestPlan);
          if (parsedSnapPlan) {
            livePlanEpochRef.current += 1;
            setSessionLatestPlan((prev) =>
              prev && prev.planId === parsedSnapPlan.planId && parsedSnapPlan.revision < prev.revision
                ? prev
                : parsedSnapPlan,
            );
          }
        }
        if (message.swarm !== undefined) {
          const parsedSnapSwarm = parseSwarmSessionSnapshot(message.swarm);
          if (parsedSnapSwarm) {
            liveSwarmEpochRef.current += 1;
            setSessionSwarm((prev) =>
              prev && parsedSnapSwarm.revision < prev.revision ? prev : parsedSnapSwarm,
            );
          }
        }
        if (message.handoff !== undefined) {
          setSessionHandoff(message.handoff ?? null);
        }
        const hasPendingPrompt = Array.from(pending.current.values()).some(
          (item) => item.sessionId === message.sessionId && item.bubble.delivery === "pending",
        );
        const live = message.liveActivity;
        if (live) {
          if (live.toolName) {
            setSessionPreparingTool(
              message.sessionId,
              live.toolName,
              live.toolTarget ?? null,
              live.toolArgBytes ?? 0,
            );
          } else {
            setSessionPreparingTool(message.sessionId, null);
          }
          if (typeof live.thinkingChars === "number") {
            setSessionThinkingChars(message.sessionId, live.thinkingChars, true);
          }
          if (typeof live.turnCount === "number") {
            setSessionTurnCount(message.sessionId, live.turnCount);
          }
          if (live.activeModel !== undefined) {
            setSessionActivePhysicalModel(message.sessionId, live.activeModel ?? null);
          }
        }
        if (message.isStreaming) {
          const tools = Object.values(message.activeTools)
            .filter(
              (v): v is ReturnType<typeof emptyReply>["tools"][number] =>
                !!v && typeof v === "object" && "toolCallId" in v,
            )
            .map((tool) => {
              const rawTool = tool as unknown as Record<string, unknown>;
              const normalizedPlan =
                parseTaskPlanSnapshot(tool.planSnapshot) ??
                extractPlanSnapshotFromToolResult(rawTool.result);
              return normalizedPlan ? { ...tool, planSnapshot: normalizedPlan } : tool;
            });
          const hasRunningTool = tools.some((t) => t.status === "running");
          const fallbackStage: RunStage =
            live?.stage ??
            (message.retryState
              ? "retrying"
              : hasRunningTool
                ? "tools"
                : "waiting");
          if (message.partialAssistant) {
            const partial = message.partialAssistant as {
              text?: string;
              thinking?: string;
              content?: Array<{ type: string; text?: string; thinking?: string }>;
            };
            const reply = emptyReply();
            reply.text = partial.text ?? partial.content?.map((c) => c.text ?? "").join("") ?? "";
            reply.thinking = partial.thinking ?? partial.content?.map((c) => c.thinking ?? "").join("") ?? "";
            reply.tools = tools;
            reply.phase = hasRunningTool
              ? "tools"
              : fallbackStage === "tool_preparing" || fallbackStage === "submitting_tools"
                ? "tools"
                : reply.text
                  ? "answering"
                  : reply.thinking
                    ? "thinking"
                    : "thinking";
            setMessagesState((ms) => [...ms.filter((m) => m.role !== "assistant" || !m.isStreaming), reply]);
            setSessionRun(
              message.sessionId,
              live?.stage ??
                (message.retryState
                  ? "retrying"
                  : hasRunningTool
                    ? "tools"
                    : reply.text
                      ? "answering"
                      : reply.thinking
                        ? "thinking"
                        : "waiting"),
              true,
            );
          } else {
            setMessagesState((ms) => ms.filter((m) => m.role !== "assistant" || !m.isStreaming));
            setSessionRun(message.sessionId, fallbackStage, true);
          }
          if (live?.stageStartedAt) {
            const parsedTs = Date.parse(live.stageStartedAt);
            if (Number.isFinite(parsedTs)) {
              const approxPerf = Math.max(0, performance.now() - Math.max(0, Date.now() - parsedTs));
              stageStartBySessionRef.current.set(message.sessionId, approxPerf);
              setStageStartedAt(approxPerf);
            }
          }
        } else if (!hasPendingPrompt) {
          setMessagesState((ms) =>
            ms.map((m) =>
              m.role === "assistant" && m.isStreaming ? { ...m, isStreaming: false, phase: "done" } : m,
            ),
          );
          if (message.status === "compacting") setSessionRun(message.sessionId, "compacting", true);
          else if (message.status === "starting") setSessionRun(message.sessionId, "starting", true);
          else clearSessionRun(message.sessionId);
        }
        if (message.model && typeof message.model === "object" && "id" in message.model)
          setActiveModelId(String(message.model.id));
        if (message.orchestratorState !== undefined) {
          setOrchestratorState(parseOrchestratorRuntimeState(message.orchestratorState) ?? null);
        }
        if (message.contextUsage) {
          const snapUsage = message.contextUsage;
          setSessionContextUsage((prev) => {
            if (typeof snapUsage.tokens === "number" && Number.isFinite(snapUsage.tokens) && snapUsage.tokens > 0) {
              return snapUsage;
            }
            if (prev && typeof prev.tokens === "number" && prev.tokens > 0) {
              return snapUsage.contextWindow > 0
                ? { ...prev, contextWindow: snapUsage.contextWindow }
                : prev;
            }
            return prev;
          });
        }
        // The connection effect already hydrates history for both snapshot and replay.
        setQueue(mergeQueueState(message.queue.steering, message.queue.followUp));
        if (message.isStreaming) setStreamingStatus("running");
        else if (!hasPendingPrompt) setStreamingStatus(message.status);
        if (message.thinkingLevel && !latestLevel.current.has(message.sessionId))
          setActiveThinkingLevel(message.thinkingLevel);
        return;
      }
      if (message.type === "rpcEvent") {
        if (message.sessionId !== activeSessionId) return;
        runStateEpochRef.current += 1;
        const event = message.event as Record<string, unknown>;
        if (event.type === "entry_appended") {
          const entry = event.entry as { type?: unknown; customType?: unknown; data?: { provider?: unknown; modelId?: unknown; state?: unknown } } | undefined;
          if (
            entry?.type === "custom" &&
            entry.customType === "pi.virtual-model-state" &&
            entry.data?.provider === ORCHESTRATOR_PROVIDER_ID &&
            entry.data?.modelId === ORCHESTRATOR_MODEL_ID
          ) {
            const parsed = parseOrchestratorRuntimeState(entry.data.state);
            if (parsed) {
              setOrchestratorState(parsed);
              if (parsed.activeModelId) {
                setSessionActivePhysicalModel(message.sessionId, parsed.activeModelId);
              }
            }
          }
          return;
        }
        if (event.type === "compaction_start") {
          const reason =
            event.reason === "manual" || event.reason === "threshold" || event.reason === "overflow"
              ? event.reason
              : null;
          setSessionCompactionReason(message.sessionId, reason);
          setSessionRun(message.sessionId, "compacting", true);
          return;
        }
        if (event.type === "compaction_end") {
          setSessionCompactionReason(message.sessionId, null);
          if (event.willRetry === true) {
            setSessionRun(message.sessionId, "waiting", true);
          } else {
            clearSessionRun(message.sessionId);
          }
          void refreshActiveHistory(message.sessionId);
          return;
        }
        if (event.type === "auto_retry_start") {
          setSessionPreparingTool(message.sessionId, null);
          const notice: RetryNotice = {
            kind: "model",
            attempt: typeof event.attempt === "number" ? event.attempt : 1,
            maxAttempts: typeof event.maxAttempts === "number" ? event.maxAttempts : 3,
            delayMs: typeof event.delayMs === "number" ? event.delayMs : 0,
            errorMessage: typeof event.errorMessage === "string" ? event.errorMessage : "",
            startedAt: new Date().toISOString(),
          };
          if (notice.errorMessage) setRecentError(sanitizeSecretText(notice.errorMessage).slice(0, 400));
          setSessionRetry(message.sessionId, notice);
          setSessionRun(message.sessionId, "retrying", true);
          setStreamingStatus("running");
          return;
        }
        if (event.type === "auto_retry_end") {
          setSessionRetry(message.sessionId, null);
          if (event.success === true) {
            setSessionRun(message.sessionId, "waiting", true);
          } else if (typeof event.finalError === "string" && event.finalError) {
            setRecentError(sanitizeSecretText(event.finalError).slice(0, 400));
          }
          return;
        }
        if (event.type === "summarization_retry_scheduled") {
          setSessionRetry(message.sessionId, {
            kind: "summarization",
            attempt: typeof event.attempt === "number" ? event.attempt : 1,
            maxAttempts: typeof event.maxAttempts === "number" ? event.maxAttempts : 3,
            delayMs: typeof event.delayMs === "number" ? event.delayMs : 0,
            errorMessage: typeof event.errorMessage === "string" ? event.errorMessage : "",
            startedAt: new Date().toISOString(),
          });
          setSessionRun(message.sessionId, "retrying", true);
          return;
        }
        if (event.type === "summarization_retry_finished") {
          setSessionRetry(message.sessionId, null);
          return;
        }
        if (event.type === "agent_end" && event.willRetry === true) {
          setStreamingStatus("running");
          if (runStageBySessionRef.current.get(message.sessionId) !== "retrying") {
            setSessionRun(message.sessionId, "waiting", true);
          }
          return;
        }
        if (event.type === "agent_start") {
          setSessionTurnCount(message.sessionId, 0);
          setSessionThinkingChars(message.sessionId, 0, true);
          setSessionPreparingTool(message.sessionId, null);
          const cur = runStageBySessionRef.current.get(message.sessionId);
          if (!cur || cur === "connecting" || cur === "starting") {
            setSessionRun(message.sessionId, "waiting", true);
          }
          return;
        }
        if (event.type === "turn_start") {
          const nextTurn = (turnCountBySessionRef.current.get(message.sessionId) ?? 0) + 1;
          setSessionTurnCount(message.sessionId, nextTurn);
          const cur = runStageBySessionRef.current.get(message.sessionId);
          if (cur !== "retrying" && cur !== "compacting" && cur !== "tools" && cur !== "submitting_tools") {
            setSessionRun(message.sessionId, nextTurn > 1 ? "submitting_tools" : "waiting", true);
          }
          return;
        }
        if (event.type === "queue_update") {
          const steering = (event.steering as string[] | undefined) ?? [];
          const followUp = (event.followUp as string[] | undefined) ?? [];
          setQueue(mergeQueueState(steering, followUp));
          return;
        }
        if (event.type === "message_start") {
          const m = event.message as { role?: string; model?: string; provider?: string; content?: unknown };
          if (m?.role === "assistant") {
            for (const [key, item] of pending.current) {
              if (item.sessionId === message.sessionId && item.bubble.delivery === "pending") {
                pending.current.delete(key);
                clearPending(message.sessionId, key);
              }
            }
            const reply = emptyReply();
            liveRevealIdsRef.current.add(reply.id);
            reply.model = m.model ?? null;
            reply.provider = m.provider ?? null;
            setSessionActivePhysicalModel(message.sessionId, m.model ?? null);
            setSessionThinkingChars(message.sessionId, 0, true);
            setSessionPreparingTool(message.sessionId, null);
            setMessagesState((ms) => [...ms, reply]);
            setSessionRun(message.sessionId, "model_connected", true);
          }
          if (m?.role === "user") {
            const text =
              typeof m.content === "string"
                ? m.content
                : Array.isArray(m.content)
                  ? m.content.map((c) => c.text ?? "").join("")
                  : "";
            const id = crypto.randomUUID();
            setMessagesState((ms) =>
              ms.at(-1)?.role === "user" && (ms.at(-1) as { text?: string }).text === text
                ? ms
                : [
                    ...ms,
                    {
                      role: "user",
                      id,
                      entryId: null,
                      timestamp: new Date().toISOString(),
                      text,
                      images: [],
                    },
                  ],
            );
          }
          return;
        }
        if (event.type === "message_end" && (event.message as { role?: string })?.role === "assistant") {
          const rawMsg = event.message as {
            stopReason?: string;
            usage?: { totalTokens?: number; input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
          };
          const stopReason = rawMsg.stopReason;
          const toolTurn = stopReason === "toolUse";
          const abortedTurn = stopReason === "aborted";
          const errorTurn = stopReason === "error";
          let validTokens: number | null = null;
          if (!abortedTurn && !errorTurn && rawMsg.usage && typeof rawMsg.usage === "object") {
            const u = rawMsg.usage;
            const total =
              typeof u.totalTokens === "number" && Number.isFinite(u.totalTokens)
                ? u.totalTokens
                : [u.input, u.output, u.cacheRead, u.cacheWrite]
                    .filter((v): v is number => typeof v === "number" && Number.isFinite(v))
                    .reduce((acc, n) => acc + n, 0);
            if (total > 0) validTokens = total;
          }
          if (validTokens !== null) {
            const tokensNow = validTokens;
            setSessionContextUsage((prev) => {
              const cw = prev?.contextWindow ?? 0;
              return {
                tokens: tokensNow,
                contextWindow: cw,
                percent: cw > 0 ? Math.min(100, Math.round((tokensNow / cw) * 1000) / 10) : null,
                estimated: false,
              };
            });
          }
          setMessagesState((ms) =>
            ms.map((m, i) =>
              m.role === "assistant" && m.isStreaming
                ? toolTurn && i === ms.length - 1
                  ? {
                      ...m,
                      phase: "tools",
                      ...(validTokens !== null ? { usageTokens: validTokens } : {}),
                    }
                  : {
                      ...m,
                      phase: abortedTurn ? "aborted" : "done",
                      failed: errorTurn || m.failed,
                      isStreaming: false,
                      ...(validTokens !== null ? { usageTokens: validTokens } : {}),
                    }
                : m,
            ),
          );
          if (!toolTurn) clearSessionRun(message.sessionId);
          return;
        }
        if (event.type === "extension_ui_resolved" && typeof event.id === "string") {
          const resolvedId = event.id;
          setPendingUi((prev) => {
            const next = prev.filter((item) => item.id !== resolvedId);
            if (next.length === 0 && runStageBySessionRef.current.get(message.sessionId) === "waiting_ui") {
              setSessionRun(message.sessionId, "waiting", true);
            }
            return next;
          });
          return;
        }
        if (event.type === "extension_ui_request") {
          if (event.method === "notify" && typeof event.message === "string") {
            pushToast(
              event.message,
              event.notifyType === "error" ? "err" : event.notifyType === "warning" ? "warn" : undefined,
            );
            return;
          }
          if (event.method === "setWidget" && typeof event.widgetKey === "string") {
            const key = event.widgetKey,
              lines = Array.isArray(event.widgetLines) ? event.widgetLines.map(String) : null;
            setWidgets((previous) => {
              const next = { ...previous };
              if (lines)
                next[key] = {
                  lines,
                  placement: event.widgetPlacement === "belowEditor" ? "belowEditor" : "aboveEditor",
                };
              else delete next[key];
              return next;
            });
            return;
          }
          if (event.method === "setStatus" && typeof event.statusKey === "string") {
            const key = event.statusKey,
              text = event.statusText;
            setStatusItems((previous) => {
              const next = { ...previous };
              if (typeof text === "string" && text) next[key] = text;
              else delete next[key];
              return next;
            });
            return;
          }
          if (typeof event.method === "string" && DIALOG_UI_METHOD_SET.has(event.method)) {
            const [incoming] = normalizeClientUiRequests([event]);
            if (incoming) {
              setPendingUi((prev) =>
                prev.some((item) => item.id === incoming.id) ? prev : [...prev, incoming],
              );
              setSessionRun(message.sessionId, "waiting_ui", true);
              return;
            }
          }
          void transport
            .getPendingUiRequests(message.sessionId)
            .then((ui) => {
              if (activeSessionRef.current?.id === message.sessionId) setPendingUi(normalizeClientUiRequests(ui));
            })
            .catch(() => {});
        }
        if (event.type === "message_update") {
          const update = (event.assistantMessageEvent ?? event) as Record<string, unknown>;
          const targetId = typeof event.messageId === "string" ? event.messageId : null;
          const field = update.field ?? update.type;
          const delta = typeof update.delta === "string" ? update.delta : "";
          const contentIndex = typeof update.contentIndex === "number" ? update.contentIndex : 0;
          const extractPreview = () => {
            const toolCallObj =
              update.toolCall && typeof update.toolCall === "object" && !Array.isArray(update.toolCall)
                ? (update.toolCall as Record<string, unknown>)
                : null;
            const partialObj =
              update.partial && typeof update.partial === "object" && !Array.isArray(update.partial)
                ? (update.partial as Record<string, unknown>)
                : null;
            const contentArr = Array.isArray(partialObj?.content) ? partialObj.content : null;
            const blockObj =
              contentArr && contentArr[contentIndex] && typeof contentArr[contentIndex] === "object"
                ? (contentArr[contentIndex] as Record<string, unknown>)
                : null;
            const name =
              (typeof update.toolName === "string" && update.toolName.trim() ? update.toolName.trim() : null) ??
              (typeof toolCallObj?.name === "string" && toolCallObj.name.trim() ? toolCallObj.name.trim() : null) ??
              (typeof blockObj?.name === "string" && blockObj.name.trim() ? blockObj.name.trim() : null);
            const argsObj =
              (toolCallObj?.arguments && typeof toolCallObj.arguments === "object"
                ? (toolCallObj.arguments as Record<string, unknown>)
                : null) ??
              (blockObj?.arguments && typeof blockObj.arguments === "object"
                ? (blockObj.arguments as Record<string, unknown>)
                : null);
            let target: string | null = null;
            if (argsObj) {
              for (const key of ["path", "file", "filePath", "filename", "command", "query", "pattern", "url"]) {
                const val = argsObj[key];
                if (typeof val === "string" && val.trim()) {
                  target = val.trim().slice(0, 120);
                  break;
                }
              }
            }
            return { name, target };
          };
          if (field === "text_end") {
            flush();
            const content = update.content;
            if (typeof content !== "string" || !content.length) return;
            const ms = messagesRef.current;
            const idx = assistantIndex(ms, targetId);
            const current = ms[idx];
            if (current?.role !== "assistant" || current.text.startsWith(content)) return;
            const next = ms.slice();
            next[idx] = { ...current, text: content, phase: "answering" };
            setMessagesState(next);
            setSessionRun(message.sessionId, "answering");
            return;
          }
          if (field === "thinking_start") {
            flush();
            setSessionPreparingTool(message.sessionId, null);
            setSessionRetry(message.sessionId, null);
            setSessionRun(message.sessionId, "thinking", true);
            return;
          }
          if (field === "text_start") {
            flush();
            setSessionPreparingTool(message.sessionId, null);
            setSessionRetry(message.sessionId, null);
            setSessionRun(message.sessionId, "answering", true);
            return;
          }
          if (field === "toolcall_start") {
            flush();
            const preview = extractPreview();
            setSessionPreparingTool(message.sessionId, preview.name ?? "tool", preview.target, 0);
            setSessionRetry(message.sessionId, null);
            setSessionRun(message.sessionId, "tool_preparing", true);
            if (pendingDelta && (pendingDelta.field !== field || pendingDelta.targetId !== targetId)) flush();
            pendingDelta = { field, targetId, delta: "" };
            flush();
            return;
          }
          if (field === "toolcall_delta") {
            const preview = extractPreview();
            const curName = preparingToolBySessionRef.current.get(message.sessionId) ?? preview.name ?? "tool";
            if (!preparingToolBySessionRef.current.has(message.sessionId) || (preview.name && curName === "tool")) {
              setSessionPreparingTool(message.sessionId, preview.name ?? curName, preview.target);
            }
            const approxBytes = delta ? new TextEncoder().encode(delta).length : 0;
            bumpSessionPreparingBytes(message.sessionId, approxBytes, preview.target);
            setSessionRetry(message.sessionId, null);
            setSessionRun(message.sessionId, "tool_preparing", true);
            return;
          }
          if (field === "toolcall_end") {
            const preview = extractPreview();
            if (preview.name || preview.target) {
              setSessionPreparingTool(
                message.sessionId,
                preview.name ?? preparingToolBySessionRef.current.get(message.sessionId) ?? "tool",
                preview.target ?? preparingToolTargetBySessionRef.current.get(message.sessionId) ?? null,
              );
            }
            return;
          }
          if (field === "thinking_end") {
            const content = typeof update.content === "string" ? update.content : "";
            if (content) setSessionThinkingChars(message.sessionId, content.length, true);
            return;
          }
          if (!delta) return;
          if (field !== "text_delta" && field !== "thinking_delta") return;
          setSessionPreparingTool(message.sessionId, null);
          setSessionRetry(message.sessionId, null);
          if (field === "thinking_delta") {
            setSessionThinkingChars(
              message.sessionId,
              (thinkingCharsBySessionRef.current.get(message.sessionId) ?? 0) + delta.length,
            );
          }
          if (pendingDelta && (pendingDelta.field !== field || pendingDelta.targetId !== targetId)) flush();
          if (pendingDelta) pendingDelta.delta += delta;
          else pendingDelta = { field, targetId, delta };
          if (document.hidden) flush();
          else if (!frame) frame = requestAnimationFrame(flush);
          return;
        }
        if (event.type === "tool_execution_start") {
          const toolCallId = typeof event.toolCallId === "string" ? event.toolCallId : "";
          const toolName = typeof event.toolName === "string" ? event.toolName : "tool";
          const args = (event.args as Record<string, unknown> | undefined) ?? {};
          if (!toolCallId) return;
          setSessionPreparingTool(message.sessionId, null);
          setSessionRetry(message.sessionId, null);
          setSessionRun(message.sessionId, "tools");
          setMessagesState((prev) => {
            const idx = assistantIndex(prev, null, toolCallId);
            if (idx === -1) return prev;
            const current = prev[idx];
            if (current.role !== "assistant") return prev;
            if (current.tools.some((tool) => tool.toolCallId === toolCallId)) return prev;
            const copy = prev.slice();
            copy[idx] = {
              ...current,
              phase: "tools",
              isStreaming: true,
              tools: [
                ...current.tools,
                {
                  toolCallId,
                  toolName,
                  args,
                  status: "running",
                  output: "",
                  isError: false,
                  durationMs: null,
                  startedAt: new Date().toISOString(),
                  finishedAt: null,
                  miniDiff: null,
                },
              ],
            };
            return copy;
          });
          return;
        }
        if (event.type === "tool_execution_update") {
          const toolCallId = typeof event.toolCallId === "string" ? event.toolCallId : "";
          const partial = typeof event.partial === "string" ? event.partial : resultText(event.partialResult);
          if (!toolCallId) return;
          setMessagesState((prev) => {
            const idx = assistantIndex(prev, null, toolCallId);
            if (idx === -1) return prev;
            const current = prev[idx];
            if (current.role !== "assistant") return prev;
            const toolIdx = current.tools.findIndex((tool) => tool.toolCallId === toolCallId);
            if (toolIdx === -1) return prev;
            const nextTools = current.tools.slice();
            nextTools[toolIdx] = { ...nextTools[toolIdx], output: partial };
            const liveImages = extractLiveToolImages(
              event.result,
              toolCallId,
              nextTools[toolIdx].args,
              nextTools[toolIdx].toolName,
            );
            let nextImages = current.images;
            if (liveImages.length > 0) {
              const seen = new Set(current.images.map((im) => im.data));
              const appended = liveImages.filter((im) => !seen.has(im.data));
              if (appended.length > 0) {
                nextImages = [...current.images, ...appended];
              }
            }
            const copy = prev.slice();
            copy[idx] = { ...current, tools: nextTools, images: nextImages };
            return copy;
          });
          return;
        }
        if (event.type === "tool_execution_end") {
          const toolCallId = typeof event.toolCallId === "string" ? event.toolCallId : "";
          const isError = Boolean(event.isError);
          const durationMs = typeof event.durationMs === "number" ? event.durationMs : null;
          if (!toolCallId) return;
          setMessagesState((prev) => {
            const idx = assistantIndex(prev, null, toolCallId);
            if (idx === -1) return prev;
            const current = prev[idx];
            if (current.role !== "assistant") return prev;
            const toolIdx = current.tools.findIndex((tool) => tool.toolCallId === toolCallId);
            if (toolIdx === -1) return prev;
            const nextTools = current.tools.slice();
            const evRec = event.result && typeof event.result === "object"
              ? (event.result as Record<string, unknown>)
              : null;
            const evMeta =
              (event._meta && typeof event._meta === "object" ? (event._meta as Record<string, unknown>) : null) ??
              (evRec?._meta && typeof evRec._meta === "object" ? (evRec._meta as Record<string, unknown>) : null);
            const evUi = evMeta?.ui && typeof evMeta.ui === "object" ? (evMeta.ui as Record<string, unknown>) : null;
            const rawUiUri =
              (typeof evUi?.resourceUri === "string" ? evUi.resourceUri : null) ??
              (typeof evMeta?.["ui/resourceUri"] === "string" ? (evMeta["ui/resourceUri"] as string) : null);
            let extractedUi: ToolUiResourceRef | undefined;
            if (rawUiUri && rawUiUri.startsWith("ui://")) {
              const mcpMatch = /^mcp__([^_]+(?:-[^_]+)*)__/.exec(nextTools[toolIdx].toolName);
              const serverName =
                (typeof evUi?.serverName === "string" && evUi.serverName.trim()
                  ? evUi.serverName.trim()
                  : undefined) ?? mcpMatch?.[1];
              const title =
                typeof evUi?.title === "string" && evUi.title.trim()
                  ? evUi.title.trim().slice(0, 40)
                  : undefined;
              extractedUi = { uri: rawUiUri, ...(serverName ? { serverName } : {}), ...(title ? { title } : {}) };
            }
            const livePlan = extractPlanSnapshotFromToolResult(event.result);
            const liveSwarm = extractSwarmSnapshotFromToolResult(event.result);
            nextTools[toolIdx] = {
              ...nextTools[toolIdx],
              output: resultText(event.result) || nextTools[toolIdx].output,
              status: isError ? "error" : "done",
              isError,
              durationMs,
              finishedAt: new Date().toISOString(),
              ...(extractedUi ? { uiResource: extractedUi } : {}),
              ...(livePlan ? { planSnapshot: livePlan } : {}),
              ...(liveSwarm ? { swarmSnapshot: liveSwarm } : {}),
            };
            const liveImages = extractLiveToolImages(
              event.result,
              toolCallId,
              nextTools[toolIdx].args,
              nextTools[toolIdx].toolName,
            );
            let nextImages = current.images;
            if (liveImages.length > 0) {
              const seen = new Set(current.images.map((im) => im.data));
              const appended = liveImages.filter((im) => !seen.has(im.data));
              if (appended.length > 0) {
                nextImages = [...current.images, ...appended];
              }
            }
            const copy = prev.slice();
            copy[idx] = { ...current, tools: nextTools, images: nextImages };
            return copy;
          });
          const livePlan = extractPlanSnapshotFromToolResult(event.result);
          if (livePlan) {
            livePlanEpochRef.current += 1;
            setSessionLatestPlan((prev) =>
              prev && prev.planId === livePlan.planId && livePlan.revision < prev.revision
                ? prev
                : livePlan,
            );
          }
          const liveSwarm = extractSwarmSnapshotFromToolResult(event.result);
          if (liveSwarm) {
            liveSwarmEpochRef.current += 1;
            setSessionSwarm((prev) =>
              prev && liveSwarm.revision < prev.revision ? prev : liveSwarm,
            );
          }
          const latest = messagesRef.current;
          const owner = assistantIndex(latest, null, toolCallId);
          const current = latest[owner];
          if (current?.role === "assistant" && current.tools.some((t) => t.toolCallId === toolCallId) &&
              runStageBySessionRef.current.get(message.sessionId) === "tools") {
            const stillRunning = latest.some((m) =>
              m.role === "assistant" && m.tools.some((t) => t.status === "running"),
            );
            if (!stillRunning) setSessionRun(message.sessionId, "submitting_tools");
          }
          return;
        }
        if (event.type === "agent_settled") {
          for (const [key, item] of pending.current) {
            if (item.sessionId === message.sessionId && item.bubble.delivery === "pending") {
              pending.current.delete(key);
              clearPending(message.sessionId, key);
            }
          }
          clearSessionRun(message.sessionId);
          setStreamingStatus("idle");
          setMessagesState((ms) =>
            ms.map((m) =>
              m.role === "assistant" && m.isStreaming ? { ...m, isStreaming: false, phase: "done" } : m,
            ),
          );
          void refreshActiveHistory(message.sessionId);
          return;
        }
        return;
      }
      if (message.type === "error") {
        const text = message.error.message;
        if (text && text !== "连接已恢复") {
          pushToast(text, message.error.code === "WORKER_LIMIT_REACHED" ? "err" : "warn");
          const errSessionId = activeSessionId;
          if (errSessionId && ["INTERNAL_ERROR", "WORKER_LIMIT_REACHED", "PI_UNAVAILABLE", "TIMEOUT", "ABORTED"]
            .includes(message.error.code)) {
            const hasActiveRun =
              runStageBySessionRef.current.has(errSessionId) ||
              Array.from(pending.current.values()).some(
                (item) => item.sessionId === errSessionId && item.bubble.delivery === "pending",
              );
            if (hasActiveRun) {
              clearSessionRun(errSessionId);
              setStreamingStatus("idle");
              setMessagesState((ms) =>
                ms.map((m) =>
                  m.role === "assistant" && m.isStreaming
                    ? { ...m, isStreaming: false, failed: true, phase: "done" }
                    : m,
                ),
              );
            }
          }
        }
      }
    });
    return () => {
      cancelAnimationFrame(frame);
      unsubscribe();
    };
  }, [
    transport,
    activeSessionId,
    pushToast,
    setSessionRun,
    clearSessionRun,
    settleStaleSessionRun,
    reconcileWithMetrics,
    refreshActiveHistory,
  ]);

  /* ------------------------------ 会话操作 ------------------------------ */

  const navigation = useRef(0);
  const loadMoreSessions = useCallback(
    async (cwd: string) => {
      if (!transport) return;
      const have = new Set(sessions.filter((s) => s.cwd === cwd).map((s) => s.id));
      try {
        // A search hit may already be present beyond the contiguous page.
        const page = await transport.listSessions({ cwd, offset: Math.max(0, have.size - 50), limit: 100 });
        const more = page.some((s) => !have.has(s.id))
          ? page
          : await transport.listSessions({ cwd, limit: have.size + 50 });
        setSessions((prev) => {
          const ids = new Set(prev.map((s) => s.id));
          return [...prev, ...more.filter((s) => !ids.has(s.id))];
        });
      } catch {
        pushToast("会话加载失败，请重试", "err");
      }
    },
    [transport, sessions, pushToast],
  );
  const selectSession = useCallback(
    (id: string, summary?: SessionSummary) => {
      if (!transport) return;
      const version = ++navigation.current;
      const enter = (target?: SessionSummary) => {
        if (version !== navigation.current) return;
        if (!target) {
          pushToast("会话不可用，请刷新列表", "warn");
          return;
        }
        setSessions((prev) => (prev.some((s) => s.id === id) ? prev : [target, ...prev]));
        setActiveSessionId(id);
        if (window.innerWidth <= 960) setSidebarOpen(false);
      };
      const known = summary ?? sessionsRef.current.find((s) => s.id === id);
      if (known) enter(known);
      else
        void transport
          .listSessions({ id })
          .then((rows) => enter(rows.find((s) => s.id === id)))
          .catch(() => enter());
    },
    [transport, pushToast],
  );

  const createSession = useCallback(
    async (cwd: string) => {
      if (!transport) return false;
      try {
        const created = await transport.createSession({ cwd });
        selectSession(created.id, created);
        void transport
          .listWorkspaces()
          .then(setWorkspaces)
          .catch(() => {});
        setMessagesState([]);
        pushToast("已创建会话草稿");
        return true;
      } catch (error) {
        pushToast(error instanceof Error ? error.message : "创建会话失败", "err");
        return false;
      }
    },
    [transport, pushToast, selectSession],
  );

  const forkSessionAt = useCallback(
    async (entryId: string | null) => {
      const activeSessionId = activeSessionIdRef.current;
      if (!transport || !activeSessionId || !entryId) return;
      try {
        const forked = await transport.forkSession(activeSessionId, { entryId });
        selectSession(forked.id, forked);
        void transport
          .listWorkspaces()
          .then(setWorkspaces)
          .catch(() => {});
        pushToast("已从该消息分叉出新会话");
      } catch (error) {
        pushToast(error instanceof Error ? error.message : "分叉失败", "err");
      }
    },
    [transport, pushToast],
  );

  const cloneSession = useCallback(
    async (sessionId: string) => {
      if (!transport) return;
      try {
        const cloned = await transport.cloneSession(sessionId);
        selectSession(cloned.id, cloned);
        void transport
          .listWorkspaces()
          .then(setWorkspaces)
          .catch(() => {});
        pushToast("已克隆会话");
      } catch (error) {
        pushToast(error instanceof Error ? error.message : "克隆失败", "err");
      }
    },
    [transport, pushToast, selectSession],
  );

  const renameSession = useCallback(
    async (sessionId: string, title: string) => {
      if (!transport) return false;
      try {
        const updated = await transport.renameSession(sessionId, { title });
        setSessions((prev) => prev.map((session) => (session.id === sessionId ? updated : session)));
        pushToast("会话标题已更新");
        return true;
      } catch (error) {
        pushToast(error instanceof Error ? error.message : "重命名失败", "err");
        return false;
      }
    },
    [transport, pushToast],
  );

  const deleteSession = useCallback(
    async (sessionId: string) => {
      if (!transport) return;
      const snapshot = sessions.find((session) => session.id === sessionId);
      if (!snapshot || !window.confirm("确定永久删除此会话及全部消息？")) return;
      try {
        await transport.deleteSession(sessionId);
        void transport
          .listWorkspaces()
          .then(setWorkspaces)
          .catch(() => {});
        removed.current.add(sessionId);
        drafts.current.delete(sessionId);
        remember("draft." + sessionId, "");
        remember("pending." + sessionId, "");
        remember("reading." + sessionId, "");
        if (recall("active") === sessionId) remember("active", "");
        setDraftBySession((prev) => {
          const copy = { ...prev };
          delete copy[sessionId];
          return copy;
        });
        setSessions((prev) => prev.filter((session) => session.id !== sessionId));
        if (activeSessionId === sessionId) {
          const next = sessions.find((session) => session.id !== sessionId);
          setActiveSessionId(next?.id ?? null);
        }
        pushToast("已删除会话", "warn");
      } catch (error) {
        pushToast(error instanceof Error ? error.message : "删除失败", "err");
      }
    },
    [transport, sessions, activeSessionId, pushToast],
  );

  const renameWorkspace = useCallback(
    async (path: string, name: string) => {
      if (!transport) return false;
      try {
        const updated = await transport.renameWorkspace(path, name);
        setWorkspaces((prev) => prev.map((ws) => (ws.path === updated.path ? updated : ws)));
        pushToast(name.trim() ? "已重命名工作区" : "已恢复默认名称");
        return true;
      } catch (error) {
        pushToast(error instanceof Error ? error.message : "重命名工作区失败", "err");
        return false;
      }
    },
    [transport, pushToast],
  );

  const removeWorkspace = useCallback(
    async (path: string) => {
      if (!transport?.manage) throw Error("未连接");
      await transport.manage("workspaces/remove", { path });
      setWorkspaces((prev) => prev.filter((w) => w.path !== path));
      setSessions((prev) => prev.filter((s) => s.cwd !== path));
      if (activeSessionRef.current?.cwd === path)
        setActiveSessionId(sessions.find((s) => s.cwd !== path)?.id ?? null);
      pushToast("已移除工作区，文件与会话已保留");
    },
    [transport, sessions, pushToast],
  );

  const addWorkspace = useCallback(
    async (path: string) => {
      if (!transport) throw Error("未连接");
      try {
        const created = await transport.createWorkspace({ path }).catch((e) => {
          if (!/Directory does not exist/.test(e.message) || !confirm("目录不存在，是否创建 " + path + "？"))
            throw e;
          return transport.createWorkspace({ path, create: true });
        });
        setWorkspaces((prev) => (prev.some((ws) => ws.path === created.path) ? prev : [...prev, created]));
        pushToast("已添加工作区");
        return created.path;
      } catch (error) {
        pushToast(error instanceof Error ? error.message : "添加工作区失败", "err");
        throw error;
      }
    },
    [transport, pushToast],
  );

  /* ------------------------------ 消息与流式增量 ------------------------------ */

  const setMessages = useCallback((updater: (prev: ChatMessage[]) => ChatMessage[]) => {
    setMessagesState((prev) => updater(prev));
  }, []);

  /** 仅替换目标消息引用，保持其他消息不变，避免整列表闪烁或动画复位。 */
  const patchStreamingMessage = useCallback(
    (messageId: string, patch: (message: ChatMessage) => ChatMessage) => {
      setMessagesState((prev) => {
        const index = prev.findIndex((message) => message.id === messageId);
        if (index === -1) return prev;
        const current = prev[index];
        const next = patch(current);
        if (next === current) return prev;
        const copy = prev.slice();
        copy[index] = next;
        return copy;
      });
    },
    [],
  );

  const setProcessOpen = useCallback((key: string, open: boolean, userToggled = false) => {
    setProcessUi((prev) => {
      const current = prev[key];
      if (!userToggled && current?.userToggled) return prev;
      const next: ProcessUiState = { open, userToggled: userToggled || (current?.userToggled ?? false) };
      return { ...prev, [key]: next };
    });
  }, []);

  const toggleProcess = useCallback((key: string, defaultOpen: boolean) => {
    setProcessUi((prev) => {
      const current = prev[key];
      const currentOpen = current?.open ?? defaultOpen;
      return { ...prev, [key]: { open: !currentOpen, userToggled: true } };
    });
  }, []);

  /* ------------------------------ 发送 / 停止 / 队列 ------------------------------ */

  const sendPrompt = useCallback(
    async (text: string, images: ImageAttachment[], behavior?: "steer" | "followUp" | "retry") => {
      const activeSession = activeSessionRef.current;
      const streamingStatus = streamingStatusRef.current;
      const connectionState = connectionStateRef.current;
      const composerAttachments = composerAttachmentsRef.current;
      if (!transport || !activeSession) {
        pushToast("请先新建或选择会话", "warn");
        return;
      }
      const sessionId = activeSession.id;
      const retry = behavior === "retry";
      if (
        retry &&
        (streamingStatus === "running" ||
          streamingStatus === "compacting" ||
          Array.from(pending.current.values()).some(
            (p) => p.sessionId === sessionId && p.bubble.delivery === "pending",
          ))
      )
        return;
      const cwd = activeSession.cwd;
      const requestId = nextRequestId();

      if (connectionState !== "connected") {
        pushToast("连接中断，已保留输入", "warn");
        return;
      }
      // 重试历史失败消息时，将懒加载 URL 图片还原为 base64 再发往 WS。
      const resolvedImages: ImageAttachment[] = await Promise.all(
        images.map(async (img) => {
          if (!img.data.startsWith("/")) return img;
          try {
            const resp = await fetch(img.data);
            if (!resp.ok) return img;
            const buf = new Uint8Array(await resp.arrayBuffer());
            let bin = "";
            for (let i = 0; i < buf.length; i += 0x8000) {
              bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
            }
            return { type: "image", mimeType: img.mimeType, data: btoa(bin) };
          } catch {
            return img;
          }
        }),
      );
      window.dispatchEvent(new CustomEvent("pi:outgoing", { detail: sessionId }));
      if (!retry && text.trim() === "/compact") {
        setSessionRun(sessionId, "compacting", true);
        transport.send({ type: "compact", requestId, sessionId });
        setComposerText("");

        return;
      }

      if (streamingStatus === "compacting") {
        pushToast("正在压缩上下文，请稍候", "warn");
        return;
      }

      if (streamingStatus === "running") {
        queued.current.set(requestId, { sessionId, text, files: composerAttachments });
        const kind = behavior === "followUp" ? "followUp" : "steer";
        setComposerText("");
        setComposerAttachments([]);
        if (kind === "steer") {
          transport.send({ type: "steer", requestId, sessionId, message: text, images: resolvedImages });
        } else {
          transport.send({ type: "followUp", requestId, sessionId, message: text, images: resolvedImages });
        }

        return;
      }

      if (!retry) {
        setComposerText("");
        setComposerAttachments([]);
      }
      revision.current++;
      const bubble = {
        role: "user" as const,
        id: requestId,
        text,
        images: resolvedImages,
        timestamp: new Date().toISOString(),
        entryId: null,
        delivery: "pending" as const,
      };
      for (const [key, v] of pending.current)
        if (v.sessionId === sessionId && v.bubble.text === text && v.bubble.delivery !== "pending")
          pending.current.delete(key);
      remember(
        "pending." + sessionId,
        JSON.stringify({
          key: requestId,
          text,
          baseline: messagesRef.current.length,
          files: !!resolvedImages.length,
        }),
      );
      pending.current.set(requestId, { sessionId, bubble, baseline: messagesRef.current.length });
      setMessagesState((ms) => [
        ...ms.filter(
          (m) => m.role !== "user" || !m.delivery || m.text !== text || m.images.length !== resolvedImages.length,
        ),
        bubble,
      ]);
      setSessionRun(sessionId, "connecting", true);
      setStreamingStatus("running");
      transport.send({
        type: "prompt",
        requestId,
        sessionId,
        cwd,
        message: text,
        images: resolvedImages,
        ...(behavior && behavior !== "retry" ? { streamingBehavior: behavior } : {}),
      });
    },
    [transport, pushToast, setSessionRun],
  );

  const stopGeneration = useCallback(async () => {
    if (!transport || !activeSession) return;
    const sessionId = activeSession.id;
    if (runStageBySessionRef.current.get(sessionId) === "stopping") return;
    setSessionRun(sessionId, "stopping", true);
    transport.send({ type: "abort", requestId: nextRequestId(), sessionId });
    pushToast("正在请求停止");
  }, [transport, activeSession, pushToast, setSessionRun]);

  const clearQueue = useCallback(async () => {
    if (!transport || !activeSession) return;
    transport.send({ type: "clearQueue", requestId: nextRequestId(), sessionId: activeSession.id });
    setQueue([]);
    pushToast("已清空队列");
  }, [transport, activeSession, pushToast]);

  const compactContext = useCallback(
    async (customInstructions?: string) => {
      if (!transport || !activeSession) return;
      const sessionId = activeSession.id;
      setSessionRun(sessionId, "compacting", true);
      transport.send({
        type: "compact",
        requestId: nextRequestId(),
        sessionId,
        ...(customInstructions ? { customInstructions } : {}),
      });
    },
    [transport, activeSession, setSessionRun],
  );

  const updateCompactionConfig = useCallback(
    async (patch: CompactionConfigUpdateRequest) => {
      if (!transport) throw new Error("连接未就绪");
      const next = await transport.setCompactionConfig(patch);
      setCompactionConfig(next);
      pushToast("已保存压缩设置", "ok");
      return next;
    },
    [transport, pushToast],
  );

  const updateHandoffConfig = useCallback(
    async (patch: AutoHandoffConfigUpdateRequest) => {
      if (!transport) throw new Error("连接未就绪");
      const next = await transport.setHandoffConfig(patch);
      setHandoffConfig(next);
      pushToast("已保存交接设置", "ok");
      return next;
    },
    [transport, pushToast],
  );

  const cancelHandoff = useCallback(async () => {
    const id = activeSessionRef.current?.id;
    if (!transport || !id) return;
    try {
      await transport.cancelHandoff(id);
      pushToast("已取消自动交接", "warn");
    } catch (err) {
      pushToast(err instanceof Error ? err.message : "取消交接失败", "err");
    }
  }, [transport, pushToast]);

  const proceedHandoff = useCallback(async () => {
    const id = activeSessionRef.current?.id;
    if (!transport || !id) return;
    try {
      await transport.proceedHandoff(id);
    } catch (err) {
      pushToast(err instanceof Error ? err.message : "立即接力失败", "err");
    }
  }, [transport, pushToast]);

  const updatePermissionMode = useCallback(
    async (mode: AgentPermissionMode) => {
      if (!transport) return;
      const labels: Record<AgentPermissionMode, string> = {
        unrestricted: "完全自由",
        guardrail: "护栏审批",
        workspace_only: "仅工作区",
        read_only: "只读模式",
      };
      try {
        const next = await transport.setPermissionConfig(mode);
        setPermissionMode(next.mode);
        pushToast(`已切换为${labels[next.mode]}`, "ok");
      } catch (err) {
        pushToast(err instanceof Error ? err.message : "切换权限模式失败", "err");
      }
    },
    [transport, pushToast],
  );

  const updateOrchestratorConfig = useCallback(
    async (patch: OrchestratorConfigUpdateRequest) => {
      if (!transport) throw new Error("连接未就绪");
      const next = await transport.setOrchestratorConfig(patch);
      setOrchestratorConfig(next);
      pushToast("已保存编排配置", "ok");
      return next;
    },
    [transport, pushToast],
  );

  const setModel = useCallback(
    async (providerId: string, modelId: string) => {
      if (!transport || !activeSession) return;
      const requestId = nextRequestId();
      modelRequests.current.set(requestId, { model: modelId });
      transport.send({
        type: "setModel",
        requestId,
        sessionId: activeSession.id,
        provider: providerId,
        modelId,
      });
    },
    [transport, activeSession, pushToast],
  );

  const selectOrchestrator = useCallback(async () => {
    if (!orchestratorConfig.planner || !orchestratorConfig.executor) {
      pushToast("请先配置主模与底模", "warn");
      return;
    }
    await setModel(ORCHESTRATOR_PROVIDER_ID, ORCHESTRATOR_MODEL_ID);
  }, [orchestratorConfig, setModel, pushToast]);

  const setThinkingLevel = useCallback(
    async (level: ThinkingLevel) => {
      if (!transport || !activeSession) return;
      const requestId = nextRequestId();
      if (connectionState !== "connected") {
        pushToast("连接中断，请重新连接", "warn");
        return;
      }
      latestLevel.current.set(activeSession.id, requestId);
      setActiveThinkingLevel(level);
      modelRequests.current.set(requestId, { level });
      transport.send({
        type: "setThinkingLevel",
        requestId,
        sessionId: activeSession.id,
        level,
      });
    },
    [transport, activeSession, connectionState, pushToast],
  );

  /* ------------------------------ Git 与文件 ------------------------------ */

  const refreshGit = useCallback(
    async (cwd: string) => {
      if (!transport) return;
      try {
        const status = await transport.getGitStatus(cwd);
        setChanges(status.files);
        setSelectedChangePath((prev) => {
          if (prev && status.files.some((file) => file.path === prev)) return prev;
          return status.files[0]?.path ?? null;
        });
      } catch {
        setChanges([]);
      }
    },
    [transport],
  );

  useEffect(() => {
    if (!transport || !activeSession) return;
    void refreshGit(activeSession.cwd);
  }, [transport, activeSession, refreshGit]);

  /* ------------------------------ 后台长任务与算力探针 ------------------------------ */

  activeCwdRef.current = activeSession?.cwd ?? null;

  const mergeJobDetail = (prev: BackgroundJobDetail | null, detail: BackgroundJobDetail): BackgroundJobDetail => {
    if (!prev || prev.id !== detail.id) return detail;
    if (detail.revision < prev.revision) return prev;
    let nextPreview = detail.preview;
    if (detail.status === "running" && prev.preview) {
      if (!detail.preview || prev.preview.updatedAt > detail.preview.updatedAt) {
        nextPreview = prev.preview;
      }
    } else if (detail.status !== "running") {
      nextPreview = null;
    }
    if (detail.revision === prev.revision && detail.logTotalLines < prev.logTotalLines) {
      return { ...detail, logTail: prev.logTail, logTotalLines: prev.logTotalLines, preview: nextPreview };
    }
    return nextPreview === detail.preview ? detail : { ...detail, preview: nextPreview };
  };

  const selectJob = useCallback(
    async (id: string | null) => {
      setSelectedJobId(id);
      selectedJobIdRef.current = id;
      if (!id || !transport) {
        setActiveJobDetail(null);
        return;
      }
      try {
        const detail = await transport.getJob(id);
        if (selectedJobIdRef.current === id) {
          setActiveJobDetail((prev) => mergeJobDetail(prev, detail));
        }
      } catch (error) {
        if (selectedJobIdRef.current === id) {
          setActiveJobDetail(null);
        }
        pushToast(error instanceof Error ? error.message : "加载任务详情失败", "err");
      }
    },
    [transport, pushToast],
  );

  const refreshJobs = useCallback(async () => {
    if (!transport) return;
    const cwd = activeCwdRef.current;
    const reqStartTick = jobsTickRef.current;
    setJobsLoading(true);
    try {
      const res = await transport.listJobs(cwd ? { cwd, limit: 50 } : { limit: 50 });
      if (activeCwdRef.current !== cwd) return;
      setJobs((prev) => {
        const byId = new Map(prev.map((j) => [j.id, j]));
        const next: BackgroundJobSummary[] = [];
        for (const item of res.jobs) {
          const existing = byId.get(item.id);
          if (existing && item.revision < existing.revision) {
            next.push(existing);
          } else {
            next.push(item);
          }
          byId.delete(item.id);
        }
        for (const leftover of byId.values()) {
          if (cwd && leftover.cwd !== cwd) continue;
          const touchedDuringReq = (jobWsTouchRef.current.get(leftover.id) ?? 0) > reqStartTick;
          if (leftover.status === "running" || leftover.status === "queued" || touchedDuringReq) {
            next.push(leftover);
          }
        }
        next.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
        return next;
      });
      const currentSelected = selectedJobIdRef.current;
      if (currentSelected && res.jobs.some((j) => j.id === currentSelected)) {
        void transport
          .getJob(currentSelected)
          .then((detail) => {
            if (selectedJobIdRef.current === currentSelected) {
              setActiveJobDetail((prev) => mergeJobDetail(prev, detail));
            }
          })
          .catch(() => {});
      } else if (res.jobs.length > 0 && !currentSelected) {
        const firstId = res.jobs[0]!.id;
        setSelectedJobId(firstId);
        selectedJobIdRef.current = firstId;
        void transport
          .getJob(firstId)
          .then((detail) => {
            if (selectedJobIdRef.current === firstId) {
              setActiveJobDetail((prev) => mergeJobDetail(prev, detail));
            }
          })
          .catch(() => {});
      } else if (res.jobs.length === 0) {
        setSelectedJobId(null);
        selectedJobIdRef.current = null;
        setActiveJobDetail(null);
      }
    } catch {
      /* 静默保留现有列表 */
    } finally {
      setJobsLoading(false);
    }
  }, [transport]);

  const refreshComputeProbe = useCallback(async () => {
    if (!transport) return null;
    const cwd = activeCwdRef.current;
    if (!cwd) {
      setComputeProbe(null);
      return null;
    }
    try {
      const snap = await transport.getComputeProbe(cwd);
      if (activeCwdRef.current === cwd) {
        setComputeProbe(snap);
        return snap;
      }
      return null;
    } catch {
      if (activeCwdRef.current === cwd) {
        setComputeProbe(null);
      }
      return null;
    }
  }, [transport]);

  const discoverComputeProbes = useCallback(
    async (expectedCwd?: string) => {
      if (!transport) return [];
      const cwd = activeCwdRef.current;
      if (!cwd || (expectedCwd && expectedCwd !== cwd)) return [];
      const seq = ++computeProbeDiscoverSeqRef.current;
      setComputeProbeDiscovering(true);
      try {
        const res = await transport.discoverComputeProbes(cwd);
        if (activeCwdRef.current !== cwd || seq !== computeProbeDiscoverSeqRef.current) return [];
        setComputeProbeCandidates(res.candidates);
        return res.candidates;
      } catch {
        if (activeCwdRef.current === cwd && seq === computeProbeDiscoverSeqRef.current) {
          setComputeProbeCandidates([]);
        }
        return [];
      } finally {
        if (seq === computeProbeDiscoverSeqRef.current) {
          setComputeProbeDiscovering(false);
        }
      }
    },
    [transport],
  );

  const checkComputeProbe = useCallback(
    async (expectedCwd?: string, options?: { silent?: boolean }) => {
      if (!transport) return;
      const cwd = activeCwdRef.current;
      if (!cwd) return;
      if (expectedCwd && expectedCwd !== cwd) return;
      const seq = ++computeProbeBusySeqRef.current;
      setComputeProbeBusy(true);
      try {
        const res = await transport.checkComputeProbe(cwd);
        if (activeCwdRef.current === cwd) setComputeProbe(res.snapshot);
        if (!res.ok && !options?.silent) pushToast(res.message || "检测失败", "warn");
      } catch (error) {
        if (!options?.silent) {
          pushToast(error instanceof Error ? error.message : "算力检测失败", "err");
        }
      } finally {
        if (seq === computeProbeBusySeqRef.current) {
          setComputeProbeBusy(false);
        }
      }
    },
    [transport, pushToast],
  );

  useEffect(() => {
    if (!transport) return;
    computeProbeDiscoverSeqRef.current += 1;
    computeProbeBusySeqRef.current += 1;
    setComputeProbeBusy(false);
    setSelectedJobId(null);
    selectedJobIdRef.current = null;
    setActiveJobDetail(null);
    setComputeProbeCandidates([]);
    void refreshJobs();
    void refreshComputeProbe();
  }, [transport, activeSession?.cwd, refreshJobs, refreshComputeProbe]);

  useEffect(() => {
    if (!transport || drawerTab !== "jobs" || !drawerOpen) return;
    const cwd = activeCwdRef.current;
    void refreshJobs();
    void (async () => {
      const snap = await refreshComputeProbe();
      if (!cwd || activeCwdRef.current !== cwd || !snap) return;
      if (snap.status === "unconfigured") {
        void discoverComputeProbes(cwd);
        return;
      }
      if (snap.config.enabled && snap.config.statusCommand.trim()) {
        const lastCheckedMs = snap.lastCheckedAt ? Date.parse(snap.lastCheckedAt) : 0;
        const lastAutoMs = computeProbeAutoCheckAtRef.current.get(cwd) ?? 0;
        const nowMs = Date.now();
        if (nowMs - Math.max(lastCheckedMs || 0, lastAutoMs) > 30_000) {
          computeProbeAutoCheckAtRef.current.set(cwd, nowMs);
          void checkComputeProbe(cwd, { silent: true });
        }
      }
    })();
  }, [transport, drawerTab, drawerOpen, refreshJobs, refreshComputeProbe, discoverComputeProbes, checkComputeProbe]);

  const cancelJob = useCallback(
    async (id: string) => {
      if (!transport) return;
      try {
        const detail = await transport.cancelJob(id);
        setJobs((prev) => {
          const existing = prev.find((j) => j.id === detail.id);
          if (existing && detail.revision < existing.revision) return prev;
          return [detail, ...prev.filter((j) => j.id !== detail.id)];
        });
        if (selectedJobIdRef.current === id) {
          setActiveJobDetail((prev) =>
            prev && prev.id === detail.id && detail.revision < prev.revision ? prev : detail,
          );
        }
        pushToast("已发送中止信号", "ok");
      } catch (error) {
        pushToast(error instanceof Error ? error.message : "中止任务失败", "err");
      }
    },
    [transport, pushToast],
  );

  const retryJob = useCallback(
    async (id: string, failedOnly = true) => {
      if (!transport) return;
      try {
        const detail = await transport.retryJob(id, { failedOnly });
        setJobs((prev) => [detail, ...prev.filter((j) => j.id !== detail.id)]);
        setSelectedJobId(detail.id);
        selectedJobIdRef.current = detail.id;
        setActiveJobDetail(detail);
        pushToast(failedOnly ? "已启动失败项续跑" : "已重新启动任务", "ok");
      } catch (error) {
        pushToast(error instanceof Error ? error.message : "重试任务失败", "err");
      }
    },
    [transport, pushToast],
  );

  const notifyJobToSession = useCallback(
    async (id: string) => {
      if (!transport) return;
      try {
        const res = await transport.notifyJobToSession(id);
        pushToast(res.delivery === "follow_up" ? "已加入当前对话队列" : "已发送给 Agent 继续处理", "ok");
        void refreshJobs();
      } catch (error) {
        pushToast(error instanceof Error ? error.message : "发送给 Agent 失败", "err");
      }
    },
    [transport, pushToast, refreshJobs],
  );

  const saveComputeProbeConfig = useCallback(
    async (body: Omit<ComputeProbeConfigUpdateRequest, "cwd">, expectedCwd?: string) => {
      if (!transport) return false;
      const cwd = activeCwdRef.current;
      if (!cwd) {
        pushToast("请先打开工作区", "warn");
        return false;
      }
      if (expectedCwd && expectedCwd !== cwd) {
        pushToast("工作区已切换，已取消保存", "warn");
        return false;
      }
      const seq = ++computeProbeBusySeqRef.current;
      setComputeProbeBusy(true);
      try {
        const snap = await transport.saveComputeProbeConfig({ ...body, cwd });
        if (activeCwdRef.current === cwd) setComputeProbe(snap);
        pushToast("算力探针配置已保存", "ok");
        return true;
      } catch (error) {
        pushToast(error instanceof Error ? error.message : "保存探针配置失败", "err");
        return false;
      } finally {
        if (seq === computeProbeBusySeqRef.current) {
          setComputeProbeBusy(false);
        }
      }
    },
    [transport, pushToast],
  );

  const connectComputeCandidate = useCallback(
    async (candidate: ComputeProbeCandidate, expectedCwd?: string) => {
      if (!transport) return false;
      const cwd = activeCwdRef.current;
      if (!cwd) {
        pushToast("请先打开工作区", "warn");
        return false;
      }
      if (expectedCwd && expectedCwd !== cwd) {
        pushToast("工作区已切换，已取消接入", "warn");
        return false;
      }
      const seq = ++computeProbeBusySeqRef.current;
      setComputeProbeBusy(true);
      try {
        const body: ComputeProbeConfigUpdateRequest = candidate.presetId
          ? {
              cwd,
              presetId: candidate.presetId,
              label: candidate.label,
              enabled: true,
              timeoutSec: candidate.timeoutSec,
            }
          : {
              cwd,
              label: candidate.label,
              statusCommand: candidate.statusCommand,
              stopCommand: candidate.stopCommand,
              timeoutSec: candidate.timeoutSec,
              enabled: true,
            };
        const snap = await transport.saveComputeProbeConfig(body);
        if (activeCwdRef.current !== cwd) return false;
        setComputeProbe(snap);
        computeProbeAutoCheckAtRef.current.set(cwd, Date.now());
        try {
          const checked = await transport.checkComputeProbe(cwd);
          if (activeCwdRef.current === cwd) setComputeProbe(checked.snapshot);
          pushToast(
            checked.ok
              ? `已接入「${candidate.label}」`
              : `已接入「${candidate.label}」，首检未通过：${checked.message}`,
            checked.ok ? "ok" : "warn",
          );
        } catch {
          pushToast(`已接入「${candidate.label}」`, "ok");
        }
        return true;
      } catch (error) {
        pushToast(error instanceof Error ? error.message : "接入算力探针失败", "err");
        return false;
      } finally {
        if (seq === computeProbeBusySeqRef.current) {
          setComputeProbeBusy(false);
        }
      }
    },
    [transport, pushToast],
  );

  const stopComputeProbe = useCallback(
    async (expectedCwd?: string) => {
      if (!transport) return;
      const cwd = activeCwdRef.current;
      if (!cwd) return;
      if (expectedCwd && expectedCwd !== cwd) {
        pushToast("工作区已切换，已取消停机操作", "warn");
        return;
      }
      const seq = ++computeProbeBusySeqRef.current;
      setComputeProbeBusy(true);
      try {
        const res = await transport.stopComputeProbe(cwd);
        if (activeCwdRef.current === cwd) setComputeProbe(res.snapshot);
        pushToast(res.message || (res.ok ? "已执行停机命令" : "停机执行异常"), res.ok ? "ok" : "warn");
      } catch (error) {
        pushToast(error instanceof Error ? error.message : "执行停机失败", "err");
      } finally {
        if (seq === computeProbeBusySeqRef.current) {
          setComputeProbeBusy(false);
        }
      }
    },
    [transport, pushToast],
  );

  const openJobsDrawer = useCallback(
    (jobId?: string) => {
      setDrawerTab("jobs");
      setDrawerOpen(true);
      if (jobId) {
        void selectJob(jobId);
      }
    },
    [selectJob],
  );

  const mergeArtifactDetail = (
    prev: ArtifactDetail | null,
    detail: ArtifactDetail,
  ): ArtifactDetail => {
    if (!prev || prev.id !== detail.id) return detail;
    if (detail.revision < prev.revision) return prev;
    return detail;
  };

  const upsertArtifactItem = (prev: ArtifactItem[], item: ArtifactItem): ArtifactItem[] => {
    const existing = prev.find((a) => a.id === item.id);
    if (existing && item.revision < existing.revision) return prev;
    const next = [item, ...prev.filter((a) => a.id !== item.id)];
    next.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    return next;
  };

  const refreshArtifacts = useCallback(
    async (batchId?: string | null) => {
      if (!transport) return;
      const cwd = activeCwdRef.current;
      if (!cwd) {
        setArtifacts([]);
        setArtifactBatches([]);
        setActiveArtifactId(null);
        activeArtifactIdRef.current = null;
        setActiveArtifactDetail(null);
        return;
      }
      const reqStartTick = artifactsTickRef.current;
      const listSeq = ++artifactsListReqSeqRef.current;
      const batchesSeq = ++artifactBatchesReqSeqRef.current;
      const queryBatchId = batchId !== undefined ? batchId : selectedArtifactBatchIdRef.current;
      setArtifactsLoading(true);
      try {
        const res = await transport.listArtifacts({
          cwd,
          ...(queryBatchId ? { batchId: queryBatchId, limit: 500 } : { limit: 200 }),
        });
        if (activeCwdRef.current !== cwd || listSeq !== artifactsListReqSeqRef.current) return;
        if (batchesSeq === artifactBatchesReqSeqRef.current) {
          setArtifactBatches(res.batches);
        }

        const nextBatchId =
          batchId !== undefined
            ? batchId
            : selectedArtifactBatchIdRef.current &&
                res.batches.some((b) => b.batchId === selectedArtifactBatchIdRef.current)
              ? selectedArtifactBatchIdRef.current
              : res.batches[0]?.batchId ?? null;
        if (nextBatchId !== selectedArtifactBatchIdRef.current) {
          setSelectedArtifactBatchId(nextBatchId);
          selectedArtifactBatchIdRef.current = nextBatchId;
          // 初次确定默认批次后按该批次全量加载（避免全局 limit 截断）
          if (!queryBatchId && nextBatchId) {
            const batchListSeq = ++artifactsListReqSeqRef.current;
            const batchRes = await transport.listArtifacts({ cwd, batchId: nextBatchId, limit: 500 });
            if (activeCwdRef.current !== cwd || batchListSeq !== artifactsListReqSeqRef.current) return;
            setArtifacts(batchRes.items.filter((item) => !deletedArtifactIdsRef.current.has(item.id)));
            return;
          }
        }

        setArtifacts((prev) => {
          const byId = new Map(prev.map((a) => [a.id, a]));
          const next: ArtifactItem[] = [];
          for (const item of res.items) {
            if (deletedArtifactIdsRef.current.has(item.id)) continue;
            const existing = byId.get(item.id);
            if (existing && existing.revision > item.revision) {
              next.push(existing);
            } else {
              next.push(item);
            }
            byId.delete(item.id);
          }
          for (const leftover of byId.values()) {
            if (leftover.cwd !== cwd || deletedArtifactIdsRef.current.has(leftover.id)) continue;
            if ((artifactWsTouchRef.current.get(leftover.id) ?? 0) > reqStartTick) {
              next.push(leftover);
            }
          }
          next.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
          return next;
        });

        const currentId = activeArtifactIdRef.current;
        if (currentId && res.items.some((a) => a.id === currentId)) {
          const detailSeq = ++artifactDetailReqSeqRef.current;
          void transport
            .getArtifact(currentId)
            .then((detail) => {
              if (
                activeCwdRef.current === cwd &&
                activeArtifactIdRef.current === currentId &&
                detailSeq === artifactDetailReqSeqRef.current
              ) {
                setActiveArtifactDetail((prev) => mergeArtifactDetail(prev, detail));
              }
            })
            .catch(() => {});
        }
      } catch {
        /* 静默保留现有列表 */
      } finally {
        if (listSeq === artifactsListReqSeqRef.current) {
          setArtifactsLoading(false);
        }
      }
    },
    [transport],
  );

  const selectArtifactBatch = useCallback(
    async (batchId: string | null) => {
      setSelectedArtifactBatchId(batchId);
      selectedArtifactBatchIdRef.current = batchId;
      await refreshArtifacts(batchId);
    },
    [refreshArtifacts],
  );

  const selectArtifact = useCallback(
    async (id: string | null) => {
      const reqSeq = ++artifactDetailReqSeqRef.current;
      if (!transport || !id) {
        activeArtifactIdRef.current = null;
        setActiveArtifactId(null);
        setActiveArtifactDetail(null);
        return;
      }
      activeArtifactIdRef.current = id;
      setActiveArtifactId(id);
      const cwd = activeCwdRef.current;
      if (!cwd) return;
      try {
        const detail = await transport.getArtifact(id);
        if (activeArtifactIdRef.current !== id || reqSeq !== artifactDetailReqSeqRef.current) return;
        if (activeCwdRef.current !== cwd || detail.cwd !== cwd) return;
        setActiveArtifactDetail((prev) => mergeArtifactDetail(prev, detail));
      } catch (error) {
        if (reqSeq === artifactDetailReqSeqRef.current) {
          pushToast(error instanceof Error ? error.message : "读取产物详情失败", "warn");
        }
      }
    },
    [transport, pushToast],
  );

  const reviewArtifact = useCallback(
    async (id: string, body: ArtifactReviewRequest, expectedCwd?: string) => {
      if (!transport) return null;
      const cwd = activeCwdRef.current;
      if (expectedCwd && cwd !== expectedCwd) {
        pushToast("工作区已切换，已取消提交评审", "warn");
        return null;
      }
      setArtifactsBusy(true);
      try {
        const detail = await transport.reviewArtifact(id, body);
        artifactWsTouchRef.current.set(detail.id, ++artifactsTickRef.current);
        if (!activeCwdRef.current || detail.cwd === activeCwdRef.current) {
          setArtifacts((prev) => upsertArtifactItem(prev, detail));
          if (activeArtifactIdRef.current === detail.id) {
            setActiveArtifactDetail((prev) => mergeArtifactDetail(prev, detail));
          }
          void refreshArtifacts(selectedArtifactBatchIdRef.current);
        }
        return detail;
      } catch (error) {
        pushToast(error instanceof Error ? error.message : "提交评审失败", "err");
        return null;
      } finally {
        setArtifactsBusy(false);
      }
    },
    [transport, pushToast, refreshArtifacts],
  );

  const pinArtifact = useCallback(
    async (id: string, pinned: boolean, expectedCwd?: string) => {
      if (!transport) return null;
      const cwd = activeCwdRef.current;
      if (expectedCwd && cwd !== expectedCwd) {
        pushToast("工作区已切换，已取消星标操作", "warn");
        return null;
      }
      setArtifactsBusy(true);
      try {
        const detail = await transport.pinArtifact(id, pinned);
        artifactWsTouchRef.current.set(detail.id, ++artifactsTickRef.current);
        if (!activeCwdRef.current || detail.cwd === activeCwdRef.current) {
          setArtifacts((prev) => upsertArtifactItem(prev, detail));
          if (activeArtifactIdRef.current === detail.id) {
            setActiveArtifactDetail((prev) => mergeArtifactDetail(prev, detail));
          }
          void refreshArtifacts(selectedArtifactBatchIdRef.current);
        }
        return detail;
      } catch (error) {
        pushToast(error instanceof Error ? error.message : "更新定稿标记失败", "err");
        return null;
      } finally {
        setArtifactsBusy(false);
      }
    },
    [transport, pushToast, refreshArtifacts],
  );

  const deleteArtifact = useCallback(
    async (id: string, expectedCwd?: string) => {
      if (!transport) return false;
      const cwd = activeCwdRef.current;
      if (expectedCwd && cwd !== expectedCwd) {
        pushToast("工作区已切换，已取消删除", "warn");
        return false;
      }
      setArtifactsBusy(true);
      try {
        await transport.deleteArtifact(id);
        deletedArtifactIdsRef.current.add(id);
        artifactsListReqSeqRef.current += 1;
        artifactBatchesReqSeqRef.current += 1;
        setArtifacts((prev) => prev.filter((a) => a.id !== id));
        if (activeArtifactIdRef.current === id) {
          activeArtifactIdRef.current = null;
          setActiveArtifactId(null);
          setActiveArtifactDetail(null);
        }
        void refreshArtifacts(selectedArtifactBatchIdRef.current);
        pushToast("已从评审台移除（保留原图）", "ok");
        return true;
      } catch (error) {
        pushToast(error instanceof Error ? error.message : "移除产物失败", "err");
        return false;
      } finally {
        setArtifactsBusy(false);
      }
    },
    [transport, pushToast, refreshArtifacts],
  );

  const discoverArtifacts = useCallback(
    async (expectedCwd?: string) => {
      if (!transport) return null;
      const cwd = activeCwdRef.current;
      if (!cwd || (expectedCwd && expectedCwd !== cwd)) return null;
      const seq = ++artifactDiscoverSeqRef.current;
      setArtifactDiscovering(true);
      try {
        const res = await transport.discoverArtifacts(cwd);
        if (activeCwdRef.current !== cwd || seq !== artifactDiscoverSeqRef.current) return null;
        setDiscoveredArtifactDirs(res.dirs);
        setArtifactDiscoverSummary({
          totalUnregistered: res.totalUnregistered,
          totalUpdated: res.totalUpdated,
          truncated: res.truncated,
        });
        return res;
      } catch {
        return null;
      } finally {
        if (seq === artifactDiscoverSeqRef.current) {
          setArtifactDiscovering(false);
        }
      }
    },
    [transport],
  );

  const dismissArtifactDiscover = useCallback(() => {
    setArtifactDiscoverDismissed(true);
  }, []);

  const importArtifactsDir = useCallback(
    async (
      dir: string,
      options?: { batchId?: string; batchTitle?: string; expectedCwd?: string },
    ) => {
      if (!transport) return null;
      const cwd = activeCwdRef.current;
      if (!cwd) {
        pushToast("请先打开工作区", "warn");
        return null;
      }
      if (options?.expectedCwd && cwd !== options.expectedCwd) {
        pushToast("工作区已切换，已取消导入", "warn");
        return null;
      }
      const trimmedDir = dir.trim();
      if (!trimmedDir) {
        pushToast("请输入要导入的相对目录", "warn");
        return null;
      }
      setArtifactsBusy(true);
      try {
        const res = await transport.importArtifactsDir({
          cwd,
          dir: trimmedDir,
          batchId: options?.batchId,
          batchTitle: options?.batchTitle,
          sessionId: activeSession?.id ?? null,
        });
        if (activeCwdRef.current === cwd) {
          await refreshArtifacts(res.batchId);
          void discoverArtifacts(cwd);
        }
        pushToast(
          `导入完成：新增 ${res.importedCount}，更新 ${res.updatedCount}，跳过 ${res.skippedCount}`,
          "ok",
        );
        return res;
      } catch (error) {
        pushToast(error instanceof Error ? error.message : "导入目录失败", "err");
        return null;
      } finally {
        setArtifactsBusy(false);
      }
    },
    [transport, activeSession?.id, pushToast, refreshArtifacts, discoverArtifacts],
  );

  const dispatchArtifactRework = useCallback(
    async (
      body: Omit<ArtifactReworkDispatchRequest, "cwd" | "sessionId"> & {
        cwd?: string;
        sessionId?: string;
      },
      expectedCwd?: string,
    ) => {
      if (!transport) return null;
      const cwd = body.cwd ?? activeCwdRef.current;
      const sessionId = body.sessionId ?? activeSession?.id;
      if (!cwd || !sessionId) {
        pushToast("请先打开会话后再派发返工", "warn");
        return null;
      }
      if (expectedCwd && cwd !== expectedCwd) {
        pushToast("工作区已切换，已取消派发返工", "warn");
        return null;
      }
      setArtifactsBusy(true);
      try {
        const res = await transport.dispatchArtifactRework({
          ...body,
          cwd,
          sessionId,
        });
        pushToast(
          res.delivery === "follow_up" ? "已加入当前对话队列" : "已发给 Agent 返工",
          "ok",
        );
        return res;
      } catch (error) {
        pushToast(error instanceof Error ? error.message : "派发返工失败", "err");
        return null;
      } finally {
        setArtifactsBusy(false);
      }
    },
    [transport, activeSession?.id, pushToast],
  );

  const openArtifactsDrawer = useCallback(
    (batchId?: string | null) => {
      setDrawerTab("artifacts");
      setDrawerOpen(true);
      if (batchId !== undefined) {
        setSelectedArtifactBatchId(batchId);
        selectedArtifactBatchIdRef.current = batchId;
      }
      void refreshArtifacts(batchId);
    },
    [refreshArtifacts],
  );

  const openArtifactStudio = useCallback(
    (artifactId?: string | null, batchId?: string | null) => {
      if (batchId !== undefined) {
        setSelectedArtifactBatchId(batchId);
        selectedArtifactBatchIdRef.current = batchId;
      }
      setArtifactStudioOpen(true);
      void refreshArtifacts(batchId);
      if (artifactId) {
        void selectArtifact(artifactId);
      }
    },
    [refreshArtifacts, selectArtifact],
  );

  const closeArtifactStudio = useCallback(() => {
    setArtifactStudioOpen(false);
  }, []);

  useEffect(() => {
    if (!transport) return;
    artifactsListReqSeqRef.current += 1;
    artifactBatchesReqSeqRef.current += 1;
    artifactDetailReqSeqRef.current += 1;
    artifactDiscoverSeqRef.current += 1;
    deletedArtifactIdsRef.current.clear();
    artifactWsTouchRef.current.clear();
    artifactBatchesRefreshRef.current = { inFlight: false, pending: false, cwd: null };
    setArtifacts([]);
    setArtifactBatches([]);
    setDiscoveredArtifactDirs([]);
    setArtifactDiscoverSummary({ totalUnregistered: 0, totalUpdated: 0, truncated: false });
    setArtifactDiscoverDismissed(false);
    setSelectedArtifactBatchId(null);
    selectedArtifactBatchIdRef.current = null;
    setActiveArtifactId(null);
    activeArtifactIdRef.current = null;
    setActiveArtifactDetail(null);
    setArtifactStudioOpen(false);
    void refreshArtifacts(null);
  }, [transport, activeSession?.cwd, refreshArtifacts]);

  useEffect(() => {
    if (!transport || drawerTab !== "artifacts" || !drawerOpen) return;
    void refreshArtifacts(selectedArtifactBatchIdRef.current);
    void discoverArtifacts(activeCwdRef.current ?? undefined);
  }, [transport, drawerTab, drawerOpen, refreshArtifacts, discoverArtifacts]);

  useEffect(() => {
    if (!transport || !artifactStudioOpen) return;
    void discoverArtifacts(activeCwdRef.current ?? undefined);
  }, [transport, artifactStudioOpen, discoverArtifacts]);

  const discardChange = useCallback(
    async (path: string) => {
      if (!transport) return;
      const cwd = activeSession?.cwd ?? "";
      try {
        const result = await transport.discardGitChange({ cwd, path });
        setChanges((prev) => {
          const next = prev.filter((file) => file.path !== path);
          setSelectedChangePath((selected) => {
            if (selected !== path) return selected;
            return next[0]?.path ?? null;
          });
          return next;
        });
        pushToast(`已回滚：${path}`, "warn", () => {
          void (async () => {
            await transport.undoDiscard(cwd, result.backupId);
            await refreshGit(cwd);
            pushToast("已撤销回滚");
          })();
        });
      } catch (error) {
        pushToast(error instanceof Error ? error.message : "回滚失败", "err");
      }
    },
    [transport, activeSession, pushToast, refreshGit],
  );

  const selectFile = useCallback(
    async (rel: string) => {
      const activeSession = activeSessionRef.current;
      if (!transport || !activeSession) return;
      try {
        setFilePreview(await transport.readFsFile(activeSession.cwd, rel));
      } catch (error) {
        pushToast(error instanceof Error ? error.message : "读取文件失败", "err");
      }
    },
    [transport, pushToast],
  );

  const selectUploadFile = useCallback(
    async (sessionId: string, id: string) => {
      if (!transport) return;
      try {
        setFilePreview(await transport.readUploadFile(sessionId, id));
      } catch (error) {
        pushToast(error instanceof Error ? error.message : "读取上传文件失败", "err");
      }
    },
    [transport, pushToast],
  );

  const updateAttachment = useCallback(
    (
      id: string,
      patch:
        | Partial<Extract<PendingAttachment, { kind: "file" }>>
        | Partial<Extract<PendingAttachment, { kind: "image" }>>,
    ) => {
      setComposerAttachments((prev) =>
        prev.map((item) => {
          if (item.id !== id) return item;
          if (item.kind === "file") {
            return { ...item, ...(patch as Partial<Extract<PendingAttachment, { kind: "file" }>>) };
          }
          return { ...item, ...(patch as Partial<Extract<PendingAttachment, { kind: "image" }>>) };
        }),
      );
    },
    [],
  );

  const removeAttachment = useCallback(
    (id: string) => {
      setComposerAttachments((prev) => {
        const target = prev.find((item) => item.id === id);
        if (target?.uploaded && transport) {
          void transport.deleteUpload(target.uploaded.sessionId, target.uploaded.id).catch(() => {});
        }
        return prev.filter((item) => item.id !== id);
      });
    },
    [transport],
  );

  /* ------------------------------ Lightbox ------------------------------ */

  const markImageFailed = useCallback((src: string) => {
    failedImageUrlsRef.current.add(src);
    if (!lightboxRef.current.open || !lightboxRef.current.items.some((item) => item.src === src)) return;
    setLightbox((prev) => {
      const items = prev.items.filter((item) => item.src !== src);
      if (!prev.open || items.length === prev.items.length) return prev;
      const selected = items.indexOf(prev.items[prev.index]!);
      return {
        open: items.length > 0,
        items,
        index: selected >= 0 ? selected : Math.max(0, Math.min(prev.index, items.length - 1)),
      };
    });
  }, []);

  const openLightbox = useCallback((items: LightboxImage[], index: number) => {
    setLightbox({ open: true, items, index });
  }, []);

  const openSessionLightbox = useCallback(
    (targetSrc: string, fallbackItems?: LightboxImage[], fallbackIndex = 0) => {
      const sessionImages = collectSessionImages(
        messagesRef.current,
        activeSessionRef.current?.cwd ?? null,
        transport,
        failedImageUrlsRef.current,
      );
      const idx = sessionImages.findIndex((item) => item.src === targetSrc);
      if (idx >= 0 && sessionImages.length > 0) {
        setLightbox({ open: true, items: sessionImages, index: idx });
        return;
      }
      if (fallbackItems && fallbackItems.length > 0) {
        setLightbox({
          open: true,
          items: fallbackItems,
          index: Math.max(0, Math.min(fallbackItems.length - 1, fallbackIndex)),
        });
      }
    },
    [transport],
  );

  const setLightboxIndex = useCallback((index: number) => {
    setLightbox((prev) => {
      if (prev.items.length === 0) return prev;
      return { ...prev, index: Math.max(0, Math.min(prev.items.length - 1, index)) };
    });
  }, []);

  const closeLightbox = useCallback(() => {
    setLightbox((prev) => ({ ...prev, open: false }));
  }, []);

  const shiftLightbox = useCallback((delta: number) => {
    setLightbox((prev) => {
      if (prev.items.length === 0) return prev;
      const nextIndex = (prev.index + delta + prev.items.length) % prev.items.length;
      return { ...prev, index: nextIndex };
    });
  }, []);

  /* ------------------------------ 管理面 ------------------------------ */

  const refreshProviders = useCallback(async () => {
    if (!transport) return;
    const data = await transport.listProviders();
    setProviders(data.providers);
    setSelectedModelId(data.defaultModelId ?? data.providers[0]?.models[0]?.id ?? null);
  }, [transport]);

  const refreshExtensions = useCallback(async () => {
    if (!transport) return;
    setExtensions(await transport.listExtensions());
  }, [transport]);

  const refreshSchedules = useCallback(async () => {
    if (!transport) return;
    setScheduleItems(await transport.listSchedules());
  }, [transport]);

  const refreshPanels = useCallback(async () => {
    if (!transport) return;
    try {
      const next = await transport.listPanels(activeSessionRef.current?.cwd);
      setPanels(next);
      setActivePanelId((prev) => (prev && next.some((p) => p.id === prev) ? prev : (next[0]?.id ?? null)));
    } catch {
      /* 忽略面板列表加载失败 */
    }
  }, [transport]);

  useEffect(() => {
    if (!transport) return;
    void refreshPanels();
  }, [transport, activeSession?.cwd, refreshPanels]);

  const openPanel = useCallback((panelId: string) => {
    setAdHocPanel(null);
    setActivePanelId(panelId);
    setDrawerTab("panel");
    setDrawerOpen(true);
    if (typeof window !== "undefined" && window.innerWidth <= 960) {
      setSidebarOpen(false);
    }
  }, []);

  const clearAdHocPanel = useCallback(() => {
    setAdHocPanel(null);
  }, []);

  const openToolUiPanel = useCallback(
    (tool: ToolExecutionItem) => {
      const ref = tool.uiResource;
      if (!ref || !ref.uri.startsWith("ui://")) return;
      const matched = panelsRef.current.find(
        (p) =>
          p.entryKind === "mcpApp" &&
          p.resourceUri === ref.uri &&
          (!ref.serverName || p.mcpServer === ref.serverName),
      );
      if (matched) {
        setAdHocPanel({
          id: matched.id,
          title: ref.title ?? matched.title,
          mcpServer: matched.mcpServer ?? ref.serverName ?? "",
          resourceUri: ref.uri,
          toolInput: tool.args,
          toolResult: tool.output,
          cwd: matched.cwd ?? activeSessionRef.current?.cwd,
        });
        setActivePanelId(matched.id);
      } else if (ref.serverName) {
        setAdHocPanel({
          id: `tool:${ref.serverName}:${ref.uri}`,
          title: ref.title ?? tool.toolName,
          mcpServer: ref.serverName,
          resourceUri: ref.uri,
          toolInput: tool.args,
          toolResult: tool.output,
          cwd: activeSessionRef.current?.cwd,
        });
      } else {
        pushToast("未找到对应的 MCP 服务", "warn");
        return;
      }
      setDrawerTab("panel");
      setDrawerOpen(true);
      if (typeof window !== "undefined" && window.innerWidth <= 960) {
        setSidebarOpen(false);
      }
    },
    [pushToast],
  );

  const openRewindModal = useCallback((entryId: string | null = null) => {
    setRewindModalState({ open: true, entryId });
  }, []);

  const closeRewindModal = useCallback(() => {
    setRewindModalState({ open: false, entryId: null });
  }, []);

  const previewRewind = useCallback(
    async (sessionId: string, entryId: string) => {
      if (!transport) throw new Error("连接未就绪");
      return await transport.previewRewind(sessionId, entryId);
    },
    [transport],
  );

  const undoRewind = useCallback(
    async (sessionId: string, undoToken: string) => {
      if (!transport) return;
      try {
        const res = await transport.undoRewind(sessionId, undoToken);
        setSessions((prev) => prev.map((s) => (s.id === res.session.id ? res.session : s)));
        if (activeSessionRef.current?.id === sessionId) {
          await refreshActiveHistory(sessionId);
          if (res.session.cwd) void refreshGit(res.session.cwd);
        }
        pushToast(res.restoredCode ? "已撤销回滚，对话与代码已恢复" : "已撤销回滚，对话已恢复");
      } catch (err) {
        pushToast(err instanceof Error ? err.message : "撤销回滚失败", "err");
      }
    },
    [transport, refreshActiveHistory, refreshGit, pushToast],
  );

  const executeRewind = useCallback(
    async (sessionId: string, entryId: string, mode: RewindMode) => {
      if (!transport) throw new Error("连接未就绪");
      const res = await transport.rewindSession(sessionId, entryId, mode);
      clearSessionRun(sessionId);
      setStreamingStatus("idle");
      setSessions((prev) => prev.map((s) => (s.id === res.session.id ? res.session : s)));
      if (activeSessionRef.current?.id === sessionId) {
        await refreshActiveHistory(sessionId);
        if (res.session.cwd) void refreshGit(res.session.cwd);
        const { files, bodyText } = parseUploadedFilesFromMessage(res.restoredText);
        setComposerText(bodyText);
        const restoredAtts: PendingAttachment[] = [];
        files.forEach((f, idx) => {
          const isImg = f.mimeType.startsWith("image/");
          const uploaded: UploadedFileItem = {
            id: f.uploadId,
            sessionId: f.sessionId,
            name: f.name,
            path: f.path,
            sizeBytes: 0,
            mimeType: f.mimeType,
            createdAt: new Date().toISOString(),
          };
          if (isImg) {
            const matchedImg = res.restoredImages[idx];
            restoredAtts.push({
              id: `rewind-img-${f.uploadId}-${idx}`,
              kind: "image",
              name: f.name,
              sizeBytes: 0,
              attachment: matchedImg ?? {
                type: "image",
                mimeType: f.mimeType,
                data: transport.rawUploadUrl(f.sessionId, f.uploadId),
              },
              uploaded,
              uploadStatus: "ready",
              uploadProgress: 100,
            });
          } else {
            restoredAtts.push({
              id: `rewind-file-${f.uploadId}-${idx}`,
              kind: "file",
              name: f.name,
              sizeBytes: 0,
              mimeType: f.mimeType,
              status: "ready",
              progress: 100,
              uploaded,
            });
          }
        });
        if (restoredAtts.length === 0 && res.restoredImages.length > 0) {
          res.restoredImages.forEach((img, idx) => {
            restoredAtts.push({
              id: `rewind-raw-${Date.now()}-${idx}`,
              kind: "image",
              name: `附件图片 ${idx + 1}`,
              sizeBytes: 0,
              attachment: img,
            });
          });
        }
        setComposerAttachments(restoredAtts);
      }
      pushToast(
        res.restoredCode ? "已回滚对话与代码，原内容已填回输入框" : "已回滚对话，原内容已填回输入框",
        "warn",
        () => void undoRewind(sessionId, res.undoToken),
      );
      return res;
    },
    [transport, clearSessionRun, refreshActiveHistory, refreshGit, pushToast, undoRewind],
  );

  const abortSwarmAgent = useCallback(
    async (agentId: string) => {
      const sid = activeSessionRef.current?.id;
      if (!transport || !sid) return;
      try {
        const snapshot = await transport.abortSwarmAgent(sid, agentId);
        if (activeSessionRef.current?.id === sid) {
          liveSwarmEpochRef.current += 1;
          setSessionSwarm((prev) => (prev && snapshot.revision < prev.revision ? prev : snapshot));
        }
        pushToast("已中止子代理", "warn");
      } catch (err) {
        pushToast(err instanceof Error ? err.message : "中止子代理失败", "err");
      }
    },
    [transport, pushToast],
  );

  const prefillComposer = useCallback((text: string) => {
    setComposerText((prev) => (prev.trim() ? `${prev}\n${text}` : text));
    requestAnimationFrame(() => {
      document.querySelector<HTMLTextAreaElement>(".composer-textarea")?.focus({ preventScroll: true });
    });
  }, []);

  const respondUi = useCallback(
    async (
      request: ExtensionUiRequest,
      response: { value?: string; confirmed?: boolean; cancelled?: boolean },
    ) => {
      if (!transport || !activeSession) return;
      const sessionId = activeSession.id;
      await transport.respondExtensionUi(sessionId, request.id, response);
      if (activeSessionRef.current?.id === sessionId) {
        setPendingUi((prev) => prev.filter((item) => item.id !== request.id));
      }
    },
    [transport, activeSession],
  );

  /* ------------------------------ 指标与档位 ------------------------------ */

  const setTier = useCallback(
    async (input: MemoryTier | MemoryPolicyUpdateRequest) => {
      if (!transport) return;
      const next = await transport.setMemoryTier(input);
      setMetrics(next);
      const label =
        next.memoryTier === "custom"
          ? `自定义：${next.maxWorkers} 进程 · ${next.idleTtlSec} 秒`
          : next.memoryTier === "low"
            ? "1GB 低配"
            : next.memoryTier === "standard"
              ? "4GB 标准"
              : "16GB 高配";
      pushToast(next.memoryTier === "custom" ? `已设为${label}` : `已切换档位：${label}`);
    },
    [transport, pushToast],
  );

  const LAST_SEEN_VERSION_KEY = "pi-codex-webui:last-seen-version";

  const compareSemverClient = (a: string, b: string): number => {
    const parse = (raw: string) => {
      const m = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/.exec(
        raw.trim(),
      );
      if (!m) return null;
      return { core: [BigInt(m[1]!), BigInt(m[2]!), BigInt(m[3]!)], pre: m[4]?.split(".") ?? null };
    };
    const left = parse(a);
    const right = parse(b);
    if (!left || !right) return 0;
    for (let i = 0; i < 3; i += 1) {
      if (left.core[i] !== right.core[i]) return left.core[i]! > right.core[i]! ? 1 : -1;
    }
    if (!left.pre || !right.pre) return Number(!left.pre) - Number(!right.pre);
    for (let i = 0; i < Math.min(left.pre.length, right.pre.length); i += 1) {
      const x = left.pre[i]!;
      const y = right.pre[i]!;
      if (x === y) continue;
      const nx = /^\d+$/.test(x);
      const ny = /^\d+$/.test(y);
      if (nx !== ny) return nx ? -1 : 1;
      return (nx ? BigInt(x) > BigInt(y) : x > y) ? 1 : -1;
    }
    return Math.sign(left.pre.length - right.pre.length);
  };

  const openReleaseNotesModal = useCallback(async () => {
    if (!transport) return;
    try {
      const note = await transport.getCurrentReleaseNote();
      setReleaseNoteModal((prev) => ({
        open: true,
        note,
        needsReload: prev.needsReload && prev.note?.version === note.version,
      }));
    } catch {
      pushToast("读取更新说明失败", "warn");
    }
  }, [transport, pushToast]);

  const dismissReleaseNotesModal = useCallback(() => {
    setReleaseNoteModal((prev) => {
      const version = prev.note?.version ?? seenSessionVersionRef.current;
      if (version) {
        try {
          window.localStorage.setItem(LAST_SEEN_VERSION_KEY, version.replace(/^v/, ""));
        } catch {
          /* 忽略存储受限 */
        }
      }
      return { ...prev, open: false };
    });
  }, []);

  const openAnalyticsModal = useCallback(() => setAnalyticsOpen(true), []);
  const closeAnalyticsModal = useCallback(() => setAnalyticsOpen(false), []);

  const handleVersionCheck = useCallback(
    (nextVersionRaw: string) => {
      if (!transport || !nextVersionRaw) return;
      const nextVersion = nextVersionRaw.replace(/^v/, "");
      const prevSessionVersion = seenSessionVersionRef.current;

      // 标签页运行期间检测到服务端升级（热更新重启完成）
      if (prevSessionVersion && compareSemverClient(nextVersion, prevSessionVersion) > 0) {
        seenSessionVersionRef.current = nextVersion;
        if (releaseNotePromptedVersionRef.current === nextVersion) return;
        releaseNotePromptedVersionRef.current = nextVersion;
        void transport
          .getCurrentReleaseNote()
          .then((note) => {
            const matched = note.version.replace(/^v/, "") === nextVersion;
            setReleaseNoteModal({
              open: true,
              note: matched
                ? { ...note, previousVersion: note.previousVersion ?? prevSessionVersion }
                : {
                    version: nextVersion,
                    previousVersion: prevSessionVersion,
                    title: `v${nextVersion}`,
                    notes: `服务已升级至 v${nextVersion}，刷新页面即可应用最新界面。`,
                    releaseUrl: null,
                    publishedAt: null,
                    source: "fallback",
                  },
              needsReload: true,
            });
          })
          .catch(() => {
            setReleaseNoteModal({
              open: true,
              note: {
                version: nextVersion,
                previousVersion: prevSessionVersion,
                title: `v${nextVersion}`,
                notes: `服务已升级至 v${nextVersion}，刷新页面即可应用最新界面。`,
                releaseUrl: null,
                publishedAt: null,
                source: "fallback",
              },
              needsReload: true,
            });
          });
        return;
      }

      if (prevSessionVersion && !initialReleaseCheckPendingRef.current) return;
      seenSessionVersionRef.current = nextVersion;

      let storedVersion: string | null = null;
      try {
        storedVersion = window.localStorage.getItem(LAST_SEEN_VERSION_KEY);
      } catch {
        storedVersion = null;
      }

      if (storedVersion) {
        initialReleaseCheckPendingRef.current = false;
        if (compareSemverClient(nextVersion, storedVersion) > 0) {
          if (releaseNotePromptedVersionRef.current === nextVersion) return;
          releaseNotePromptedVersionRef.current = nextVersion;
          void transport
            .getCurrentReleaseNote()
            .then((note) => {
              setReleaseNoteModal({
                open: true,
                note: {
                  ...note,
                  previousVersion: note.previousVersion ?? storedVersion?.replace(/^v/, "") ?? null,
                },
                needsReload: false,
              });
            })
            .catch(() => {});
        }
        return;
      }

      // 全新浏览器：仅当刚完成内置热更新（installedRelease.version === nextVersion）时弹出一次；
      // 若请求失败，保持待重试状态，下次健康轮询继续核查，不提前写入已读版本。
      initialReleaseCheckPendingRef.current = true;
      void transport
        .getWebUiUpdateStatus()
        .then((status) => {
          initialReleaseCheckPendingRef.current = false;
          const installed = status.installedRelease;
          if (installed && installed.version.replace(/^v/, "") === nextVersion) {
            if (releaseNotePromptedVersionRef.current === nextVersion) return;
            releaseNotePromptedVersionRef.current = nextVersion;
            setReleaseNoteModal({ open: true, note: installed, needsReload: false });
          } else {
            try {
              window.localStorage.setItem(LAST_SEEN_VERSION_KEY, nextVersion);
            } catch {
              /* 忽略存储受限 */
            }
          }
        })
        .catch(() => {
          /* 保持 initialReleaseCheckPendingRef 为 true，等待下次轮询重试 */
        });
    },
    [transport],
  );

  const refreshHealth = useCallback(async () => {
    if (!transport) return;
    try {
      const nextHealth = await transport.getHealth();
      setHealth({
        piAvailable: nextHealth.piAvailable,
        piVersion: nextHealth.piVersion,
        piMinVersion: nextHealth.piMinVersion,
        piCompatible: nextHealth.piCompatible,
        piReason: nextHealth.piReason,
        version: nextHealth.version,
      });
      handleVersionCheck(nextHealth.version);
    } catch {
      /* 忽略刷新异常 */
    }
  }, [transport, handleVersionCheck]);

  useEffect(() => {
    if (!transport) return;
    let cancelled = false;
    const load = async () => {
      try {
        const [nextMetrics, nextHealth] = await Promise.all([
          transport.getSystemMetrics(),
          transport.getHealth(),
        ]);
        if (cancelled) return;
        setMetrics(nextMetrics);
        setHealth({
          piAvailable: nextHealth.piAvailable,
          piVersion: nextHealth.piVersion,
          piMinVersion: nextHealth.piMinVersion,
          piCompatible: nextHealth.piCompatible,
          piReason: nextHealth.piReason,
          version: nextHealth.version,
        });
        handleVersionCheck(nextHealth.version);
      } catch {
        /* 忽略轮询异常 */
      }
    };
    void load();
    const timer = setInterval(() => void load(), 5000);
    return () => {
      cancelled = true;
      clearInterval(timer);
    };
  }, [transport, handleVersionCheck]);

  const activeCwd = activeSession?.cwd ?? null;
  const isBusy = streamingStatus === "running" || streamingStatus === "compacting";
  const chatActionsValue = useMemo<ChatActionsState | null>(
    () =>
      transport && {
        transport,
        isLiveReveal,
        sendPrompt,
        forkSessionAt,
        pushToast,
        setDrawerTab,
        setDrawerOpen,
        selectFile,
        selectUploadFile,
        openSessionLightbox,
        markImageFailed,
        toggleProcess,
        openToolUiPanel,
        abortSwarmAgent,
        openRewindModal,
        activeCwd,
        isBusy,
      },
    [
      transport,
      isLiveReveal,
      sendPrompt,
      forkSessionAt,
      pushToast,
      setDrawerTab,
      setDrawerOpen,
      selectFile,
      selectUploadFile,
      openSessionLightbox,
      markImageFailed,
      toggleProcess,
      openToolUiPanel,
      abortSwarmAgent,
      openRewindModal,
      activeCwd,
      isBusy,
    ],
  );
  const value = useMemo<AppState>(
    () => ({
      theme,
      themePreference,
      setThemePreference: setPreference,
      toggleTheme,

      sidebarOpen,
      drawerOpen,
      drawerWidth,
      setDrawerWidth,
      toggleSidebar: () => setSidebarOpen((prev) => !prev),
      setSidebarOpen,
      toggleDrawer: () => setDrawerOpen((prev) => !prev),
      setDrawerOpen,
      drawerTab,
      setDrawerTab,
      diffMode,
      setDiffMode,

      connectionState,
      subscribedId,
      reconnectBanner,
      health,
      refreshHealth,
      releaseNoteModal,
      openReleaseNotesModal,
      dismissReleaseNotesModal,
      analyticsOpen,
      openAnalyticsModal,
      closeAnalyticsModal,

      metrics,
      setTier,

      workspaces,
      sessions,
      activeSessionId,
      activeSession,
      selectSession,
      loadMoreSessions,
      createSession,
      forkSessionAt,
      cloneSession,
      renameSession,
      deleteSession,
      addWorkspace,
      removeWorkspace,
      renameWorkspace,

      isLiveReveal,
      messages: previousId.current === activeSessionId ? messages : [],
      setMessages,
      patchStreamingMessage,
      processUi,
      toggleProcess,
      setProcessOpen,
      streamingStatus,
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
      compactionReason,
      sessionContextUsage,
      compactionConfig,
      handoffConfig,
      sessionHandoff,
      handoffIncoming,
      handoffOutgoing,
      permissionMode,
      recentError,
      activeThinkingLevel,
      activeModelId,
      orchestratorConfig,
      orchestratorState,
      sessionLatestPlan,
      sessionSwarm,
      abortSwarmAgent,
      checkpointEntryIds,
      rewindModalState,
      openRewindModal,
      closeRewindModal,
      previewRewind,
      executeRewind,
      undoRewind,

      widgets,
      statusItems,
      composerText,
      setComposerText,
      composerAttachments,
      addAttachment: (item) => setComposerAttachments((prev) => [...prev, item]),
      updateAttachment,
      removeAttachment,
      draftBySession,
      queue,
      sendPrompt,
      stopGeneration,
      clearQueue,
      compactContext,
      updateCompactionConfig,
      updateHandoffConfig,
      cancelHandoff,
      proceedHandoff,
      updatePermissionMode,
      updateOrchestratorConfig,
      selectOrchestrator,
      setModel,
      setThinkingLevel,

      changes,
      selectedChangePath,
      setSelectedChangePath,
      refreshGit,
      discardChange,
      filePreview,
      selectFile,
      selectUploadFile,

      jobs,
      activeJobDetail,
      selectedJobId,
      computeProbe,
      computeProbeCandidates,
      computeProbeDiscovering,
      jobsLoading,
      computeProbeBusy,
      refreshJobs,
      selectJob,
      cancelJob,
      retryJob,
      notifyJobToSession,
      refreshComputeProbe,
      discoverComputeProbes,
      connectComputeCandidate,
      saveComputeProbeConfig,
      checkComputeProbe,
      stopComputeProbe,
      openJobsDrawer,

      artifacts,
      artifactBatches,
      discoveredArtifactDirs,
      artifactDiscoverSummary,
      artifactDiscovering,
      artifactDiscoverDismissed,
      dismissArtifactDiscover,
      discoverArtifacts,
      selectedArtifactBatchId,
      activeArtifactId,
      activeArtifactDetail,
      artifactStudioOpen,
      artifactsLoading,
      artifactsBusy,
      refreshArtifacts,
      selectArtifactBatch,
      selectArtifact,
      reviewArtifact,
      pinArtifact,
      deleteArtifact,
      importArtifactsDir,
      dispatchArtifactRework,
      openArtifactsDrawer,
      openArtifactStudio,
      closeArtifactStudio,

      lightbox,
      sessionImages: lightbox.open ? lightbox.items : [],
      markImageFailed,
      openLightbox,
      openSessionLightbox,
      setLightboxIndex,
      closeLightbox,
      shiftLightbox,

      providers,
      selectedModelId,
      extensions,
      scheduleItems,
      panels,
      activePanelId,
      adHocPanel,
      refreshProviders,
      refreshExtensions,
      refreshSchedules,
      refreshPanels,
      openPanel,
      openToolUiPanel,
      setActivePanelId,
      clearAdHocPanel,
      prefillComposer,

      pendingUi,
      respondUi,

      toasts,
      pushToast,
      dismissToast,

      transport: transport as CodexTransport,
    }),
    [
      theme,
      themePreference,
      setPreference,
      toggleTheme,
      sidebarOpen,
      drawerOpen,
      drawerWidth,
      setDrawerWidth,
      drawerTab,
      diffMode,
      connectionState,
      subscribedId,
      reconnectBanner,
      health,
      refreshHealth,
      releaseNoteModal,
      openReleaseNotesModal,
      dismissReleaseNotesModal,
      analyticsOpen,
      openAnalyticsModal,
      closeAnalyticsModal,
      metrics,
      setTier,
      workspaces,
      sessions,
      activeSessionId,
      activeSession,
      selectSession,
      loadMoreSessions,
      createSession,
      forkSessionAt,
      cloneSession,
      renameSession,
      deleteSession,
      addWorkspace,
      removeWorkspace,
      renameWorkspace,
      messages,
      setMessages,
      patchStreamingMessage,
      processUi,
      toggleProcess,
      setProcessOpen,
      streamingStatus,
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
      compactionReason,
      sessionContextUsage,
      compactionConfig,
      handoffConfig,
      sessionHandoff,
      handoffIncoming,
      handoffOutgoing,
      permissionMode,
      recentError,
      activeThinkingLevel,
      activeModelId,
      orchestratorConfig,
      orchestratorState,
      sessionLatestPlan,
      sessionSwarm,
      abortSwarmAgent,
      checkpointEntryIds,
      rewindModalState,
      openRewindModal,
      closeRewindModal,
      previewRewind,
      executeRewind,
      undoRewind,
      widgets,
      statusItems,
      composerText,
      composerAttachments,
      updateAttachment,
      removeAttachment,
      draftBySession,
      queue,
      sendPrompt,
      stopGeneration,
      clearQueue,
      compactContext,
      updateCompactionConfig,
      updateHandoffConfig,
      cancelHandoff,
      proceedHandoff,
      updatePermissionMode,
      updateOrchestratorConfig,
      selectOrchestrator,
      setModel,
      setThinkingLevel,
      changes,
      selectedChangePath,
      refreshGit,
      discardChange,
      filePreview,
      selectFile,
      selectUploadFile,
      jobs,
      activeJobDetail,
      selectedJobId,
      computeProbe,
      computeProbeCandidates,
      computeProbeDiscovering,
      jobsLoading,
      computeProbeBusy,
      refreshJobs,
      selectJob,
      cancelJob,
      retryJob,
      notifyJobToSession,
      refreshComputeProbe,
      discoverComputeProbes,
      connectComputeCandidate,
      saveComputeProbeConfig,
      checkComputeProbe,
      stopComputeProbe,
      openJobsDrawer,
      artifacts,
      artifactBatches,
      discoveredArtifactDirs,
      artifactDiscoverSummary,
      artifactDiscovering,
      artifactDiscoverDismissed,
      dismissArtifactDiscover,
      discoverArtifacts,
      selectedArtifactBatchId,
      activeArtifactId,
      activeArtifactDetail,
      artifactStudioOpen,
      artifactsLoading,
      artifactsBusy,
      refreshArtifacts,
      selectArtifactBatch,
      selectArtifact,
      reviewArtifact,
      pinArtifact,
      deleteArtifact,
      importArtifactsDir,
      dispatchArtifactRework,
      openArtifactsDrawer,
      openArtifactStudio,
      closeArtifactStudio,
      lightbox,
      markImageFailed,
      openLightbox,
      openSessionLightbox,
      setLightboxIndex,
      closeLightbox,
      shiftLightbox,
      providers,
      selectedModelId,
      extensions,
      scheduleItems,
      panels,
      activePanelId,
      adHocPanel,
      refreshProviders,
      refreshExtensions,
      refreshSchedules,
      refreshPanels,
      openPanel,
      openToolUiPanel,
      setActivePanelId,
      clearAdHocPanel,
      prefillComposer,
      pendingUi,
      respondUi,
      toasts,
      pushToast,
      dismissToast,
      transport,
    ],
  );

  return (
    <ChatActionsContext.Provider value={chatActionsValue}>
      <AppContext.Provider value={value}>{children}</AppContext.Provider>
    </ChatActionsContext.Provider>
  );
}

export function useApp(): AppState {
  const context = useContext(AppContext);
  if (!context) throw new Error("useApp 必须在 AppProvider 内使用");
  return context;
}
