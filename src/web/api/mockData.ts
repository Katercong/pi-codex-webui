/**
 * Mock 契约层演示数据。
 * 与 src/shared 严格类型对齐，内容移植自已验收原型（零外部资源）。
 */

import type {
  ChatMessage,
  ExtensionItem,
  ExtensionUiRequest,
  FsTreeNode,
  GitChangedFile,
  GitDiffLine,
  ImageAttachment,
  MaskedProviderConfig,
  MemoryTier,
  ScheduledTask,
  SessionHistoryResponse,
  SessionSummary,
  SlashCommandItem,
  ThinkingLevel,
  WorkspaceSummary,
} from "@shared/index";

/* -------------------------------------------------------------------------- */
/* 档位与思考强度                                                              */
/* -------------------------------------------------------------------------- */

export interface TierConfigItem {
  label: string;
  totalMb: number;
  baseMb: number;
  serverRssMb: number;
  maxWorkers: number;
  idleTtlSec: number;
}

export const TIER_CONFIG: Record<MemoryTier, TierConfigItem> = {
  low: { label: "1GB 低配", totalMb: 1024, baseMb: 176, serverRssMb: 38, maxWorkers: 2, idleTtlSec: 180 },
  standard: { label: "4GB 标准", totalMb: 4096, baseMb: 680, serverRssMb: 46, maxWorkers: 4, idleTtlSec: 420 },
  high: { label: "16GB 高配", totalMb: 16384, baseMb: 2420, serverRssMb: 58, maxWorkers: 6, idleTtlSec: 600 },
};

export interface ThinkingOption {
  value: ThinkingLevel;
  label: string;
  hint: string;
}

export const THINKING_OPTIONS: ThinkingOption[] = [
  { value: "off", label: "关闭", hint: "不展示思考过程" },
  { value: "low", label: "轻度", hint: "快速给结论" },
  { value: "medium", label: "均衡", hint: "速度与深度平衡" },
  { value: "high", label: "深度", hint: "充分推演后再作答" },
];

/* -------------------------------------------------------------------------- */
/* 图片资产（内联 SVG 与 Canvas 生成 PNG）                                     */
/* -------------------------------------------------------------------------- */

const ARCH_SVG_TEXT = `<svg xmlns="http://www.w3.org/2000/svg" width="840" height="440" viewBox="0 0 840 440">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#111318"/>
      <stop offset="100%" stop-color="#181C24"/>
    </linearGradient>
    <marker id="arr" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
      <path d="M 0 1 L 8 5 L 0 9 z" fill="#60A5FA"/>
    </marker>
  </defs>
  <rect width="840" height="440" rx="14" fill="url(#bg)"/>
  <g font-family="-apple-system,PingFang SC,Segoe UI,sans-serif">
    <text x="36" y="46" fill="#F3F4F6" font-size="18" font-weight="600">pi-codex-webui 轻量架构与 SSH 隧道链路</text>
    <text x="36" y="68" fill="#9CA3AF" font-size="13">预编译静态前端 + 零冗余 Node 服务端 + 懒启动 Worker 池</text>

    <rect x="36" y="130" width="176" height="164" rx="12" fill="#1F2430" stroke="#374151"/>
    <text x="56" y="164" fill="#F3F4F6" font-size="15" font-weight="600">本地浏览器</text>
    <text x="56" y="190" fill="#9CA3AF" font-size="12">React 19 + Tailwind v4</text>
    <text x="56" y="212" fill="#9CA3AF" font-size="12">三栏 Codex 风格工作台</text>
    <text x="56" y="234" fill="#60A5FA" font-size="12">lastSeq 断线增量续接</text>
    <text x="56" y="268" fill="#6B7280" font-size="11">127.0.0.1:5174</text>

    <line x1="212" y1="212" x2="292" y2="212" stroke="#60A5FA" stroke-width="2" marker-end="url(#arr)" marker-start="url(#arr)"/>
    <text x="252" y="196" fill="#93C5FD" font-size="11" text-anchor="middle">SSH -L</text>
    <text x="252" y="232" fill="#6B7280" font-size="11" text-anchor="middle">HTTP / WS</text>

    <rect x="296" y="106" width="248" height="214" rx="12" fill="#1E2330" stroke="#4B5563"/>
    <text x="318" y="140" fill="#F3F4F6" font-size="15" font-weight="600">Node.js 轻量服务端</text>
    <text x="318" y="164" fill="#4ADE80" font-size="12">常驻 RSS 目标 ≤ 50 MB</text>
    <rect x="318" y="182" width="204" height="34" rx="7" fill="#111318" stroke="#374151"/>
    <text x="330" y="204" fill="#D1D5DB" font-size="12">node:http + RFC 6455 WS</text>
    <rect x="318" y="224" width="204" height="34" rx="7" fill="#111318" stroke="#374151"/>
    <text x="330" y="246" fill="#D1D5DB" font-size="12">node:sqlite 元数据索引</text>
    <rect x="318" y="266" width="204" height="34" rx="7" fill="#111318" stroke="#374151"/>
    <text x="330" y="288" fill="#D1D5DB" font-size="12">自适应 Worker 池 (LRU)</text>

    <line x1="544" y1="176" x2="624" y2="152" stroke="#60A5FA" stroke-width="2" marker-end="url(#arr)"/>
    <line x1="544" y1="246" x2="624" y2="270" stroke="#60A5FA" stroke-width="2" marker-end="url(#arr)"/>
    <text x="585" y="148" fill="#93C5FD" font-size="11" text-anchor="middle">LF JSONL</text>

    <rect x="628" y="106" width="176" height="96" rx="12" fill="#1B2230" stroke="#2563EB"/>
    <text x="646" y="138" fill="#F3F4F6" font-size="14" font-weight="600">Worker #1 (活跃)</text>
    <text x="646" y="160" fill="#93C5FD" font-size="12">pi --mode rpc</text>
    <text x="646" y="180" fill="#9CA3AF" font-size="11">约 118 MB RSS</text>

    <rect x="628" y="224" width="176" height="96" rx="12" fill="#181C24" stroke="#374151" stroke-dasharray="5 4"/>
    <text x="646" y="256" fill="#D1D5DB" font-size="14" font-weight="600">Worker #2 (空闲)</text>
    <text x="646" y="278" fill="#9CA3AF" font-size="12">TTL 180s 自动回收</text>
    <text x="646" y="298" fill="#6B7280" font-size="11">懒启动按需拉起</text>

    <rect x="296" y="348" width="508" height="58" rx="10" fill="#14171F" stroke="#374151"/>
    <text x="550" y="382" fill="#D1D5DB" font-size="12" text-anchor="middle">~/.pi/agent/ · sessions/*.jsonl (真值源) · models.json · auth.json · pi-codex-webui.sqlite</text>
  </g>
</svg>`;

