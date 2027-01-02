# pi-codex-webui v1 工程规范与接口契约（SPEC）

> 本文档锁死 v1 的架构边界、内存治理策略、`pi` RPC 协议映射、前后端 HTTP/WS 类型契约及验收里程碑。所有接口字段统一使用 `camelCase`。

---

## 1. 项目定位与核心约束

- **仓库**：`Katercong/pi-codex-webui`（Public）
- **包管理器**：`pnpm`
- **运行环境**：
  - Node.js `>= 22.5`（依赖内置 `node:sqlite`，免原生编译插件）
  - `pi` CLI：`@earendil-works/pi-coding-agent >= 1.12`（默认从 `PATH` 解析，支持 `PI_BIN` 环境变量覆盖）
- **核心目标**：
  - 前端视觉与交互体验向 **Codex Desktop GUI** 看齐（极简中性画布、克制排版、细腻动效、全简体中文、浅/深双主题）。
  - 服务端极致轻量，确保 **1GB 内存 VPS 稳定运行**：Node 服务端常驻目标 RSS `<= 50MB`，静态资源随包预编译（VPS 端零构建开销），`pi` 子进程严格按需懒启动。
  - 同一套代码自适应低配 VPS 与高内存开发机/工作站，无需手工改代码。
- **双启动入口**：
  1. **独立 CLI**（`bin/pi-codex-webui.mjs`）：
     ```text
     pi-codex-webui [--port 5174] [--host 127.0.0.1] [--token <secret>]
                    [--max-workers <n>] [--idle-timeout <sec>]
                    [--agent-dir <path>] [--no-open]
     ```
  2. **`pi` 扩展入口**（`index.ts`）：
     导出 `export default function (pi)`，支持 `pi install npm:pi-codex-webui` 后通过 `pi --web` 启动同一服务。
- **访问与安全边界**：
  - 默认仅监听 `127.0.0.1`，免鉴权，专为本地与 `ssh -L 5174:127.0.0.1:5174` 隧道设计。
  - 当 `--host` 为非回环地址（如 `0.0.0.0`、`::` 或外网 IP）时，若未提供 `--token`，服务端自动生成一次性高熵随机 Token 并打印到终端；HTTP API 校验 `Authorization: Bearer <token>` 或受限 HttpOnly Cookie，WebSocket 握手校验 `?token=` 或同源 Cookie。
  - 检测到无头 Linux 环境（无 `DISPLAY` / `WAYLAND_DISPLAY`）或显式传入 `--no-open` 时，不尝试拉起系统浏览器。

---

## 2. 技术栈与目录规划

- **前端（`src/web/`）**：
  - `React 19` + `TypeScript` + `Tailwind CSS v4` + `Vite`
  - 构建产物输出至 `dist/web/`，发布时预编译随包分发，VPS 运行期仅需 Node 静态文件直出。
  - 不引入 Electron、Monaco Editor、CodeMirror 或内置 Chromium 浏览器面板。
- **后端（`src/server/`）**：
  - 纯 TypeScript 编译为 ESM 至 `dist/server/`。
  - 基于 Node 原生 `node:http`、`node:sqlite` 与极简 RFC 6455 WebSocket 实现（如零依赖轻量模块 `ws-lite.ts`），不引入 Express/Fastify 等重型框架。
- **推荐目录结构**：

```text
pi-codex-webui/
├── bin/
│   └── pi-codex-webui.mjs       # 独立 CLI 入口
├── index.ts                     # pi 扩展入口（pi --web）
├── src/
│   ├── shared/                  # 前后端共享 TypeScript 契约类型
│   │   ├── protocol.ts          # WS / REST 请求与响应联合类型
│   │   ├── session.ts           # Workspace / Session / Message / Tool 类型
│   │   └── system.ts            # Worker / 内存指标 / 档位配置类型
│   ├── server/
│   │   ├── server.ts            # HTTP 路由、静态资源直出、Token 鉴权中间件
│   │   ├── ws.ts                # 轻量 RFC 6455 WebSocket 与订阅管理
│   │   ├── rpc-client.ts        # 严格 LF 分帧 pi --mode rpc 客户端
│   │   ├── worker-pool.ts       # 懒启动、自适应并发、空闲回收与事件环形缓冲
│   │   ├── session-index.ts     # SQLite 元数据索引（JSONL 为唯一真值源）
│   │   ├── session-reader.ts    # 原生 v3 JSONL 历史解析与分支投影
│   │   ├── git-service.ts       # Git status / diff / discard（安全转义）
│   │   ├── fs-service.ts        # 目录树、文本预览、图片二进制流（realpath 越界防护）
│   │   ├── models-service.ts    # <agentDir>/models.json 读写、脱敏、探测、拉取
│   │   └── path-guard.ts        # Workspace 边界校验工具
│   └── web/
│       ├── index.html
│       ├── styles/              # Codex 风格浅/深双主题设计令牌
│       ├── state/               # 会话状态、流式重建与 WS 重连管理
│       ├── components/
│       │   ├── sidebar/         # Workspace / Thread 导航、搜索、内存与 Worker 胶囊
│       │   ├── chat/            # 对话流、Thinking 折叠、Tool 卡片、Fork 入口
│       │   ├── composer/        # 自动增高输入框、@文件、/命令、图片粘贴、Steer/Queue
│       │   ├── drawer/          # 右侧审查抽屉（Git Diff Unified/Split、文件与图片预览）
│       │   ├── overlays/        # Extension UI 弹窗、Toast、Model/Provider 设置弹窗
│       │   └── ui/              # 基础克制组件（按钮、菜单、模态框、进度环）
│       └── main.tsx
├── test/                        # 单元测试与端到端烟雾测试
├── package.json
├── pnpm-lock.yaml
├── tsconfig.json
└── vite.config.ts
```

---

## 3. 内存自适应 Worker 池与 SSH 断线续接架构

### 3.1 严格懒启动（Lazy Spawn）

以下操作 **严禁** 启动 `pi --mode rpc` 子进程：

- 打开首页与加载侧边栏列表（走 SQLite 缓存）
- 浏览历史会话记录（直读 JSONL）
- 查看 Git 状态 / Diff / 回滚文件
- 浏览工作区文件树、预览代码与图片
- 查看、编辑、测试、拉取 `models.json` 配置

仅当用户对某个会话发起需要 `pi` 运行时的操作时（`prompt`、`fork`、`clone`、`compact`、主动切换在线会话模型/思考深度、拉取动态 `get_commands` 等）才按需拉起对应 Worker。

### 3.2 自适应内存档位策略

启动时读取 `os.totalmem()`（Linux 下结合 `/proc/meminfo` 的 `MemAvailable` 实时监测），自动匹配默认档位；CLI 参数（`--max-workers`、`--idle-timeout`）可显式覆盖：

| 档位 | `memoryTier` | 宿主机总内存 (`os.totalmem()`) | 默认 `maxWorkers` | 默认 `idleTtlSec` | 单 Worker 事件缓冲上限 |
| --- | --- | --- | --- | --- | --- |
| 低内存档（含 1GB VPS） | `"low"` | `<= 2 GB` | `2` | `180`（3 分钟） | `512` 条 / `1 MB` |
| 标准档 | `"standard"` | `> 2 GB` 且 `<= 6 GB` | `4` | `420`（7 分钟） | `1024` 条 / `2 MB` |
| 高内存档 | `"high"` | `> 6 GB` | `6` | `600`（10 分钟） | `2048` 条 / `4 MB` |
| 自定义档 | `"custom"` | 手动配置 | `1..64`（整数） | `10..86400`（秒） | 按 `maxWorkers` 映射至基础档位 |

自定义与选定档位原子持久化于 `<agentDir>/webui-memory-policy.json`（权限 `0o600`），配置文件损坏时拒绝覆写；CLI `--max-workers` / `--idle-timeout` 启动参数优先于持久化配置。Swarm 与 MCP 进程池对 `"custom"` 按 `maxWorkers` 映射至对应基础档位（`<= 2` 为 `"low"`、`<= 4` 为 `"standard"`、`> 4` 为 `"high"`），保持 `webui-swarm.json` 三键结构兼容。

### 3.3 驱逐与防 OOM 保护

1. 当需要新建 Worker 且 `activeWorkers.size >= maxWorkers` 时，优先按 LRU 驱逐最久未活动的 **idle**（非流式运行且无待处理 Extension UI 弹窗）Worker：关闭子进程 `stdin` 等待优雅退出（超时 `5s` 后发送 `SIGTERM`，再 `2s` 后 `SIGKILL`）。
2. 若全部活跃 Worker 均在流式运行或等待用户确认，拒绝拉起新进程并返回明确错误码 `WORKER_LIMIT_REACHED`，前端弹出清晰提示并列出当前活跃 Worker，支持一键停止/回收指定 Worker。
3. 后台定时器（默认 `5s`，仅在有连接客户端时推送）采集：
   - 宿主机：`totalBytes`、`availableBytes`（Linux 优先解析 `/proc/meminfo` `MemAvailable`，其余平台回退 `os.freemem()`）
   - Node 服务端：`serverRssBytes`、`serverHeapUsedBytes`
   - 活跃 Worker 数量与每个 Worker 的状态、会话标题、空闲时长、可选子进程 RSS。

### 3.4 SSH 隧道断线无感续接

- 每个活跃 Worker 维护单调递增序号 `seq`（从 `1` 开始）的有界事件环形缓冲区（Ring Buffer），同时在内存中维护一份轻量当前回合状态快照（`isStreaming`、`isCompacting`、`partialAssistant`、`activeTools`、`queue`、`pendingUiRequests`、`statusMap`、`widgets`）。
- 浏览器断线重连 WS 后发送 `subscribe` 并携带已知的 `lastSeq`：
  - 若 `lastSeq` 仍在环形缓冲区窗口内：服务端按序补发 `seq > lastSeq` 的增量事件。
  - 若 `lastSeq` 缺失、过期（被驱逐）或首次订阅活跃会话：服务端下发完整 `threadSnapshot`，前端一次性原子覆盖当前运行态并继续消费后续 `seq` 事件。
- 客户端按 `(sessionId, seq)` 去重，杜绝重连时文字重复追加或工具卡片错乱。

### 3.5 交互式 Worker 参数与并发握手优化（v0.7.0）

1. **交互式 Worker 工具与静态引导**：
   - 服务端 `src/server/server.ts` 导出静态常量 `INTERACTIVE_TOOL_ADDITIONS = "+grep,+find,+ls"` 与 `INTERACTIVE_EFFICIENCY_PROMPT`（保持完全静态，避免破坏 Prompt KV Cache）。
   - 导出 `buildInteractiveWorkerArgs(imageBudgetExtensionPath?: string): string[]`。交互式会话 Worker 启动参数自动附加 `--tools +grep,+find,+ls`、`--append-system-prompt <INTERACTIVE_EFFICIENCY_PROMPT>` 及可选 `-e image-budget-extension.js`；保留所有用户扩展与 MCP 工具；定时任务参数维持原样。
2. **图片预算零图快路径与缓存友好淘汰**：
   - `src/server/image-budget-core.ts` 新增 `hasInlineImages`（由 `src/server/image-budget-extension.ts` 在 `context` 钩子首部调用）：无内联图片轮次跳过配置读取与预算计算，仅在状态变化时调用 `setStatus("image-budget", ...)`。
   - 新增 `readImageBudgetConfigCached(agentDir)`：按 `ino + mtimeMs + size` 缓存 `webui-image-budget.json`（含 `ENOENT` 缓存），避免每轮同步读盘；保留 `readImageBudgetConfigSync`。
   - `applyImageBudget` 的非图片文本字节预留按 `128 KiB` 向上量化（`stats.nonImageBytes` 仍报精确值）；超预算时触发 `75%` 低水位批量淘汰滞回（固定/近期 `tier >= 2` 图片保留至 `budgetBytes`，旧 `tier < 2` 图片收紧至 `75%` 低水位）。
3. **WorkerPool 并发握手**：
   - `WorkerPoolOptions` 新增可选 `initialStateHandshake?: boolean`（默认 `!options.clientFactory`）。
   - 将 `get_state` RPC 握手移出全局 `spawnMutex` 临界区，允许不同会话并发握手；前置 `startingPromises` 检查确保同会话并发调用等待握手完成；握手回包仅在 `workers.get(sessionId) === worker && !worker.stopping` 时写入状态。

### 3.6 服务端 JSONL 增量缓存与前端流式渲染优化（v0.8.0）

1. **服务端 JSONL 有界 LRU 缓存与增量追加解析**（`src/server/session-reader.ts`、`src/server/session-index.ts`）：
   - 按 `path.resolve(filePath)` 维护有界 LRU 内存缓存（`MAX_CACHE_ENTRIES = 24`、`MAX_CACHE_BYTES = 16 * 1024 * 1024`），并按 `(resolvedPath, "${dev}:${ino}:${mtimeMs}:${size}")` 做并发读盘去重。
   - 严格按 `0x0A` LF 字节切分（保留字符串内 `U+2028` / `U+2029`），剥离行尾 `\r` 与文件首部 UTF-8 BOM；记录每条记录的字节范围 `recordRanges`、末尾完整行偏移 `completeOffset`、完整记录数 `completeRecordCount` 及最长 `64` 字节的 `tailSignature`。
   - 缓存条目剥离非空内联图片块 `data` 为 `""`（保留 `typeof data === "string"` 与 `hasStrippedImages` 标记）避免大图驻留堆内存：`readSessionHistory(..., { lazyImages: true })` 返回浅拷贝防止调用方覆写污染缓存；非懒加载请求与克隆/分叉继续读取磁盘原始数据；`readSessionImage` 改为单行字节范围直读并在并发替换时失效重试一次；`appendSessionRename` 通过缓存获取 `lastEntryId` 并仅读取末 `1` 字节判断是否补 LF。
   - 同 `dev + ino` 文件增大且 `tailSignature` 校验通过时仅增量解析新增字节；签名不匹配或文件缩小/替换时回退全量读取。导出 `invalidateSessionFileCache`、`clearSessionFileCache` 与 `getSessionFileCacheStats`。
   - `SessionIndex.refreshSession` 在 `mtimeMs` 与 `fileSize` 未变化时跳过重复 `upsertSessionEntry`；`deleteSession` 与 `syncFromDisk` 清理消失文件时同步调用 `invalidateSessionFileCache`。
2. **前端零击穿渲染与低延迟流式**（`src/web/state/messageReconcile.ts`、`AppProvider.tsx`、`ChatPane.tsx`、`MessageBubble.tsx`、`ProcessPanel.tsx`、`AgentImageCard.tsx`、`MarkdownRenderer.tsx`、`usePacedText.ts`）：
   - 新增 `chatMessagesEqual`、`reuseUnchangedMessages` 与 `stepsEqual`：历史刷新时按 `entryId`（回退 `id`）复用未变更消息引用，保持正在逐帧播完的 `liveReveal` 消息身份并允许 `entryId` 更新。
   - 拆分 `ChatActionsContext`（导出 `useChatActions`）并通过 ref 稳定回调引用，移除 `AssistantBubble` 对全量 `messages` 的直接订阅；将 `sessionImages` 改为打开灯箱时按需 `collectSessionImages`，`markImageFailed` 不再在灯箱关闭时触发全局重渲染。
   - `ChatPane` 预计算 `failedPrompt` 与 `processOpen` 并仅向流式消息透传 `runStage` / `runStartedAt`；`MessageBubble` / `AssistantBubble` / `ProcessPanel` 使用自定义 `memo` 比较器；`AssistantBubble` 拆分直出图片、已完成工具路径与落定正文路径的提取缓存，流式 `text_delta` 期间不做正文正则路径扫描。
   - `MarkdownRenderer` 抽出记忆化 `MarkdownBlock`，在 `live && shown.length > 512` 时启用安全增量前缀词法解析（仅在空行边界且后随至少 2 个非空块、无 `def` 且不切断列表时冻结前缀；收尾时执行全量权威解析）。
   - `usePacedText` 收紧平滑窗口（初始 `interval: 120`、`cadence` `80–180ms`、`windowMs` 封顶 `520ms`、`rate >= 0.16`），保留 UTF-16 代理对安全与 `prefers-reduced-motion` / `document.hidden` 降级。

### 3.7 图片缩略图预览管线与多批次防 502 上下文治理（v0.9.0）

1. **多批次图片上下文治理**（`src/server/image-budget-core.ts`、`src/server/image-budget-extension.ts`）：
   - `ImageBudgetOptions` 新增可选 `maxKeptImages`（默认按预算档位：`<= 2 MB` 为 `6`、`<= 4 MB` 为 `8`、`> 4 MB` 为 `12`）。
   - `scan` 记录每张候选图的 `assistantStep`；第一段淘汰策略现行口径以本节下方「图片上下文预算与历史图片懒加载」为准（跨用户轮次淘汰早于当前回合的非固定临时 `toolResult` 图片，同一用户回合内不再按 `assistantStep` 激进淘汰，仅去重同路径/同哈希旧副本并在预算与张数上限内保留多批不同图片）。
   - 第二段自适应主动压缩：存活图 `>= 6` 张时使用 `{ maxDim: 1280, targetMaxBytes: 200 KiB }`（阈值 `220 KiB`），否则维持 `{ maxDim: 1536, targetMaxBytes: 280 KiB }`（阈值 `300 KiB`）；压缩缓存键升级为 `${hash}:${maxDim}:${targetMaxBytes}`。
   - 溢出二次收紧与数量硬上限：若压缩后仍超出 `budgetBytes`，按 `tightTarget`（最低 `96 KiB`、`maxDim: 1024`）执行二次压缩；第三段在超出 `budgetBytes` 或 `maxKeptImages` 时按优先级与数量上限联合淘汰，保留既有 `128 KiB` 文本预留与单图兜底规则。
   - `image-budget-extension.ts` 将 `targetMaxBytes` 透传给 `resizeImageInProcess` 与 `compressWithPillow`（Pillow 按 `max_dim` / `max_raw` 执行多档质量与降采样，全部超限时输出最小 JPEG 兜底）。
