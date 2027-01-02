/**
 * 多模态产物评审台与 VLM 质检谱系契约（SPEC.md §多模态产物评审台与 VLM 质检谱系）。
 * 字段统一 camelCase，与后端 SQLite / REST / WS / 内置工具严格对齐。
 */

/** 产物媒体类型（本版仅入库图片，预留 video 扩展字段）。 */
export type ArtifactMediaKind = "image" | "video";

/** 产物评审裁决。 */
export type ArtifactVerdict = "pending" | "pass" | "revise" | "reject";

/** 评审者类型：人工或 VLM 自动质检。 */
export type ArtifactReviewerKind = "human" | "vlm";

/** 从 PNG 文本块或调用参数提取的生成元数据。 */
export interface ArtifactParams {
  prompt?: string;
  negativePrompt?: string;
  model?: string;
  seed?: string | number;
  steps?: number;
  cfg?: number;
  sampler?: string;
  scheduler?: string;
  lora?: string[];
  extra?: Record<string, unknown>;
}

/** 单条质检/人工评审记录（只追加，保留完整谱系）。 */
export interface ArtifactReviewRecord {
  id: string;
  artifactId: string;
  reviewerKind: ArtifactReviewerKind;
  reviewerName: string;
  verdict: ArtifactVerdict;
  score: number | null;
  note: string;
  tags: string[];
  createdAt: string;
}

/** 产物台账摘要（列表、WS 推送与版本链共用）。 */
export interface ArtifactItem {
  id: string;
  batchId: string;
  groupKey: string;
  version: number;
  parentArtifactId: string | null;
  mediaKind: ArtifactMediaKind;
  cwd: string;
  sessionId: string | null;
  jobId: string | null;
  jobItemId: string | null;
  path: string;
  title: string;
  mimeType: string;
  sizeBytes: number;
  width: number | null;
  height: number | null;
  sha256: string;
  pinned: boolean;
  params: ArtifactParams | null;
  latestVerdict: ArtifactVerdict;
  latestHumanVerdict: ArtifactVerdict | null;
  latestVlmVerdict: ArtifactVerdict | null;
  latestVlmScore: number | null;
  latestVlmNote: string | null;
  latestNote: string | null;
  reviewCount: number;
  createdAt: string;
  updatedAt: string;
  revision: number;
}

/** 产物详情（含评审历史与同组版本链）。 */
export interface ArtifactDetail extends ArtifactItem {
  reviews: ArtifactReviewRecord[];
  versions: ArtifactItem[];
}

/** 批次汇总（用于抽屉与宽屏评审台批次切换）。 */
export interface ArtifactBatchSummary {
  batchId: string;
  cwd: string;
  title: string;
  totalCount: number;
  groupCount: number;
  passedCount: number;
  reviseCount: number;
  rejectCount: number;
  pendingCount: number;
  pinnedCount: number;
  latestJobId: string | null;
  createdAt: string;
  updatedAt: string;
}

/** GET /api/artifacts 响应。 */
export interface ArtifactListResponse {
  items: ArtifactItem[];
  batches: ArtifactBatchSummary[];
  total: number;
}

/** POST /api/artifacts 与工具 artifact_register 请求体。 */
export interface ArtifactRegisterRequest {
  cwd: string;
  path: string;
  batchId?: string;
  batchTitle?: string;
  groupKey?: string;
  title?: string;
  parentArtifactId?: string | null;
  sessionId?: string | null;
  jobId?: string | null;
  jobItemId?: string | null;
  params?: ArtifactParams | null;
}

/** POST /api/artifacts/:id/reviews 与工具 artifact_review 请求体。 */
export interface ArtifactReviewRequest {
  reviewerKind?: ArtifactReviewerKind;
  reviewerName?: string;
  verdict: ArtifactVerdict;
  score?: number | null;
  note?: string;
  tags?: string[];
}

/** POST /api/artifacts/import-dir 请求体。 */
export interface ArtifactImportDirRequest {
  cwd: string;
  dir: string;
  batchId?: string;
  batchTitle?: string;
  sessionId?: string | null;
}

/** POST /api/artifacts/import-dir 响应。 */
export interface ArtifactImportDirResponse {
  batchId: string;
  dir: string;
  scannedCount: number;
  importedCount: number;
  updatedCount: number;
  skippedCount: number;
  items: ArtifactItem[];
  truncated: boolean;
}

/** 工作区内自动发现的含未登记/已更新图片目录。 */
export interface ArtifactDiscoveredDir {
  dir: string;
  totalImages: number;
  unregisteredCount: number;
  updatedCount: number;
  latestMtimeMs: number;
  sampleFiles: string[];
}

/** GET /api/artifacts/discover 响应。 */
export interface ArtifactDiscoverResponse {
  cwd: string;
  dirs: ArtifactDiscoveredDir[];
  totalUnregistered: number;
  totalUpdated: number;
  truncated: boolean;
  discoveredAt: string;
}