export const ARCH_SVG_URI = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(ARCH_SVG_TEXT)}`;

function drawMemoryChartPng(): string {
  const w = 960;
  const h = 480;
  if (typeof document === "undefined") return ARCH_SVG_URI;
  const canvas = document.createElement("canvas");
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext("2d");
  if (!ctx) return ARCH_SVG_URI;

  ctx.fillStyle = "#111318";
  ctx.fillRect(0, 0, w, h);

  ctx.fillStyle = "#F3F4F6";
  ctx.font = "600 24px -apple-system, 'PingFang SC', 'Segoe UI', sans-serif";
  ctx.fillText("1GB VPS 内存占用曲线（懒启动与空闲回收实测模型）", 48, 56);
  ctx.fillStyle = "#9CA3AF";
  ctx.font = "15px -apple-system, 'PingFang SC', 'Segoe UI', sans-serif";
  ctx.fillText("对比常驻双 Worker 占用与 TTL 180 秒回收后的峰值变化（单位：MB）", 48, 86);

  const gx = 72;
  const gy = 132;
  const gw = 836;
  const gh = 264;
  ctx.strokeStyle = "rgba(255,255,255,0.08)";
  ctx.lineWidth = 1;
  const ticks = [0, 256, 512, 768, 1024];
  ticks.forEach((v) => {
    const y = gy + gh - (v / 1024) * gh;
    ctx.beginPath();
    ctx.moveTo(gx, y);
    ctx.lineTo(gx + gw, y);
    ctx.stroke();
    ctx.fillStyle = "#838793";
    ctx.font = "13px ui-monospace, Menlo, monospace";
    ctx.textAlign = "right";
    ctx.fillText(String(v), gx - 12, y + 5);
  });

  const warnY = gy + gh - (820 / 1024) * gh;
  ctx.save();
  ctx.setLineDash([6, 5]);
  ctx.strokeStyle = "rgba(248,113,113,0.6)";
  ctx.beginPath();
  ctx.moveTo(gx, warnY);
  ctx.lineTo(gx + gw, warnY);
  ctx.stroke();
  ctx.restore();
  ctx.fillStyle = "#FCA5A5";
  ctx.textAlign = "left";
  ctx.font = "13px -apple-system, 'PingFang SC', sans-serif";
  ctx.fillText("820 MB 安全水位线", gx + 8, warnY - 8);

  const labels = ["0m", "2m", "4m", "6m", "8m", "10m", "12m", "14m", "16m"];
  const totalSeries = [196, 318, 412, 468, 442, 316, 204, 326, 212];
  const nodeSeries = [34, 36, 38, 41, 40, 38, 36, 39, 37];

  ctx.beginPath();
  totalSeries.forEach((v, i) => {
    const x = gx + (i / (totalSeries.length - 1)) * gw;
    const y = gy + gh - (v / 1024) * gh;
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.lineTo(gx + gw, gy + gh);
  ctx.lineTo(gx, gy + gh);
  ctx.closePath();
  const grad = ctx.createLinearGradient(0, gy, 0, gy + gh);
  grad.addColorStop(0, "rgba(96,165,250,0.34)");
  grad.addColorStop(1, "rgba(96,165,250,0.02)");
  ctx.fillStyle = grad;
  ctx.fill();

  ctx.strokeStyle = "#60A5FA";
  ctx.lineWidth = 3;
  ctx.beginPath();
  totalSeries.forEach((v, i) => {
    const x = gx + (i / (totalSeries.length - 1)) * gw;
    const y = gy + gh - (v / 1024) * gh;
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.stroke();

  ctx.strokeStyle = "#4ADE80";
  ctx.lineWidth = 2.5;
  ctx.beginPath();
  nodeSeries.forEach((v, i) => {
    const x = gx + (i / (nodeSeries.length - 1)) * gw;
    const y = gy + gh - (v / 1024) * gh;
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  });
  ctx.stroke();

  totalSeries.forEach((v, i) => {
    const x = gx + (i / (totalSeries.length - 1)) * gw;
    const y = gy + gh - (v / 1024) * gh;
    ctx.fillStyle = "#60A5FA";
    ctx.beginPath();
    ctx.arc(x, y, 4.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "#838793";
    ctx.font = "13px ui-monospace, Menlo, monospace";
    ctx.textAlign = "center";
    ctx.fillText(labels[i], x, gy + gh + 26);
  });

  ctx.textAlign = "left";
  ctx.fillStyle = "#60A5FA";
  ctx.fillRect(48, 444, 14, 4);
  ctx.fillStyle = "#D1D5DB";
  ctx.font = "14px -apple-system, 'PingFang SC', sans-serif";
  ctx.fillText("宿主机总内存占用（峰值 468 MB）", 70, 451);

  ctx.fillStyle = "#4ADE80";
  ctx.fillRect(340, 444, 14, 4);
  ctx.fillStyle = "#D1D5DB";
  ctx.fillText("pi-codex-webui 服务端 RSS（34 至 41 MB）", 362, 451);

  return canvas.toDataURL("image/png");
}

let memoryPngCache: string | null = null;

/** 惰性生成 1GB VPS 内存曲线 PNG（Canvas 生成并缓存）。 */
export function getMemoryChartPngUri(): string {
  if (!memoryPngCache) memoryPngCache = drawMemoryChartPng();
  return memoryPngCache;
}

export interface ImageAssetItem {
  src: string;
  natW: number;
  natH: number;
  meta: string;
  downloadName: string;
}

/** 图片资产表（值通过 getter 惰性解析 PNG）。 */
export function getImageAsset(path: string): ImageAssetItem | null {
  if (path === "assets/architecture-overview.svg") {
    return {
      src: ARCH_SVG_URI,
      natW: 840,
      natH: 440,
      meta: "840 × 440 px · SVG · 3.1 KB",
      downloadName: "architecture-overview.svg",
    };
  }
  if (path === "assets/vps-memory-profile.png") {
    return {
      src: getMemoryChartPngUri(),
      natW: 960,
      natH: 480,
      meta: "960 × 480 px · PNG · 48.2 KB",
      downloadName: "vps-memory-profile.png",
    };
  }
  return null;
}

/* -------------------------------------------------------------------------- */
/* Workspace 与 Session                                                        */
/* -------------------------------------------------------------------------- */

const HOUR = 3600_000;

function iso(offsetMs: number): string {
  return new Date(Date.now() - offsetMs).toISOString();
}

export const INITIAL_WORKSPACES: WorkspaceSummary[] = [
  {
    path: "/srv/apps/pi-codex-webui",
    name: "pi-codex-webui",
    sessionCount: 3,
    lastUpdatedAt: iso(2 * 60_000),
  },
  {
    path: "/srv/apps/api-gateway",
    name: "api-gateway",
    sessionCount: 2,
    lastUpdatedAt: iso(26 * HOUR),
  },
];

function baseSession(overrides: Partial<SessionSummary> & Pick<SessionSummary, "id" | "cwd" | "title">): SessionSummary {
  const now = new Date().toISOString();
  return {
    filePath: `/home/pi/.pi/agent/sessions/--${overrides.cwd.replace(/\//g, "-")}--/${overrides.id}.jsonl`,
    parentSession: null,
    createdAt: now,
    updatedAt: now,
    messageCount: 0,
    lastModel: "claude-sonnet-4-5",
    lastThinkingLevel: "medium",
    workerStatus: null,
    ...overrides,
  };
}