2. **按需缩略图预览与 HTTP 缓存**（`src/server/image-preview-service.ts`、`fs-service.ts`、`uploads-service.ts`、`server.ts`）：
   - 导出 `PREVIEW_WIDTH_BUCKETS = [160, 480, 720, 1280]`、`snapPreviewWidth`、`isRasterImage` 与 `ImagePreviewService`。
   - `/api/fs/raw`、`/api/uploads/:sessionId/:id/raw`、`/api/sessions/:id/images/:imageId` 均支持 `GET`/`HEAD`、`ETag` / `If-None-Match`（`304`）、`Cache-Control` 及可选 `?w=` 缩略图参数（跳过 SVG/GIF 与极小图片，按 `sha256(sourceKey|versionKey|width)` 原子缓存至 `<agentDir>/cache/thumbs/`，上限 `500` 文件 / `64 MiB`，并发上限 `3`，同键去重；Pillow 失败或缩略图不小于原图时回退原图）。
   - 前端 `imagePaths.ts` 新增 `withImagePreviewWidth` 与 `imageSources`；`AgentImageCard` 渲染 `720px` 预览并在原图未直出前不覆盖分辨率显示，失败回调仍传 `originalSrc`；`UserBubble` 缩略图走 `480px`；`Lightbox` 胶片条走 `160px`，主舞台与并排/卷帘对比通过 `useProgressiveImage` 先显 `720px` 预览并在后台静默预载无损原图后无缝切换（升级期间底部显示「原图加载中…」）。
   - `v0.9.1` 补齐批量路径预检 `POST /api/fs/exists`（`FsExistsRequest` / `FsExistsResponse`，`checkFsFilesExist` 上限 `64` 条路径、`uploads` 上限 `32` 条，单项越界/缺失/目录静默排除不阻断整批）与前端微任务合并钩子 `useVerifiedAutoAssets`（成功缓存 `60s`、缺失缓存 `5s`、瞬时网络失败不负缓存）；未确认存在的不自动挂载卡片，确认缺失同步标记避免进入灯箱胶片条；可选探测卡在 `onLoad` 前仅渲染离流 `1×1` 透明探针（`.agent-img-probe`），杜绝弱网空灰条与无效 `404` 占满连接池。

---

## 4. `pi` v1.12.0 RPC 桥接规范与避坑约束

### 4.1 严格 LF 分帧与跨平台启动

- **严禁使用 `node:readline`**（`readline` 会把 `U+2028` / `U+2029` 视为行分隔符，破坏合法 JSONL 字符串）。
- 必须使用 `Buffer` / UTF-8 解码器仅按 `\n`（`0x0A`）切分，并剥离行尾可选的 `\r`（`0x0D`）。
- 持续读取 `stdout` 防止管道缓冲写满阻塞 `pi`；写入 `stdin` 时遵守背压（`drain` 事件）。
- `stderr` 仅作为诊断环形日志保存（供崩溃提示与排查），绝不参与协议解析。
- 跨平台可执行文件解析：优先读取 `process.env.PI_BIN`；Windows 下正确兼容 `pi.cmd` / `pi.ps1` 或通过 `node` 直接拉起 `@earendil-works/pi-coding-agent` 入口 JS 文件，避免 shell 注入与参数转义问题。

### 4.2 生命周期与状态机

- 每个 RPC 命令携带唯一字符串 `id`，响应严格按 `id` 关联（禁止假设响应顺序）。
- `prompt` 响应中 `data.disposition` 取值：
  - `"started"`：已启动新一轮 run，等待后续事件至 `agent_settled`。
  - `"queued"`：当前正在流式运行，已进入 `steer` 或 `followUp` 队列。
  - `"handled"`：已被扩展命令或输入处理器直接消费，**不会**触发 `agent_settled`，前端不得卡死在「运行中」态。
- **回合结束判定**：必须以 **`agent_settled`（`{ aborted }`）** 为准，而非 `agent_end`（后者可能紧跟自动重试、overflow compaction、steer 或 follow-up）。
- **交互式停止（Stop / Esc）**：必须先发送 `clear_queue` 取回未发出的 `steering` 与 `followUp` 文本（返回给前端回填 Composer，避免用户输入丢失），再发送 `abort`。

### 4.3 核心 RPC 命令映射

| 领域 | 命令（`pi --mode rpc`） | 用途 |
| --- | --- | --- |
| 对话与队列 | `prompt`（支持 `images`、`streamingBehavior`）、`steer`、`follow_up`、`abort`、`clear_queue` | 发消息、插话引导、排队、停止 |
| 会话管理 | `new_session`、`switch_session`、`fork`、`clone`、`get_fork_messages`、`set_session_name` | 新建、切换、分叉、重命名 |
| 状态与历史 | `get_state`、`get_messages`、`get_entries`（支持 `since` 游标）、`get_tree`、`get_session_stats` | 状态校准、增量同步、统计 |
| 模型与推理 | `get_available_models`、`set_model`、`get_available_thinking_levels`、`set_thinking_level` | 动态切换模型与思考深度 |
| 队列与压缩 | `set_steering_mode`、`set_follow_up_mode`、`compact`、`set_auto_compaction` | 队列策略、手动/自动压缩 |
| 命令发现 | `get_commands` | 拉取扩展命令、Prompt 模板与 Skills |
| 扩展弹窗回执 | `extension_ui_response` | 响应 `select`/`confirm`/`input`/`editor` |

### 4.4 流式事件重建与 Extension UI 子协议

- `message_update` 为 delta-only（省略累计 `message` 与 `partial`）：
  - 前端/服务端按 `contentIndex` 缓存 `text_delta` / `thinking_delta` / `toolcall_delta` 用于实时展示。
  - 当收到 `text_end` / `thinking_end` / `toolcall_end` 时，以其中的权威内容覆盖对应块。
  - 当收到 `message_end` 时，以权威完整 `message` 覆盖整个临时消息。
- 工具执行：按 `toolCallId` 关联 `tool_execution_start`、`tool_execution_update`、`tool_execution_end`（记录 `durationMs` 与 `isError`）。
- 队列与状态事件：同步 `queue_update`（`steering` / `followUp` 全量列表）、`compaction_start/end`、`auto_retry_start/end`、`session_info_changed`、`thinking_level_changed`。
- **Extension UI 子协议**：
  - 阻塞弹窗（等待前端 `extension_ui_response`）：`select`、`confirm`、`input`、`editor`（若含 `timeout` 字段，仅作倒计时视觉提示，超时自动解析由 `pi` 端处理；取消时发送 `{ cancelled: true }`）。
  - 单向通知（无需响应）：`notify`（Toast）、`setStatus`（状态栏）、`setWidget`（Composer 上/下方轻量提示条）、`setTitle`、`set_editor_text`。

---

## 5. Session 索引与磁盘兼容（JSONL 真值源 + SQLite 缓存）

- **唯一真值源**：原生 `~/.pi/agent/sessions/--<encoded-cwd>--/<timestamp>_<session-id>.jsonl`（严格兼容 `pi` v3 树形格式：`session` header、`message`、`session_info`、`model_change`、`thinking_level_change`、`compaction`、`branch_summary`、`custom_message`、`label`、`usage`）。
- **可丢弃索引缓存**：`<agentDir>/pi-codex-webui.sqlite`（删除后下次启动自动重建），使用 `node:sqlite`（`DatabaseSync`）并启用 WAL 模式。
- **表结构要点**：
  - `workspaces`：`path` (PK)、`encodedName`、`lastOpenedAt`、`isPinned`
  - `sessions`：`id` (PK)、`filePath` (UNIQUE)、`cwd`、`title`、`parentSession`、`createdAt`、`updatedAt`、`mtimeMs`、`fileSize`、`messageCount`、`lastModel`、`lastThinkingLevel`
- **增量同步策略**：基于各会话目录内文件总数与最大 `mtimeMs` 计算轻量签名，未变化时直接命中 SQLite，仅重扫新增或变更的 JSONL 文件。

---

## 6. Codex GUI 风格前端视觉与交互规范

- **语言与主题**：
  - 全界面 **简体中文**（专有名词如 `Git`、`Diff`、`Token`、`Fork`、`Steer`、`Compact`、`Model`、`MCP` 可保留清晰英文）。
  - 支持 **浅色 / 深色双主题**（默认跟随系统 `prefers-color-scheme`，支持手动一键切换并持久化到 `localStorage`）。
- **视觉设计令牌（中性、克制、高对比度）**：
  - 浅色画布：侧栏 `#F7F7F8`、主画布 `#FFFFFF`、卡片/浮层 `#FFFFFF`、细边框 `rgba(0,0,0,0.08)`、主文字 `#111827`、次文字 `#6B7280`。
  - 深色画布：侧栏 `#111216`、主画布 `#0D0E11`、卡片/浮层 `#16181D`、细边框 `rgba(255,255,255,0.08)`、主文字 `#F3F4F6`、次文字 `#9CA3AF`。
  - 强调色保持克制单色/低饱和状态色（运行中蓝/青脉冲、待确认琥珀色、成功翠绿、错误绯红）。
  - 所有 Token 数、费用、耗时、内存、行号统一启用 `font-variant-numeric: tabular-nums`。
- **界面极简文案红线**：
  - 正式前端界面保持克制纯粹，**不在弹窗底栏、空状态或设置页展示实现原理、配置文件路径或底层机制介绍类文字**（例如「同步写入 models.json」「按需懒启动子进程」等说明仅保留在文档中）。
- **三栏浮层卡片布局与动效规范（桌面优先 + 窄屏响应式抽屉）**：
  - 桌面端采用柔和外框画布 + 四周统一留白（`12px`），左、中、右三栏均为带细边框与轻阴影的圆角浮层卡片（`border-radius: 14px`）；移动端左侧/右侧抽屉同样保留外框呼吸留白。
  - 动效仅使用显式属性过渡（严禁 `transition: all`）并严格尊重 `prefers-reduced-motion`：左右侧栏与工作区分组支持展开/收起滑动动效；弹窗、浮层、全屏 Lightbox 与切换新面板时带克制的缩放放大浮现动效（`scale` + `opacity`）。
  1. **左侧导航栏（浮层圆角卡片）**：
     - 顶部快捷入口：`新建会话`（弹出项目选择器，支持已有项目与自定义目录）、`搜索会话`（`Ctrl+K` 折叠式内联搜索）、`插件与扩展`（扩展 / MCP / 技能启停 + 添加）、`定时任务`（零 Cron 术语的白话自然语言调度器）。
     - 按 Workspace（目录）分组平滑折叠，支持 `+ 新建会话` 与悬停显示完整路径。
     - 每条 Thread 单行展示：状态指示点（idle / running / waitingUi / error）、标题、Fork 标记、相对时间与悬停操作（重命名 / 克隆 / 删除）。
     - 底部状态区：**VPS 内存与活跃 Worker 胶囊**（点击弹出详情浮层，展示总内存/可用内存/服务端 RSS/档位与各 Worker 一键回收按钮）、主题切换、设置（Model Manager）入口。
  2. **中间主对话区**：
     - 顶栏：可内联编辑的会话标题、Workspace 路径面包屑、隧道连接状态指示、右侧抽屉切换按钮（带 Git 变更文件数徽章）。
     - 对话流：用户消息气泡（悬停提供「从此处分叉 Fork」按钮）、统一可折叠流式过程面板（运行中实时展开思考增量与工具调用状态/输出流，完成思考与工具执行后自动平滑收起为单行摘要，仅保留最终结论与代码/图片卡片；支持随时手动点击展开或收起，且尊重运行中用户的手动切换状态不强行覆写）、Agent 嵌入式图片输出卡片、Compaction 与 Branch Summary 分隔卡。
     - 悬浮底部 Composer：
       - 自动增高输入框；
       - `@` 触发当前 Workspace 文件模糊引用（自动过滤 `node_modules` / `.git`）；
       - 支持剪贴板粘贴、拖拽、点击按钮选择图片（转 `ImageContent` base64 预览缩略图并可移除）；
       - `/` 触发斜杠命令面板（聚合 `get_commands` 返回的扩展命令 / Prompt 模板 / Skills 与内建 `/compact`）；
       - 底部控制条（对标 Codex 极简排布，无底部冗余提示行）：左侧为单个 **`+` 合并按钮**（弹出 `上传图片` / `引用工作区文件 @` / `调用命令与技能 /`）与**上下文进度环**（显示占比，悬停明细，点击手动 `/compact`）；右侧为合并式**「模型 + 思考强度」单胶囊**（弹出 4 档思考强度步进滑块浮层，点击模型名可切入分组模型列表）与正圆发送/停止按钮；运行中额外显示 **「插话引导（Steer）」** 与 **「排队下条（Follow-up）」** 及待发队列条。
     - 全局 `Extension UI` 交互层：居中断点弹窗渲染 `select` / `confirm` / `input` / `editor`；右上轻量 Toast 渲染 `notify`；Composer 上/下方渲染 `setWidget`；底栏渲染 `setStatus`。
  3. **右侧可折叠审查抽屉（支持拖拽调节宽度）**：
     - **Tab 1「变更审查」**：展示当前 Workspace 的 Git 变更列表（Modified / Added / Deleted / Untracked + 增删行统计），高亮标注本轮 Agent 涉及的文件；选中后展示 **Unified / Split 可切换 Diff 视图**；提供带二次确认的单文件 **回滚（Discard）** 按钮。非 Git 仓库时给出友好降级提示。
     - **Tab 2「文件与图片预览」**：轻量目录树（按需懒加载且可一键收起，尊重 `.gitignore`，自动跳过超深/超大构建目录）；
       - 文本与代码：语法高亮只读代码预览、Markdown 渲染切换、超过大小阈值（默认 `512KB`）截断提示与下载按钮；
       - **图片原生预览与全屏 Lightbox**：支持 `png` / `jpg` / `jpeg` / `webp` / `gif` / `svg` / `avif` / `bmp` / `ico`，右侧抽屉默认纯色底并铺满可用宽度；点击任意图片（对话流 / Diff / 文件树）可进入全屏 Lightbox（基于真实舞台宽高动态计算「适应」与 `1:1`，支持滚轮缩放、拖拽平移、按需棋盘底、左右切图、路径复制与原图下载）。

---

## 7. 内置 Model / Provider 管理器规范

- **数据源**：直接读写 `<agentDir>/models.json`，与原生 `pi` 完全共享。
- **写入安全**：写入前执行 Schema 校验（URL 合法性、字段类型、禁止密钥包含换行/引号/空白或 `NAME=value` 壳变量粘贴），采用临时文件 + `rename` 原子替换避免损坏配置。
- **密钥脱敏红线**：
  - 后端 **永不** 将明文 `apiKey` 返回给前端。
  - 返回结构仅包含 `hasKey: boolean` 与 `maskedKey: string | null`（例如 `sk-****abcd`）。
  - 编辑 Provider 时若 `apiKey` 字段留空或未修改，表示保留原密钥不变；显式传入 `clearApiKey: true` 才清空。
- **支持功能**：
  - 新增 / 编辑 / 删除 Provider（OpenAI-compatible、Anthropic、Google、Ollama / vLLM 等）。
  - 单模型条目维护：`id`、`name`、`contextWindow`、`maxTokens`、`reasoning`、`input`（`text` / `image`）。
  - **连通性探测（Probe）**：请求目标端点并返回 HTTP 状态码、延迟（ms）与错误信息。
  - **模型拉取（Discover）**：调用 `{baseUrl}/models` 返回可选模型列表供前端勾选导入。
- **首启引导**：当检测不到任何可用 Provider 时，空状态页面直接提供直达「模型管理」的配置按钮。

---

## 8. HTTP REST 与 WebSocket 契约（TypeScript 接口）

### 8.1 通用返回与错误码

```ts
export interface ApiError {
  code:
    | "UNAUTHORIZED"
    | "BAD_REQUEST"
    | "NOT_FOUND"
    | "FORBIDDEN_PATH"
    | "WORKER_LIMIT_REACHED"
    | "PI_NOT_AVAILABLE"
    | "GIT_NOT_REPO"
    | "CONFLICT"
    | "INTERNAL_ERROR";
  message: string;
  details?: Record<string, unknown>;
}
```

### 8.2 核心数据结构

```ts
export type PresetMemoryTier = "low" | "standard" | "high";
export type MemoryTier = PresetMemoryTier | "custom";
export interface MemoryPolicyUpdateRequest {
  memoryTier: MemoryTier;
  maxWorkers?: number;
  idleTtlSec?: number;
}
export type ImageBudgetMb = number | null;
export type WorkerStatus = "starting" | "idle" | "running" | "compacting" | "waitingUi" | "error";

export interface SystemMetrics {
  memoryTier: MemoryTier;
  hostTotalBytes: number;
  hostAvailableBytes: number;
  serverRssBytes: number;
  serverHeapUsedBytes: number;
  maxWorkers: number;
  idleTtlSec: number;
  activeWorkerCount: number;
  workers: WorkerSummary[];
  updatedAt: string;
}

export interface WorkerSummary {
  sessionId: string;
  cwd: string;
  title: string;
  status: WorkerStatus;
  lastActiveAt: string;
  idleSec: number;
  rssBytes: number | null;
  pendingUiCount: number;
}

export interface WorkspaceSummary {
  path: string;
  name: string;
  sessionCount: number;
  lastUpdatedAt: string | null;
}

export interface SessionSummary {
  id: string;
  cwd: string;
  title: string;
  filePath: string;
  parentSession: string | null;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
  lastModel: string | null;
  lastThinkingLevel: string | null;
  workerStatus: WorkerStatus | null;
}

export interface ImageAttachment {
  type: "image";
  data: string; // base64
  mimeType: string;
}

export interface ContextUsage {
  tokens: number | null;
  contextWindow: number;
  percent: number | null;
}
```

### 8.3 HTTP REST 端点清单