/** 返工指令中的单个产物摘要。 */
export interface ArtifactReworkSelection {
  id: string;
  groupKey: string;
  version: number;
  title: string;
  path: string;
  verdict: ArtifactVerdict;
  score?: number | null;
  note?: string | null;
  params?: ArtifactParams | null;
}

/** POST /api/artifacts/rework 请求体。 */
export interface ArtifactReworkDispatchRequest {
  cwd: string;
  sessionId: string;
  batchId?: string;
  batchTitle?: string;
  artifactIds: string[];
  instruction?: string;
}

/** POST /api/artifacts/rework 响应。 */
export interface ArtifactReworkDispatchResponse {
  ok: boolean;
  sessionId: string;
  delivery: "prompt" | "follow_up";
  dispatchedCount: number;
  prompt: string;
}

const VERDICT_TEXT: Record<ArtifactVerdict, string> = {
  pending: "待评审",
  pass: "已通过",
  revise: "待返工",
  reject: "已驳回",
};

/**
 * 将已通过/满意产物的生成参数格式化为正向复用提示词，供「复用参数」一键回填到输入框。
 */
export function formatArtifactReusePrompt(
  artifact: Pick<ArtifactItem, "title" | "groupKey" | "version" | "path" | "params">,
): string {
  const params = artifact.params;
  const label = artifact.title || artifact.groupKey;
  const lines: string[] = [
    `请参考以下产物的生成参数继续出图（${label} · v${artifact.version} · 路径：\`${artifact.path}\`）：`,
  ];
  if (params) {
    const meta: string[] = [];
    if (params.model) meta.push(`模型：${params.model}`);
    if (params.lora && params.lora.length > 0) meta.push(`LoRA：${params.lora.join("、")}`);
    if (params.sampler) meta.push(`采样器：${params.sampler}`);
    if (params.scheduler) meta.push(`调度器：${params.scheduler}`);
    if (params.steps !== undefined && Number.isFinite(params.steps)) meta.push(`步数：${params.steps}`);
    if (params.cfg !== undefined && Number.isFinite(params.cfg)) meta.push(`CFG：${params.cfg}`);
    if (params.seed !== undefined && params.seed !== null && String(params.seed).trim() !== "") {
      meta.push(`Seed：${params.seed}`);
    }
    if (meta.length > 0) {
      lines.push(`- 参数：${meta.join(" | ")}`);
    }
    if (params.prompt?.trim()) {
      lines.push(`- 正向提示词：${params.prompt.trim()}`);
    }
    if (params.negativePrompt?.trim()) {
      lines.push(`- 反向提示词：${params.negativePrompt.trim()}`);
    }
  }
  lines.push("", "可在此基础上补充修改要求或更换 Seed 生成新版本。");
  return lines.join("\n");
}

/**
 * 将待返工产物清单格式化为简洁中文提示词，供「回填输入框」与「发给 Agent 返工」复用。
 */
export function formatArtifactReworkPrompt(
  batchTitle: string | null | undefined,
  items: ArtifactReworkSelection[],
  extraInstruction?: string | null,
  batchId?: string | null,
): string {
  const batchMeta = batchId?.trim() ? `（batchId=\`${batchId.trim()}\`）` : "";
  const header = batchTitle?.trim()
    ? `请根据评审意见返工批次「${batchTitle.trim()}」${batchMeta}中的以下产物：`
    : `请根据评审意见返工以下产物${batchMeta}：`;
  const lines: string[] = [header];
  for (const item of items) {
    const verdictLabel = VERDICT_TEXT[item.verdict] ?? item.verdict;
    const parts: string[] = [
      `- ${item.title || item.groupKey}（v${item.version} · ${verdictLabel}）`,
      `groupKey=\`${item.groupKey}\``,
      `parentArtifactId=\`${item.id}\``,
      `路径：\`${item.path}\``,
    ];
    if (typeof item.score === "number" && Number.isFinite(item.score)) {
      parts.push(`VLM 评分：${Math.round(item.score)}`);
    }
    if (item.note?.trim()) {
      parts.push(`意见：${item.note.trim().replace(/\s+/g, " ")}`);
    }
    const seed = item.params?.seed;
    const model = item.params?.model;
    if (model || (seed !== undefined && seed !== null && String(seed).trim() !== "")) {
      const meta: string[] = [];
      if (model) meta.push(`模型=${model}`);
      if (seed !== undefined && seed !== null && String(seed).trim() !== "") meta.push(`seed=${seed}`);
      parts.push(`参数：${meta.join("，")}`);
    }
    lines.push(parts.join(" | "));
  }
  if (extraInstruction?.trim()) {
    lines.push("", `补充要求：${extraInstruction.trim()}`);
  } else {
    lines.push(
      "",
      "要求：保留已有版本文件，生成新文件后调用 `artifact_register` 登记，务必原样沿用上面的 `batchId`、`groupKey` 与 `parentArtifactId`。",
    );
  }
  return lines.join("\n");
}