export const INITIAL_SESSIONS: SessionSummary[] = [
  baseSession({
    id: "s-rpc",
    cwd: "/srv/apps/pi-codex-webui",
    title: "实现严格 LF 分帧 RPC 客户端",
    messageCount: 2,
    createdAt: iso(52 * 60_000),
    updatedAt: iso(2 * 60_000),
    workerStatus: "idle",
  }),
  baseSession({
    id: "s-worker",
    cwd: "/srv/apps/pi-codex-webui",
    title: "排查 1GB VPS 空闲 Worker 回收",
    messageCount: 2,
    createdAt: iso(20 * 60_000),
    updatedAt: iso(30_000),
    workerStatus: "running",
  }),
  baseSession({
    id: "s-sqlite",
    cwd: "/srv/apps/pi-codex-webui",
    title: "重构 SQLite 会话元数据索引",
    messageCount: 2,
    createdAt: iso(3 * HOUR),
    updatedAt: iso(18 * 60_000),
    workerStatus: "waitingUi",
  }),
  baseSession({
    id: "s-gw1",
    cwd: "/srv/apps/api-gateway",
    title: "修复上游超时重试抖动",
    parentSession: "s-gw2",
    messageCount: 2,
    createdAt: iso(26 * HOUR),
    updatedAt: iso(25 * HOUR),
    workerStatus: "idle",
  }),
  baseSession({
    id: "s-gw2",
    cwd: "/srv/apps/api-gateway",
    title: "优化 Nginx 反代 WebSocket 保活",
    messageCount: 2,
    createdAt: iso(3 * 24 * HOUR),
    updatedAt: iso(3 * 24 * HOUR),
    workerStatus: "idle",
  }),
];

/* -------------------------------------------------------------------------- */
/* 会话历史                                                                    */
/* -------------------------------------------------------------------------- */

const RPC_CODE_BLOCK = `const idx = this.buffer.indexOf(0x0a);
let line = this.buffer.subarray(0, idx);
if (line.at(-1) === 0x0d) line = line.subarray(0, -1);`;