| 方法与路径 | 说明 |
| --- | --- |
| `GET /api/health` | 健康检查（返回版本、`pi` 可用性、是否需要鉴权、`hasConfiguredProvider`） |
| `GET /api/system/metrics` | 获取宿主机内存、服务端 RSS、档位与活跃 Worker 列表 |
| `GET /api/workspaces` | 列出已索引 Workspace 与会话计数（支持 `?q=` 搜索） |
| `POST /api/workspaces` | 注册/打开新 Workspace 目录（校验存在且为目录） |
| `GET /api/sessions` | 获取会话列表（支持按 ID 精确过滤 `?id=`、 `?cwd=`、`?q=`、`?limit=`、`?offset=`） |
| `POST /api/sessions` | 在指定 Workspace 登记新会话草稿（懒启动，首条消息时才拉起 `pi`） |
| `GET /api/sessions/:id/history` | 从 JSONL 读取会话树投影消息、分支摘要与统计 |
| `POST /api/sessions/:id/fork` | 从指定 `entryId` 分叉出新会话，返回新 `SessionSummary` |
| `POST /api/sessions/:id/clone` | 克隆当前分支为新会话 |
| `PATCH /api/sessions/:id/rename` | 修改会话显示名称 |
| `DELETE /api/sessions/:id` | 停止关联 Worker（若有）并删除会话 `.jsonl` 与索引记录 |
| `GET /api/workers` | 列出活跃 Worker 详情 |
| `POST /api/workers/:sessionId/stop` | 优雅停止并回收指定会话的 Worker 进程 |
| `GET /api/git/status?cwd=...` | 获取 Git 变更文件列表（含 `additions`/`deletions`/`status`） |
| `GET /api/git/diff?cwd=...&path=...` | 获取单文件原始 Diff 与双侧行数据（供 Unified / Split 渲染） |
| `POST /api/git/discard` | `{ cwd, path }` 放弃单文件未提交修改（或移除未追踪文件需显式标志） |
| `GET /api/fs/tree?cwd=...&rel=...` | 懒加载目录树节点（强制校验 `realpath` 在 Workspace 内） |
| `GET /api/fs/search?cwd=...&q=...` | `@` 引用使用的模糊文件搜索（限条数、忽略构建/依赖目录） |
| `GET /api/fs/file?cwd=...&rel=...` | 文本/代码预览（含截断标志 `truncated`、总大小、类型 `text`/`image`/`binary`） |
| `GET /api/fs/raw?cwd=...&rel=...` | 二进制文件流输出（主要用于图片原生预览与下载，严格 MIME 与越界校验，SVG 加安全响应头） |
| `GET /api/models/providers` | 获取脱敏后的 Provider 与模型配置列表 |
| `PUT /api/models/providers/:id` | 新增或更新 Provider（原子写回 `models.json`） |
| `DELETE /api/models/providers/:id` | 删除指定 Provider |
| `POST /api/models/probe` | 测试指定 Provider / baseUrl 连通性与耗时 |
| `POST /api/models/discover` | 调用 `{baseUrl}/models` 拉取候选模型列表 |

### 8.4 WebSocket `/ws` 双向消息联合类型

```ts
export type ClientWsMessage =
  | { type: "ping"; ts: number }
  | { type: "subscribe"; sessionId: string; lastSeq?: number }
  | { type: "unsubscribe"; sessionId: string }
  | {
      type: "prompt";
      requestId: string;
      sessionId: string;
      cwd: string;
      message: string;
      images?: ImageAttachment[];
      streamingBehavior?: "steer" | "followUp";
    }
  | {
      type: "steer";
      requestId: string;
      sessionId: string;
      message: string;
      images?: ImageAttachment[];
    }
  | {
      type: "followUp";
      requestId: string;
      sessionId: string;
      message: string;
      images?: ImageAttachment[];
    }
  | { type: "abort"; requestId: string; sessionId: string }
  | { type: "clearQueue"; requestId: string; sessionId: string }
  | {
      type: "setModel";
      requestId: string;
      sessionId: string;
      provider: string;
      modelId: string;
    }
  | { type: "setThinkingLevel"; requestId: string; sessionId: string; level: string }
  | {
      type: "compact";
      requestId: string;
      sessionId: string;
      customInstructions?: string;
    }
  | { type: "getCommands"; requestId: string; sessionId: string }
  | { type: "getModels"; requestId: string; sessionId: string }
  | {
      type: "extensionUiResponse";
      sessionId: string;
      id: string;
      value?: string;
      confirmed?: boolean;
      cancelled?: boolean;
    };

export type ServerWsMessage =
  | { type: "pong"; ts: number }
  | { type: "systemMetrics"; metrics: SystemMetrics }
  | {
      type: "commandResult";
      requestId: string;
      sessionId: string;
      success: boolean;
      data?: unknown;
      error?: ApiError;
    }
  | {
      type: "threadSnapshot";
      sessionId: string;
      seq: number;
      status: WorkerStatus;
      isStreaming: boolean;
      isCompacting: boolean;
      model: unknown | null;
      thinkingLevel: string | null;
      availableThinkingLevels: string[];
      contextUsage: ContextUsage | null;
      partialAssistant: unknown | null;
      activeTools: Record<string, unknown>;
      queue: { steering: string[]; followUp: string[] };
      pendingUiRequests: Record<string, unknown>[];
      statusMap: Record<string, string>;
      widgets: Record<string, { lines: string[]; placement: "aboveEditor" | "belowEditor" }>;
    }
  | {
      type: "rpcEvent";
      sessionId: string;
      seq: number;
      event: Record<string, unknown>;
    }
  | {
      type: "workerStateChanged";
      sessionId: string;
      status: WorkerStatus | null;
      reason?: string;
    }
  | {
      type: "error";
      error: ApiError;
    };
```

### 8.5 路径安全约束

所有涉及本地文件系统的接口（`/api/fs/*`、`/api/git/*`）必须经过 `path-guard.ts` 校验：

1. 验证 `cwd` 属于已存在且受允许的 Workspace 路径。
2. 对拼接后的目标路径调用 `fs.realpath()`（新增/未追踪或删除目标回退校验父目录）。
3. 断言规范化后的真实路径严格位于 Workspace `realpath` 目录之内（防 `..` 与符号链接穿越）。
4. `/api/fs/raw` 输出 SVG 时附加 `Content-Security-Policy: sandbox` 与 `X-Content-Type-Options: nosniff`，防止 XSS。

---

## 9. 关键边界与异常处理清单

| 场景 | 预期行为 |
| --- | --- |
| `pi` 未安装或版本不兼容 | `/api/health` 返回 `piAvailable: false` 与安装指引，界面展示清晰修复引导，不崩溃 |
| `pi` 子进程运行时崩溃/OOM 退出 | 记录最近 stderr 诊断，标记 Worker 为 `error`，向订阅前端广播退出原因并允许一键重试恢复 |
| 无任何可用 Provider | 首启空状态页展示配置引导条，直达内置「模型管理」弹窗 |
| 发送按钮连点 / 并发提交 | 前端按 `requestId` + 提交中状态锁防抖；后端同一会话严格按 `isStreaming` 决定是否要求 `streamingBehavior` |
| 超大文本或二进制文件预览 | 超过 `512KB` 的文本文件截断提示并支持下载；非图片二进制文件仅显示元信息与下载入口 |
| 图片附件过大 | 前端限制单张/总 Base64 体积阈值（建议单张 `<= 10MB`），超限给出明确提示，防止撑爆 1GB VPS 内存 |
| Git 非仓库目录 | `/api/git/*` 返回 `GIT_NOT_REPO`，右侧「变更审查」优雅降级并引导切换至「文件与图片预览」 |
| SSH 隧道闪断 / 浏览器后台休眠 | 自动指数退避重连 WS，携带 `lastSeq` 补发增量或重建快照，不丢字不重复 |
| Worker 达到上限且全部繁忙 | 返回 `WORKER_LIMIT_REACHED`，弹出活跃 Worker 列表允许用户一键停止释放内存 |

---

## 10. 分阶段开发里程碑（M1–M4）

| 里程碑 | 交付内容 | 完成标准 |
| --- | --- | --- |
| **M1：骨架 + 核心后端与 RPC 桥接** | `pnpm` 工程初始化、共享类型契约、严格 LF `rpc-client.ts`、内存自适应 `worker-pool.ts`、SQLite `session-index.ts`、JSONL `session-reader.ts`、HTTP+WS 服务、核心单测 | 单测全绿（含 `U+2028`/`U+2029` 分帧、`agent_settled` 状态机、Worker LRU 驱逐、路径穿越拦截）；真实对接本机 `pi v1.12.0` 完成一轮流式对话验证 |
| **M2：Codex 风格前端与核心对话流** | 浅/深双主题设计令牌、全中文三栏布局、Workspace/Thread 导航、流式 Markdown / 思考折叠 / 工具卡片、Composer（模型/思考切换 + Steer/Queue + Stop）、SSH 断线重连续接 | 桌面与窄屏视觉协调无溢出，断线重连流式不重复不丢失，Worker 状态与底栏内存胶囊实时更新 |
| **M3：完整 `pi` 生态与右侧审查抽屉** | Extension UI 弹窗/Toast/Widget、Session Fork、`@` 文件引用、图片粘贴、`/` 斜杠命令、上下文环与 Compact、Model/Provider 管理器、Git Diff（Unified/Split + Discard）、轻量文件树与图片原生预览 | 全部契约功能实机端到端通过，`models.json` 密钥全程脱敏 |
| **M4：双入口打包、1GB VPS 压测与发布** | `bin/pi-codex-webui.mjs` + `index.ts`（`pi --web`）预编译打包、低内存环境压测（Node RSS `<= 50MB`、空闲自动回收验证）、端到端烟雾测试与发布文档 | 干净环境免构建启动成功，烟雾测试全绿 |

### 运行实例与订阅确认
客户端 subscribe 可带 runId 与 lastSeq。服务器先返回 subscribed（sessionId、可选 runId 与可选 hasWorker），再按现有契约发送快照或重放。rpcEvent 与 threadSnapshot 携带运行实例 runId，实例变化时清空旧序号。未确认的发送在重连后先核对历史，禁止自动重复投递。当 subscribed 返回 `hasWorker: false` 或心跳 `systemMetrics` 显示后端 Worker 已不存在/已空闲时，前端主动收敛残留运行态与计时器。

### 索引更新
每轮结束后通过 sessionUpdated 推送最新 session 摘要。GET /api/sessions 的 q 兼查活动分支的用户及助手正文，不索引思考、工具输出或图片。SQLite 版本 1 增加 search_text，旧库启动时从 JSONL 重建。

### 模型探测
POST /api/models/probe 无 modelId 时只检查目录。带 modelId 时发送可能收费的短对话，必须收到非空模型文本才视为推理成功。服务端只向已保存的对应地址附加已存密钥。配置变化后回收空闲进程，繁忙进程完成后再回收。

### 扩展管理与项目信任
`GET /api/trust?cwd=...` 读取指定工作区的项目信任状态（`{ cwd, trusted, decision, inherited }`），继承自上级目录的决定会标记 `inherited: true`。`POST /api/trust`（需 `X-Webui-Action: confirm`）接收 `{ cwd, trusted: boolean | null }` 并原子写入 `trust.json`（键按字典序排列），同时触发空闲 Worker 回收。

`GET /api/extensions?cwd=...` 读取项目配置，省略 `cwd` 时读取个人配置。条目可选携带 `source`（脱敏后的原始来源字符串）。`POST /api/extensions/prepare` 解析来源与范围，返回有效期两分钟的单次 `ticket`；用户确认后 `POST /api/extensions/apply` 只接受该 `ticket`。两个请求均需要 `X-Webui-Action: confirm`。

当项目尚未信任时，`POST /api/extensions/prepare` 返回 HTTP `403` 及结构化详情 `{ details: { reason: "untrusted", cwd } }`，前端据此弹出信任选项面板，支持信任并自动继续原操作或保留表单草稿切换至个人全局。

`ResourceChange.action` 支持 `install` / `rename` / `remove` / `enable` / `disable` / `check`。扩展/技能的自定义名称保存在 `settings.json` 顶层 `webuiPackageNames` 映射中（保持 `packages` 原始字符串条目不被 `pi` 标记为 filtered），留空恢复默认来源名称；MCP 服务通过重命名 `mcpServers` 键实现改名并保留启用状态。Git 来源解析支持规范化 `https://github.com/owner/repo`、`.git`、尾部 `/`、`/tree/<ref>`、`/commit/<sha>` 与 `git:` 格式，解析带注记标签时优先解引用 `^{}` 提交哈希。更新已停用包时会同步刷新 `webuiDisabled` 中的来源版本。凭据只填写环境变量名，npm 和 Git 使用固定版本或提交，本地来源引用路径。斜杠菜单通过 `getCommands` 查询当前运行进程。

### 定时任务
SQLite 版本 2 保存每次执行、权限与独立会话。POST /api/schedules 新建或按 id 编辑，writable 默认 false，开启需重新确认和 X-Webui-Action: confirm。日历按北京时间计算，runAt 为带时区时间，存储使用 UTC。每两秒检查，单次迟到超过 30 秒记为错过，周期按当前时间重算且不并发重入。旧版任务升级时暂停，需复核后开启。只读任务限制 pi 内置工具并关闭项目扩展、MCP、技能等，不提供操作系统级文件隔离。执行超时 15 分钟。

### 工作区
POST /api/workspaces 接受绝对路径或 ~/ 开头路径，create=true 经确认后递归创建。POST /api/workspaces/browse 返回目录，POST /api/workspaces/remove 只解除注册并隐藏会话，重新注册可恢复。GET /api/fs/tree 支持 offset 分页。

### 会话文件上传
- `POST /api/uploads?sessionId=...&name=...`（可选请求头 `X-Upload-Name`、`X-Upload-Mime`）：以原始二进制流写入 `~/.pi/agent/uploads/<sessionId>/`，单文件上限 `50 MB`（超限返回 HTTP `413` 并清理临时文件），返回 `201` `UploadedFileItem`（`{ id, sessionId, name, path, sizeBytes, mimeType, createdAt }`）。
- `GET /api/uploads/:sessionId`：按修改时间倒序列出会话内已上传文件（忽略 `.tmp-*` 与符号链接）。
- `GET /api/uploads/:sessionId/:id/preview`：复用 `512 KB` 文本/图片/二进制嗅探预览，返回 `FsFilePreviewResponse` 并携带 `uploadRef: { sessionId, id }`。
- `GET /api/uploads/:sessionId/:id/raw`：以 `O_NOFOLLOW` 流式输出原始文件，对 `.svg` / `.html` / `.htm` / `.xhtml` / `.xml` 附加 `Content-Security-Policy: sandbox` 与 `X-Content-Type-Options: nosniff`。
- `DELETE /api/uploads/:sessionId/:id`：删除单个上传文件；`DELETE /api/sessions/:id` 会同步清理该会话的整个上传目录。
- 所有路径均校验 `sessionId` / `id` 合法性并执行 `lstat` + `realpath` 边界检查，越界或符号链接一律返回 `403`。

### v0.2.0 前端
浏览器只使用真实服务，状态栏按 WebSocket 和会话订阅确认显示连接状态。由真实进程驱动工具、命令与交互弹窗。迁移只清理匹配旧预置值的示例记录，不删除用户会话。

### 插件侧栏开放接口与 MCP App 契约（v0.4.0）

支持两类沙箱面板：**独立静态前端（`static`）**与 **MCP App（`mcpApp`，`ui://` 资源）**，统一在右侧审查抽屉「扩展面板」Tab 中渲染，并默认在左侧栏渲染快捷入口（`location: "sidebar"`）。未安装任何面板时保持原 2-Tab 布局。

#### 1. 清单发现与项目信任门禁
- 独立清单目录：全局 `<agentDir>/webui-panels/*.json`，项目 `<workspace>/.pi/webui-panels/*.json`。
- 已安装 `pi` 扩展包自动发现：读取 `<agentDir>/settings.json` 与 `<workspace>/.pi/settings.json` 的 `packages`（跳过 `webuiDisabled` 停用包），按 `pi` 安装布局解析 `git:`（`<scopeDir>/git/<host>/<owner>/<repo>`）、`npm:`（`<scopeDir>/npm/node_modules/<pkg>`）及本地路径，依次检查 `<pkgRoot>/pi-webui.json` 与 `<pkgRoot>/package.json` 的 `piWebui` 字段。
- 稳定 ID：全局独立 `global:<manifestId>`，项目独立 `project:<manifestId>`，扩展包 `pkg:<sha256(scope:source).slice(0,12)>:<manifestId>`。
- 项目信任门禁：`<workspace>/.pi` 非符号链接；未通过 `trust.json` 信任校验的项目级面板仅返回元数据（`trusted: false`、`assetUrl: null`），在左侧栏标注「待信任」，前端点击后展示信任确认面板；绝不签发 `assetToken`、绝不读取静态文件或连接项目级 MCP Server。

`pi-webui.json` 示例（适配 `pi-gemini-purge` 等扩展包）：

```json
{
  "schemaVersion": 1,
  "panels": [
    {
      "id": "purge-console",
      "title": "Purge 控制台",
      "icon": "shield",
      "location": "sidebar",
      "entry": { "kind": "static", "dir": "./web", "html": "index.html" },
      "capabilities": ["readContext", "notify", "openFilePreview", "sendPrompt", "storage"],
      "keepAlive": false
    }
  ]
}
```

#### 2. HTTP 接口与只读 `assetToken` 隔离
- `GET /api/panels?cwd=...`：返回当前全局 + 可选项目级 `PanelDescriptor[]`。
- `GET/HEAD /api/panels/:id/assets/:assetToken/*`：仅凭随机 32 字节只读 `assetToken` 鉴权（`timingSafeEqual`），不依赖主站 Cookie（适配 `sandbox="allow-scripts allow-forms"` 不透明源 iframe 与 ES Module 加载），且该令牌不可访问任何其他 `/api/*` 或 `/ws` 接口。响应执行 `lstat` + `realpath` + `O_NOFOLLOW` 边界检查（单文件上限 `10 MB`），附加 `X-Content-Type-Options: nosniff`、`Access-Control-Allow-Origin: *`、`Cross-Origin-Resource-Policy: cross-origin`、`Cache-Control: no-store`；HTML 响应附加严格 `Content-Security-Policy`（显式宿主机源，默认 `connect-src 'none'`，仅放行清单声明的 `https://` 或回环 `http://` 域名）。
- `GET /api/panels/:id/mcp-resource?cwd=...`：读取绑定 MCP Server 的 `ui://` 资源（上限 `2 MB`），返回 `PanelMcpResourceResponse`（含净化后的 `csp` 与 `prefersBorder`）。
- `POST /api/panels/:id/mcp-call`：请求体 `{ cwd?, name, arguments? }`，校验面板声明 `callMcpTool` 能力且仅限调用绑定服务。
- `GET /api/panels/mcp/resource?server=...&uri=...&cwd=...` 与 `POST /api/panels/mcp/call`：供对话流中带 `_meta.ui.resourceUri` 的工具结果动态唤起 MCP App 使用（仅当 `cwd` 已信任时查阅项目 `.pi/mcp.json`，否则仅查阅全局 `<agentDir>/mcp.json`）。
- 轻量 `McpClientPool`：零外部依赖，支持 stdio（严格 LF 分帧，复用 `LfJsonlDecoder`）与 Streamable HTTP（兼容 JSON 与 SSE），`${VAR_NAME}` 环境变量展开不落日志，按内存档位控制最大并发（`low: 2` / `standard: 4` / `high: 6`）与空闲自动回收（`90s` / `180s` / `300s`）。

