import type {
  AssistantMessage,
  ChatMessage,
  ConnectionState,
  GeneratedImageAsset,
  OrchestratorRuntimeState,
  RetryNotice,
  ToolExecutionItem,
  WorkerStatus,
} from "../../../shared/index.js";

import { isSafeRelativePath } from "./stagePathUtil.js";

export type ToolSemanticKind =
  | "read_image"
  | "read_file"
  | "edit"
  | "write"
  | "bash"
  | "grep"
  | "find"
  | "ls"
  | "mcp"
  | "other";

export interface ToolClassification {
  kind: ToolSemanticKind;
  verb: string;
  activeLabel: string;
  doneVerb: string;
  target: string;
  shortTarget: string;
}

export interface TurnStage {
  id: string;
  kind: "thinking" | "tools" | "preamble" | "mixed";
  isActive: boolean;
  partIndex: number;
  thinking: string;
  thinkingDurationMs: number | null;
  preambleText: string;
  preambleCodeBlocks: AssistantMessage["codeBlocks"];
  tools: ToolExecutionItem[];
  images: GeneratedImageAsset[];
  errorCount: number;
  durationMs: number | null;
  summary: string;
  activeLabel: string;
  activeTarget: string;
}

export interface LiveActivitySummary {
  tone: "normal" | "warn" | "subtle";
  label: string;
  target: string | null;
  detail: string | null;
}

const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif|bmp|avif)$/i;

export function isReadToolName(toolName: string | null | undefined): boolean {
  if (!toolName) return false;
  const lower = toolName.toLowerCase();
  return lower === "read" || lower === "read_file";
}