export const INITIAL_HISTORIES: Record<string, SessionHistoryResponse> = {
  "s-rpc": {
    sessionId: "s-rpc",
    cwd: "/srv/apps/pi-codex-webui",
    title: "实现严格 LF 分帧 RPC 客户端",
    model: "claude-sonnet-4-5",
    provider: "anthropic",
    thinkingLevel: "medium",
    contextUsage: { tokens: 72_000, contextWindow: 200_000, percent: 36 },
    totalTokens: 72_000,
    totalCostUsd: 0.14,
    leafEntryId: "m2",
    updatedAt: iso(2 * 60_000),
    messages: [
      {
        id: "m1",
        role: "user",
        entryId: "e1",
        timestamp: iso(52 * 60_000),
        text: "检查 @src/server/rpc-client.ts 中的 JSONL 解码逻辑，确保兼容 U+2028 与 U+2029，并附上当前的架构示意。",
        images: [
          {
            type: "image",
            data: ARCH_SVG_URI,
            mimeType: "image/svg+xml",
          },
        ],
      },
      {
        id: "m2",
        role: "assistant",
        entryId: "e2",
        timestamp: iso(2 * 60_000),
        model: "claude-sonnet-4-5",
        provider: "anthropic",
        thinking:
          "正在检查 pi v1.12.0 RPC 协议文档：Node 的 readline 会将 U+2028 / U+2029 视作行边界，破坏 JSON 字符串。应改为 Buffer 级按 0x0A (LF) 切分，并剥离行尾可选的 0x0D (CR)。",
        thinkingDurationMs: 3800,
        phase: "done",
        tools: [
          {
            toolCallId: "t1",
            toolName: "read",
            args: { path: "src/server/rpc-client.ts" },
            status: "done",
            output:
              '1: import { spawn } from "node:child_process";\n2: import { createInterface } from "node:readline";\n3: // 当前实现依赖 readline，存在 Unicode 行分隔符截断风险。',
            isError: false,
            durationMs: 42,
            startedAt: iso(50 * 60_000),
            finishedAt: iso(50 * 60_000 - 42),
            miniDiff: null,
          },
          {
            toolCallId: "t2",
            toolName: "edit",
            args: { path: "src/server/rpc-client.ts", additions: 24, deletions: 6 },
            status: "done",
            output: null,
            isError: false,
            durationMs: 186,
            startedAt: iso(50 * 60_000 - 1000),
            finishedAt: iso(50 * 60_000 - 1186),
            miniDiff: [
              { kind: "del", text: 'import { createInterface } from "node:readline";' },
              { kind: "add", text: "export class LfJsonlDecoder {" },
              { kind: "add", text: "  private buffer = Buffer.alloc(0);" },
              { kind: "del", text: "    const lines = chunk.toString().split(/\\r?\\n|\\u2028|\\u2029/);" },
              { kind: "add", text: "    let idx = this.buffer.indexOf(0x0a);" },
            ],
          },
          {
            toolCallId: "t3",
            toolName: "bash",
            args: { command: "pnpm test test/rpc-framing.test.ts" },
            status: "done",
            output:
              "✓ splits strictly on LF (0x0A)\n✓ preserves U+2028 and U+2029 inside JSON string values\n✓ handles CRLF endings and chunk boundary splits\n\nTests: 3 passed, 3 total",
            isError: false,
            durationMs: 184,
            startedAt: iso(50 * 60_000 - 2000),
            finishedAt: iso(50 * 60_000 - 2184),
            miniDiff: null,
          },
        ],
        text: "已完成改造：移除了 `node:readline`，替换为基于字节缓冲区的 `LfJsonlDecoder`，仅按 `0x0A` 切分记录并兼容可选 `0x0D`。另外在 `src/server/worker-pool.ts` 中补齐了 1GB VPS 低内存档策略，下方是实测内存曲线输出。",
        codeBlocks: [{ language: "typescript", code: RPC_CODE_BLOCK }],
        images: [
          {
            id: "img-mem",
            mimeType: "image/png",
            data: getMemoryChartPngUri(),
            alt: "1GB VPS 内存占用曲线（懒启动与空闲回收实测）",
            path: "assets/vps-memory-profile.png",
            width: 960,
            height: 480,
          },
        ],
        usageTokens: 72_000,
        costUsd: 0.14,
        durationMs: 8400,
        isStreaming: false,
      },
    ],
  },
  "s-worker": {
    sessionId: "s-worker",
    cwd: "/srv/apps/pi-codex-webui",
    title: "排查 1GB VPS 空闲 Worker 回收",
    model: "claude-sonnet-4-5",
    provider: "anthropic",
    thinkingLevel: "medium",
    contextUsage: { tokens: 164_000, contextWindow: 200_000, percent: 82 },
    totalTokens: 164_000,
    totalCostUsd: 0.32,
    leafEntryId: "mw2",
    updatedAt: iso(30_000),
    messages: [
      {
        id: "mw1",
        role: "user",
        entryId: "ew1",
        timestamp: iso(90_000),
        text: "分析 @src/server/worker-pool.ts 在 1GB 内存机器上是否可能出现同时触发 LRU 驱逐与流式输出冲突的情况。",
        images: [],
      },
      {
        id: "mw2",
        role: "assistant",
        entryId: "ew2",
        timestamp: iso(30_000),
        model: "claude-sonnet-4-5",
        provider: "anthropic",
        thinking:
          "正在核对 worker-pool 驱逐条件：必须同时满足 status === 'idle' 且 pendingUiCount === 0，避免误杀正在等待扩展弹窗确认的会话进程。",
        thinkingDurationMs: null,
        phase: "tools",
        tools: [
          {
            toolCallId: "tw1",
            toolName: "read",
            args: { path: "src/server/worker-pool.ts" },
            status: "done",
            output:
              '10: if (gb <= 2) return { memoryTier: "low", maxWorkers: 2, idleTtlSec: 180 };',
            isError: false,
            durationMs: 18,
            startedAt: iso(80_000),
            finishedAt: iso(79_982),
            miniDiff: null,
          },
          {
            toolCallId: "tw2",
            toolName: "bash",
            args: { command: "pnpm test test/worker-pool.test.ts" },
            status: "running",
            output:
              "RUN  v3.2.0 /srv/apps/pi-codex-webui\n ✓ evicts only idle workers when pendingUiCount === 0 (14ms)\n ⋯ verifying concurrent stream lock under 1GB tier...",
            isError: false,
            durationMs: null,
            startedAt: iso(60_000),
            finishedAt: null,
            miniDiff: null,
          },
        ],
        text: "",
        codeBlocks: [],
        images: [],
        usageTokens: 164_000,
        costUsd: 0.32,
        durationMs: null,
        isStreaming: true,
      },
    ],
  },
  "s-sqlite": {
    sessionId: "s-sqlite",
    cwd: "/srv/apps/pi-codex-webui",
    title: "重构 SQLite 会话元数据索引",
    model: "claude-sonnet-4-5",
    provider: "anthropic",
    thinkingLevel: "medium",
    contextUsage: { tokens: 31_000, contextWindow: 200_000, percent: 16 },
    totalTokens: 31_000,
    totalCostUsd: 0.06,
    leafEntryId: "ms2",
    updatedAt: iso(18 * 60_000),
    messages: [
      {
        id: "ms1",
        role: "user",
        entryId: "es1",
        timestamp: iso(3 * HOUR),
        text: "给 @src/server/session-index.ts 增加基于目录 mtimeMs 的增量签名校验，减少侧边栏冷启动耗时。",
        images: [],
      },
      {
        id: "ms2",
        role: "assistant",
        entryId: "es2",
        timestamp: iso(18 * 60_000),
        model: "claude-sonnet-4-5",
        provider: "anthropic",
        thinking:
          "已检测到本地 SQLite 缓存结构落后于 v1 规范。由于 JSONL 文件是唯一真值源，通过扩展 UI 弹窗让用户确认重建方式。",
        thinkingDurationMs: 2100,
        phase: "done",
        tools: [],
        text: "已准备增量签名校验逻辑，正在等待你在弹出的确认窗口中选择索引迁移策略。",
        codeBlocks: [],
        images: [],
        usageTokens: 31_000,
        costUsd: 0.06,
        durationMs: 4100,
        isStreaming: false,
      },
    ],
  },
  "s-gw1": {
    sessionId: "s-gw1",
    cwd: "/srv/apps/api-gateway",
    title: "修复上游超时重试抖动",
    model: "claude-sonnet-4-5",
    provider: "anthropic",
    thinkingLevel: "medium",
    contextUsage: { tokens: 18_500, contextWindow: 200_000, percent: 9 },
    totalTokens: 18_500,
    totalCostUsd: 0.03,
    leafEntryId: "mg2",
    updatedAt: iso(25 * HOUR),
    messages: [
      {
        id: "mg1",
        role: "user",
        entryId: "eg1",
        timestamp: iso(26 * HOUR),
        text: "为上游 502/504 响应增加带抖动的指数退避重试，避免同时重击后端。",
        images: [],
      },
      {
        id: "mg2",
        role: "assistant",
        entryId: "eg2",
        timestamp: iso(25 * HOUR),
        model: "claude-sonnet-4-5",
        provider: "anthropic",
        thinking: "需要保证重试间隔带随机抖动量，避免多个请求同步重打击穿后端。",
        thinkingDurationMs: 1900,
        phase: "done",
        tools: [],
        text: "已将固定 1s 重试调整为 `base * 2^attempt + jitter(0..250ms)`，最大重试 3 次，并在客户端取消请求时立即透传中止信号。",
        codeBlocks: [],
        images: [],
        usageTokens: 18_500,
        costUsd: 0.03,
        durationMs: 3600,
        isStreaming: false,
      },
    ],
  },
  "s-gw2": {
    sessionId: "s-gw2",
    cwd: "/srv/apps/api-gateway",
    title: "优化 Nginx 反代 WebSocket 保活",
    model: "claude-sonnet-4-5",
    provider: "anthropic",
    thinkingLevel: "medium",
    contextUsage: { tokens: 9_200, contextWindow: 200_000, percent: 5 },
    totalTokens: 9_200,
    totalCostUsd: 0.01,
    leafEntryId: "mn2",
    updatedAt: iso(3 * 24 * HOUR),
    messages: [
      {
        id: "mn1",
        role: "user",
        entryId: "en1",
        timestamp: iso(3 * 24 * HOUR + 60_000),
        text: "给出避免长连接被 Nginx 60s 默认超时断开的最小配置。",
        images: [],
      },
      {
        id: "mn2",
        role: "assistant",
        entryId: "en2",
        timestamp: iso(3 * 24 * HOUR),
        model: "claude-sonnet-4-5",
        provider: "anthropic",
        thinking: "仅需调整 proxy_read_timeout 与升级头，配合服务端 25s 心跳。",
        thinkingDurationMs: 1200,
        phase: "done",
        tools: [],
        text: "建议在 `location /ws` 中设置 `proxy_read_timeout 3600s;` 与 `proxy_send_timeout 3600s;`，同时保持前端 WS 心跳与 `lastSeq` 续接。",
        codeBlocks: [],
        images: [],
        usageTokens: 9_200,
        costUsd: 0.01,
        durationMs: 2400,
        isStreaming: false,
      },
    ],
  },
};