#### 3. 沙箱与 `postMessage` JSON-RPC 2.0 协议
- iframe 固定使用 `sandbox="allow-scripts allow-forms"`（**严禁**附加 `allow-same-origin`）与 `referrerPolicy="no-referrer"`；MCP App `srcDoc` 额外注入严格 `<meta http-equiv="Content-Security-Policy">`。
- 宿主仅响应来自当前 `iframe.contentWindow` 的 JSON-RPC 2.0 消息：
  - `ui/initialize`：握手返回 `protocolVersion: "2025-06-18"`、`hostInfo`、`hostCapabilities` 与 `hostContext`（含 `theme`、主题 CSS 变量、`locale: "zh-CN"`、`workspacePath`、`activeSessionId`、`sessionTitle`、`drawerWidth`）。
  - `ui/notifications/host-context-changed`：主题、会话或抽屉宽度变更时主动推送。
  - `ui/notifications/tool-input` / `ui/notifications/tool-result`：工具结果唤起 MCP App 时自动注入。
  - `tools/call`（需 `callMcpTool`）：代理调用绑定的 MCP Server 工具。
  - `ui/message`（需 `sendPrompt`）：默认安全回填至输入框；`mode: "send"` 需经用户确认后发送。
  - `ui/open-link`：仅允许 `http://` / `https://` 外链。
  - `pi/openFilePreview`（需 `openFilePreview`）：联动右侧「文件与图片」预览工作区文件。
  - `pi/notify`（需 `notify`）：触发限频 Toast 通知。
  - `pi/storage.get` / `pi/storage.set`（需 `storage`）：按面板 ID 隔离的 `localStorage`（上限 `256 KB`）。
- 工具结果联动：`session-reader.ts` 与前端 `tool_execution_end` 自动提取 `toolResult` 中 `_meta.ui.resourceUri`（或 `_meta["ui/resourceUri"]`）到 `ToolExecutionItem.uiResource`，工具卡片展示「在侧栏打开」按钮。

### 图片上下文预算与历史图片懒加载（v0.5.0）

- 图片上下文预算：`GET /api/system/image-budget` 返回 `{ budgetMb: number | null }`；`POST /api/system/image-budget` 接收 `{ budgetMb: 2 | 4 | 8 }`（预设，默认 `4 MB`）、`{ budgetMb: <number >= 0.5> }`（自定义上限，不设张数硬顶且不触发预设 `crowded` 收紧）或 `{ budgetMb: null }`（不限制，跳过图片压缩、Read-Once 过期与淘汰），原子写入 `<agentDir>/webui-image-budget.json`（`0o600`），配置文件损坏时拒绝覆写，实时生效无需重启 Worker。
- Worker 自动挂载：交互会话启动 `pi --mode rpc` 时自动附加 `-e image-budget-extension.js` 与 `PI_WEBUI_AGENT_DIR` / `PI_WEBUI_SESSION_ID`。扩展在 `context` 钩子内执行二段压缩（优先调用 `pi` 内置 `image-resize-core`，回退 `python3` + `PIL`）与分级淘汰（固定参考图 > 最近 1–2 轮 > 首轮参考图 > 早于当前回合的临时图；当前回合内按路径/哈希去重旧副本并在预算与张数上限内保留多批不同图片），不改写磁盘 JSONL 原图；被省略图片替换为不含诱导重读指令的中性文本占位（保留文件路径），状态经 `setStatus("image-budget", ...)` 展示。
  - 同回合重复读图熔断（`ImageReadLoopGuard`）：扩展通过 `before_agent_start`、`tool_call`、`tool_result` 与独立于压缩摘要的用户回合签名跟踪同一用户回合内返回过内联图片的 `read` 调用。对已确认图片路径（规范化 `file://` 与符号链接，并跟踪 `toolCallId` 在途并发读图），若未变更文件（校验 `mtimeMs:size`，无法 `stat` 时不误阻断）在同回合读取达到上限（默认 `2` 次），`tool_call` 直接阻断后续重复 `read`；`tool_result` 按路径与图片内容 `hash` 双重兜底剥离重复 `image` 块防止重复 Base64 膨胀会话 JSONL；文件变更、读取期间文件变更、文本/代码文件或进入新用户回合时自动放行/重置。
- JPEG `/9j/` 兼容、真实开销核算与 `413/502` 自适应降载（v0.19.0）：
  - 外链判断（`isExternalImageRef`）区分 `/9j/` 等合法 Base64 与 `/api/`、`https://`、`blob:`、`file://` 及纯路径，避免 JPEG 绕过图片预算。
  - 非图片字节核算补全 `compactionSummary`、`branchSummary`、`bashExecution` 与实时协议开销（默认 `256 KiB`，按 `before_provider_request` 实测动态修正，兼容 OpenAI Chat `image_url`、OpenAI Responses `input_image`、Anthropic `image.source.base64` 与 Gemini `inlineData` / `inline_data`）；有限预算移除会超额的硬下限与溢出兜底；存在压缩摘要时剔除压缩边界前的未固定旧图，且不再将压缩后首条用户消息误提升为首轮参考图。
  - 全档位（含 `null`「不限」与自定义上限）接入 `ImagePayloadRecoveryState`：通过 `before_provider_request`、`after_provider_response` 与 `message_end` 识别 `413`/`502`（单次尝试幂等去重、纯文本请求不触发），按三级阶梯（缩半预算/张数 → 进一步收紧 → 当轮紧急零图）为下次请求自动降载并通知（`budgetBytes` 仍受有限配置剩余预算约束）；成功恢复后锁定安全上限，配置变更或切换新用户轮/压缩重置时自动解除；同时以 `0o600` 轮转写入脱敏数值诊断日志 `<agentDir>/cache/image-budget.log`（上限 `256 KiB`，保留 1 份备份，不含 Base64/路径/正文/密钥）。
- 双通道图片上传：模型支持图像输入时，上传/粘贴图片（`<= 50 MB`）并行走两条通道：无损原图落盘至 `<agentDir>/uploads/<sessionId>/` 并在消息附带路径供工作流读取与原图灯箱查看；前端 Canvas 自动压缩轻量看图版（长边 `<= 1536px`、目标 `<= 320 KB`）发给模型。移除附件同步清理磁盘原图。
- 历史图片懒加载：`GET /api/sessions/:id/history` 启用 `lazyImages: true`，将内联 base64 替换为 `/api/sessions/:id/images/:imageId` 引用；新增 `GET/HEAD /api/sessions/:id/images/:imageId` 按需读取活动分支单个图片块并支持 `ETag` / `304`，SVG 附加 `Content-Security-Policy: sandbox` 与 `X-Content-Type-Options: nosniff`。

### 前端图片画廊、路径自动预览与灯箱 A/B 对比（v0.6.0）

- 上下文图片主动瘦身（后续由现行回合去重 + 预算/张数淘汰策略统一演进）：早于当前用户回合且未固定的 `toolResult` 临时看图自动过期为不含重读诱导指令的中性路径占位；仍保留且 `> 300 KB` 的内联图片主动压缩至 `<= 280 KB`（LRU 缓存复用）；同时扣减非图片文本/工具字节估算，预留网关请求体余量。
- 实时出图与自适应画廊：`tool_execution_end` 实时提取返回图片并直接渲染在助手消息可见画廊中（移除 `ProcessPanel` 折叠区重复渲染）。画廊去除默认棋盘格改为干净纯色底 `var(--bg-subtle)`，按 `data-count="1" | "2" | "many"` 自动切换单图宽幅、双图并排与 2×2 多图网格，加载后补全真实分辨率。
- 工作区与上传目录图片路径自动预览：从助手正文、工具参数与输出安全提取本地图片路径（支持 Markdown 链接、行内代码、工作区相对/绝对路径及 `uploads/<sessionId>/<id>`），过滤外链与 `..` 越界，单条上限 16 张；通过 URL 懒加载直接预览且绝不把图片塞回模型上下文；缺失路径静默隐藏零破图。
- 全屏灯箱升级：缩放上限提升至 `800%`（支持双击缩放与 `+`/`-`/`0`/`1`/`C`/`←`/`→`/`Esc` 快捷键）；多图时底部渲染跨会话缩略图胶片条；支持「单图」「并排对比」「卷帘对比」三种模式（双图共享缩放与拖拽平移，支持选 B 图与一键交换 A/B，卷帘分割线支持鼠标/触控拖拽与键盘调节）。本版不提供「固定参考图」与「引用继续对话」按钮。

### 分阶段状态流、图文结论、用户反馈与插件自动更新（v0.10.0）

- 运行态重试与压缩契约：
  - `ThreadSnapshot` 新增可选 `retryState?: RetryNotice | null`（`{ kind: "model" | "summarization", attempt, maxAttempts, delayMs, errorMessage, startedAt }`）与 `compactionReason?: "manual" | "threshold" | "overflow" | null`。
  - `GeneratedImageAsset` 新增可选 `sourceToolName?: string | null` 与 `toolCallId?: string | null`，由 `session-reader.ts` 与前端 `tool_execution_end` 统一写入，用于区分 `read` 过程看图与非 `read` 工具产出图。
  - `WorkerPool` 完整跟踪 `auto_retry_start/end`、`summarization_retry_scheduled/finished`、`compaction_start/end`（含 `reason` 与 `willRetry`）及 `agent_end`（`willRetry: true` 时保持流式状态），并在 `agent_settled` 时清空。
- 用户反馈接口：
  - `GET /api/feedback?limit=50&offset=0` 返回 `FeedbackListResponse`（`{ items, total, limit, offset, hasMore }`）；`limit` 需为 `>= 1` 的整数（服务端收敛至 `1..200`），`offset` 需为 `>= 0` 的整数。
  - `POST /api/feedback` 接收 `FeedbackCreateRequest`（严格校验 `category`: `"bug" | "ux" | "feature" | "other"`、`title`、`description`、可选 `steps`、`includeDiagnostics` 布尔值与可选 `diagnostics` 对象）；对正文与诊断字段中的密钥/令牌/URL 内嵌凭据统一执行脱敏（`src/shared/redact.ts`）；仅当 `includeDiagnostics === true` 或未显式传 `false` 且附带 `diagnostics` 对象时写入脱敏诊断摘要，否则存为 `null`；原子写入 `<agentDir>/feedback/items.json`（上限 `200` 条，`0o600`，失败自动清理临时文件），返回 `201 FeedbackEntry`。
  - `DELETE /api/feedback/:id` 删除指定记录；前端反馈入口位于左下角系统状态浮层（与联网搜索、多代理协同同列，`v0.13.1` 调整）。
- 插件更新检查与自动更新接口：
  - `GET /api/extensions/auto-update` 与 `POST /api/extensions/auto-update` 读写 `<agentDir>/webui-plugin-updates.json`（对外返回 `{ checkEnabled, autoApply, intervalHours: 6 | 12 | 24, lastCheckedAt, lastUpdatedAt, lastSummary, availableCount }`；内部维护 `availableByScope` 按作用域汇总 `availableCount` 且不对外暴露，兼容仅含 `availableCount` 的旧版配置迁移；默认 `checkEnabled: true`、`autoApply: false`、`intervalHours: 12`）。开启 `autoApply: true` 时必须携带 `X-Webui-Action: confirm`。
  - `POST /api/extensions/updates/check` 接收 `{ cwd? }`，并发对比已安装 Git/npm 插件与远端最新版本（未信任项目返回 `status: "unsupported"` 且不执行外部命令），返回 `ExtensionUpdateCheckResponse`。
  - `POST /api/extensions/updates/apply`（需 `X-Webui-Action: confirm`）接收 `{ cwd?, ids? }`（省略 `ids` 更新全部，显式空数组 `ids: []` 返回零更新而不触发全量安装），在异步校验前获取操作锁防止并发覆盖，严格执行项目 `trust.json` 门禁，更新后保留 `webuiPackageNames`、`webuiGroup` 与 `webuiDisabled`（同步更新停用条目来源）并清理重复旧条目；有更新时回收空闲 Worker 与 MCP 连接池（若后台更新期间 Worker 转为繁忙，则标记待回收并延迟 MCP 释放直至空闲）。后台定时任务仅在 `autoApply === true` 且所有活跃 Worker 均处于 `idle` 时逐包执行自动升级。

### 结构化问答 `ask_question`、`/grill-me` 与联网工具（v0.11.0）

- **内置工具扩展自动挂载**：`buildInteractiveWorkerArgs(extensionPaths?: string | string[])` 兼容单路径与数组，交互式会话自动挂载 `image-budget-extension.js` 与 `webui-tools-extension.js`，并始终注入 `PI_WEBUI_AGENT_DIR` 与 `PI_WEBUI_SESSION_ID`。
- **结构化问答契约（`src/shared/session.ts`、`src/server/ask-question-core.ts`）**：
  - `ExtensionUiRequest` 新增可选 `kind?: "standard" | "askQuestion"` 与 `askQuestion?: AskQuestionPayload | null`（含 `version: 1`、`title`、`mode?: "ask" | "grill"`、`questions: AskQuestionItem[]`）。
  - WebUI 模式下通过 `pi --mode rpc` 原生 `ctx.ui.input` 的 `placeholder` 传输带前缀 `__pi_webui_ask_question_v1__:` 的 JSON 信封（上限 `64 KB`）；`WorkerPool` 的 `normalizePendingUiRequest` 解码后填充 `kind: "askQuestion"` 与 `askQuestion` 并清空原始 `placeholder`，同步应用于 `threadSnapshot.pendingUiRequests` 与广播 `rpcEvent`。纯终端 CLI 环境自动回退为逐题 `ctx.ui.select` / `ctx.ui.input`。
  - **可重放完成事件**：`WorkerPool.sendExtensionUiResponse` 在确实移除对应 `pendingUiRequests` 项后追加并广播幂等同步事件 `{ type: "extension_ui_resolved", id }`（递增 `seq` 并写入环形缓冲），确保断线重连 `replay` 与多标签页不会重新弹出已回答的问答卡或确认框。
  - 前端在输入框正上方内联渲染 `AskQuestionCard`（不遮挡历史对话、不弹出 `ExtensionUiModal`、零额外 `[role="timer"]`），支持多题进度、推荐徽标、单/多选、「其他」自定义输入、非编辑态快捷键与 `Map` 原型键安全草稿索引。提交回传 JSON 字符串 `{ answers: AskQuestionAnswer[] }`，取消回传 `{ cancelled: true }`。
- **`/grill-me` 命令**：扩展注册 `grill-me` 斜杠命令（前端 `SlashCommandPopover` 内建预置并按名称去重，冷启动新会话立即可见），引导 Agent 先只读查代码再逐分支调用 `ask_question` 对齐设计方案。`v0.11.1` 起用户消息仅保留简洁的 `/grill-me` 或 `/grill-me <主题>`（单轮投递、无残留队列状态），内部访谈指令通过无状态 `context` 钩子在发往模型前于内存副本中展开，不写入磁盘 JSONL、不出现在前端对话栏中。
- **轻量联网工具与搜索配置（`src/server/web-tools-core.ts`、`src/server/web-search-config.ts`）**：
  - `web_fetch`：基于 Node 原生 `fetch`，内置 SSRF 校验（拦截本机、内网、链路本地、保留段、IPv4-mapped IPv6 及 DNS 解析命中受限地址，最多 `5` 跳 `redirect: "manual"` 逐跳复检）、`15s` 超时、`2 MB` 流式读取硬上限、HTML 转干净 Markdown（剥离噪声标签并解码实体）与 `maxChars`（默认 `16000`，范围 `1000..40000`）截断。
  - `web_search`：支持 `"auto" | "duckduckgo" | "tavily" | "brave" | "searxng"`（默认 `"auto"`，按 `tavily` → `brave` → `searxng` → `duckduckgo` 优先选择；DuckDuckGo 支持 HTML/Lite 免 Key 解析与 `uddg=` 链接解包）。
  - `GET /api/system/web-search`：返回脱敏后的 `MaskedWebSearchConfig`（`{ provider, hasTavilyKey, maskedTavilyKey, hasBraveKey, maskedBraveKey, searxngUrl }`，永不返回明文密钥）。
  - `POST /api/system/web-search`：接收 `WebSearchConfigUpdateRequest`（留空保留旧密钥，仅 `clearTavilyKey: true` / `clearBraveKey: true` 清空，校验密钥格式与 `http(s)` 地址，文件损坏拒绝覆写），原子写入 `<agentDir>/webui-web-search.json`（`0o600`），实时生效无需重启 Worker。
  - `POST /api/system/web-search/test`：基于当前配置与可选草稿补丁执行轻量连通测试（支持可选 `query`），返回 `WebSearchTestResponse`（`{ ok, provider, latencyMs, resultCount, error? }`）。

### 自主多阶段规划 `plan_set` / `plan_update` 与 `/plan`（v0.12.0）

- **共享契约（`src/shared/plan.ts`、`src/shared/session.ts`、`src/shared/protocol.ts`）**：
  - `PlanStepStatus`: `"pending" | "in_progress" | "done" | "skipped" | "failed"`（`done` 与 `skipped` 均视为终态并计入完成百分比）。
  - `PlanStep`: `{ id: string; title: string; status: PlanStepStatus; note?: string }`。
  - `PlanPhase`: `{ id: string; title: string; summary?: string; steps: PlanStep[] }`。
  - `TaskPlanSnapshot`: `{ version: 1; planId: string; title: string; summary?: string; phases: PlanPhase[]; updatedAt: string; revision: number }`（上限 `8` 个阶段、每阶段 `12` 步、全局 `40` 步，标题 `<= 120`、摘要 `<= 400`、步骤标题 `<= 160`、备注 `<= 240`）。
  - `PlanProgressSummary`: `{ total, done, inProgress, pending, skipped, failed, percent, state: "pending" | "in_progress" | "done" | "failed" }`。
  - `parseTaskPlanSnapshot` / `extractPlanSnapshotFromToolResult` / `summarizePlanProgress` 由前后端共用（基于 `Set` 检查 ID 唯一性以防止 `Object.prototype` 原型键污染）。
  - `ToolExecutionItem` 新增可选 `planSnapshot?: TaskPlanSnapshot | null`。
  - `SessionHistoryResponse` 新增可选 `latestPlan?: TaskPlanSnapshot | null`。
  - `ThreadSnapshot` 新增可选 `latestPlan?: TaskPlanSnapshot | null`。