export function isImageFilePath(target: string | null | undefined): boolean {
  if (!target) return false;
  const cleaned = target.trim().split(/[?#]/)[0] ?? "";
  return IMAGE_EXT_RE.test(cleaned);
}

export function getToolTarget(tool: ToolExecutionItem): string {
  const { args } = tool;
  const candidate =
    args.path ?? args.file ?? args.filePath ?? args.filename ?? args.command ?? args.query ?? args.pattern ?? args.url ?? "";
  return typeof candidate === "string" ? candidate.trim() : "";
}

function compactTarget(raw: string, toolName: string): string {
  if (!raw) return "";
  if (toolName.toLowerCase().startsWith("mcp__")) {
    return raw.length > 64 ? raw.slice(0, 61) + "…" : raw;
  }
  const normalized = raw.replace(/\\/g, "/");
  if (/^https?:\/\//i.test(normalized)) {
    return normalized.length > 56 ? normalized.slice(0, 53) + "…" : normalized;
  }
  if (normalized.includes("/") && !normalized.includes(" ")) {
    const parts = normalized.split("/").filter(Boolean);
    if (parts.length > 2) return `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
  }
  return normalized.length > 58 ? normalized.slice(0, 55) + "…" : normalized;
}

function parseMcpToolName(toolName: string): { server: string; action: string } | null {
  const m = /^mcp__([^_]+(?:-[^_]+)*)__(.+)$/.exec(toolName);
  if (!m) return null;
  return { server: m[1]!, action: m[2]! };
}

export function classifyTool(tool: ToolExecutionItem): ToolClassification {
  const lower = tool.toolName.toLowerCase();
  const target = getToolTarget(tool);
  const shortTarget = compactTarget(target, tool.toolName);

  if (lower === "read" || lower === "read_file") {
    if (isImageFilePath(target)) {
      return {
        kind: "read_image",
        verb: "查看图片",
        activeLabel: "正在查看图片",
        doneVerb: "查看了图片",
        target,
        shortTarget,
      };
    }
    return {
      kind: "read_file",
      verb: "读取",
      activeLabel: "正在读取",
      doneVerb: "读取了",
      target,
      shortTarget,
    };
  }
  if (lower === "edit" || lower === "edit_file") {
    return {
      kind: "edit",
      verb: "修改",
      activeLabel: "正在修改",
      doneVerb: "修改了",
      target,
      shortTarget,
    };
  }
  if (lower === "write" || lower === "write_file") {
    return {
      kind: "write",
      verb: "写入",
      activeLabel: "正在写入",
      doneVerb: "写入了",
      target,
      shortTarget,
    };
  }
  if (lower === "bash" || lower === "exec" || lower === "run") {
    return {
      kind: "bash",
      verb: "执行命令",
      activeLabel: "正在执行命令",
      doneVerb: "执行了命令",
      target,
      shortTarget,
    };
  }
  if (lower === "grep" || lower === "search") {
    return {
      kind: "grep",
      verb: "检索",
      activeLabel: "正在检索",
      doneVerb: "检索了",
      target,
      shortTarget,
    };
  }
  if (lower === "find" || lower === "glob") {
    return {
      kind: "find",
      verb: "查找文件",
      activeLabel: "正在查找文件",
      doneVerb: "查找了文件",
      target,
      shortTarget,
    };
  }
  if (lower === "ls") {
    return {
      kind: "ls",
      verb: "浏览目录",
      activeLabel: "正在浏览目录",
      doneVerb: "浏览了目录",
      target,
      shortTarget,
    };
  }
  if (lower === "ask_question") {
    const title = typeof tool.args.title === "string" ? tool.args.title.trim() : "";
    return {
      kind: "other",
      verb: "提问",
      activeLabel: "等待你的回答",
      doneVerb: "完成了问答",
      target: title,
      shortTarget: title.length > 48 ? title.slice(0, 46) + "…" : title,
    };
  }
  if (lower === "handoff_commit") {
    const summary = typeof tool.args.summary === "string" ? tool.args.summary.trim() : "";
    return {
      kind: "other",
      verb: "交接",
      activeLabel: "整理交接摘要",
      doneVerb: "提交了交接摘要",
      target: summary,
      shortTarget: summary.length > 48 ? summary.slice(0, 46) + "…" : summary,
    };
  }
  if (lower === "plan_set") {
    const title = typeof tool.args.title === "string" ? tool.args.title.trim() : "";
    return {
      kind: "other",
      verb: "制定计划",
      activeLabel: "正在制定执行计划",
      doneVerb: "制定了执行计划",
      target: title,
      shortTarget: title.length > 48 ? title.slice(0, 46) + "…" : title,
    };
  }
  if (lower === "plan_update") {
    const title = typeof tool.args.title === "string" ? tool.args.title.trim() : "";
    return {
      kind: "other",
      verb: "更新计划",
      activeLabel: "正在更新计划进度",
      doneVerb: "更新了计划进度",
      target: title,
      shortTarget: title.length > 48 ? title.slice(0, 46) + "…" : title,
    };
  }
  if (lower === "swarm") {
    const action = typeof tool.args.action === "string" ? tool.args.action.trim() : "";
    return {
      kind: "other",
      verb: "多代理协同",
      activeLabel: "正在调度子代理",
      doneVerb: "完成了多代理协同",
      target: action,
      shortTarget: action,
    };
  }
  if (lower === "job_start") {
    const title = typeof tool.args.title === "string" ? tool.args.title.trim() : "";
    return {
      kind: "bash",
      verb: "启动后台任务",
      activeLabel: "正在启动后台任务",
      doneVerb: "启动了后台任务",
      target: title || target,
      shortTarget: (title || shortTarget).slice(0, 48),
    };
  }
  if (lower === "job_status") {
    const jobId = typeof tool.args.jobId === "string" ? tool.args.jobId.trim() : "";
    return {
      kind: "other",
      verb: "查看任务进度",
      activeLabel: "正在查看任务进度",
      doneVerb: "查看了任务进度",
      target: jobId,
      shortTarget: jobId.slice(0, 24),
    };
  }
  if (lower === "job_logs") {
    const jobId = typeof tool.args.jobId === "string" ? tool.args.jobId.trim() : "";
    return {
      kind: "other",
      verb: "查看任务日志",
      activeLabel: "正在查看任务日志",
      doneVerb: "查看了任务日志",
      target: jobId,
      shortTarget: jobId.slice(0, 24),
    };
  }
  if (lower === "job_cancel") {
    const jobId = typeof tool.args.jobId === "string" ? tool.args.jobId.trim() : "";
    return {
      kind: "other",
      verb: "中止后台任务",
      activeLabel: "正在中止后台任务",
      doneVerb: "中止了后台任务",
      target: jobId,
      shortTarget: jobId.slice(0, 24),
    };
  }
  if (lower === "job_retry") {
    const failedOnly = tool.args.failedOnly === true;
    const jobId = typeof tool.args.jobId === "string" ? tool.args.jobId.trim() : "";
    return {
      kind: "bash",
      verb: failedOnly ? "重跑失败分项" : "重跑后台任务",
      activeLabel: failedOnly ? "正在重跑失败分项" : "正在重跑后台任务",
      doneVerb: failedOnly ? "重跑了失败分项" : "重跑了后台任务",
      target: jobId,
      shortTarget: jobId.slice(0, 24),
    };
  }
  if (lower === "artifact_import_dir") {
    const dir = typeof tool.args.dir === "string" ? tool.args.dir.trim() : "";
    return {
      kind: "write",
      verb: "批量导入产物",
      activeLabel: "正在导入目录产物",
      doneVerb: "导入了目录产物",
      target: dir,
      shortTarget: compactTarget(dir, tool.toolName),
    };
  }
  if (lower === "artifact_register") {
    const p = typeof tool.args.path === "string" ? tool.args.path.trim() : "";
    const title = typeof tool.args.title === "string" ? tool.args.title.trim() : "";
    return {
      kind: "write",
      verb: "登记产物",
      activeLabel: "正在登记产物",
      doneVerb: "登记了产物",
      target: title || p,
      shortTarget: compactTarget(title || p, tool.toolName),
    };
  }
  if (lower === "artifact_review") {
    const verdictMap: Record<string, string> = {
      pending: "待评",
      pass: "通过",
      revise: "返工",
      reject: "驳回",
    };
    const rawVerdict = typeof tool.args.verdict === "string" ? tool.args.verdict.trim() : "";
    const verdictLabel = verdictMap[rawVerdict] ?? "";
    const id = typeof tool.args.artifactId === "string" ? tool.args.artifactId.trim() : "";
    const targetLabel = verdictLabel || id.slice(0, 24);
    return {
      kind: "other",
      verb: "质检产物",
      activeLabel: "正在质检产物",
      doneVerb: "质检了产物",
      target: targetLabel,
      shortTarget: targetLabel,
    };
  }
  if (lower === "compute_probe") {
    const action = typeof tool.args.action === "string" ? tool.args.action.trim() : "";
    const labelMap: Record<string, { verb: string; active: string; done: string }> = {
      discover: { verb: "发现算力", active: "正在探测可用算力", done: "探测了可用算力" },
      status: { verb: "查看算力", active: "正在查看算力状态", done: "查看了算力状态" },
      check: { verb: "检测算力", active: "正在检测算力状态", done: "检测了算力状态" },
      configure: { verb: "接入算力", active: "正在接入算力监控", done: "接入了算力监控" },
    };
    const meta = labelMap[action] ?? { verb: "算力探针", active: "正在处理算力探针", done: "完成了算力探针操作" };
    const presetOrLabel =
      (typeof tool.args.label === "string" && tool.args.label.trim()) ||
      (typeof tool.args.presetId === "string" && tool.args.presetId.trim()) ||
      "";
    return {
      kind: "other",
      verb: meta.verb,
      activeLabel: meta.active,
      doneVerb: meta.done,
      target: presetOrLabel,
      shortTarget: presetOrLabel.slice(0, 32),
    };
  }
  if (lower === "artifact_list") {
    const batchId = typeof tool.args.batchId === "string" ? tool.args.batchId.trim() : "";
    return {
      kind: "ls",
      verb: "查询产物",
      activeLabel: "正在查询产物列表",
      doneVerb: "查询了产物列表",
      target: batchId,
      shortTarget: batchId.slice(0, 24),
    };
  }
  if (lower === "exit_plan_mode") {
    const summary = typeof tool.args.summary === "string" ? tool.args.summary.trim() : "";
    return {
      kind: "other",
      verb: "移交底模",
      activeLabel: "正在移交底模执行",
      doneVerb: "已移交底模执行",
      target: summary,
      shortTarget: summary.length > 48 ? summary.slice(0, 46) + "…" : summary,
    };
  }
  if (lower === "hand_back_to_planner") {
    const reason = typeof tool.args.reason === "string" ? tool.args.reason.trim() : "";
    return {
      kind: "other",
      verb: "回交主模",
      activeLabel: "正在回交主模复核",
      doneVerb: "已回交主模复核",
      target: reason,
      shortTarget: reason.length > 48 ? reason.slice(0, 46) + "…" : reason,
    };
  }
  if (lower === "web_search") {
    return {
      kind: "grep",
      verb: "联网搜索",
      activeLabel: "正在联网搜索",
      doneVerb: "联网搜索了",
      target,
      shortTarget,
    };
  }
  if (lower === "web_fetch") {
    return {
      kind: "read_file",
      verb: "读取网页",
      activeLabel: "正在读取网页",
      doneVerb: "读取了网页",
      target,
      shortTarget,
    };
  }
  const mcp = parseMcpToolName(tool.toolName);
  if (mcp) {
    return {
      kind: "mcp",
      verb: "调用扩展",
      activeLabel: "正在调用扩展",
      doneVerb: "调用了扩展",
      target: target || `${mcp.server} · ${mcp.action}`,
      shortTarget: `${mcp.server} · ${mcp.action}`,
    };
  }
  return {
    kind: "other",
    verb: tool.toolName,
    activeLabel: `正在${tool.toolName}`,
    doneVerb: `调用了 ${tool.toolName}`,
    target,
    shortTarget,
  };
}

export function classifyToolName(toolName: string | null | undefined): string {
  if (!toolName) return "工具";
  const lower = toolName.toLowerCase();
  if (lower === "read" || lower === "read_file") return "读取文件";
  if (lower === "edit" || lower === "edit_file") return "修改文件";
  if (lower === "write" || lower === "write_file") return "写入文件";
  if (lower === "bash" || lower === "exec" || lower === "run") return "执行命令";
  if (lower === "grep" || lower === "search") return "检索内容";
  if (lower === "find" || lower === "glob") return "查找文件";
  if (lower === "ls") return "浏览目录";
  if (lower === "ask_question") return "结构化提问";
  if (lower === "plan_set") return "制定执行计划";
  if (lower === "plan_update") return "更新计划进度";
  if (lower === "swarm") return "多代理协同";
  if (lower === "exit_plan_mode") return "移交底模执行";
  if (lower === "hand_back_to_planner") return "回交主模复核";
  if (lower === "artifact_register") return "登记产物";
  if (lower === "artifact_review") return "质检产物";
  if (lower === "artifact_list") return "查询产物";
  if (lower === "web_search") return "联网搜索";
  if (lower === "web_fetch") return "读取网页";
  const mcp = parseMcpToolName(toolName);
  if (mcp) return `${mcp.server} · ${mcp.action}`;
  return toolName;
}

export function formatRetryReason(errorMessage: string | null | undefined): string {
  const raw = (errorMessage ?? "").trim();
  if (!raw) return "临时错误";
  if (/502|bad gateway/i.test(raw)) return "网关 502";
  if (/503|service unavailable/i.test(raw)) return "服务暂不可用";
  if (/504|gateway timeout/i.test(raw)) return "网关超时";
  if (/429|rate limit|quota/i.test(raw)) return "请求限流";
  if (/timeout|timed out/i.test(raw)) return "响应超时";
  if (/econn|fetch failed|network|reset|socket/i.test(raw)) return "网络波动";
  if (/500|internal server/i.test(raw)) return "上游内部错误";
  const firstLine = raw.split(/\r?\n/)[0]!.trim();
  return firstLine.length > 26 ? firstLine.slice(0, 24) + "…" : firstLine;
}

export function formatStageDuration(ms: number | null | undefined): string | null {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) return null;
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

export function formatCompactBytes(bytes: number | null | undefined): string | null {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes < 512) return null;
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function formatCompactChars(chars: number | null | undefined): string | null {
  if (chars === null || chars === undefined || !Number.isFinite(chars) || chars <= 0) return null;
  if (chars < 1000) return `约 ${Math.round(chars)} 字`;
  return `约 ${(chars / 1000).toFixed(1)}k 字`;
}

export function extractLiveToolTarget(raw: string | null | undefined, toolName?: string | null): string | null {
  if (!raw || !raw.trim()) return null;
  return compactTarget(raw.trim(), toolName ?? "");
}

function stageDurationMs(part: AssistantMessage): number | null {
  let maxMs: number | null = part.thinkingDurationMs;
  for (const tool of part.tools) {
    if (tool.durationMs !== null && Number.isFinite(tool.durationMs)) {
      maxMs = maxMs === null ? tool.durationMs : Math.max(maxMs, tool.durationMs);
    }
  }
  return maxMs;
}

function summarizeStageTools(tools: ToolExecutionItem[], imageCount: number): string {
  if (!tools.length) {
    return imageCount > 0 ? `查看了 ${imageCount} 张图片` : "处理完成";
  }
  const classes = tools.map(classifyTool);
  const allSameKind = classes.every((c) => c.kind === classes[0]!.kind);
  const first = classes[0]!;
  if (tools.length === 1) {
    if (first.kind === "read_image") {
      return first.shortTarget ? `查看图片 ${first.shortTarget}` : "查看了 1 张图片";
    }
    return first.shortTarget ? `${first.doneVerb} ${first.shortTarget}` : `${first.doneVerb}`;
  }
  if (allSameKind) {
    if (first.kind === "read_image") return `查看了 ${tools.length} 张图片`;
    if (first.kind === "read_file") return `读取了 ${tools.length} 个文件`;
    if (first.kind === "bash") return `执行了 ${tools.length} 条命令`;
    if (first.kind === "edit") return `修改了 ${tools.length} 个文件`;
    if (first.kind === "write") return `写入了 ${tools.length} 个文件`;
    if (first.kind === "grep") return `执行了 ${tools.length} 次检索`;
    if (first.kind === "find") return `查找了 ${tools.length} 次文件`;
    if (first.kind === "ls") return `浏览了 ${tools.length} 个目录`;
    if (first.kind === "mcp") return `调用了 ${tools.length} 次扩展`;
  }
  const readImgCount = classes.filter((c) => c.kind === "read_image").length;
  const suffix = readImgCount > 0 ? `（含 ${readImgCount} 张图）` : "";
  return `执行了 ${tools.length} 项工具${suffix}`;
}

export function buildTurnStages(
  parts: AssistantMessage[],
  isTurnStreaming: boolean,
  options?: {
    isFinalMessage?: (part: AssistantMessage, index: number) => boolean;
    resolveToolPathAssets?: (tools: ToolExecutionItem[]) => GeneratedImageAsset[];
  },
): TurnStage[] {
  const rawStages: Omit<TurnStage, "isActive">[] = [];

  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i]!;
    const isFinal = options?.isFinalMessage ? options.isFinalMessage(part, i) : i === parts.length - 1;
    const hasThinking = part.thinking.trim().length > 0;
    const hasTools = part.tools.length > 0;
    const hasPreamble = (!isFinal || part.phase === "tools") && part.text.trim().length > 0;
    const directStageImages = hasTools || !isFinal ? part.images : [];
    const pathAssets =
      hasTools && options?.resolveToolPathAssets ? options.resolveToolPathAssets(part.tools) : [];

    // Dedupe images within this stage
    const seen = new Set<string>();
    const seenPaths = new Set<string>();
    const images: GeneratedImageAsset[] = [];
    for (const img of [...directStageImages, ...pathAssets]) {
      const pKey = img.path ? img.path.replace(/\\/g, "/").toLowerCase() : "";
      if (seen.has(img.data) || (pKey && seenPaths.has(pKey))) continue;
      if (pKey && !isSafeRelativePath(pKey) && !pKey.includes("/uploads/") && !img.data.startsWith("/api/") && !img.data.startsWith("data:")) {
        continue;
      }
      seen.add(img.data);
      if (pKey) seenPaths.add(pKey);
      images.push(img);
    }

    if (!hasThinking && !hasTools && !hasPreamble && images.length === 0) continue;

    const kind: TurnStage["kind"] =
      hasTools && hasThinking
        ? "mixed"
        : hasTools
          ? "tools"
          : hasThinking
            ? "thinking"
            : "preamble";
    const errorCount = part.tools.filter((t) => t.isError || t.status === "error").length;
    const durationMs = stageDurationMs(part);
    const activeTool = part.tools.find((t) => t.status === "running");
    const activeCls = activeTool ? classifyTool(activeTool) : null;

    let summary: string;
    if (hasTools) {
      summary = summarizeStageTools(part.tools, images.length);
    } else if (hasThinking) {
      const durText = part.thinkingDurationMs ? ` ${(part.thinkingDurationMs / 1000).toFixed(1)}s` : "";
      summary = `思考已完成${durText}`;
    } else {
      const snippet = part.text.trim().split(/\r?\n/)[0] ?? "";
      summary = snippet.length > 36 ? snippet.slice(0, 34) + "…" : snippet || "阶段说明";
    }

    rawStages.push({
      id: part.id || `stage-${i}`,
      kind,
      partIndex: i,
      thinking: part.thinking,
      thinkingDurationMs: part.thinkingDurationMs,
      preambleText: hasPreamble ? part.text : "",
      preambleCodeBlocks: hasPreamble ? part.codeBlocks : [],
      tools: part.tools,
      images,
      errorCount,
      durationMs,
      summary,
      activeLabel: activeCls ? activeCls.activeLabel : hasThinking ? "思考中…" : "处理中…",
      activeTarget: activeCls ? activeCls.shortTarget : "",
    });
  }

  return rawStages.map((stage, idx) => ({
    ...stage,
    isActive: isTurnStreaming && idx === rawStages.length - 1,
  }));
}

export function summarizeTurnProcess(stages: TurnStage[]): {
  label: string;
  imageCount: number;
  toolCount: number;
  errorCount: number;
} {
  let toolCount = 0;
  let errorCount = 0;
  const imageKeys = new Set<string>();
  let thinkingDuration = 0;

  for (const stage of stages) {
    toolCount += stage.tools.length;
    errorCount += stage.errorCount;
    if (stage.thinkingDurationMs) thinkingDuration += stage.thinkingDurationMs;
    for (const img of stage.images) {
      imageKeys.add(img.path ? img.path.replace(/\\/g, "/").toLowerCase() : img.data);
    }
  }
  const imageCount = imageKeys.size;
  if (toolCount > 0) {
    const parts: string[] = [];
    if (stages.length > 1) parts.push(`已完成 ${stages.length} 个阶段`);
    parts.push(`已调用 ${toolCount} 次工具`);
    if (imageCount > 0) parts.push(`查看 ${imageCount} 张图`);
    return { label: parts.join(" · "), toolCount, imageCount, errorCount };
  }
  if (thinkingDuration > 0) {
    return {
      label: `已思考 ${(thinkingDuration / 1000).toFixed(1)} 秒`,
      toolCount: 0,
      imageCount,
      errorCount,
    };
  }
  return { label: "思考已完成", toolCount: 0, imageCount, errorCount };
}

export interface DescribeLiveActivityParams {
  connectionState: ConnectionState;
  runStage: string | null;
  streamingStatus: WorkerStatus | null;
  retryState: RetryNotice | null;
  preparingToolName: string | null;
  preparingToolTarget?: string | null;
  preparingToolBytes?: number | null;
  compactionReason: "manual" | "threshold" | "overflow" | null;
  runningTools: ToolExecutionItem[];
  retryRemainingSec?: number | null;
  thinkingChars?: number | null;
  stageElapsedMs?: number | null;
  turnCount?: number | null;
  waitingUiTitle?: string | null;
  activePhysicalModel?: string | null;
  orchestratorState?: OrchestratorRuntimeState | null;
}

const ORCHESTRATOR_PHASE_LABEL: Record<OrchestratorRuntimeState["phase"], string> = {
  plan: "主模规划",
  execute: "底模执行",
  review: "主模复核",
};

export function formatOrchestratorPrefix(
  state: OrchestratorRuntimeState | null | undefined,
  activePhysicalModel?: string | null,
): string | null {
  if (!state) return null;
  const roleLabel = ORCHESTRATOR_PHASE_LABEL[state.phase];
  const model = activePhysicalModel?.trim() || state.activeModelId?.trim() || null;
  return model ? `${roleLabel} · ${model}` : roleLabel;
}

function applyOrchestratorPrefix(
  summary: LiveActivitySummary,
  state: OrchestratorRuntimeState | null | undefined,
  activePhysicalModel?: string | null,
): LiveActivitySummary {
  const prefix = formatOrchestratorPrefix(state, activePhysicalModel);
  if (!prefix) return summary;
  return {
    ...summary,
    detail: [prefix, summary.detail].filter(Boolean).join(" · "),
  };
}

export function describeLiveActivity(params: DescribeLiveActivityParams): LiveActivitySummary {
  const {
    connectionState,
    runStage,
    streamingStatus,
    retryState,
    preparingToolName,
    preparingToolTarget,
    preparingToolBytes,
    compactionReason,
    runningTools,
    retryRemainingSec,
    thinkingChars,
    stageElapsedMs,
    turnCount,
    waitingUiTitle,
    activePhysicalModel,
    orchestratorState,
  } = params;

  const silentMs = typeof stageElapsedMs === "number" && Number.isFinite(stageElapsedMs) ? stageElapsedMs : 0;
  const decorate = (s: LiveActivitySummary) => applyOrchestratorPrefix(s, orchestratorState, activePhysicalModel);

  if (connectionState !== "connected") {
    return {
      tone: "warn",
      label: connectionState === "reconnecting" ? "网络断线重连中…" : "连接已断开",
      target: null,
      detail: null,
    };
  }
  if (runStage === "stopping") {
    return { tone: "normal", label: "正在停止…", target: null, detail: null };
  }
  if (runStage === "waiting_ui" || streamingStatus === "waitingUi") {
    return {
      tone: "warn",
      label: "等待你的确认",
      target: waitingUiTitle?.trim() || null,
      detail: null,
    };
  }
  if (retryState) {
    const kindLabel = retryState.kind === "summarization" ? "摘要重试" : "接口重试";
    const countdown =
      typeof retryRemainingSec === "number" && retryRemainingSec > 0 ? `${retryRemainingSec}s 后` : null;
    const reason = formatRetryReason(retryState.errorMessage);
    return {
      tone: "warn",
      label: `${kindLabel} ${retryState.attempt}/${retryState.maxAttempts}`,
      target: null,
      detail: [countdown, reason].filter(Boolean).join(" · ") || null,
    };
  }
  if (runStage === "compacting" || streamingStatus === "compacting") {
    return {
      tone: "normal",
      label: compactionReason === "overflow" ? "上下文超限，自动压缩中…" : "压缩上下文中…",
      target: null,
      detail: null,
    };
  }
  if (runningTools.length > 1) {
    const verbs = [...new Set(runningTools.map((t) => classifyTool(t).verb))].slice(0, 3).join(" / ");
    return decorate({
      tone: "normal",
      label: `正在并行执行 ${runningTools.length} 项工具`,
      target: verbs || null,
      detail: null,
    });
  }
  if (runningTools.length === 1) {
    const cls = classifyTool(runningTools[0]!);
    return decorate({
      tone: "normal",
      label: cls.activeLabel,
      target: cls.shortTarget || null,
      detail: null,
    });
  }
  if (runStage === "tool_preparing") {
    const toolLabel = preparingToolName ? classifyToolName(preparingToolName) : null;
    const bytesLabel = formatCompactBytes(preparingToolBytes);
    const shortTarget = extractLiveToolTarget(preparingToolTarget, preparingToolName);
    return decorate({
      tone: "normal",
      label: bytesLabel ? "正在生成工具参数" : "准备调用工具",
      target: shortTarget || toolLabel || null,
      detail: shortTarget && toolLabel && bytesLabel
        ? `${toolLabel} · 已生成 ${bytesLabel}`
        : bytesLabel
          ? `已生成 ${bytesLabel}`
          : null,
    });
  }
  if (runStage === "thinking") {
    const charsLabel = formatCompactChars(thinkingChars);
    const detail = charsLabel ?? (silentMs >= 5000 ? "缓冲中" : null);
    return decorate({ tone: "normal", label: "深度思考中…", target: null, detail });
  }
  if (runStage === "answering") {
    return decorate({ tone: "subtle", label: "生成回复中…", target: null, detail: null });
  }
  if (runStage === "submitting_tools") {
    const stepDetail = typeof turnCount === "number" && turnCount > 1 ? `第 ${turnCount} 步` : null;
    return decorate({
      tone: "normal",
      label: silentMs >= 15_000 ? "等待模型分析工具结果…" : "回传工具结果，准备下一轮…",
      target: null,
      detail: stepDetail,
    });
  }
  if (runStage === "model_connected") {
    return decorate({
      tone: "normal",
      label:
        silentMs >= 35_000
          ? "模型持续思考中，请稍候…"
          : silentMs >= 12_000
            ? "模型深度推理中，等待首包…"
            : "已连接模型，等待首包…",
      target: null,
      detail: null,
    });
  }
  if (runStage === "starting") {
    return { tone: "normal", label: "启动会话中…", target: null, detail: null };
  }
  if (runStage === "connecting") {
    return { tone: "normal", label: "连接中…", target: null, detail: null };
  }
  return decorate({
    tone: "normal",
    label: silentMs >= 15_000 ? "上游排队或深度思考中…" : "等待模型响应…",
    target: null,
    detail: null,
  });
}

export function describeProcessHeaderStatus(params: {
  aborted: boolean;
  processRunning: boolean;
  runStage: string | null;
  retryState: RetryNotice | null;
  activeTool: ToolExecutionItem | null;
  preparingToolName: string | null;
  preparingToolTarget?: string | null;
  preparingToolBytes?: number | null;
  thinkingChars?: number | null;
  stageElapsedMs?: number | null;
  turnCount?: number | null;
  hasThinking: boolean;
  hasTools: boolean;
  turnSummaryLabel: string;
  orchestratorState?: OrchestratorRuntimeState | null;
  activePhysicalModel?: string | null;
}): { label: string; target: string | null; detail: string | null } {
  const {
    aborted,
    processRunning,
    runStage,
    retryState,
    activeTool,
    preparingToolName,
    preparingToolTarget,
    preparingToolBytes,
    thinkingChars,
    stageElapsedMs,
    turnCount,
    hasThinking,
    hasTools,
    turnSummaryLabel,
    orchestratorState,
    activePhysicalModel,
  } = params;

  if (aborted) return { label: "过程已中止", target: null, detail: null };
  if (!processRunning) return { label: turnSummaryLabel, target: null, detail: null };

  if (runStage === "stopping") return { label: "正在停止…", target: null, detail: null };
  if (retryState) {
    const info = describeLiveActivity({
      connectionState: "connected",
      runStage: "retrying",
      streamingStatus: "running",
      retryState,
      preparingToolName,
      compactionReason: null,
      runningTools: [],
    });
    return { label: info.label, target: info.target, detail: info.detail };
  }
  if (activeTool) {
    const cls = classifyTool(activeTool);
    const prefix = formatOrchestratorPrefix(orchestratorState, activePhysicalModel);
    return { label: cls.activeLabel, target: getToolTarget(activeTool) || null, detail: prefix };
  }

  const effectiveStage =
    runStage ?? (hasThinking && !hasTools ? "thinking" : "waiting");
  const info = describeLiveActivity({
    connectionState: "connected",
    runStage: effectiveStage,
    streamingStatus: "running",
    retryState: null,
    preparingToolName,
    preparingToolTarget,
    preparingToolBytes,
    compactionReason: null,
    runningTools: [],
    thinkingChars,
    stageElapsedMs,
    turnCount,
    orchestratorState,
    activePhysicalModel,
  });
  return { label: info.label, target: info.target, detail: info.detail };
}

export interface LiveActivityVisibilityInput {
  connectionState: ConnectionState;
  runStage: string | null;
  streamingStatus: WorkerStatus | null;
  retryState: RetryNotice | null;
  hasInlineIndicator: boolean;
  inlineIndicatorVisible: boolean;
}

/**
 * 底部工作状态栏仅在以下情况出现：
 * - 非连接态、重试倒计时、压缩上下文、停止中、启动/连接中等全局/中断/前置阶段；
 * - 对话流内尚无可见运行态指示（如等待首包、空正文），或用户上滑导致所有活跃锚点滚出视口。
 */
export function shouldShowLiveActivityBar(input: LiveActivityVisibilityInput): boolean {
  const {
    connectionState,
    runStage,
    streamingStatus,
    retryState,
    hasInlineIndicator,
    inlineIndicatorVisible,
  } = input;

  const busy =
    streamingStatus === "running" ||
    streamingStatus === "compacting" ||
    runStage !== null ||
    retryState !== null;

  if (!busy && connectionState === "connected") return false;
  if (connectionState !== "connected") return true;
  if (retryState !== null) return true;
  if (runStage === "compacting" || streamingStatus === "compacting") return true;
  if (runStage === "stopping" || runStage === "starting" || runStage === "connecting") return true;

  return !hasInlineIndicator || !inlineIndicatorVisible;
}

/**
 * 判断当前对话流末尾是否已渲染用户可见的运行态锚点（活跃 ProcessPanel、流式正文、活跃 SwarmCard）。
 */
export function hasTurnInlineLiveIndicator(
  rows: Array<{ start: number; message: ChatMessage; steps?: AssistantMessage[] }>,
  swarmsByRow: Map<number, { snapshot: { activeCount: number } }>,
): boolean {
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const row = rows[i]!;
    const msg = row.message;
    if (msg.role === "assistant" && msg.isStreaming) {
      const parts = row.steps ? [...row.steps, msg] : [msg];
      const tools = parts.flatMap((part) => part.tools);
      const hasThinking = parts.some((part) => part.thinking.length > 0);
      const aborted = msg.phase === "aborted" || tools.some((tool) => tool.status === "aborted");
      const hasActiveTool = tools.some((tool) => tool.status === "running");
      const processRunning =
        !aborted &&
        msg.isStreaming &&
        (hasActiveTool ||
          (hasThinking && msg.phase === "thinking") ||
          (tools.length > 0 && msg.phase === "tools"));
      const answeringVisible = msg.phase === "answering" && msg.text.trim().length > 0;
      if (processRunning || answeringVisible) return true;
      break;
    }
    if (msg.role === "user") break;
  }

  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const row = rows[i]!;
    const r = row.message.role;
    if (r === "assistant" || r === "compact" || r === "branchSummary") {
      const mount = swarmsByRow.get(row.start);
      return Boolean(mount && mount.snapshot.activeCount > 0);
    }
  }
  return false;
}

export interface WorkerRunReconcileInput {
  sessionId: string;
  workers: ReadonlyArray<{ sessionId: string; status: WorkerStatus }>;
  currentStage: string | null;
  streamingStatus: WorkerStatus | null;
  hasStreamingAssistant: boolean;
  hasPendingPrompt: boolean;
}

export interface WorkerRunReconcileResult {
  shouldSettle: boolean;
  nextStatus: WorkerStatus | null;
}

export interface SessionWorkerStatusReconcileInput {
  sessionId: string;
  currentStatus: WorkerStatus | null;
  liveStatus: WorkerStatus | undefined;
  currentStage: string | null;
  hasPendingPrompt: boolean;
}

export interface MetricsFreshnessInput {
  updatedAt?: string;
  lastUpdatedAtMs: number;
  requestEpoch?: number;
  currentEpoch?: number;
  requestSessionId?: string | null;
  currentSessionId?: string | null;
}

function isBackendWorkerActive(status: WorkerStatus | null | undefined): boolean {
  return (
    status === "running" ||
    status === "compacting" ||
    status === "starting" ||
    status === "waitingUi"
  );
}

/**
 * 依据服务端活跃 Worker 列表校对前端运行态与计时器，防止 OOM 重启或事件丢失后界面长期卡在运行中。
 */
export function reconcileRunStateFromWorkers(
  input: WorkerRunReconcileInput,
): WorkerRunReconcileResult {
  if (
    input.hasPendingPrompt &&
    (input.currentStage === "connecting" || input.currentStage === "starting")
  ) {
    return { shouldSettle: false, nextStatus: input.streamingStatus };
  }
  const worker = input.workers.find((w) => w.sessionId === input.sessionId);
  const backendActive = isBackendWorkerActive(worker?.status);
  const frontendActive =
    Boolean(input.currentStage) ||
    isBackendWorkerActive(input.streamingStatus) ||
    input.hasStreamingAssistant;
  if (frontendActive && !backendActive) {
    return { shouldSettle: true, nextStatus: worker?.status ?? null };
  }
  return { shouldSettle: false, nextStatus: worker?.status ?? input.streamingStatus };
}

/**
 * 按服务端心跳列表收敛任意会话（含后台会话）的 workerStatus，同时保护冷启动发送窗口。
 */
export function reconcileSessionWorkerStatus(
  input: SessionWorkerStatusReconcileInput,
): WorkerStatus | null {
  if (
    input.hasPendingPrompt &&
    (input.currentStage === "connecting" || input.currentStage === "starting") &&
    (input.liveStatus === undefined || input.liveStatus === "starting" || input.liveStatus === "idle")
  ) {
    return input.currentStatus;
  }
  if (input.liveStatus !== undefined) {
    return input.liveStatus;
  }
  return isBackendWorkerActive(input.currentStatus) ? null : input.currentStatus;
}

/**
 * 校对心跳快照是否仍然有效：拦截切回标签页时的迟到 HTTP 响应与乱序旧时间戳快照。
 */
export function shouldApplyMetricsSnapshot(input: MetricsFreshnessInput): boolean {
  const isGuardedHttp = input.requestEpoch !== undefined || input.requestSessionId !== undefined;
  if (
    input.requestEpoch !== undefined &&
    input.currentEpoch !== undefined &&
    input.requestEpoch !== input.currentEpoch
  ) {
    return false;
  }
  if (
    input.requestSessionId !== undefined &&
    input.currentSessionId !== undefined &&
    input.requestSessionId !== input.currentSessionId
  ) {
    return false;
  }
  const parsed = typeof input.updatedAt === "string" && input.updatedAt ? Date.parse(input.updatedAt) : Number.NaN;
  if (!Number.isFinite(parsed)) {
    return !(isGuardedHttp && input.lastUpdatedAtMs > 0);
  }
  if (input.lastUpdatedAtMs > 0) {
    if (isGuardedHttp ? parsed <= input.lastUpdatedAtMs : parsed < input.lastUpdatedAtMs) {
      return false;
    }
  }
  return true;
}