/** 会话待处理的扩展 UI 弹窗（初始仅 SQLite 会话有）。 */
export const INITIAL_PENDING_UI: Record<string, ExtensionUiRequest[]> = {
  "s-sqlite": [
    {
      id: "ui-sqlite-1",
      method: "select",
      title: "pi 扩展请求选择索引重建策略",
      message: "检测到现有 pi-codex-webui.sqlite 表结构缺少 mtimeMs 索引列，请选择处理方式。",
      options: ["重建缓存索引（不影响原始 JSONL 会话）", "保留旧表并追加迁移列", "取消本次同步"],
      placeholder: null,
      prefill: null,
      timeoutMs: null,
      receivedAt: iso(18 * 60_000),
    },
  ],
};

/* -------------------------------------------------------------------------- */
/* Git 变更                                                                    */
/* -------------------------------------------------------------------------- */

export const INITIAL_CHANGES: GitChangedFile[] = [
  {
    path: "src/server/rpc-client.ts",
    status: "M",
    additions: 24,
    deletions: 6,
    staged: false,
    touchedByAgent: true,
  },
  {
    path: "src/server/worker-pool.ts",
    status: "M",
    additions: 18,
    deletions: 4,
    staged: false,
    touchedByAgent: true,
  },
  {
    path: "assets/architecture-overview.svg",
    status: "A",
    additions: 0,
    deletions: 0,
    staged: false,
    touchedByAgent: false,
  },
];