- **内置工具与命令（`src/server/task-plan-core.ts`、`src/server/webui-tools-extension.ts`）**：
  - `plan_set`：制定新计划或按显式 `planId` 更新同名计划。支持多阶段 `phases` 及平铺 `steps` 兜底（自动包装为单阶段「执行步骤」），自动生成并去重 `phaseId` 与全局唯一 `stepId`。若显式传入当前分支已出现过的 `planId`，基于分支内该 `planId` 的历史最高 `revision` 递增而不重置为 `1`。
  - `plan_update`：支持 `planId` 校验、标题/摘要更新、`updates` 批量更新、顶层单步简写 `stepId`、`addSteps`（单次上限 `10` 条）与 `addPhases`；`note: ""` 或 `null` 清空备注；无实际变更时不递增 `revision`。
  - **持久化与恢复语义**：每次有效变更同步调用 `pi.appendEntry("webui-plan", plan)` 并返回 `details: { kind: "taskPlan", action, plan }`；`session-reader.ts` 在投影活跃分支时同时识别 `custom`（`customType === "webui-plan"`）与 `toolResult.details` 并保持同 `planId` 不降级 `revision`（`readSessionIndexEntry` 跳过 `custom` 条目不污染计数与搜索）；`WorkerPool` 在 `tool_execution_end` 写入 `activeTools[toolCallId].planSnapshot` 与 `ThreadSnapshot.latestPlan`；分支切换或分叉按各自活跃分支隔离恢复。
  - **`/plan` 斜杠命令**：前端 `SlashCommandPopover` 内建预置并去重。用户消息仅保留简洁的 `/plan` 或 `/plan <任务目标>`，内部自主执行指令通过无状态 `context` 钩子在发往模型前于内存副本中展开，不写入磁盘 JSONL、不出现在前端对话栏中。
- **前端内联实时计划卡片（`TaskPlanCard`、`taskPlan.ts`，v0.15.1 顺延更新）**：
  - 仅在对话流内联渲染（不叠加输入框上方吸顶条，不包含 `[role="timer"]`），单轮内渲染顺序为 `ProcessPanel -> TaskPlanCard -> SwarmCard -> MarkdownRenderer`。
  - 按 `planId` 去重并挂接到最后一次更新它的消息行；同一计划更新原地刷新，新 `planId` 新增卡片；最新且未全部终态的计划自动顺延至最新 assistant/compact/branchSummary 行（按 `planId` 缓存并保留用户手动展开/折叠状态），全部终态后定格在完成轮；若历史或运行态快照中的 `latestPlan` 未出现在工具结果中且未全部终态，则兜底挂接到最后一条 assistant 或 compact 行。
  - 历史请求回包受实时计划版本计数与 `revision` 双重保护，延迟返回的历史响应不会覆盖或清空已收到的较新实时计划快照。
  - 多阶段默认展开策略：单阶段默认展开；多阶段默认展开含 `in_progress` 或 `failed` 的阶段（否则展开首个含 `pending` 的阶段），已完成与后续待办阶段默认折叠并保留用户手动切换状态。

### 多模型 Swarm 子代理协同（v0.13.0）

- **共享契约（`src/shared/swarm.ts`、`src/shared/session.ts`、`src/shared/protocol.ts`）**：
  - `SwarmAgentStatus`: `"starting" | "running" | "idle" | "done" | "error" | "aborted"`。
  - `SwarmAgentPermission`: `"read_only" | "workspace_write"`；`SwarmWorkspaceMode`: `"shared" | "worktree"`；`SwarmBoardTaskStatus`: `"pending" | "in_progress" | "done" | "failed"`。
  - `SwarmBoardTask`: `{ id, title, status, ownerAgentId?, note?, updatedAt }`。
  - `SwarmAgentSummary`: `{ id, name, role, model, provider, modelId, thinkingLevel, permission, workspaceMode, worktreePath?, loadedExtensions?, skippedExtensions?, status, prompt, currentActivity, toolCount, errorMessage, summary, processAlive, startedAt, updatedAt, finishedAt, durationMs }`。
  - `SwarmAgentExtensionSkip`: `{ entry, reason }`；`SwarmDiscoveredExtension`: `{ id, name, matchKey, packageName?, source?, entryPath, scope: "global" | "project", enabled, trusted }`。
  - `SwarmSessionSnapshot`: `{ version: 1, sessionId, agents, board, activeCount, maxConcurrency, updatedAt, revision }`（`revision` 随每次持久化原子更新单调递增）。
  - `SwarmAgentDetailResponse`: `{ sessionId, agent, messages, worktreeChangedFiles?, worktreeDiff? }`。
  - `SwarmGuardrailConfig`: `{ blockedModels: string[], allowedExtensions: string[], roleModelPreferences: Record<string, string>, maxConcurrencyByTier: { low, standard, high }, idleReapSec: 5..300, allowWorktree: boolean }`（默认 `{ blockedModels: [], allowedExtensions: [], roleModelPreferences: {}, maxConcurrencyByTier: { low: 2, standard: 3, high: 4 }, idleReapSec: 30, allowWorktree: true }`）。
  - `SwarmAvailableModel`: `{ ref, provider, id, name, reasoning, contextWindow, input }`（永不暴露 `apiKey`）。
  - `ToolExecutionItem` 新增可选 `swarmSnapshot?: SwarmSessionSnapshot | null`；`SessionHistoryResponse` 与 `ThreadSnapshot` 新增可选 `swarm?: SwarmSessionSnapshot | null`。
  - `ServerWsMessage` 新增 `{ type: "swarmUpdated"; sessionId: string; snapshot: SwarmSessionSnapshot }`。
- **护栏配置、权限隔离、回收与工作树（`src/server/swarm-config.ts`、`src/server/swarm-service.ts`）**：
  - 配置文件 `<agentDir>/webui-swarm.json`（原子写 `0o600`，`ino+mtimeMs+size` 缓存，损坏 JSON 拒绝覆写）。`blockedModels` 支持大小写不敏感精确匹配与 `*` 通配符；未指定模型时按「角色偏好 → 主会话当前模型 → `models.json` 首个允许模型」回退。
  - 持久化目录位于 `<agentDir>/swarm/<sessionId>/`（`state.json`、`agents/<agentId>.jsonl`、`worktrees/<agentId>`），严禁路径穿越与越界符号链接，不污染主会话 `sessions/` 列表与主仓 `git status`。
  - 子代理强制 `--no-mcp --no-extensions`，不挂载 `webui-tools-extension.js`（防递归派发与阻塞弹窗）；仅将 `allowedExtensions` 白名单内已启用且受信任的扩展通过 `-e <entryPath>` 精确挂载（`v0.15.0`），并与内置 `imageBudgetExtensionPath` 按 `realpath` 去重；透传环境变量 `PI_WEBUI_SUBAGENT=1`、`PI_WEBUI_AGENT_DIR`、`PI_WEBUI_AGENT_ID`、`PI_WEBUI_SESSION_ID`。`read_only` 仅开放 `read,grep,find,ls`，`workspace_write` 开放 `read,edit,write,bash,grep,find,ls`。
  - 白名单安全边界（`src/server/swarm-extensions.ts`）：支持全局已启用扩展与经 `trust.json` 校验的项目扩展；拒绝符号链接、目录穿越及项目 `.pi/git`/`.pi/npm/node_modules` 越界真实路径；尊重 `webuiDisabled`、空 `extensions: []`、包对象 `extensions` 过滤与 `settings.extensions` 中 `!`/`-` 排除规则；无作用域前缀别名同时命中全局与项目时仅授权全局副本（支持显式 `global:`/`project:` 消歧）；复用子代理进程前重新校验有效扩展集合，白名单撤销或变更时强制回收重建；跳过项写入 `skippedExtensions` 而不阻塞启动。
  - 按内存档位限制并发上限，优先回收已完成空闲进程；超过 `idleReapSec` 自动关闭进程释放内存（`processAlive: false`），后续 `send` 唤醒复用原 `.jsonl`；`abortAgent` 仅中止仍在运行的代理，保留已完成/失败终态。
  - `worktree` 模式创建分离工作树时持久化 `baseCommit`，`diffWorktree` 与 `mergeWorktree` 均基于 `baseCommit` 计算完整差异（包含子代理在工作树内的 `git commit`），合并前校验 `git apply --check` 及未追踪文件冲突/符号链接安全。
- **工具、命令与 HTTP 接口**：
  - `webui-tools-extension.ts` 注册 `swarm` 工具（`action: "models" | "spawn" | "send" | "status" | "wait" | "abort" | "board" | "worktree"`）与 `/swarm` 斜杠命令（无状态 `context` 钩子隐藏内部提示词，不新增非 `context` 监听）。
  - WebUI 模式下通过每实例随机 `internalBridgeToken` 访问 `POST /api/internal/swarm`（严格回环校验 + 常量时间令牌校验；当主服务绑定非回环指定 IP 时自动按需拉起专用 `127.0.0.1:0` 内部回环监听并在 `server.close()` 统一回收）。
  - `GET /api/system/swarm` 与 `POST /api/system/swarm`：读写 `SwarmGuardrailConfig`（含 `allowedExtensions` 去重与旧配置兼容）。
  - `GET /api/system/swarm/extensions?cwd=...`：校验 `PathGuard` 后返回 `SwarmDiscoveredExtension[]`（全局与项目扩展、`scope`、`enabled`、`trusted`、`matchKey`）。
  - `GET /api/sessions/:id/swarm`：返回最新 `SwarmSessionSnapshot | null`。
  - `GET /api/sessions/:id/swarm/agents/:agentId`：返回 `SwarmAgentDetailResponse`。
  - `POST /api/sessions/:id/swarm/agents/:agentId/abort`：中止指定子代理并返回更新后快照。
  - `GET /api/sessions/:id/history` 合并 `swarmService.getSnapshot(id)` 与历史快照（保留更高 `revision`）；`DELETE /api/sessions/:id` 同步清理对应协同进程、工作树与磁盘目录。
- **前端展示、自适应活动条与同步语义（v0.13.1 / v0.15.1 更新）**：
  - `resolveRowSwarms` 按对话轮次拆分并隔离 `SwarmSessionSnapshot`（基于工具结果快照差集、显式 `agentId`/`agentIds` 与时间戳过滤，后端 `state.json` 仍保留全量记录以支持跨轮 `send` 与 worktree 合并）；仅渲染本轮新建/唤醒的子代理与本轮新增/变更的任务板项。若较早轮次仍存在后台持续运行（`starting`/`running`）的子代理，则临时将该运行中子代理顺延跟进到最新 assistant 轮（原轮已终态项保持折叠；结束后回落原轮，不污染新轮）。
  - 每轮渲染独立内联 `SwarmCard`（不吸顶、无额外 `[role="timer"]`），单轮内位于 `ProcessPanel` 与 `TaskPlanCard` 之后、`MarkdownRenderer` 之前；已完成的历史轮次卡片默认折叠（`defaultOpen: false`），当前最新轮或仍含运行中代理的轮次默认展开；点击子代理行在卡片内原地手风琴展开完整详情（任务简报、思考过程、可折叠工具调用、汇报与隔离区变更），不再提供右侧抽屉「子代理」标签页。
  - 输入框上方 `LiveActivityBar` 仅在全局/中断/前置等待态（断线/重连、重试倒计时、压缩上下文、停止/启动/连接中、等待首包/空正文）或对话流内活跃锚点（`ProcessPanel` 活跃头/思考中/运行中工具、运行中 `SwarmCard` 头部/运行中子代理行、已输出非空文本的流式回复末尾）均滚出视口时挂载；当底部栏隐藏且 `ProcessPanel` 活跃时，由 `ProcessPanel` 临时承接全局唯一 `role="timer"`（任意时刻页面 `[role="timer"]` 至多 1 个）。
  - `refreshActiveHistory` 合并 `swarm` 快照时始终按更高 `revision` 选新，避免延迟回包覆盖实时快照或遗漏 `wait: false` 后台完成状态。

### WebUI 本体自更新、工作区管理升级与灯箱交互（v0.14.0）

- **共享契约（`src/shared/system.ts`、`src/shared/protocol.ts`）**：
  - `WebUiUpdateState`: `"idle" | "checking" | "upToDate" | "updateAvailable" | "updating" | "restartRequired" | "error"`；`WebUiUpdateIntervalHours`: `6 | 12 | 24`。
  - `WebUiUpdateConfig`: `{ checkEnabled, autoApply, intervalHours }`；`WebUiUpdateConfigUpdateRequest = Partial<WebUiUpdateConfig>`。
  - `WebUiUpdateStatus`: 扩展 `WebUiUpdateConfig`，含 `currentVersion`、`latestVersion`、`updateAvailable`、`releaseUrl`、`assetName`、`assetSha256`、`publishedAt`、`state`、`canSelfUpdate`、`selfUpdateMode: "systemd-release" | "manual"`、`lastCheckedAt`、`lastUpdatedAt`、`lastError`。
  - `WebUiUpdateApplyResponse`: `{ ok, status, message }`。
  - `RenameWorkspaceRequest`: `{ path, name }`；`MkdirWorkspaceRequest`: `{ parentPath, name }`；`MkdirWorkspaceResponse`: `{ path, parent, name }`。
- **WebUI 本体更新服务与路由（`src/server/webui-update-service.ts`、`src/server/server.ts`）**：
  - 配置文件 `<agentDir>/webui-self-update.json`（原子写 `0o600`，损坏 JSON 拒写，默认 `{ checkEnabled: true, autoApply: false, intervalHours: 12 }`）。
  - `GET /api/system/webui-update`：返回 `WebUiUpdateStatus`。
  - `POST /api/system/webui-update`：更新检查/自动更新设置（开启 `autoApply: true` 须携带 `X-Webui-Action: confirm`）。
  - `POST /api/system/webui-update/check`：请求 GitHub Releases 最新版（`10s` 超时）并返回最新状态。
  - `POST /api/system/webui-update/apply`：须携带 `X-Webui-Action: confirm`，支持 `{ expectedVersion? }`（版本漂移返回 `409`）；仅在托管 `systemd --user` 独立版本目录布局（`canSelfUpdate: true`）且所有 Worker 均 `idle` 无 `pendingUiCount` 时执行（否则返回 `400` / `409`）。
  - 安全约束：下载仅限 HTTPS 白名单域名（逐跳重定向校验）、`20 MB` 流式上限、强制存在且匹配 SHA256 digest、拒绝路径穿越与链接/特殊文件、切换前校验 `bin/pi-codex-webui.mjs` / `dist/index.js` / `dist/src/server/server.js` / `dist/web/index.html` / `package.json` 及版本号一致并拦截已存在目标目录、原子备份并更新 `90-release.conf`、延迟重启前二次复核空闲并在忙碌时由周期 `tick()` 自动重试。后台更新定时器尊重 `enableAutoUpdateTimer`。
- **工作区扩展接口（`src/server/session-index.ts`、`src/server/server.ts`）**：
  - `registerWorkspace` 采用 `INSERT OR IGNORE`，不覆写用户已自定义的显示别名。
  - `POST /api/workspaces/rename`：仅更新 SQLite 显示别名（上限 `80` 字符，留空恢复原目录名，不改动磁盘路径与既有会话）；不存在或已隐藏返回 `404`。
  - `POST /api/workspaces/mkdir`：校验单段安全目录名（禁 `/`、`\`、`..`、`.`、控制字符及 `<>:"|?*`，长度 `<= 120`）、`realpath` 父目录校验、拒绝符号链接（`403`）、重名返回 `409`，成功返回 `201`。
- **前端体验行为**：
  - 桌面端右侧抽屉默认收起（`drawerOpen = false`），按需通过顶栏「变更 (N)」或文件/面板入口展开。
  - 工作区分组支持行内显示别名重命名，并默认仅显示最近 `3` 条会话（支持「展开全部 (N)」/「收起至最近 3 条」，搜索态全显并保留当前激活会话）。
  - 新建会话弹窗内嵌类资源管理器面板（面包屑 + 行内「新建文件夹」回车创建并进入 + 一步「在此目录新建会话」），手动输入收进折叠项。
  - 图片灯箱顶栏精简为「复制路径」「下载原图」「关闭」，缩放平移基于 GPU `transform`、非被动 `wheel` 与 Safari `gesture*` 接管（不触发原生浏览器缩放）、光标/双指中点缩放及预览升原图零跳变。

### 上下文用量修复、原生压缩配置与全局分级权限（v0.16.0）

- **共享契约（`src/shared/session.ts`、`src/shared/system.ts`）**：
  - `ContextUsage` 新增可选 `estimated?: boolean`（标识压缩后基于摘要与保留消息估算的剩余上下文）。
  - `CompactionSettings`: `{ enabled: boolean; reserveTokens: number; keepRecentTokens: number }`；`CompactionConfigResponse`: `CompactionSettings & { defaults: CompactionSettings }`；`CompactionConfigUpdateRequest`: `Partial<CompactionSettings>`。
  - `AgentPermissionMode`: `"read_only" | "workspace_only" | "guardrail" | "unrestricted"`（默认 `"unrestricted"`）；`AgentPermissionStatus`: `{ mode, updatedAt }`；`AgentPermissionUpdateRequest`: `{ mode }`。
- **原生压缩配置与用量统计修复（`src/server/compaction-config.ts`、`session-reader.ts`、`worker-pool.ts`、`server.ts`）**：
  - `GET /api/system/compaction` 与 `POST /api/system/compaction`：直接读写原生 `<agentDir>/settings.json` 中的 `compaction` 字段（默认 `{ enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 }`，`reserveTokens`/`keepRecentTokens` 范围 `0..2_000_000`）；合并更新时严格保留 `defaultProvider`、`defaultModel`、`packages`、`webuiPackageNames`、`compaction.modelOverrides` 等所有其余字段，损坏 JSON 拒绝覆写。
  - 变更 `enabled` 同步在线 Worker `set_auto_compaction`；变更 `reserveTokens`/`keepRecentTokens` 立即回收空闲 Worker，繁忙 Worker 标记 `recycleOnIdle` 在转空闲时自动回收以加载新阈值。
  - `session-reader.ts` 与 `worker-pool.ts` 忽略 `stopReason === "error" | "aborted"` 与 `totalTokens <= 0` 的消息覆写；压缩条目缺失 `tokensAfter` 时按摘要与 `firstKeptEntryId` 起保留消息（`chars/4` + 图片 `1200`）估算并标 `estimated: true`；`set_model` / `model_changed` 时保留有效 `tokens` 并按新模型 `contextWindow` 重算 `percent`，`set_model` 回包透传最新 `contextUsage`。
- **全局四档分级权限与 Swarm 联动（`src/server/permission-guard.ts`、`permission-guard-extension.ts`、`webui-tools-extension.ts`、`swarm-service.ts`）**：
  - 持久化于 `<agentDir>/webui-permissions.json`（原子写 `0o600`，`ino+mtimeMs+size+ctimeMs` 缓存；损坏文件拒绝覆写，运行态护栏读取保守 fail-closed 为 `"guardrail"`）。
  - `GET /api/system/permissions`：返回 `AgentPermissionStatus`。
  - `POST /api/system/permissions`：须携带 `X-Webui-Action: confirm`，校验枚举后持久化新档位。
  - 主对话通过 `webui-tools-extension.ts` 的 `tool_call` 钩子热读配置（覆盖 `codemode` 嵌套调用）；敏感路径（`~/.ssh`、`~/.aws`、`~/.gnupg`、`~/.kube`、`~/.npmrc`、`~/.netrc`、`<agentDir>/auth.json`、`models.json`、`webui-*.json`、`/etc/shadow`、`/etc/sudoers` 及非示例 `.env*`）经逐段 `realpath` 校验防符号链接绕过；`guardrail` / `workspace_only` 同时校验 shell 重定向与常见写命令目标路径是否越出工作区；`read_only` 对只读白名单命令同步拦截写参数（如 `sort -o`、`uniq` 双文件、`find -exec/-delete`、`git -c/--output`、`sed -i`、`awk` 重定向等）。
  - Swarm 联动：`read_only` 模式下拒绝派发或唤醒 `workspace_write` 子代理；所有子代理（含可写与只读）常驻轻量 `permission-guard-extension.js`（仅监听 `tool_call`，`unrestricted` 下零开销放行，收紧权限对运行中子代理即时生效且约束只读子代理敏感文件读取，无弹窗阻塞，与 `pi-gemini-purge` 兼容）。
- **前端入口（`CompactPopover.tsx`、`PermissionPopover.tsx`、`Composer.tsx`）**：
  - 上下文圆环点击打开 `CompactPopover`（取代原生 `window.confirm`），展示当前用量（含估算标签）、上次压缩对比、本次压缩侧重点输入与原生自动压缩设置。
  - 圆环旁新增精简权限胶囊打开 `PermissionPopover`，一键切换 4 档权限（零原生 `<select>`，移动 390px 零溢出）。

### 实时状态细化、无损回滚检查点与 Orchestrator 编排模式（v0.17.0）

- **实时运行态细化（`src/shared/protocol.ts`、`worker-pool.ts`、`stageModel.ts`）**：
  - `LiveActivityStage`：`"connecting" | "starting" | "waiting" | "submitting_tools" | "model_connected" | "thinking" | "tool_preparing" | "tools" | "retrying" | "answering" | "compacting" | "waiting_ui" | "stopping"`。
  - `LiveActivitySnapshot`：`{ stage, stageStartedAt, toolName?, toolTarget?, toolArgBytes?, turnCount?, thinkingChars?, activeModel?, activeProvider? }`；随 `ThreadSnapshot.liveActivity` 下发。
  - `WorkerPool` 在 `agent_start`、`turn_start`、`message_start`、`message_update`（含思考与工具参数流式字节统计）、`tool_execution_start/end`、`auto_retry_*`、`summarization_retry_scheduled`、`compaction_*`、`extension_ui_request` 与 `agent_settled` 实时更新阶段快照；前端过程面板与底部活动条保持全局唯一 `[role="timer"]`，空初始 `model_connected` 不挂载空面板。
- **对话记录与 Git 工作区无损回滚（`src/shared/protocol.ts`、`session.ts`、`checkpoint-service.ts`、`session-reader.ts`、`server.ts`）**：
  - `SessionHistoryResponse` 新增可选 `checkpointEntryIds?: string[]`（存在代码快照的用户消息 `entryId` 列表）。
  - `RewindMode`: `"conversation_only" | "conversation_and_code"`；`RewindDiffFile`: `{ path: string; status: "M" | "A" | "D" }`。
  - `RewindPreviewRequest`: `{ entryId: string }`；`RewindPreviewResponse`: `{ sessionId, entryId, previewText, removedMessageCount, hasCodeCheckpoint, isGitRepo, codeFiles, truncated }`。
  - `RewindRequest`: `{ entryId: string; mode: RewindMode }`；`RewindResponse`: `{ session, restoredText, restoredImages, restoredCode, undoToken, checkpointId }`。
  - `RewindUndoRequest`: `{ undoToken: string }`；`RewindUndoResponse`: `{ session, restoredCode }`。
  - REST 端点：
    - `POST /api/sessions/:id/rewind/preview`：预览指定用户消息将移除的消息数量与工作区文件差异（相对于非破坏性 Git 快照对象）。
    - `POST /api/sessions/:id/rewind`：原地无损回滚（向 JSONL 追加 `custom` 节点 `parentId` 指向目标节点父节点，不删改历史行并保留自定义标题；`mode` 非法返回 `400`；`conversation_and_code` 须携带 `X-Webui-Action: confirm`）。执行前停止当前 Worker 与 Swarm 子代理、清理待绑定检查点并串行于会话命令队列。
    - `POST /api/sessions/:id/rewind/undo`：使用内存 `undoToken` 撤销最近一次回滚（重启后失效；若 `restoredCode` 为真须携带 `X-Webui-Action: confirm`）。校验回滚后会话叶节点（`postRewindLeafId`）与工作区树哈希（`postRewindTreeSha`），若回滚后已有新消息或新代码修改则返回 `409 CONFLICT`，拒绝覆盖新工作。
  - `CheckpointService` 安全语义：使用独立临时 `GIT_INDEX_FILE` 将快照钉在 `refs/pi-webui-checkpoints/<sessionId>/<id>`（绝不触碰用户 `.git/index`、`HEAD`、`branch` 或 `git stash`）；子目录工作区采集严格限定在 `workspaceRoot` 范围，不采集兄弟目录；恢复前执行符号链接逃逸、文件/目录冲突与写权限预检；恢复采用 `git checkout-index` 保留 LFS/CRLF 与可执行位语义，失败时自动基于备份树补偿回退。
  - `prompt` 检查点采集严格在会话 `commandTails` 串行队列内按到达顺序执行，内部维护有界 FIFO 队列（最多 5 条），发送失败按 `id` 精确丢弃对应待绑定快照。
- **Orchestrator 双模型编排模式（`src/shared/orchestrator.ts`、`orchestrator-config.ts`、`orchestrator-core.ts`、`webui-tools-extension.ts`、`server.ts`）**：
  - 常量与类型：`ORCHESTRATOR_PROVIDER_ID = "orchestrator"`、`ORCHESTRATOR_MODEL_ID = "orchestrator"`、`ORCHESTRATOR_MODEL_REF = "orchestrator/orchestrator"`；`OrchestratorPhase = "plan" | "execute" | "review"`；`OrchestratorRole = "planner" | "executor"`；`OrchestratorRoleModel = { provider, modelId, thinkingLevel }`；`OrchestratorConfig = { planner: OrchestratorRoleModel | null; executor: OrchestratorRoleModel | null }`；`OrchestratorConfigUpdateRequest = Partial<OrchestratorConfig>`；`OrchestratorRuntimeState = { phase, activeRole, activeProvider, activeModelId, handoffCount }`。
  - 扩展字段：`SessionHistoryResponse.orchestratorState?: OrchestratorRuntimeState | null`、`AssistantMessage.orchestratorRole?: OrchestratorRole`、`ThreadSnapshot.orchestratorState?: OrchestratorRuntimeState | null`。
  - 持久化与接口：配置写入 `<agentDir>/webui-orchestrator.json`（`0o600` 原子写，损坏文件拒写，禁止自引用 `"orchestrator"`，按 `ino:mtimeMs:size:ctimeMs` 缓存）。`GET /api/system/orchestrator` 返回当前配置，`POST /api/system/orchestrator` 校验并更新配置。
  - 虚拟模型与自动移交：通过原生 `pi.registerVirtualModel` 注册 `orchestrator/orchestrator`（`direct` 路由底模、`retry` 沿用失败模型、`user`/`continuation` 按分支派生 `plan`/`execute`/`review` 阶段自动切换主模/底模）；注册 `exit_plan_mode` 与 `hand_back_to_planner`（`defaultActive: false`，按模型与阶段通过 `setActiveTools` 启停）；`plan`/`review` 阶段复用 `evaluateToolCallPermission({ mode: "read_only" })` 强制只读护栏（限制 `swarm` 仅允许只读操作并拦截 `send` 与非 `diff` 的 `worktree`）；启用编排模式时 `swarm` 的 `parentModel` 解析为当前配置的底模，同时完整保留 `PI_WEBUI_*` 环境变量与 `allowedExtensions` 兼容语义。

### 内联斜杠命令令牌与热更新源码/文档同步（v0.17.1）

- **发布包附带完整文档**：`package.json#files` 补充 `SPEC.md` 与 `HANDOFF.md`，确保每个托管版本目录（`releases/<ver>/`）均携带与运行代码一致的 `README.md`、`SPEC.md` 与 `HANDOFF.md`。

### 轻量一体产品化：`pi` 内核引导升级、`pi-gemini-purge` 一键挂载与容器化（v0.18.0）

- **原则**：不拷贝、不修改 `pi` 内核源码，保持零 npm 运行时依赖与 `pi --mode rpc` 按需懒启动架构（兼容 1GB VPS）。
- **共享契约（`src/shared/system.ts`）**：
  - 常量：`PI_PACKAGE_NAME = "@earendil-works/pi-coding-agent"`、`PI_MIN_VERSION = "1.12.0"`、`PI_GEMINI_PURGE_REPO = "Katercong/pi-gemini-purge"`、`PI_GEMINI_PURGE_SOURCE = "git:github.com/Katercong/pi-gemini-purge"`、`PI_GEMINI_PURGE_ALLOW_KEY = "pi-gemini-purge"`。
  - `PiAvailabilityReason`: `"ok" | "missing" | "outdated" | "error"`；`PiRuntimeOperation`: `"idle" | "checking" | "installing" | "upgrading"`。
  - `HealthResponse` 向后兼容新增可选字段 `piMinVersion?`、`piCompatible?`、`piReason?`。
  - `PiRuntimeStatus`: `{ packageName, minVersion, piAvailable, piCompatible, piVersion, latestVersion, updateAvailable, reason, launchLabel, operation, lastCheckedAt, lastUpdatedAt, lastError, hint, recommendedCommand }`。
  - `PiRuntimeInstallRequest`: `{ version?: string }`（仅允许 `"latest"` 或严格 semver）。
  - `PiRuntimeActionResponse`: `{ ok, status, message, rolledBack?, previousVersion? }`。
  - `GeminiPurgeStatus`: `{ repo, installed, enabled, inSwarmAllowlist, itemId, source, description }`。
  - `GeminiPurgeActionRequest`: `{ action: "mount" | "enable" | "disable" | "uninstall" }`；`GeminiPurgeActionResponse`: `{ ok, status, message }`。
- **REST 端点与安全边界（`src/server/pi-runtime-service.ts`、`src/server/resources.ts`、`src/server/server.ts`）**：
  - `GET /api/system/pi-runtime`：返回 `PiRuntimeStatus`（复用 `resolvePiLaunch` / `checkPiAvailability` 与 `compareSemver`）。
  - `POST /api/system/pi-runtime/check`：刷新本地 `pi` 可用性、兼容下限判定与上游 npm 最新版（`npm view @earendil-works/pi-coding-agent version --json --ignore-scripts`，`shell: false`）。
  - `POST /api/system/pi-runtime/install`（须携带 `X-Webui-Action: confirm`）：严格锁定包名 `@earendil-works/pi-coding-agent`，参数校验禁止 shell 注入与任意包/选项注入；以参数数组 `shell: false` 执行 `npm install -g @earendil-works/pi-coding-agent@<target> --no-audit --no-fund`；全局操作锁防并发连点（`409 CONFLICT`）；升级前校验无非空闲或待确认交互 Worker（`409 CONFLICT`）；记录原版本，若升级失败且存在已知旧版本则自动尝试回退重装原版本并返回 `rolledBack` 与可操作的简体中文错误提示（覆盖 `EACCES`/`EPERM` 权限不足、网络超时、缺少 `npm` 等场景）；成功后失效健康缓存并回收空闲 Worker。
  - `GET /api/extensions/gemini-purge`：返回个人全局 `Katercong/pi-gemini-purge` 安装、启停与 `webui-swarm.json` `allowedExtensions` 状态。
  - `POST /api/extensions/gemini-purge`（须携带 `X-Webui-Action: confirm`）：
    - `mount`：复用 `Resources` 链路将 `git:github.com/Katercong/pi-gemini-purge@<sha>` 安装至个人全局（若已停用则启用），并自动把 `pi-gemini-purge` 写入 `webui-swarm.json` 的 `allowedExtensions`（去重，不覆写 `blockedModels` 与其余字段）；
    - `enable` / `disable`：仅切换全局 `webuiDisabled` 状态（保留 `allowedExtensions` 不变）；
    - `uninstall`：从个人全局移除包（保留 `allowedExtensions` 不变，确保可随时回退原生 `pi` 且不丢失白名单配置）。
    - 变更成功后回收空闲 Worker 与 MCP 连接池，严格保持 `PI_WEBUI_SUBAGENT`、`PI_WEBUI_AGENT_DIR`、`PI_WEBUI_SESSION_ID`、`PI_WEBUI_AGENT_ID` 透传与 `/api/system/swarm/extensions` 兼容。
  - `Resources` 执行 `pi` CLI 命令统一复用 `resolvePiLaunch`（兼容 `PI_BIN` 与非默认 `PATH`）。
- **CLI 启动检测（`bin/pi-codex-webui.mjs`）**：
  - 启动前探测 `pi` 可用性及兼容下限 `>= 1.12.0`；支持 `--install-pi`（显式安装/升级）与 `--skip-pi-check`（跳过检测）。
  - 交互终端（TTY）缺失或过低时询问 `[y/N]` 确认；拒绝或非交互环境（systemd/Docker/CI）仅输出简体中文指引并继续启动 WebUI。
- **前端交互**：
  - `SystemCapsule` 统一入口打开「WebUI 与 `pi` 内核」弹窗（`WebUiUpdateModal` 内含双卡片：WebUI 本体更新 + `pi` 内核版本管理）。
  - 当 `pi` 缺失或版本低于 `1.12.0` 时，主对话区顶部显示可操作引导条（`PiRuntimeBanner`），支持一键「安装 / 升级」与「重新检测」。
  - `PluginsModal` 顶部提供 `pi-gemini-purge` 一键生态卡片（个人全局范围，支持「一键挂载 / 启用 / 停用 / 卸载」及白名单状态徽标）。
- **一键脚本与容器化**：
  - 新增 `scripts/install.sh`（支持 Linux/macOS，检查 Node `>= 22.5`，确认安装官方 `pi` 与 `pi-codex-webui`，支持 `--with-gemini-purge`）。
  - 新增轻量生产级 `Dockerfile`、`.dockerignore` 与示例 `docker-compose.yml`（基于 `node:22-slim`，默认仅监听回环或显式 `--token` 鉴权，持久化挂载 `~/.pi`）。
- **热更新安全同步本地源码仓库（`WebUiUpdateService`）**：托管 `systemd-release` 安装切换并 `daemon-reload` 成功后，最佳努力扫描已注册工作区及其 `pi-codex-webui/` 子目录；仅在同时满足远端匹配 `Katercong/pi-codex-webui`、当前位于 `main` 分支且 `git status --porcelain` 完全干净时，执行 `git fetch --tags` 与 `--ff-only` 同步至对应版本标签或 `origin/main`（脏工作区、非 `main` 分支、无关仓库或离线/分叉异常静默跳过，绝不覆写用户改动，也不影响已完成的发版安装）。
- **内联斜杠命令高亮令牌（`slashToken.ts`、`Composer.tsx`、`MessageBubble.tsx`）**：输入框通过等排版镜像层高亮已选中的 `/command`（`0px` 光标偏移，兼容中文 IME）；尾部 `Backspace` / 头部 `Delete` 整块原子删除，进入令牌内部编辑或粘连字符即自动退化为普通文本；已发送用户消息同步将合法前导 `/command` 渲染为 `.slash-cmd-chip`（严格排除 `/Users/...`、`/api/...` 等路径）。

### 后台长任务与算力控制面（v0.20.0）