export const INITIAL_DIFF_LINES: Record<string, GitDiffLine[]> = {
  "src/server/rpc-client.ts": [
    { kind: "hunk", text: "@@ -1,14 +1,22 @@ class LfJsonlDecoder", oldLine: null, newLine: null },
    { kind: "ctx", text: 'import { spawn } from "node:child_process";', oldLine: 1, newLine: 1 },
    { kind: "del", text: 'import { createInterface } from "node:readline";', oldLine: 2, newLine: null },
    { kind: "add", text: "export class LfJsonlDecoder {", oldLine: null, newLine: 2 },
    { kind: "add", text: "  private buffer = Buffer.alloc(0);", oldLine: null, newLine: 3 },
    { kind: "add", text: "  push(chunk: Buffer): unknown[] {", oldLine: null, newLine: 4 },
    { kind: "ctx", text: "    this.buffer = Buffer.concat([this.buffer, chunk]);", oldLine: 3, newLine: 5 },
    {
      kind: "del",
      text: "    const lines = chunk.toString().split(/\\r?\\n|\\u2028|\\u2029/);",
      oldLine: 4,
      newLine: null,
    },
    { kind: "add", text: "    let idx = this.buffer.indexOf(0x0a);", oldLine: null, newLine: 6 },
    { kind: "add", text: "    while (idx !== -1) {", oldLine: null, newLine: 7 },
    { kind: "add", text: "      let line = this.buffer.subarray(0, idx);", oldLine: null, newLine: 8 },
    { kind: "add", text: "      if (line.at(-1) === 0x0d) line = line.subarray(0, -1);", oldLine: null, newLine: 9 },
    {
      kind: "add",
      text: '      records.push(JSON.parse(line.toString("utf8")));',
      oldLine: null,
      newLine: 10,
    },
    { kind: "add", text: "      idx = this.buffer.indexOf(0x0a);", oldLine: null, newLine: 11 },
    { kind: "add", text: "    }", oldLine: null, newLine: 12 },
    { kind: "ctx", text: "    return records;", oldLine: 5, newLine: 13 },
    { kind: "ctx", text: "  }", oldLine: 6, newLine: 14 },
    { kind: "ctx", text: "}", oldLine: 7, newLine: 15 },
  ],
  "src/server/worker-pool.ts": [
    { kind: "hunk", text: "@@ -8,11 +8,17 @@ resolvePolicy(totalBytes)", oldLine: null, newLine: null },
    { kind: "ctx", text: "export function resolvePolicy(totalBytes: number) {", oldLine: 8, newLine: 8 },
    { kind: "ctx", text: "  const gb = totalBytes / (1024 ** 3);", oldLine: 9, newLine: 9 },
    {
      kind: "del",
      text: '  return { memoryTier: "standard", maxWorkers: 4, idleTtlSec: 600 };',
      oldLine: 10,
      newLine: null,
    },
    { kind: "add", text: "  if (gb <= 2) {", oldLine: null, newLine: 10 },
    { kind: "add", text: '    return { memoryTier: "low", maxWorkers: 2, idleTtlSec: 180 };', oldLine: null, newLine: 11 },
    { kind: "add", text: "  }", oldLine: null, newLine: 12 },
    { kind: "add", text: "  if (gb <= 6) {", oldLine: null, newLine: 13 },
    {
      kind: "add",
      text: '    return { memoryTier: "standard", maxWorkers: 4, idleTtlSec: 420 };',
      oldLine: null,
      newLine: 14,
    },
    { kind: "add", text: "  }", oldLine: null, newLine: 15 },
    { kind: "add", text: '  return { memoryTier: "high", maxWorkers: 6, idleTtlSec: 600 };', oldLine: null, newLine: 16 },
    { kind: "ctx", text: "}", oldLine: 11, newLine: 17 },
  ],
  "assets/architecture-overview.svg": [],
};

/* -------------------------------------------------------------------------- */
/* 文件树与预览内容                                                            */
/* -------------------------------------------------------------------------- */

export const INITIAL_FILE_TREE: FsTreeNode[] = [
  { name: "src", rel: "src", isDirectory: true, sizeBytes: null, mtimeMs: 1_717_000_000_000, hasChildren: true },
  { name: "assets", rel: "assets", isDirectory: true, sizeBytes: null, mtimeMs: 1_717_000_000_000, hasChildren: true },
  { name: "SPEC.md", rel: "SPEC.md", isDirectory: false, sizeBytes: 9_860, mtimeMs: 1_717_000_000_000, hasChildren: false },
  {
    name: "package.json",
    rel: "package.json",
    isDirectory: false,
    sizeBytes: 318,
    mtimeMs: 1_717_000_000_000,
    hasChildren: false,
  },
];