- **定位与原则**：通用异步长任务托管、轻协议分项进度、断点续跑与可选算力探针纳入 WebUI 内核；具体远端算力 CLI（如 `colabctl`）与业务脚本（如漫画分镜渲染）通过工作区配置与 stdout/JSONL 轻协议接入，不耦合私有业务，保持零 npm 运行时依赖与 `pi-gemini-purge` 生态完全兼容。
- **共享契约（`src/shared/jobs.ts`、`src/shared/protocol.ts`、`src/shared/index.ts`）**：
  - `BackgroundJobStatus`: `"queued" | "running" | "succeeded" | "partial" | "failed" | "cancelled"`。
  - `BackgroundJobItemStatus`: `"pending" | "running" | "done" | "failed" | "skipped"`。
  - `BackgroundJobItem`: `{ itemId, ord, label, status, stage, progress, artifactPath, error, attempts, durationMs, startedAt, finishedAt, meta }`。
  - `BackgroundJobSummary`: `{ id, sessionId, cwd, title, command, status, stage, totalItems, completedItems, failedItems, runningItems, retryOf, rootJobId, attemptNumber, notifyOnComplete, maxAutoRetries, autoRetryCount, exitCode, signal, error, logTotalLines, notifiedAt, createdAt, startedAt, finishedAt, updatedAt, durationMs, revision }`。
  - `BackgroundJobDetail`: `BackgroundJobSummary & { selectedItemIds: string[] | null; items: BackgroundJobItem[]; logTail: string[]; preview?: BackgroundJobPreview | null }`。
  - `BackgroundJobPreview`: `{ dataUrl, itemId, stage, step, totalSteps, updatedAt }`（仅驻留内存，不写入 SQLite；任务进入终态或取消时自动清理并广播 `preview: null`）。
  - 请求与响应：`BackgroundJobStartRequest`、`BackgroundJobRetryRequest`、`BackgroundJobListResponse`、`BackgroundJobLogsResponse`、`BackgroundJobNotifyResponse`、`ComputeProbeStatus`、`ComputeProbeConfig`、`ComputeProbeSnapshot`（含可选 `hint?: string | null` 结构化可操作恢复建议）、`ComputeProbeConfigUpdateRequest`、`ComputeProbeActionResponse`。
  - WS 事件：`{ type: "jobUpdated"; job: BackgroundJobSummary }`、`{ type: "jobLogChunk"; jobId, sessionId, cwd, lines, totalLines }` 与 `{ type: "jobPreview"; jobId, sessionId, cwd, preview: BackgroundJobPreview | null }`。
- **持久化存储（`<agentDir>/webui-workbench.sqlite`）**：
  - 独立于可丢弃的 `pi-codex-webui.sqlite` 会话索引缓存，权限 `0o600`，`WAL` 模式，`PRAGMA foreign_keys = ON`，`PRAGMA user_version = 1`；为后续产物谱系与方向 C 可观测台账预留稳定关联键。
  - 表 `job_runs`：`id` (PK), `session_id`, `cwd`, `title`, `command`, `status`, `stage`, `total_items`, `completed_items`, `failed_items`, `running_items`, `retry_of`, `root_job_id`, `attempt_number`, `notify_on_complete`, `max_auto_retries`, `auto_retry_count`, `selected_item_ids_json`, `exit_code`, `signal`, `error`, `log_tail_json`, `log_total_lines`, `notified_at`, `created_at`, `started_at`, `finished_at`, `updated_at`, `duration_ms`, `revision`。
  - 表 `job_items`：`job_id` (FK -> `job_runs.id ON DELETE CASCADE`), `item_id`, `ord`, `label`, `status`, `stage`, `progress`, `artifact_path`, `error`, `attempts`, `duration_ms`, `started_at`, `finished_at`, `meta_json`，联合主键 `(job_id, item_id)`。
  - **启动崩溃恢复**：服务初始化时将遗留 `queued` / `running` 的任务置为 `failed`（`error = "服务重启导致任务中断"`），其未终态 `running` 分项置为 `failed`，保留已完成分项以支持重启后「仅重跑失败项」。
  - **有界裁剪**：保留最近 `200` 条历史任务；总量超过 `250` 条时按 `updated_at` 裁剪最旧终态任务，绝不清理 `queued` / `running`。
- **轻协议分项进度与环境变量**：
  - 子进程可通过 stdout 行前缀 `@@WEBUI_JOB_EVENT@@ <json>` 或追加写入 `PI_WEBUI_JOB_EVENT_FILE`（JSONL）上报进度；格式非法行静默降级为普通日志，绝不中断任务。
  - 支持事件：
    - `{"type":"items","items":[{"id"|"itemId","label"?,"meta"?}]}`
    - `{"type":"stage","stage":"..."}`
    - `{"type":"item","itemId":"...","status":"pending|running|done|failed|skipped","stage?","progress?","artifact?","error?","durationMs?","meta?"}`
  - `artifact` 路径必须校验位于任务工作区 `cwd` 内（防 `..` 与越界绝对路径，越界静默丢弃为 `null`）。
  - 注入子进程环境变量：`PI_WEBUI_JOB_ID`、`PI_WEBUI_JOB_CWD`、`PI_WEBUI_JOB_ATTEMPT`、`PI_WEBUI_JOB_RETRY_OF`、`PI_WEBUI_JOB_ITEMS`、`PI_WEBUI_JOB_ITEMS_JSON`、`PI_WEBUI_JOB_FAILED_ONLY`、`PI_WEBUI_JOB_EVENT_FILE`。**严禁**向用户后台任务子进程注入 `PI_WEBUI_INTERNAL_TOKEN`。
- **终态判定、并发上限与进程树清理**：
  - 并发运行上限按 `resolvePresetMemoryTier` 映射：`low: 2`、`standard: 4`、`high: 6`，超限返回 `409 CONFLICT`。
  - 非 Windows 使用 `detached: true` 创建独立进程组；取消或超时先向进程组发 `SIGTERM`，`3s` 未退出则发 `SIGKILL`。
  - 含分项且 `completedItems > 0` 同时存在失败/未完成分项或非零退出码时标记为 `"partial"`；全部成功且退出码为 `0` 时标记为 `"succeeded"`；其余非取消异常标记为 `"failed"`。
  - 日志内存与 SQLite 尾部上限 `200` 行（单行上限 `2048` 字节，脱敏密钥/令牌并清理控制字符）；完整磁盘日志写入 `<agentDir>/cache/jobs/<jobId>.log`（`0o600`，单文件上限 `512 KiB`）。
- **事件驱动唤醒与防失控护栏**：
  - 任务进入终态 `succeeded` / `partial` / `failed` 且 `notifyOnComplete === true`、关联 `sessionId` 有效时，通过 `notified_at` 原子幂等防重向原会话投递结构化任务摘要（Worker 运行中走 `follow_up`，空闲或冷态先 `ensureWorkerForSession` 再走 `prompt`）；`cancelled` 不自动唤醒。
  - 服务端硬护栏：Agent 通过内部通道发起 `retry`（或 `start` 带 `retryOf`）时，若所属 `rootJobId` 累计自动重试次数达到 `maxAutoRetries`（`0..5`，默认 `2`），拒绝并返回 `409 CONFLICT`；用户在 WebUI 手动点击重试不受自动重试上限阻断。
- **可选算力探针（`<agentDir>/webui-compute-probes.json`）**：
  - 原子写入 `0o600`，损坏 JSON 拒绝覆写。按解析后的工作区 `cwd` 独立存储 `{ enabled, label, statusCommand, stopCommand, timeoutSec, updatedAt }`。
  - 所有探针接口均经 `PathGuard.assertAllowedWorkspace(cwd)` 校验；`POST /api/compute-probe/config` 与 `POST /api/compute-probe/stop` 须携带 `X-Webui-Action: confirm`；同 `cwd` 单飞互斥防并发连点；输出上限 `32 KiB` 并脱敏密钥。
- **HTTP REST 与内部通道契约**：
  - `GET /api/jobs?cwd=...&sessionId=...&status=...&limit=...`
  - `POST /api/jobs`（`X-Webui-Action: confirm`，成功返回 `201` `BackgroundJobDetail`）
  - `GET /api/jobs/:id`（返回 `BackgroundJobDetail`）
  - `GET /api/jobs/:id/logs?offset=0&limit=200`（返回 `BackgroundJobLogsResponse`）
  - `POST /api/jobs/:id/cancel`（`X-Webui-Action: confirm`，返回 `BackgroundJobDetail`）
  - `POST /api/jobs/:id/retry`（`X-Webui-Action: confirm`，成功返回 `201` `BackgroundJobDetail`）
  - `POST /api/jobs/:id/notify`（`X-Webui-Action: confirm`，返回 `BackgroundJobNotifyResponse`）
  - `GET /api/compute-probe?cwd=...`
  - `POST /api/compute-probe/config`（`X-Webui-Action: confirm`）
  - `POST /api/compute-probe/check`
  - `POST /api/compute-probe/stop`（`X-Webui-Action: confirm`）
  - `POST /api/internal/jobs`（仅回环 + `x-webui-internal-token`，主服务与 `internalBridgeServer` 同步注册；`start`/`retry`/`cancel` 统一执行服务端权限校验，非 `allow` 拒绝并返回 `403`）
- **内置工具、权限与编排兼容**：
  - 在 `webui-tools-extension.ts` 注册 `job_start`、`job_status`、`job_logs`、`job_cancel`、`job_retry`。
  - `permission-guard.ts`：`job_status`/`job_logs` 放行；`job_cancel` 在 `read_only` 下阻断；`job_start`/`job_retry` 复用 shell 命令安全检测（`read_only` 阻断，`workspace_only`/`guardrail` 拦截敏感路径、高危命令与工作区外写入）。
  - `orchestrator-core.ts`：主模只读阶段放行 `job_status`/`job_logs`，拦截 `job_start`/`job_cancel`/`job_retry`。
  - 严格保持 `PI_WEBUI_SUBAGENT`、`PI_WEBUI_AGENT_DIR`、`PI_WEBUI_SESSION_ID`、`PI_WEBUI_AGENT_ID`、`webui-swarm.json` 与 `pi-gemini-purge` 兼容。

### 轻量可观测与评测看板

- **定位与原则**：零新建数据库表、零新增 npm 运行时依赖，只读聚合 `<agentDir>/webui-workbench.sqlite` 已沉淀的 `job_runs`、`job_items`、`artifacts`、`artifact_reviews` 数据（库或表不存在时返回干净零值结构，绝不改变 `user_version`）。
- **共享契约（`src/shared/analytics.ts`、`src/shared/index.ts`）**：
  - `AnalyticsWindowDays`: `7 | 30 | 90 | null`（查询参数 `days=7|30|90|all`，默认 `30`）。
  - `WorkbenchAnalyticsResponse`：包含 `cwd`、`days`、`generatedAt`、`jobs`（总数、各终态/活跃态计数、成功率）、`jobDuration` & `itemDuration`（`count`/`avgMs`/`p50Ms`/`p95Ms`/`maxMs`）、`topFailures`（按脱敏首行错误聚合 Top 6）、`artifacts`（总版本、分组数、重画率、均版本数、裁决与定稿分布）、`vlmAgreement`（双轨配对样本、精确一致率、二分类通过一致率、误放行/误拦截、按人工裁决分桶平均 VLM 分、3×3 混淆矩阵）、`batches`（最近 12 批次汇总）与 `dailyTrend`（按日统计任务/失败/新产物/评审数）。
- **HTTP REST 契约**：
  - `GET /api/analytics?cwd=...&days=7|30|90|all`：走统一鉴权；传入 `cwd` 时经 `PathGuard.assertAllowedWorkspace(cwd)` 校验（越界返回 `403`）；未传 `cwd` 时仅聚合允许工作区记录；`days` 非法返回 `400`。

### 热更新/升级后更新内容弹窗

- **共享契约（`src/shared/system.ts`）**：
  - `WebUiReleaseNote`: `{ version, previousVersion, title, notes, releaseUrl, publishedAt, source: "github" | "local" | "fallback" }`。
  - `WebUiUpdateStatus` 向后兼容新增可选字段：`latestReleaseTitle?: string | null`、`latestReleaseNotes?: string | null`、`installedRelease?: WebUiReleaseNote | null`。
- **HTTP REST 与回退顺序**：
  - `GET /api/system/release-notes`：走统一鉴权，返回当前运行版本的 `WebUiReleaseNote`。
  - 四级回退：① `webui-self-update.json` 中匹配当前版本的 `installedRelease` 快照 → ② `latestVersion` 匹配当前版本且含 `latestReleaseNotes` → ③ 从本包根目录 `HANDOFF.md` 提取对应 `v<currentVersion>` 节（只读上限 `256 KiB`，正文上限 `16 KiB`） → ④ 内置简体中文兜底说明。
  - `WebUiUpdateService.fetchRelease()` 同步缓存 `latestReleaseTitle`（上限 `200` 字符）与 `latestReleaseNotes`（UTF-8 上限 `32 KiB`）；`applyUpdate()` 原子保存 `installedRelease` 快照（兼容旧配置文件，损坏拒写）。
- **客户端幂等触发语义**：
  - 标签页内轮询 `GET /api/health` 发现 `compareSemver(next.version, prev) > 0` 时自动弹窗并提示「刷新页面应用新界面」。
  - 页面启动首次读到 `health.version` 时对比 `localStorage["pi-codex-webui:last-seen-version"]`：旧值更低则自动弹出一次；全新浏览器无旧值时仅在 `installedRelease.version === health.version` 时弹出一次，否则静默写入当前版本号；关闭弹窗持久化已读版本号。
  - 「WebUI 与 `pi` 内核」弹窗内保留「本版更新说明」入口可随时复看。

### 多模态产物评审台与 VLM 质检谱系（v0.22.0）

- **定位与原则**：在 WebUI 内核内置面向图片产物的评审台、版本谱系与 VLM/人工双轨质检台账（预留 `mediaKind: "image" | "video"` 便于后续视频评审扩展，并沉淀结构化质检历史供后续可观测/评测演进）。保持零 npm 运行时依赖、`node:sqlite` 与 `node:zlib` 原生能力、复用 `ImagePreviewService` 缩略图管线与 `Lightbox` 大图灯箱，不耦合具体生图业务脚本，与 `pi-gemini-purge` 生态完全兼容。
- **共享契约（`src/shared/artifacts.ts`、`src/shared/protocol.ts`、`src/shared/index.ts`）**：
  - `ArtifactMediaKind`: `"image" | "video"`（本版仅入库图片，视频预留契约字段）。
  - `ArtifactVerdict`: `"pending" | "pass" | "revise" | "reject"`。
  - `ArtifactReviewerKind`: `"human" | "vlm"`。
  - `ArtifactParams`: `{ prompt?, negativePrompt?, model?, seed?, steps?, cfg?, sampler?, scheduler?, lora?, extra?: Record<string, unknown> }`。
  - `ArtifactReviewRecord`: `{ id, artifactId, reviewerKind, reviewerName, verdict, score, note, tags, createdAt }`（`score` 可选 `0..100`）。
  - `ArtifactItem`: `{ id, batchId, groupKey, version, parentArtifactId, mediaKind, cwd, sessionId, jobId, jobItemId, path, title, mimeType, sizeBytes, width, height, sha256, pinned, params, latestVerdict, latestHumanVerdict, latestVlmVerdict, latestVlmScore, latestVlmNote, latestNote, reviewCount, createdAt, updatedAt, revision }`。
  - `ArtifactDetail`: `ArtifactItem & { reviews: ArtifactReviewRecord[]; versions: ArtifactItem[] }`。
  - `ArtifactBatchSummary`: `{ batchId, cwd, title, totalCount, groupCount, passedCount, reviseCount, rejectCount, pendingCount, pinnedCount, latestJobId, createdAt, updatedAt }`。
  - 请求/响应类型：`ArtifactListResponse`、`ArtifactRegisterRequest`、`ArtifactReviewRequest`、`ArtifactImportDirRequest`、`ArtifactImportDirResponse`、`ArtifactReworkSelection`、`ArtifactReworkDispatchRequest`、`ArtifactReworkDispatchResponse`。
  - 公共纯函数：`formatArtifactReworkPrompt(batchTitle, items)`，将待返工分镜/产物（含版本、路径、裁决、评分、备注与关键参数）格式化为简洁中文指令，供前端「回填输入框」与后端 `POST /api/artifacts/rework` 共用；`formatArtifactReusePrompt(artifact)`，将满意产物的结构化生成参数格式化为正向复用指令供「复用参数」回填输入框。
  - WS 事件：
    - `{ type: "artifactUpdated"; artifact: ArtifactItem }`
    - `{ type: "artifactsBatchImported"; cwd: string; batchId: string; importedCount: number; updatedCount: number; skippedCount: number }`
- **持久化存储（`<agentDir>/webui-workbench.sqlite`，`PRAGMA user_version = 2`）**：
  - 复用 `v0.20.0` 已建立的 `webui-workbench.sqlite`（`0o600`、`WAL`、`busy_timeout = 5000`、`foreign_keys = ON`），启动时幂等迁移 `user_version` 从 `1` 至 `2`。
  - 表 `artifacts`：`id` (PK), `batch_id`, `group_key`, `version`, `parent_artifact_id`, `media_kind`, `cwd`, `session_id`, `job_id`（**软关联，不加 `ON DELETE CASCADE`**，防止 `job_runs` 裁剪时误删产物）, `job_item_id`, `path`, `title`, `mime_type`, `size_bytes`, `width`, `height`, `sha256`, `pinned`, `params_json`, `latest_verdict`, `latest_human_verdict`, `latest_vlm_verdict`, `latest_vlm_score`, `latest_vlm_note`, `latest_note`, `review_count`, `created_at`, `updated_at`, `revision`。同 `(cwd, batch_id, group_key, version)` 与同 `(cwd, path, batch_id)` 建索引；版本递增在 `BEGIN IMMEDIATE` 事务内原子计算 `MAX(version) + 1`。
  - 表 `artifact_reviews`：`id` (PK), `artifact_id` (FK -> `artifacts.id ON DELETE CASCADE`), `reviewer_kind`, `reviewer_name`, `verdict`, `score`, `note`, `tags_json`, `created_at`。
  - **裁决汇总规则**：`latestHumanVerdict` 仅由 `reviewerKind === "human"` 更新；`latestVlmVerdict`、`latestVlmScore`、`latestVlmNote` 仅由 `reviewerKind === "vlm"` 更新；`latestVerdict` 优先取最近一次 `human` 裁决，无人工裁决时回退至最近一次 `vlm` 裁决，否则为 `"pending"`；`latestNote` 取最近一条非空备注。
  - **删除语义**：`DELETE /api/artifacts/:id` 仅删除台账记录与级联评审历史，**绝不删除磁盘原图**。
- **元数据嗅探与安全边界（`src/server/png-metadata.ts`）**：
  - 零第三方依赖解析常见图片尺寸（PNG `IHDR`、JPEG `SOF*`、WebP `VP8`/`VP8L`/`VP8X`），并从 PNG `tEXt` / `zTXt` / `iTXt` 块自动嗅探 ComfyUI 工作流 JSON（`prompt` / `workflow`）与 A1111 `parameters` 文本，提取 `prompt`、`negativePrompt`、`model`、`seed`、`steps`、`cfg`、`sampler`、`scheduler`、`lora`。
  - 严格防护：单文件读取上限 `16 MiB`；`zTXt` / 压缩 `iTXt` 使用 `zlib.inflateSync(buf, { maxOutputLength: 2 * 1024 * 1024 })` 防止 Zip Bomb；解析异常静默降级返回已有尺寸或空参数，不阻断入库。