export const INITIAL_FILE_CHILDREN: Record<string, FsTreeNode[]> = {
  src: [
    { name: "server", rel: "src/server", isDirectory: true, sizeBytes: null, mtimeMs: 1_717_000_000_000, hasChildren: true },
    { name: "web", rel: "src/web", isDirectory: true, sizeBytes: null, mtimeMs: 1_717_000_000_000, hasChildren: true },
  ],
  "src/server": [
    {
      name: "rpc-client.ts",
      rel: "src/server/rpc-client.ts",
      isDirectory: false,
      sizeBytes: 1_420,
      mtimeMs: 1_717_000_000_000,
      hasChildren: false,
    },
    {
      name: "worker-pool.ts",
      rel: "src/server/worker-pool.ts",
      isDirectory: false,
      sizeBytes: 1_180,
      mtimeMs: 1_717_000_000_000,
      hasChildren: false,
    },
    {
      name: "session-index.ts",
      rel: "src/server/session-index.ts",
      isDirectory: false,
      sizeBytes: 890,
      mtimeMs: 1_717_000_000_000,
      hasChildren: false,
    },
  ],
  "src/web": [
    {
      name: "main.tsx",
      rel: "src/web/main.tsx",
      isDirectory: false,
      sizeBytes: 420,
      mtimeMs: 1_717_000_000_000,
      hasChildren: false,
    },
  ],
  assets: [
    {
      name: "architecture-overview.svg",
      rel: "assets/architecture-overview.svg",
      isDirectory: false,
      sizeBytes: 3_100,
      mtimeMs: 1_717_000_000_000,
      hasChildren: false,
    },
    {
      name: "vps-memory-profile.png",
      rel: "assets/vps-memory-profile.png",
      isDirectory: false,
      sizeBytes: 48_200,
      mtimeMs: 1_717_000_000_000,
      hasChildren: false,
    },
  ],
};

export const INITIAL_FILE_CONTENTS: Record<string, string> = {
  "src/server/rpc-client.ts": `import { spawn } from "node:child_process";

export class LfJsonlDecoder {
  private buffer = Buffer.alloc(0);

  push(chunk: Buffer): unknown[] {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    const records: unknown[] = [];
    let idx = this.buffer.indexOf(0x0a);

    while (idx !== -1) {
      let line = this.buffer.subarray(0, idx);
      if (line.length > 0 && line[line.length - 1] === 0x0d) {
        line = line.subarray(0, line.length - 1);
      }
      this.buffer = this.buffer.subarray(idx + 1);
      if (line.length > 0) {
        records.push(JSON.parse(line.toString("utf8")));
      }
      idx = this.buffer.indexOf(0x0a);
    }
    return records;
  }
}`,
  "src/server/worker-pool.ts": `export interface WorkerPolicy {
  memoryTier: "low" | "standard" | "high";
  maxWorkers: number;
  idleTtlSec: number;
}

export function resolvePolicy(totalBytes: number): WorkerPolicy {
  const gb = totalBytes / (1024 ** 3);
  if (gb <= 2) {
    return { memoryTier: "low", maxWorkers: 2, idleTtlSec: 180 };
  }
  if (gb <= 6) {
    return { memoryTier: "standard", maxWorkers: 4, idleTtlSec: 420 };
  }
  return { memoryTier: "high", maxWorkers: 6, idleTtlSec: 600 };
}

export function shouldEvictIdle(idleSec: number, policy: WorkerPolicy): boolean {
  return idleSec >= policy.idleTtlSec;
}`,
  "src/server/session-index.ts": `import { DatabaseSync } from "node:sqlite";

export function initSessionIndex(dbPath: string): DatabaseSync {
  const db = new DatabaseSync(dbPath);
  db.exec(\`
    PRAGMA journal_mode = WAL;
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      filePath TEXT UNIQUE NOT NULL,
      cwd TEXT NOT NULL,
      title TEXT NOT NULL,
      updatedAt TEXT NOT NULL,
      mtimeMs INTEGER NOT NULL
    );
  \`);
  return db;
}`,
  "src/web/main.tsx": `import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App";

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);`,
  "SPEC.md": `# pi-codex-webui v1 工程规范

- 包管理器：pnpm
- 后端：node:http + RFC 6455 WS + node:sqlite
- 前端：React 19 + TypeScript + Tailwind CSS v4 + Vite
- 目标：1GB VPS 稳定运行，Node 常驻 RSS <= 50MB`,
  "package.json": `{
  "name": "pi-codex-webui",
  "version": "0.1.0",
  "type": "module",
  "engines": { "node": ">=22.5" },
  "bin": { "pi-codex-webui": "./bin/pi-codex-webui.mjs" }
}`,
};

/* -------------------------------------------------------------------------- */
/* Provider / 插件 / 定时任务                                                  */
/* -------------------------------------------------------------------------- */

export const INITIAL_PROVIDERS: MaskedProviderConfig[] = [
  {
    id: "anthropic",
    name: "Anthropic",
    protocol: "anthropic",
    baseUrl: "https://api.anthropic.com",
    hasKey: true,
    maskedKey: "sk-ant-****9f2a",
    updatedAt: iso(4 * 24 * HOUR),
    models: [
      {
        id: "claude-sonnet-4-5",
        name: "Claude Sonnet 4.5",
        contextWindow: 200_000,
        maxTokens: 8_192,
        reasoning: true,
        input: ["text", "image"],
      },
      {
        id: "claude-haiku-4-5",
        name: "Claude Haiku 4.5",
        contextWindow: 200_000,
        maxTokens: 8_192,
        reasoning: false,
        input: ["text", "image"],
      },
    ],
  },
  {
    id: "openai-compat",
    name: "OpenAI Compatible",
    protocol: "openai-compatible",
    baseUrl: "https://api.openai.com/v1",
    hasKey: true,
    maskedKey: "sk-proj-****4c1e",
    updatedAt: iso(3 * 24 * HOUR),
    models: [
      {
        id: "gpt-5.4",
        name: "GPT-5.4",
        contextWindow: 256_000,
        maxTokens: 16_384,
        reasoning: true,
        input: ["text", "image"],
      },
    ],
  },
  {
    id: "ollama",
    name: "本地 Ollama",
    protocol: "ollama",
    baseUrl: "http://127.0.0.1:11434/v1",
    hasKey: false,
    maskedKey: null,
    updatedAt: iso(6 * 24 * HOUR),
    models: [
      {
        id: "qwen2.5-coder:7b",
        name: "Qwen2.5 Coder 7B",
        contextWindow: 32_000,
        maxTokens: 4_096,
        reasoning: false,
        input: ["text"],
      },
    ],
  },
];

export const INITIAL_PLUGINS: ExtensionItem[] = [
  {
    id: "p-webui",
    group: "ext",
    name: "pi-codex-webui",
    description: "提供 --web 入口与 HTTP/WS 会话桥接",
    enabled: true,
  },
  {
    id: "p-guard",
    group: "ext",
    name: "git-safety-guard",
    description: "执行危险 Git/Shell 操作前弹出确认窗口",
    enabled: true,
  },
  {
    id: "p-fs",
    group: "mcp",
    name: "filesystem-readonly",
    description: "工作区只读检索，共 4 个工具",
    enabled: true,
  },
  {
    id: "p-sqlite",
    group: "mcp",
    name: "sqlite-inspector",
    description: "只读检查本地 SQLite 索引表结构",
    enabled: false,
  },
  {
    id: "p-review",
    group: "skill",
    name: "code-review",
    description: "输入 /skill:review 快速触发变更审查",
    enabled: true,
  },
  {
    id: "p-bench",
    group: "skill",
    name: "vps-memory-bench",
    description: "输入 /ext:bench-memory 采集内存曲线",
    enabled: true,
  },
];

export const INITIAL_SCHEDULES: ScheduledTask[] = [
  {
    id: "tk-sec",
    name: "每日依赖安全与漏洞巡检",
    prompt: "运行 pnpm audit 并汇总高危漏洞修复建议",
    workspacePath: "/srv/apps/pi-codex-webui",
    frequency: "daily",
    timeOfDay: "09:00",
    weekday: null,
    intervalMinutes: null,
    runAt: null,
    enabled: true,
    nextRunAt: iso(-18 * HOUR),
    lastRunAt: iso(24 * HOUR),
  },
  {
    id: "tk-mem",
    name: "每周单测与内存水位周报",
    prompt: "执行核心单测并输出 VPS 内存曲线报告图",
    workspacePath: "/srv/apps/pi-codex-webui",
    frequency: "weekly",
    timeOfDay: "10:00",
    weekday: 1,
    intervalMinutes: null,
    runAt: null,
    enabled: true,
    nextRunAt: iso(-5 * 24 * HOUR),
    lastRunAt: iso(7 * 24 * HOUR),
  },
  {
    id: "tk-gw",
    name: "上游网关慢日志聚类分析",
    prompt: "汇总最近 30 分钟内超过 500ms 的上游请求",
    workspacePath: "/srv/apps/api-gateway",
    frequency: "interval",
    timeOfDay: null,
    weekday: null,
    intervalMinutes: 30,
    runAt: null,
    enabled: false,
    nextRunAt: null,
    lastRunAt: iso(2 * 24 * HOUR),
  },
];

/* -------------------------------------------------------------------------- */
/* Composer 候选                                                               */
/* -------------------------------------------------------------------------- */

export const SLASH_COMMANDS: SlashCommandItem[] = [
  { name: "/compact", source: "builtin", description: "压缩当前上下文并保留最近关键节点", argumentHint: null },
  { name: "/skill:review", source: "skill", description: "审查当前 Git 变更与边界风险", argumentHint: null },
  { name: "/template:fix-tests", source: "prompt", description: "定位失败单测并打最小补丁", argumentHint: "[文件路径]" },
  { name: "/ext:bench-memory", source: "extension", description: "采集 VPS 内存水位与 Worker 报告", argumentHint: null },
];

export interface WorkspaceFileHintItem {
  path: string;
  kind: string;
}

export const WORKSPACE_FILES: WorkspaceFileHintItem[] = [
  { path: "src/server/rpc-client.ts", kind: "ts" },
  { path: "src/server/worker-pool.ts", kind: "ts" },
  { path: "src/server/session-index.ts", kind: "ts" },
  { path: "src/web/main.tsx", kind: "tsx" },
  { path: "assets/architecture-overview.svg", kind: "image" },
  { path: "assets/vps-memory-profile.png", kind: "image" },
  { path: "SPEC.md", kind: "md" },
  { path: "package.json", kind: "json" },
];

/* -------------------------------------------------------------------------- */
/* 工具函数                                                                    */
/* -------------------------------------------------------------------------- */

export function cloneData<T>(value: T): T {
  if (typeof structuredClone === "function") return structuredClone(value);
  return JSON.parse(JSON.stringify(value)) as T;
}

/** 生成附件占位（用户上传缩略图）。 */
export function makeImageAttachment(data: string, mimeType = "image/png"): ImageAttachment {
  return { type: "image", data, mimeType };
}

/** 会话历史消息克隆，避免 Mock 内存状态污染初始常量。 */
export function cloneMessages(messages: ChatMessage[]): ChatMessage[] {
  return cloneData(messages);
}