- **路径校验与目录批量导入**：
  - 所有入库/导入路径必须经 `PathGuard.assertAllowedWorkspace(cwd)` 与 `fs.realpathSync` 校验严格位于工作区 `cwd` 内（禁止 `..`、绝对越界路径与符号链接逃逸，越界返回 `403`）。
  - `POST /api/artifacts/import-dir`：递归扫描指定目录（跳过符号链接、`.git`、`node_modules`），最大深度 `3`、单次最多入库 `100` 张图片（`.png`/`.jpg`/`.jpeg`/`.webp`/`.gif`/`.bmp`/`.avif`）。以 `(cwd, batchId, relativePath)` 配合 `sha256` 幂等跳过未变化文件；若文件已更新内容则记录为新 `version`。
- **与 `JobsService` 自动联动**：
  - 监听 `JobsService` 任务状态更新；当后台任务进入终态（`succeeded` / `partial` / `failed`）时，扫描其中 `status === "done"` 且 `artifactPath` 指向工作区内有效图片的分项，幂等自动注册至对应批次（`batchId = job.rootJobId` 或 `job.id`，`groupKey = item.itemId`，自动继承 `job.sessionId` 与 `job.title`）。自动入库异常仅记录警告日志，绝不阻塞任务状态收敛。
- **HTTP REST 与内部通道契约**：
  - `GET /api/artifacts?cwd=...&batchId=...&groupKey=...&verdict=...&pinned=...&q=...&limit=...`（返回 `ArtifactListResponse`）
  - `POST /api/artifacts`（`X-Webui-Action: confirm`，注册单张产物，返回 `201 ArtifactDetail`）
  - `POST /api/artifacts/import-dir`（`X-Webui-Action: confirm`，批量扫描导入，返回 `ArtifactImportDirResponse`）
  - `GET /api/artifacts/:id`（返回 `ArtifactDetail`，含评审历史与同组版本链）
  - `POST /api/artifacts/:id/reviews`（`X-Webui-Action: confirm`，追加人工或 VLM 质检记录，返回 `ArtifactDetail`）
  - `PATCH /api/artifacts/:id/pin`（`X-Webui-Action: confirm`，切换定稿星标，返回 `ArtifactDetail`）
  - `DELETE /api/artifacts/:id`（`X-Webui-Action: confirm`，仅移除台账记录，返回 `{ deleted: true, id }`）
  - `POST /api/artifacts/rework`（`X-Webui-Action: confirm`，将选中待返工项格式化并通过现有会话消息队列串行投递给 Agent；目标 `sessionId` 不存在或 `cwd` 不匹配返回 `400`/`404`，Worker 运行中走 `follow_up`，空闲或冷态走 `prompt`）
  - `POST /api/internal/artifacts`（仅回环 + `x-webui-internal-token`，主服务与 `internalBridgeServer` 同步注册；支持 `register` / `review` / `list`，写操作执行服务端 `interactive: false` 权限校验，非 `allow` 返回 `403`）
- **内置工具、权限与编排兼容**：
  - 在 `webui-tools-extension.ts` 注册 `artifact_register`、`artifact_review`（默认 `reviewerKind: "vlm"`）、`artifact_list`（单次绑定 `session_shutdown` 监听）。
  - `permission-guard.ts`：`artifact_list` 全档位放行；`artifact_register` 与 `artifact_review` 在 `read_only` 下阻断，在 `workspace_only` / `guardrail` 下放行（仍由后端校验工作区路径边界）。
  - `orchestrator-core.ts`：主模只读阶段放行 `artifact_list`，拦截 `artifact_register` / `artifact_review`。
  - 严格保持 `PI_WEBUI_SUBAGENT`、`PI_WEBUI_AGENT_DIR`、`PI_WEBUI_SESSION_ID`、`PI_WEBUI_AGENT_ID`、`webui-swarm.json` 与 `pi-gemini-purge` 兼容。

### `/plan` 阶段边界自动交接与同项目新会话接力（v0.21.0）

- **共享契约（`src/shared/handoff.ts`、`session.ts`、`protocol.ts`）**：
  - 常量：`HANDOFF_CUSTOM_ENTRY_TYPE = "webui-handoff"`；`DEFAULT_AUTO_HANDOFF_CONFIG = { enabled: false, thresholdPercent: 65, minTokens: 30000, maxAutoHandoffs: 3, countdownSec: 5, syncWorkspaceFile: false, workspaceFilePath: "HANDOFF.md" }`。
  - `AutoHandoffConfig`：`{ enabled, thresholdPercent (30..95), minTokens (0..500000), maxAutoHandoffs (1..10), countdownSec (0..30), syncWorkspaceFile, workspaceFilePath }`；`AutoHandoffConfigResponse` 附带 `defaults`。
  - `HandoffStatus`: `"idle" | "awaiting_commit" | "committed" | "countdown" | "rolling_over" | "completed" | "cancelled" | "failed"`。
  - `HandoffLinkInfo`：`{ direction: "incoming" | "outgoing", chainId, depth, sessionId, title, handoffFilePath, workspaceSyncPath?, completedPhaseTitle?, summary?, doneStepIds?, handledPhaseKeys?, createdAt }`。
  - `HandoffRuntimeState`：`{ status, mode: "auto" | "manual", chainId, depth, maxAutoHandoffs, sourceSessionId, targetSessionId?, targetTitle?, completedPhaseId?, completedPhaseTitle?, triggerPercent?, triggerTokens?, countdownSec?, executeAt?, handoffFilePath?, workspaceSyncPath?, summary?, errorMessage?, updatedAt }`。
  - `SessionHistoryResponse` 扩展 `handoffIncoming?`、`handoffOutgoing?`、`handoffState?`；`ThreadSnapshot` 扩展 `handoff?`；`ServerWsMessage` 新增 `{ type: "handoffUpdated"; sessionId; handoff }`。
- **5 重自动触发门禁（全部满足才在 `plan_update` 后置为 `awaiting_commit`）**：
  1. `config.enabled === true`；
  2. 刚完成的 Phase 内所有步骤均为 `done | skipped` 且至少 1 步 `done`，全局 `failed === 0`、`in_progress === 0` 且仍有 `pending > 0`；
  3. 当前上下文占用达标：`contextUsage.tokens >= config.minTokens` 且 `contextUsage.percent >= config.thresholdPercent`；
  4. 接力深度 `depth < config.maxAutoHandoffs`、幂等键 `${planId}:${phaseId}` 未触发过，且该 Phase 的 `done` 步骤至少 1 步不在基线 `doneStepIds` 内（防死循环）；
  5. 无待确认 UI 请求、无运行中 Swarm 子代理、当前无进行中接力态。
- **REST 与内部回环端点**：
  - `GET /api/system/handoff` / `POST /api/system/handoff`：读写 `<agentDir>/webui-handoff.json`（`0o600` 原子写，损坏拒写 `400`；`workspaceFilePath` 禁止绝对路径/`~`/盘符/控制字符/`..`/`.git`）。
  - `GET /api/sessions/:id/handoff`：返回当前会话 `handoffState`、`handoffIncoming`、`handoffOutgoing`。
  - `POST /api/sessions/:id/handoff/cancel`：取消进行中/倒计时中的接力并清除定时器。
  - `POST /api/sessions/:id/handoff/proceed`：跳过倒计时立即执行接力（或从已提交交接文件的 `failed` 态重试）。
  - 内部回环（`x-webui-internal-token` 校验）：`POST /api/internal/handoff/evaluate`、`POST /api/internal/handoff/commit`。
- **交接与接力安全语义**：
  - 交接文档默认 `0o600` 原子写入 `<agentDir>/handoffs/<chainId>/step-<nextDepth>-<sessionId>.md` 与 `<agentDir>/handoffs/<chainId>.md`；仅当 `syncWorkspaceFile === true` 且全局权限模式非 `read_only` 时，经逐级 `lstat` + `realpath` 校验后同步写入工作区相对路径。
  - `handoff_commit` 成功后，当前用户回合在 `tool_call` 钩子内拦截后续写操作与 `plan_update`，新用户回合自动解锁；`agent_settled` 若未中止则进入 `countdownSec` 倒计时（用户发送新消息/中断/取消立即中止）。
  - 执行接力受单飞锁保护：创建同 `cwd` 新会话（继承 `model`、`thinkingLevel`、`parentSession`、最新 `TaskPlanSnapshot` 与 `webui-handoff` 双向记录），先优雅回收空闲旧 Worker 释放内存与进程名额，再广播 `sessionUpdated` + `handoffUpdated(completed)`，随后启动新 Worker 发送续跑指令。

### 算力监控与评审看板自动发现、傻瓜式一键接入与 Agent 自主挂载（v0.23.0）

- **定位与原则**：让用户零手敲命令即可一键接上算力监控与评审看板，同时赋予 Agent 明确的引导提示与自主接入工具，使实际机器状态与产出图片自动汇入双面板；零新增 npm 运行时依赖，保持与 `pi-gemini-purge`、`PI_WEBUI_*` 及现有 `webui-workbench.sqlite` 数据的完全向后兼容。
- **共享契约扩展（`src/shared/jobs.ts`、`src/shared/artifacts.ts`、`src/shared/protocol.ts`）**：
  - `BackgroundJobSummary` 新增 `outputDir: string | null`；`BackgroundJobStartRequest` 与 `BackgroundJobRetryRequest` 新增可选 `outputDir?: string | null`（工作区相对或合法绝对路径，严格校验位于工作区 `cwd` 内且不含 `..` / `\0` / 越界符号链接，规范化为工作区相对路径落盘至 `job_runs.output_dir`；启动时通过幂等 `ALTER TABLE job_runs ADD COLUMN output_dir TEXT` 升级旧库，不破坏 `user_version` 与既有数据）。
  - `ComputeProbePresetId`: `"local-gpu" | "colabctl" | "local-comfyui"`（内置安全模板，允许 Agent 无感直接接入，无需二次确认）。
  - `ComputeProbeCandidateKind`: `ComputeProbePresetId | "ssh-host" | "workspace-script"`。
  - `ComputeProbeCandidate`: `{ id, kind, label, summary, available, requiresConfirmation, presetId, statusCommand, stopCommand, timeoutSec }`。
  - `ComputeProbeDiscoverResponse`: `{ cwd, candidates, discoveredAt }`；`ComputeProbeConfigUpdateRequest` 新增可选 `presetId?: ComputeProbePresetId | null`（当传入合法 `presetId` 时，服务端使用内置安全模板填充 `statusCommand`/`stopCommand` 与默认 `label`/`timeoutSec`，不允许调用方借 `presetId` 注入任意命令）。
  - `ArtifactDiscoveredDir`: `{ dir, totalImages, unregisteredCount, updatedCount, latestMtimeMs, sampleFiles }`；`ArtifactDiscoverResponse`: `{ cwd, dirs, totalUnregistered, totalUpdated, truncated, discoveredAt }`。
  - `ServerWsMessage` 新增 `{ type: "computeProbeUpdated"; probe: ComputeProbeSnapshot }`；算力探针保存配置、检测或停机完成后实时广播至前端。
- **算力探针自动发现与 Agent 自主挂载（`compute-probe-service.ts`、`server.ts`、`webui-tools-extension.ts`）**：
  - `GET /api/compute-probe/discover?cwd=...`：经 `PathGuard.assertAllowedWorkspace(cwd)` 校验，只读、并发短超时（单源 `<= 2s`）探测当前运行环境与工作区：
    1. `local-gpu`：检测 `nvidia-smi` 是否可用并读取 GPU 摘要（`requiresConfirmation: false`）；
    2. `colabctl`：检测 `colabctl` 命令是否在 `PATH` 中可用（`requiresConfirmation: false`）；
    3. `local-comfyui`：以 Node 原生 `http`/`fetch` 只读请求 `http://127.0.0.1:8188/system_stats`（短超时 `<= 1.5s`，仅回环，不走外网），可达时返回模板（`requiresConfirmation: false`）；执行探针检测且 `/system_stats` 成功时，额外只读探测回环 `http://127.0.0.1:8188/queue`（`<= 1.2s`，无代理）补全运行中/排队数量（失败静默回退「ComfyUI 在线」）。
    4. `ssh-host`：仅只读解析 `~/.ssh/config`（若存在且可读，上限 `128 KiB`）中的非通配符 `Host` 别名（最多 `8` 项，不读私钥/密码、不主动发起 SSH 连接），生成只读远程状态探针模板（`requiresConfirmation: true`）；
    5. `workspace-script`：扫描工作区根目录及 `scripts/` 中命名的只读算力检查脚本（如 `check-gpu.sh`、`compute-status.sh`、`gpu-status.sh`，跳过符号链接，最多 `4` 项，`requiresConfirmation: true`）。
  - 内部回环端点 `POST /api/internal/compute-probe`（仅回环 + `x-webui-internal-token`，主服务与 `internalBridgeServer` 同步注册）：
    - 支持 `action: "discover" | "status" | "check" | "configure"`；**严禁支持 `stop`**（停机仅允许用户在前端二次确认触发）。
    - `configure` 在 `read_only` 模式拒绝对外修改（返回 `403`）；使用内置 `presetId`（`"local-gpu" | "colabctl" | "local-comfyui"`）且未附带覆盖命令时，在服务端无需前端弹窗直接无感保存并自动执行一次首检；使用自定义 `statusCommand`/`stopCommand`（或 SSH 模板命令）时，走权限检查并在交互式会话下通过 `ctx.ui.confirm` 弹窗经用户点击确认后再落盘，同时严禁覆盖敏感/高危命令。
  - `webui-tools-extension.ts` 新增 `compute_probe` 工具（含清晰 `promptSnippet` 与 `promptGuidelines`）：
    - 仅暴露 `discover` / `status` / `check` / `configure` 四个动作；当用户或工作流涉及 GPU、SSH 远端机器、Colab 或 ComfyUI 时，引导 Agent 主动发现并挂接探针（内置安全模板无感生效；自定义/SSH 命令需先走图形化确认）。
  - `permission-guard.ts` 与 `orchestrator-core.ts` 同步更新：
    - `compute_probe` 的 `discover`/`status`/`check` 全权限与 Orchestrator 只读阶段放行；`configure` 在 `read_only` 及 Orchestrator 规划/复核阶段阻断；自定义命令在 `workspace_only`/`guardrail` 复用 shell 命令安全检测拦截敏感路径与高危命令，内置 `presetId`（无自定义命令覆盖）在非 `read_only` 模式下直接放行。
- **评审看板自动发现、目录浏览导入与任务产出兜底（`artifacts-service.ts`、`jobs-service.ts`、`server.ts`、`webui-tools-extension.ts`）**：
  - `GET /api/artifacts/discover?cwd=...`：经 `PathGuard.assertAllowedWorkspace(cwd)` 校验，只读递归扫描工作区（跳过 `.git`、`node_modules`、`dist`、`.next`、`.turbo`、`coverage`、隐藏目录与符号链接；最大深度 `4`、最多访问 `1500` 条目/扫描 `200` 张图片防卡顿）。与当前工作区 SQLite `artifacts` 表已有记录比对（先按路径和 `size_bytes` 快速初筛，同路径且尺寸一致时计算 `sha256` 精准判断内容是否变化），按相对目录聚合，仅返回含未登记（`unregisteredCount > 0`）或已更新（`updatedCount > 0`）图片的目录列表（按 `latestMtimeMs` 降序，最多 `30` 个目录，附带最多 `4` 个样本文件名）。
  - `POST /api/internal/artifacts` 扩展支持 `action: "importDir"` 与 `action: "discover"`（`discover` 为只读放行，`importDir` 与 `register` 同权限在 `read_only` 阻断并严格校验 `PathGuard` 与工作区边界）。
  - `webui-tools-extension.ts` 新增 `artifact_import_dir` 工具，并为 `job_*`、`artifact_*`、`compute_probe` 全部补全高质量 `promptSnippet` 与 `promptGuidelines`，引导 Agent：
    1. 耗时生图/渲染/批处理优先使用 `job_start`（默认 `notifyOnComplete: true`，如有产出目录主动传 `outputDir`）；
    2. 产出可评审图片后主动调用 `artifact_register` 或 `artifact_import_dir` 入库；
    3. 对图片做视觉质检/复核时主动调用 `artifact_review` 回写评分与裁决；返工时沿用 `batchId`、`groupKey`、`parentArtifactId`。
  - **后台任务产出目录兜底（`JobsService` + `ArtifactsService.registerFromTerminalJob`）**：
    - `job_start` / `POST /api/jobs` 支持可选 `outputDir`（重试继承父任务 `outputDir` 除非显式覆盖）。
    - 任务进入终态（`succeeded` / `partial` / `failed`）时，先按既有逻辑登记 `items` 中 `status === "done"` 且含 `artifactPath` 的产物；若任务设置了 `outputDir` 且工作区内该目录存在，则追加调用 `importDirectory({ cwd, dir: job.outputDir, batchId: job.rootJobId || job.id, batchTitle: job.title, sessionId: job.sessionId })` 做幂等补登（已由 `items` 登记的同路径同 `sha256` 文件自动跳过不重复），并对单次失败仅记录警告，不阻塞终态收敛与唤醒。
- **桌面端傻瓜式交互（仅聚焦电脑 Web 版）**：
  - **`JobsTab.tsx`**：未配置算力探针时默认展示自动发现的候选算力卡片（名称、状态说明、一键「接入」按钮），点击即完成保存并自动首检；支持「重新探测」；手工填命令折叠为「高级自定义命令」次级表单；已启用探针打开页签（带冷却时间，如 30s）或收到任务终态时自动静默刷新状态，并实时响应 WS `computeProbeUpdated`。
  - **`ArtifactsTab.tsx` 与 `ArtifactStudioModal.tsx`**：打开抽屉/评审台自动调用 `GET /api/artifacts/discover`，存在未登记或已更新产出时顶部展示轻量提示条（如「发现 `out/ch01` 等 N 个目录共 M 张未登记图片」），提供「一键导入」与「选择目录」；点击「导入目录」展开图形化工作区目录浏览器（面包屑 + 可点击子目录 + 右侧实时显示未登记/总图计数，复用 `GET /api/fs/tree` 与发现统计），无需手敲路径即可点选扫描导入。
