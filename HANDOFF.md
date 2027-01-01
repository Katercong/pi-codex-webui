# v0.23.1 开发交接

本版只接入真实服务。构建与启动命令见 README，传输契约见 SPEC，后续阶段按 AGENTS 执行。

## 升级和回退

1. 确认没有进行中的任务，暂停旧服务。备份包含 JSONL、SQLite 及 WAL、配置的完整 agent 目录和旧程序。备份不得进入仓库。
2. 运行已验证的构建产物，保留回环监听与原数据路径。首次启动会重建会话搜索字段，旧定时任务暂停，使用前复核权限并重新启用。
3. 检查健康接口、订阅确认、历史消息、模型目录与工作区。旧页面需刷新。跨版本回退需停止调度，保留升级后新增的 JSONL，使用备份恢复旧程序和兼容配置，重新核对会话索引。

## 发布验收

运行类型检查、构建和测试。使用单独 HOME、空白工作区与回环端口做浏览器验收，检查真实消息流、自动重连、进程回收、分叉、搜索、工具结果、文件差异、扩展项目信任确认面板与全局/项目改名、插件侧栏面板与 MCP App、图片上下文预算、懒加载、画廊路径预览、灯箱平滑缩放、扩展确认、时区和重启。验收不得记录原始密钥或真实私人对话。定时任务执行记录保留在 SQLite，界面展示最近 20 条。扩展配置登记状态与实际可用命令分别读取。

## 近期更新记录

- **修复压缩分隔卡重叠并支持长摘要折叠（v0.23.1）**：
  - **CSS 命名冲突修复（`CompactPopover.tsx`、`composer.css`、`chat.css`）**：将 `CompactPopover` 内 `1px` 分隔线重命名为 `.compact-pop-divider`，消除后加载的 `composer.css` 覆写 `chat.css` 中 `.compact-divider` 高度所致的摘要卡溢出与下一条回复文字叠加。
  - **长摘要默认折叠与布局护栏（`TimelineMarker.tsx`、`chat.css`）**：为对话流分隔卡补充 `margin: 18px 0`、`min-width: 0`、卡片 `overflow: hidden` 及 `overflow-wrap: anywhere`；超过 `220` 字符或 `4` 行的压缩/分支摘要默认 3 行截断并支持「展开摘要 / 收起摘要」（展开后受控最大高度 `360px` 滚动）。
  - **浏览器回归增强（`test/browser-compact-permissions.mjs`）**：新增分隔卡高度包裹、前后 `.msg-row` 零重叠几何校验、长摘要展开/收起交互及 `.compact-pop-divider` 高度 `1px` 断言。
  - **验证**：`npm run typecheck`、`npm run build:web && npm run build:server`、`umask 0022 && npm test`（292/292 通过）及 `dist/web` CSS 产物核验通过；当前环境未安装 `playwright-core`，`node test/browser-compact-permissions.mjs` 仅完成语法检查（`node --check`），待在含 Playwright 的环境补跑双视口浏览器断言。

- **算力监控与产物评审台一键自动接入体验升级（v0.23.0）**：
  - **算力探针自动发现、内置安全模板与无感接入（`compute-probe-presets.ts`、`compute-probe-discovery.ts`、`compute-probe-service.ts`、`server.ts`）**：
    - 新增三大内置只读安全模板（`local-gpu` / `colabctl` / `local-comfyui`）与 `GET /api/compute-probe/discover` 并发有界探测（支持本机 GPU、Colab、`127.0.0.1:8188` ComfyUI、`~/.ssh/config` 非通配主机别名与工作区固定脚本，严防 symlink/命令注入/大文件 DoS）。
    - 新增 `compute_probe` 内部工具与 `/api/internal/compute-probe` 路由：纯安全模板允许 Agent 无感免确认配置并立即首检，自定义命令或 SSH 必须经 `ctx.ui.confirm` 图形化确认，严格禁止 Agent 触发 `stop`（停机仅限人工二次确认）；配置变更与状态检测统一广播 `computeProbeUpdated` WS 事件实时同步前端。
  - **产物自动发现、图形化目录选择器与 `job_start.outputDir` 自动入库兜底（`artifacts-service.ts`、`jobs-service.ts`、`webui-tools-extension.ts`、`ArtifactDirPicker.tsx`）**：
    - 新增 `GET /api/artifacts/discover` 扫描工作区未登记或同路径内容已更新的图片目录（跳过常见构建目录与符号链接，只返回相对路径）及 `artifact_import_dir` Agent 工具；`job_start` / `job_retry` 新增可选 `outputDir`（SQLite 幂等迁移 `output_dir` 列），终态先登记显式 `items` 再自动补登 `outputDir` 剩余图片并按内容去重；Agent 新建 `job_start` 默认开启 `notifyOnComplete: true`，为全部 10 个工作台工具补齐强语义引导文案。
    - 完整接入 `permission-guard.ts` 与 `orchestrator-core.ts` 权限与主模只读护栏，保持 `pi-gemini-purge`、`PI_WEBUI_*` 与既有数据文件 100% 向后兼容。
  - **桌面前端零门槛图形化交互（`JobsTab.tsx`、`ArtifactsTab.tsx`、`ArtifactStudioModal.tsx`、`ArtifactDirPicker.tsx`、`AppProvider.tsx`、`drawer.css`、`artifacts.css`）**：
    - 「任务」Tab 未配置探针时自动展示已发现算力候选卡片并支持「一键接入」及首检，展开面板与任务终态自动按冷却静默刷新；「产物」Tab 与宽屏评审台顶部新增「发现新产物」一键导入条，以可逐级点选的图形化目录浏览器替代纯手打路径，支持 WS 批次导入自动刷新发现状态。
  - **审查与验证**：经 `pi`（`gemini-helium`）只读安全与并发审查并修复 2 项 P2 边界问题（无候选探针重复探测去重、`checkComputeProbe` 并发 `busy` 序号防提前复位）；`npm run typecheck`、前后端构建、`npm test`（**292/292** 通过）及扩展后的 `browser-jobs` 与 `browser-artifacts` 隔离浏览器回归全部通过。

- **图片循环熔断、脱敏与反馈加固、运行态心跳收敛（v0.22.1）**：
  - **图片上下文治理与同回合重复读图熔断（`image-budget-core.ts`、`image-budget-extension.ts`、`SPEC.md`）**：
    - 修复 `3h` 长任务复现的 `read` 重复读图死循环与 JSONL 膨胀问题：同回合内不再按 `assistantStep` 激进淘汰不同图片，保留多批对比图；被省略图片统一使用不含重读诱导指令的中性占位文案，仅在最新副本实际保留于上下文时才声明“最新版本已保留”；`compressedCount` 仅统计最终存活的压缩图。
    - `ImageReadLoopGuard` 透传 `toolCallId` 追踪已知图片路径的并发在途读图与读前 `stat` 快照（下一步 `context` 清理残留），拦截并发重复读图；读图期间文件变更时不把旧版计入新版额度；支持 `file://` 与 `realpathSync` 规范化；无法 `stat`（`null`）时不在 `tool_call` 永久硬阻断，交由 `tool_result` 哈希兜底。
    - 熔断回合签名 `computeLoopGuardTurnSignature` 与压缩摘要解耦，同回合压缩不再重置读图计数；同 `toolResult` 多图仅按 `hash` 去重，`path.normalize` 归一化且独立于 `seenHashes` 更新（修复 `a(V1) -> a(V2) -> b(V2)` 链）；同步收敛 `SPEC.md` 旧口径冲突。
  - **前端运行态、计时器与服务端心跳收敛（`stageModel.ts`、`AppProvider.tsx`）**：
    - 新增单调运行态纪元 `runStateEpochRef` 与 `SystemMetrics.updatedAt` 时序水位（`shouldApplyMetricsSnapshot`），拦截 `visibilitychange` 迟到/同毫秒 HTTP 响应、切会话中响应及乱序 WS 心跳。
    - 新增 `reconcileSessionWorkerStatus` 统一收敛后台会话 `running -> idle` 与陈旧 `waitingUi`；Worker 消失时同步清理 `pendingUi`（保留活跃 `waitingUi` 与冷启动发送保护）。
  - **敏感信息脱敏与反馈接口/弹窗加固（`src/shared/redact.ts`、`managed-command.ts`、`feedback-service.ts`、`protocol.ts`、`FeedbackModal.tsx`、`browser-plugins.mjs`）**：
    - 抽出共享脱敏模块 `src/shared/redact.ts`，泛化 URL 用户凭据至所有协议（`http`/`https`/`postgres`/`redis` 等，覆盖空用户名、单 token、密码含单引号），支持短 `Authorization: Basic` 凭据并扩展 `privateKey`/`secretKey`/`accessKey`/`authorization` 键名；合法 JSON 递归脱敏并保留无敏感字段原格式；消除 `Basic information`、`costPerToken=10`、`isSecret=false`、`hasPassword=true` 误脱敏；`AppProvider` 三处 `recentError` 改为先脱敏再 `.slice(0, 400)`；移除 `cleanOutput()` 破坏 JSON 的贪婪正则。
    - 反馈接口严格校验 `steps`、`includeDiagnostics`、`diagnostics`（对齐 `diagnostics?: FeedbackDiagnostics | null`）并补全损坏存储字段校验；弹窗「加载更多」与删除统一从 `offset = 0` 重拉消除错页/计数漂移，提交禁用表单并按快照保护输入，删除按 ID 幂等防竞态；「前往 GitHub 提交」改为同步 `window.open` 后异步复制正文并修正 URL 截断边界。
  - **审查与验证**：经 Codex CLI 高推理只读审查（3 P1 + 8 P2 + 4 P3）与 Pi 三路并行只读复审，按 TDD 闭环全部有效缺陷；`npm run typecheck`、前后端构建、`npm test`（**281/281** 通过）以及隔离浏览器回归（`browser-images`、`browser-plugins` 双视口）全部通过。

- **多模态产物评审台、轻量评测看板与更新说明弹窗（v0.22.0）**：
  - **多模态产物评审台与 VLM 质检谱系（PR #8，`src/shared/artifacts.ts`、`src/server/png-metadata.ts`、`src/server/artifacts-service.ts`、`ArtifactsTab.tsx`、`ArtifactStudioModal.tsx`）**：复用 `webui-workbench.sqlite` 幂等迁移至 `user_version = 2`（`artifacts` 软关联 `job_id`、`artifact_reviews` 级联删除）；零依赖嗅探 PNG/JPEG/WebP 尺寸与 ComfyUI/A1111 生成参数（`16 MiB` 文件 / `2 MiB` 解压 / `16 KiB` 自动与 `64 KiB` 显式参数预算）；新增 SHA256 校验的 `GET /api/artifacts/:id/raw`（原图变更返回 `409` 防误展旧版）、目录批量导入、任务终态自动登记、人工与 VLM 双轨裁决、并排 A/B 对比与带真实 `batchId`/`groupKey`/`parentArtifactId` 的返工派发。
  - **轻量可观测与评测看板（`src/shared/analytics.ts`、`src/server/analytics-service.ts`、`AnalyticsModal.tsx`、`analytics.css`）**：零新建表只读打开 `webui-workbench.sqlite` 统计单格/任务耗时（均值/P50/P95/最大）、重画率、成功率、脱敏高频失败 Top 6（排除跳过与取消）、VLM/人工 3×3 混淆矩阵与一致率、每日趋势及最近 12 批次直达评审台。
  - **热更新/升级后更新内容弹窗（`src/shared/system.ts`、`webui-update-service.ts`、`ReleaseNotesModal.tsx`、`WebUiUpdateModal.tsx`、`AppProvider.tsx`）**：`fetchRelease()` 缓存 Release 标题与正文（UTF-8 截断 `32 KiB`），`applyUpdate()` 落盘 `installedRelease` 快照；新增 `GET /api/system/release-notes` 四级回退（安装快照 → 匹配最新版 → 本地 `HANDOFF.md` 全/半角版本节 → 兜底说明）；标签页内检测服务端版本升高或浏览器首次见到新版时自动弹出一次，并支持在「版本与内核」弹窗随时复看。
  - **审查与兼容**：经多轮 Codex CLI 只读审查与 TDD 加固，完整保留 `pi-gemini-purge`、`PI_WEBUI_*` 与 `webui-swarm.json` 兼容。

- **`/plan` 阶段边界自动交接与同项目新会话接力（v0.21.0）**：
  - **共享契约与规范（`src/shared/handoff.ts`、`session.ts`、`protocol.ts`、`SPEC.md`）**：新增 `AutoHandoffConfig`（默认关闭、占比 `65%`、最低 `30K` Token、上限 `3` 次、倒计时 `5` 秒、可选同步工作区文件）、`HandoffLinkInfo`、`HandoffRuntimeState`、`webui-handoff` 自定义条目与 WS `handoffUpdated` 事件。
  - **5 重门禁与安全服务（`handoff-config.ts`、`handoff-core.ts`、`handoff-service.ts`）**：实现阶段边界检测（`failed=0`/`in_progress=0`/`pending>0` 且至少 1 步实质 `done`）、当前上下文占用门禁、深度上限/阶段幂等/防死循环、现场安全（无待确认 UI 与运行中 Swarm）；交接文档默认 `0o600` 原子写入 `<agentDir>/handoffs/`（非 `read_only` 时可选安全同步工作区文件，逐级 `mkdir`/`lstat`/`realpath` + `O_EXCL|O_NOFOLLOW` + 父目录 `dev/ino` 复核）；每会话单调 `epoch` 与共享单飞锁保护提交/接力，拒绝无 `/handoff` 指令的 `manual` 提交。
  - **完整接力闭环与加固（`server.ts`、`session-reader.ts`、`session-index.ts`、`orchestrator-core.ts`、`webui-tools-extension.ts`、`worker-pool.ts`）**：新增 `/handoff` 无状态展开、`handoff_commit` 工具、`plan_update` 自动评估与提交后本轮写拦截；流式 `steer`/`followUp` 发送 `/handoff` 亦登记一次性手动授权；`cancelAsync` 等待在途提交落盘，取消时清理未发消息的孤立草稿；`/rewind` 与 `/rewind/undo` 自动中断交接定时器；先回收空闲旧 Worker 再建同 `cwd` 新会话继承模型/思考/计划与双向谱系；续跑复用 `sendWithCheckpoint` 并做超时防重发检查，仅发送成功后落盘 `outgoing`；统一内部回环处理器同时服务 `/api/internal/swarm`、`/api/internal/jobs` 与 `/api/internal/handoff/*`。
  - **桌面前端与回归（`CompactPopover.tsx`、`Composer.tsx`、`SlashCommandPopover.tsx`、`HandoffBanner.tsx`、`ChatPane.tsx`、`stageModel.ts`、`AppProvider.tsx`、`browser-handoff.mjs`）**：`CompactPopover` 新增「上下文压缩」（默认）|「自动交接」双标签；`/` 菜单预置 `/handoff`；对话区新增双向关联跳转条与无 `role="timer"` 倒计时/立即/取消条，完成自动切换新会话并继承 `TaskPlanCard`。
  - **审查与验证**：经双轮 Codex CLI 只读审查与 TDD 加固（含 `steer`/`followUp` 授权、孤立草稿清理、RPC 超时防重发与 `cancelAsync`）；`pnpm typecheck`、`pnpm build`、全量单测与集成测试及 6 套隔离浏览器回归（`browser-handoff`、`browser-compact-permissions`、`browser-jobs`、`browser-plan`、`browser-images`、`browser-swarm`）全部通过。

- **后台长任务与算力控制面（v0.20.0）**：
  - **共享契约与独立持久化底座（`src/shared/jobs.ts`、`protocol.ts`、`SPEC.md`、`jobs-service.ts`）**：新增 `BackgroundJobStatus`/`BackgroundJobItem`/`BackgroundJobSummary`/`BackgroundJobDetail` 与 `ComputeProbe*` 契约及 WS `jobUpdated`/`jobLogChunk` 事件；新增独立工作台库 `<agentDir>/webui-workbench.sqlite`（`0o600`、`WAL`、`foreign_keys = ON`、`user_version = 1`），落盘 `job_runs`/`job_items` 并与可丢弃会话索引缓存解耦，服务重启自动将遗留 `queued`/`running` 收敛为 `failed` 并保留已完成分项。
  - **轻协议分项进度、断点续跑与进程组清理（`managed-command.ts`、`jobs-service.ts`）**：支持 stdout `@@WEBUI_JOB_EVENT@@ <json>` 与 `PI_WEBUI_JOB_EVENT_FILE` JSONL 增量分批上报（每批 `256 KiB`、`setImmediate` 让出事件循环、上限 `4 MiB` / `5000` 事件），`artifact` 路径强制工作区边界校验防穿越/符号链接逃逸；剔除子进程 `PI_WEBUI_INTERNAL_TOKEN`/`PI_WEBUI_INTERNAL_URL`；非 Windows 独立进程组管理（正常退出检查残留、`SIGTERM` → `3s` → `SIGKILL`、`500ms` 管道收尾防挂起）；严格 LF 分帧、超长行丢弃模式、UTF-8 边界安全截断、日志脱敏（内存/DB 尾部 `200` 行，磁盘 `512 KiB`）；支持 `partial` 终态判定与「仅重跑失败项」断点续跑。
  - **事件驱动唤醒与自动重试护栏（`jobs-service.ts`、`server.ts`）**：任务终态（`succeeded`/`partial`/`failed`）可幂等自动唤醒原会话（空闲/冷态 `prompt`，繁忙 `follow_up`；`cancelled` 不自动唤醒）；明确投递失败自动释放 `notified_at`，关闭服务时限时等待在途通知；`rootJobId` 累计自动重试额度硬护栏（`maxAutoRetries` `0..5`，默认 `2`，Agent 超限返回 `409 CONFLICT`，手动重试不受阻断）；并发兄弟重试通过 SQLite `revision = MAX(revision, ?) + 1 RETURNING revision` 保证版本号单调递增。
  - **可选算力探针（`compute-probe-service.ts`）**：按工作区 `cwd` 原子持久化 `<agentDir>/webui-compute-probes.json`（`0o600`，逐字段严格校验、损坏拒写拒执行），提供状态检测（无法识别语义返回 `unknown`）、带二次确认的安全停机、同 `cwd` 单飞互斥、末尾 `32 KiB` 安全缓冲与输出脱敏。
  - **内置工具、权限与编排兼容（`webui-tools-extension.ts`、`permission-guard.ts`、`orchestrator-core.ts`、`server.ts`）**：注册 `job_start`/`job_status`/`job_logs`/`job_cancel`/`job_retry`；`/api/internal/jobs` 与 CLI 回退统一执行 `interactive: false` 服务端权限校验（非 `allow` 返回 `403 FORBIDDEN_PATH`）；Orchestrator 主模只读阶段仅放行 `job_status`/`job_logs`；`session_shutdown` 仅注册一次；保持 `pi-gemini-purge`、`PI_WEBUI_*` 与 `webui-swarm.json` 完全兼容。
  - **桌面前端（`ChatHeader.tsx`、`AppShell.tsx`、`ReviewDrawer.tsx`、`JobsTab.tsx`、`AppProvider.tsx`、`liveTransport.ts`、`stageModel.ts`、`drawer.css`、`shell.css`）**：顶栏新增实时后台任务状态胶囊，右侧抽屉常驻「任务」Tab（修复 `--tab-count` 滑块适配 3/4 页签），支持算力探针配置（首次默认勾选启用）、行内二次确认停机/中止（`cwd` 绑定防跨工作区误停）、筛选、分项进度卡片、实时日志流（`revision` 防回退、`totalLines` 增量去重、旧 REST 列表不误删请求期间 WS 新推终态任务）。
  - **审查与验证**：经两轮 Codex CLI 只读审查与 TDD 闭环全部 **3 项 P1 + 9 项 P2 + 3 项 P3**；`pnpm typecheck`、`pnpm build`、**211/211** 单测与集成测试（含 24 项 `jobs-and-probe.test.ts` 真实回环 HTTP 测试）以及 5 套隔离浏览器回归（`browser-jobs`、`browser-panels`、`browser-swarm`、`browser-images`、`browser-uploads`）全部通过。

- **自定义内存策略持久化与图片上下文上限自定义/不限模式（v0.19.0）**：
  - **共享契约与规范（`src/shared/system.ts`、`SPEC.md`）**：新增 `PresetMemoryTier`、`MemoryPolicyUpdateRequest`，扩展 `MemoryTier = PresetMemoryTier | "custom"` 与 `ImageBudgetMb = number | null`。
  - **自定义内存策略（`memory-policy-config.ts`、`worker-pool.ts`、`swarm-service.ts`、`mcp-client.ts`、`server.ts`）**：新增 `custom` 档位（`maxWorkers` `1..64`、`idleTtlSec` `10..86400`）校验与 `0o600` 原子持久化（`webui-memory-policy.json`，损坏拒写，CLI `--max-workers`/`--idle-timeout` 启动优先）；Swarm 与 MCP 进程池通过 `resolvePresetMemoryTier` 统一映射至基础档位，保持 `webui-swarm.json` 三键结构、`pi-gemini-purge` 与 `PI_WEBUI_*` 完全兼容。
  - **图片上下文上限自定义与不限模式（`image-budget-core.ts`、`image-budget-extension.ts`、`server.ts`）**：在 `2 / 4 / 8 MB` 预设外支持任意 `>= 0.5 MB` 自定义上限（不设张数硬顶、不触发预设 `crowded` 收紧）与 `null` 不限模式（跳过 Read-Once 过期、压缩与淘汰，状态文案带「`· 不限`」，0 张图时保持返回空字符串）；写入前严格校验已有配置文件防止损坏覆盖，并修复 `patch.budgetMb !== undefined` 判断避免漏写 `null`。
  - **JPEG `/9j/` 漏检修复、开销核算与 `413/502` 自适应降载（`image-budget-core.ts`、`image-budget-extension.ts`、`test/image-budget.test.ts`）**：新增 `isExternalImageRef` 修复 `/9j/` 开头 JPEG Base64 被误判为外部路径的问题（覆盖 `hasInlineImages` 与 `scan` 并按魔数兜底 MIME）；补全 `compactionSummary`/`branchSummary`/`bashExecution` 与实时协议开销扣减（兼容 OpenAI Chat `image_url`、Responses `input_image`、Anthropic `image.source.base64`、Gemini `inlineData`/`inline_data`）；剔除压缩边界前未固定旧图并阻止压缩后首条用户消息误提权为首轮参考图；全部档位（含「不限」）接入 `ImagePayloadRecoveryState`，单次尝试幂等去重、纯文本请求不误触发、遇 `413/502` 按三级阶梯为下次请求自动缩减/应急省略图片（受有限配置剩余预算约束，压缩或新轮次自动松绑），通知文案改为准确提示下次请求生效；新增 `0o600` 轮转脱敏诊断日志 `<agentDir>/cache/image-budget.log`（上限 `256 KiB`）。经 Codex CLI 只读审查并闭环 3 项 P1 + 1 项 P2（`input_image` 识别、退避受剩余有限预算约束、压缩后解除紧急零图、准确通知文案）。
  - **前端 UI 与回归修复（`SystemCapsule.tsx`、`AppShell.tsx`、`AppProvider.tsx`、`transport.ts`、`liveTransport.ts`、`shell.css`、`browser-images.mjs`、`browser-swarm.mjs`）**：内存档位新增「自定义」（进程数 + 空闲回收秒数，支持 Enter 应用与回显），顶栏徽标支持显示「自定义」；图片上下文上限新增「不限」与「自定义」（`>= 0.5 MB` 无上界）；扩充 `browser-images.mjs` 断言并同步更新 `browser-swarm.mjs` 中 `v0.18.0` 遗留的「版本与内核」/「WebUI 与 pi 内核」选择器。
  - **验证**：`pnpm typecheck`、`pnpm build`、全量 **187/187** 单测与集成测试及隔离浏览器回归（`browser-images`、`browser-plugins`、`browser-uploads`、`browser-swarm`）全部通过。

- **轻量一体产品化：`pi` 内核引导升级、`pi-gemini-purge` 一键挂载与容器化（v0.18.0）**：
  - **分支与原则**：基于 `feat/pi-runtime-onboarding` 开发（未直接 push 至受保护 `main`，未发 Release、未部署 VPS）。不拷贝、不修改 `pi` 内核源码，保持零 npm 运行时依赖与 `pi --mode rpc` 按需懒启动架构。
  - **启动检测与兼容性评估（`rpc-client.ts`、`bin/pi-codex-webui.mjs`）**：保持 `resolvePiLaunch` / `checkPiAvailability` 签名兼容，新增 `extractSemver` 与 `evaluatePiCompatibility`（复用 `compareSemver` 与 `PI_MIN_VERSION = "1.12.0"`）；CLI 新增 `--install-pi` 与 `--skip-pi-check`，TTY 交互询问 `[y/N]`，非交互环境仅打印简体中文指引并继续启动 WebUI。
  - **`pi` 内核版本管理服务与接口（`pi-runtime-service.ts`、`server.ts`）**：新增 `GET /api/system/pi-runtime`、`POST /api/system/pi-runtime/check`、`POST /api/system/pi-runtime/install`（要求 `X-Webui-Action: confirm`）；锁定官方包 `@earendil-works/pi-coding-agent` 与参数数组 `shell: false`，校验 `validatePiTargetVersion` 严防注入；并发锁与活跃/待确认会话拦截（`409 CONFLICT`）；升级失败自动按原版本回退重装（`details.rolledBack`），识别权限/超时/网络/缺 `npm` 给出可操作简体中文提示；`/api/health` 向后兼容新增 `piMinVersion`、`piCompatible`、`piReason`。
  - **`pi-gemini-purge` 一键挂载与兼容性保护（`gemini-purge-service.ts`、`resources.ts`、`server.ts`）**：`Resources` 统一复用 `resolvePiLaunch`（兼容 `PI_BIN`）；新增 `GET/POST /api/extensions/gemini-purge`（写操作需 `X-Webui-Action: confirm`），`mount` 安装至个人全局并自动写入 `webui-swarm.json` 的 `allowedExtensions`（去重且不覆写 `blockedModels` 等字段），`disable` / `enable` / `uninstall` 均保留白名单不变，保持 `PI_WEBUI_*` 透传、`/api/system/swarm/extensions` 与扩展启停向后兼容。
  - **前端 UI（`PiRuntimeBanner.tsx`、`WebUiUpdateModal.tsx`、`PluginsModal.tsx`、`SystemCapsule.tsx`、`AppProvider.tsx`）**：主对话区顶部新增缺失/过低可操作引导条；`SystemCapsule` 合并入口至「WebUI 与 `pi` 内核」双卡片弹窗；`PluginsModal` 顶部新增个人全局 `pi-gemini-purge` 一键挂载/启停/卸载卡片（零原生 `<select>`、无 `transition: all`）。
  - **安装脚本与 Docker 打包**：新增 `scripts/install.sh`（Linux/macOS，检查 Node `>= 22.5`、支持 `--with-gemini-purge`）、`Dockerfile`（`node:22-slim`，可选 `INSTALL_OPTIONAL_TOOLS=1` 安装 `poppler-utils` 与 `unzip`）、`.dockerignore` 与 `docker-compose.yml`。
  - **验证**：`npm run typecheck`、前端/服务端构建、全量 **168/168** 单测与集成测试（含新增 `test/pi-runtime.test.ts`）及隔离实例浏览器回归通过。

- **内联斜杠命令令牌保护与热更新源码/文档同步（v0.17.1）**：
  - **发布包附带文档（`package.json`）**：`files` 补充 `SPEC.md` 与 `HANDOFF.md`，使 `releases/<ver>/` 与运行代码保持文档一致。
  - **热更新源码同步（`webui-update-service.ts`、`server.ts`）**：托管 `systemd-release` 更新切换完成后，最佳努力扫描已注册工作区及 `pi-codex-webui/` 子目录，仅对远端匹配、处于 `main` 分支且工作区完全干净的仓库执行 `git fetch --tags` 与 `--ff-only` 同步（跳过脏仓库/非 `main`/无关仓库，失败不影响发版）。
  - **斜杠命令高亮令牌（`slashToken.ts`、`Composer.tsx`、`MessageBubble.tsx`、`composer.css`、`chat.css`）**：通过零偏移镜像层高亮已选 `/command`，尾部 `Backspace`/头部 `Delete` 原子整块删除，内部编辑或粘连字符即退化为普通文本，已发送用户消息同步渲染 `.slash-cmd-chip`（排除 `/Users/...` 等路径）。
  - **测试**：新增 `test/slash-token.test.ts`、`test/browser-slash-token.mjs` 与热更新源码同步单测。

- **实时状态细化、对话/代码无损回滚与 Orchestrator 编排模式（v0.17.0）**：
  - **实时运行态细化（`protocol.ts`、`worker-pool.ts`、`stageModel.ts`、`ProcessPanel.tsx`、`RunStatusRow.tsx`、`ChatPane.tsx`、`MessageBubble.tsx`）**：新增 `LiveActivityStage` / `LiveActivitySnapshot` 与 `ThreadSnapshot.liveActivity`，细化 `submitting_tools`、`model_connected`、`thinking`（字符数）、`tool_preparing`（参数字节与目标预览）、`tools`、`retrying`、`waiting_ui` 等阶段；移除硬编码「等待模型响应…」，空初始 `model_connected` 不挂载空面板，全局 `[role="timer"]` 严格唯一。
  - **对话记录与 Git 工作区无损回滚（`checkpoint-service.ts`、`session-reader.ts`、`server.ts`、`RewindModal.tsx`、`Composer.tsx`、`MessageBubble.tsx`）**：支持消息菜单与 `/rewind` 触发预览（`POST /api/sessions/:id/rewind/preview`）、原地无损 JSONL 回滚（追加 `custom` 节点并保留标题，回填原文本/图片/上传卡片）、非破坏性 Git 快照恢复（`X-Webui-Action: confirm`）与一键撤销（`POST /api/sessions/:id/rewind/undo`）；经 Codex CLI 互审加固：限定子目录采集范围、预检与失败自动补偿回退、`git checkout-index` 保留 LFS/CRLF 与可执行位、回滚后叶节点/树哈希防过期撤销（`409 CONFLICT`）、`prompt` 快照采集纳入会话命令串行 FIFO 队列。
  - **Orchestrator 双模型编排模式（`shared/orchestrator.ts`、`orchestrator-config.ts`、`orchestrator-core.ts`、`webui-tools-extension.ts`、`ModelThinkingPopover.tsx`、`Composer.tsx`）**：复用原生 `pi.registerVirtualModel` 注册 `orchestrator/orchestrator`，支持独立配置主模/底模及思考档位（`<agentDir>/webui-orchestrator.json`，`0o600` 原子写），自动通过 `exit_plan_mode`/`hand_back_to_planner` 在规划、执行、复核阶段切换，`plan`/`review` 强制只读护栏，联动 Swarm `parentModel` 解析并兼容 `pi-gemini-purge`；界面展示编排胶囊、阶段/模型前缀及完成消息主/底模徽标。
  - **文档与测试**：同步更新 `SPEC.md`、`README.md`，新增 `test/rewind-and-checkpoints.test.ts`、`test/orchestrator.test.ts`、`test/browser-rewind.mjs`、`test/browser-orchestrator.mjs`。

- **上下文归零修复、原生压缩浮层与全局四档分级权限（v0.16.0）**：
  - **上下文用量与模型切换修复（`session-reader.ts`、`worker-pool.ts`、`AppProvider.tsx`、`Composer.tsx`）**：忽略 `error`/`aborted`/`0 Token` 回合覆写；压缩记录缺 `tokensAfter` 时按摘要与保留消息估算剩余 Token 并标 `estimated: true`；切模型保留有效用量并按新模型 `contextWindow` 即时重算百分比，实时同步 `contextUsage`。
  - **原生压缩配置与浮层（`compaction-config.ts`、`CompactPopover.tsx`）**：新增 `GET/POST /api/system/compaction` 直接合并读写 `settings.json` 的 `compaction`（保留全部未知键与 `modelOverrides`，损坏拒写）；`enabled` 同步在线 Worker，阈值变更立即回收空闲 Worker 并对繁忙 Worker 标记 `recycleOnIdle`；上下文圆环升级为自定义 `CompactPopover`（支持 `customInstructions`、上次压缩对比与等效触发点提示）。
  - **全局四档分级权限（`permission-guard.ts`、`permission-guard-extension.ts`、`webui-tools-extension.ts`、`swarm-service.ts`、`PermissionPopover.tsx`）**：默认 `unrestricted`，支持 `read_only` / `workspace_only` / `guardrail` / `unrestricted`（`GET/POST /api/system/permissions`，写操作要求 `X-Webui-Action: confirm`，损坏文件运行态 fail-closed 为 `guardrail`）；经 Codex CLI 互审加固 4 项 P1 + 1 项 P2（shell 重定向与写命令目标路径越界校验、只读命令写参数拦截、所有可写/只读子代理常驻轻量护栏扩展支持热切换与敏感文件拦截、繁忙 Worker 延迟回收、`SPEC.md` 契约同步）。
  - **验证**：`pnpm typecheck`、`pnpm build`、**141/141** 单测及 5 套浏览器回归（`compact-permissions`、`swarm`、`plan`、`plugins`、`stream`）全部通过。

- **自适应工作状态栏、任务清单/Swarm 顺延与协作规范升级（v0.15.1）**：
  - **自适应底部工作状态栏（`ChatPane.tsx`、`stageModel.ts`、`ProcessPanel.tsx`、`MarkdownRenderer.tsx`、`SwarmCard.tsx`）**：
    - `LiveActivityBar` 不再在繁忙全程常驻输入框上方；仅在断线/重连、接口/摘要重试倒计时、压缩上下文、停止/启动/连接中、等待首包/空正文，或用户上滑导致对话流内所有活跃锚点滚出视口时挂载。
    - 活跃锚点收敛至 `ProcessPanel` 头部/思考块/运行中工具行、`SwarmCard` 头部/运行中子代理行以及流式正文末尾，并叠加父级可滚动容器（如 `.process-stream`）裁剪边界检测；底部栏隐藏且 `ProcessPanel` 活跃时临时承接全局唯一 `role="timer"`。
  - **对话流顺序重排与跨轮顺延（`MessageBubble.tsx`、`taskPlan.ts`、`TaskPlanCard.tsx`、`swarmModel.ts`）**：
    - 单轮渲染顺序调整为 `ProcessPanel -> TaskPlanCard -> SwarmCard -> MarkdownRenderer`，保持 `.assistant-col > .md-content` 直子元素结构不变。
    - 最新未全部终态的任务计划自动顺延至最新 assistant/compact/branchSummary 行并按 `planId` 缓存手动展开/折叠状态，全部终态后定格在完成轮。
    - 较早轮次仍持续运行（`starting`/`running`）的后台子代理临时顺延跟进到最新 assistant 轮（原轮已终态项保持折叠；结束后回落原轮，不污染新轮）。
  - **协作规范更新（`AGENTS.md`）**：升级「把握不准意图或需求边界时自动先提问确认」为通用强制规则，并新增 `pi-gemini-purge` 生态深度绑定与向后兼容性保护要求。
  - **验证**：`pnpm typecheck`、`pnpm build`、**134/134** 单测以及 `browser-plan`（1440/390）、`browser-swarm`（1440/390）、`browser-stream` 浏览器回归全部通过。

- **Swarm 子代理扩展白名单透传、安全加固与 `rpc-client` 关停定时器修复（v0.15.0）**：
  - **共享契约（`src/shared/swarm.ts`）**：新增 `SwarmAgentExtensionSkip`、`SwarmDiscoveredExtension`；`SwarmGuardrailConfig` 新增 `allowedExtensions: string[]`；`SwarmAgentSummary` 新增可选 `loadedExtensions?: string[]`、`skippedExtensions?: SwarmAgentExtensionSkip[]` 并纳入快照往返校验。
  - **白名单安全解析与透传（`src/server/swarm-extensions.ts`、`swarm-config.ts`、`swarm-service.ts`、`server.ts`）**：
    - 子代理维持 `--no-mcp` 与 `--no-extensions` 隔离，仅将显式加入 `allowedExtensions` 的已启用扩展以 `-e <entryPath>` 精确挂载，并与内置 `imageBudgetExtensionPath` 按 `realpath` 去重。
    - 兼容全局与已信任项目扩展（`settings.json` 的 `packages`/`extensions` 及 `extensions/` 目录）、包名、`git:`/`npm:` 源（含 pinned/unpinned）、`~` 展开（仅限全局）与显式作用域前缀（`global:`/`project:`）。
    - 新增 `GET /api/system/swarm/extensions?cwd=...`（校验 `PathGuard`）；启动子代理补齐 `PI_WEBUI_AGENT_ID` 环境变量，并持久化 `loadedExtensions`/`skippedExtensions`（缺失/停用/未信任/越界项跳过并记录原因，不阻塞启动）。
  - **Codex CLI 交叉互审加固（3 项 P1 + 2 项 P2 全清）**：
    - 项目级 `git:`/`npm:` 与本地包最终 `realpath` 均强制校验位于 `allowRoot` 内，防止 `.pi/git` 等符号链接逃逸；尊重包对象 `extensions` 过滤与 `settings.extensions` 中 `!`/`-` 排除规则；显式绝对文件路径校验 `.js/.mjs/.cjs/.ts/.mts/.cts` 扩展名；
    - 无作用域前缀的别名同时命中全局与项目时仅授权全局副本，同作用域多包同名冲突要求显式消歧，杜绝跨作用域误授权；
    - `SwarmService.launch()` 每次复用空闲进程前重新校验有效扩展集合，白名单撤销或变更后立即回收重建子代理进程；
    - 完整同步 `SPEC.md` §8 契约。
  - **修复 `test/rpc-framing.test.ts` 偶发事件循环提前结束**：移除 `PiRpcClient.waitWithTimeout()` 中多余的 `timer.unref()`，避免 Node 22.24 下模拟关停与真实关停漏发升级信号。
  - **前端 UI（`SwarmSettingsModal.tsx`、`SwarmCard.tsx`、`overlays.css`、`chat.css`）**：护栏弹窗新增扩展白名单勾选列表（展示全局/项目、已停用/未信任状态，支持 pinned/unpinned 联动匹配）与手动标签管理；内联子代理详情头部展示 `扩展：…` 与 `跳过 N 项扩展` 告警芯片（悬停显示原因）。
  - **验证**：`pnpm typecheck`、`pnpm build`、**131/131** 单测（扩充 `test/swarm.test.ts` 覆盖全部安全边界与撤销重建）及隔离浏览器回归全部通过。

- **WebUI 本体自更新、工作区体验全面升级、右侧抽屉默认收起与 GPU 平滑图片灯箱（v0.14.0）**：
  - **协作规范（`AGENTS.md` §1.1）**：新增「长任务与多模块需求先对齐边界再开工」规则，多模块改造或新交互设计先完成只读调研并发起精简结构化提问。
  - **WebUI 本体检查更新与自动更新**（后端由 Codex CLI 实现并交叉互审）：
    - 共享契约（`src/shared/system.ts`、`protocol.ts`）：新增 `WebUiUpdateState`、`WebUiUpdateIntervalHours`、`WebUiUpdateConfig`、`WebUiUpdateStatus`、`WebUiUpdateApplyResponse`、`WebUiUpdateConfigUpdateRequest`。
    - 服务与路由（`src/server/webui-update-service.ts`、`server.ts`）：查询 GitHub Releases 最新版（`0o600` 原子配置 `<agentDir>/webui-self-update.json`，损坏拒写）；探测 `systemd --user` 独立版本目录布局（`canSelfUpdate` / `selfUpdateMode`）；提供 `GET/POST /api/system/webui-update`、`POST /api/system/webui-update/check`、`POST /api/system/webui-update/apply`（需 `X-Webui-Action: confirm` 并绑定 `expectedVersion`）；强制 HTTPS 白名单域名（逐跳重定向校验）、`20 MB` 流式上限、强制 SHA256 digest 校验、拒绝路径穿越与链接、完整发布包文件与版本号校验、回滚备份及空闲延迟自动重启重试。周期定时器尊重 `enableAutoUpdateTimer`。
    - 前端弹窗（`WebUiUpdateModal.tsx`、`SystemCapsule.tsx`、`Sidebar.tsx`、`App.tsx`）：系统胶囊浮层展示当前版本与新版提醒点，点击「检查更新」打开弹窗支持手动检查、立即更新、查看发布页与自动更新设置（零原生 `<select>`）。
  - **工作区别名重命名、最近 3 条会话折叠与内嵌资源管理器**：
    - `SessionIndex.registerWorkspace` 改为 `INSERT OR IGNORE` 不覆写已自定义的显示别名；新增 `renameWorkspace`、`POST /api/workspaces/rename`、`POST /api/workspaces/mkdir`（单段安全目录名校验，防符号链接/穿越/重名）。
    - `WorkspaceGroup.tsx` 支持行内重命名工作区别名（留空恢复默认目录名）及同项目默认展示最近 3 条对话（提供「展开全部 (N)」与「收起至最近 3 条」，搜索态全显并始终保留当前激活会话）。
    - `NewSessionModal.tsx` 重构为内嵌类资源管理器面板（面包屑 + 行内「新建文件夹」回车即创建进入 + 一步「在此目录新建会话」），手动路径输入收进次级折叠项。
  - **右侧抽屉默认收起**：`AppProvider.tsx` 将 `drawerOpen` 初始值改为 `false`，桌面端不再常驻展开，点击顶栏「变更 (N)」或文件/面板入口时按需展开。
  - **图片灯箱精简与 GPU 平滑缩放重写（`Lightbox.tsx`、`drawer.css`）**：顶栏精简为「复制路径」「下载原图」「关闭」（移除对比模式与棋盘格）；废除 `width/height` CSS 过渡，改用 GPU `transform`、非被动 `wheel` 与 Safari `gesture*` 接管（彻底拦截触控板捏合与 `Ctrl+滚轮`）、光标/双指中点定点缩放、双击定点放大/复位、边界柔限平移，以及预览图升级原图时按自然尺寸比例无感换算零跳变。
  - **Codex CLI 交叉互审闭环（2 项 P1 + 3 项 P2）**：强制无 SHA256 digest 拒绝安装；切换前校验完整发布包文件及版本号匹配并拦截目标目录已存在；延迟重启在 Worker 转为空闲后由周期 `tick()` 自动重试（防重入）；更新定时器复用 `shouldEnablePluginTimer`；手动更新请求绑定 `expectedVersion` 防竞态替换版本。
  - **验证**：`pnpm typecheck`、`pnpm build`、**129/129** 单测（含新增 `test/webui-update-and-workspace.test.ts`）与全部 **12 组**隔离浏览器端到端回归（`swarm`、`plugins`、`plan`、`ask-web`、`panels`、`images`、`uploads`、`lists`、`focus`、`markdown`、`stream`、`mobile`）全部通过。

- **Swarm 按轮次隔离、内联手风琴详情、移除右侧子代理栏与底栏整理（v0.13.1）**：
  - `src/web/components/chat/swarmModel.ts`：新增 `RowSwarmMount`、`swarmMountEqual` 与 `resolveRowSwarms`，强化 `swarmEqual` 逐项比较。前端基于各轮工具结果快照差集、显式 `agentId`/`agentIds` 引用及时间戳自动拆分归属，防止新一轮对话残留上一轮子代理或旧失败项；支持压缩后过滤、`wait: false` 后台终态回刷与 `swarm(action="models")` 去重；已完成的历史轮次卡片默认折叠（`defaultOpen: false`），当前最新轮或仍含运行中代理的轮次默认展开。
  - 移除右侧审查抽屉「子代理」标签页（删除 `SwarmAgentTab.tsx`，清理 `ReviewDrawer.tsx`、`drawer/index.ts`、`AppProvider.tsx` 及 `drawer.css` 中对应状态与样式），保持右侧抽屉精简为「变更审查」「文件与图片」及按需「扩展面板」。
  - `SwarmCard.tsx` / `ChatPane.tsx` / `MessageBubble.tsx` / `chat.css`：升级为每轮独立内联卡片（不吸顶、零额外 `[role="timer"]`），点击子代理行改为在卡片内原地手风琴展开完整详情（元数据、报错提示、任务简报、思考过程、可折叠工具调用、Markdown 汇报与隔离区变更文件）。
  - `SystemCapsule.tsx` / `Sidebar.tsx`：将「反馈」入口移入左下角系统状态浮层（与「联网搜索」「多代理协同」同列），底栏 `.foot-actions` 恢复为「深色外观 / 浅色外观」+「模型管理」两项，解决窄侧栏裁切拥挤问题。
  - 更新 `test/stage-model.test.ts`（覆盖 7 类多轮/实时/唤醒/后台/压缩隔离场景）、`test/browser-swarm.mjs` 与 `test/browser-plugins.mjs`。
  - 验证：`typecheck`、`build`、**123/123** 单测及全部 **12 组**隔离浏览器回归（`swarm`、`plugins`、`plan`、`ask-web`、`panels`、`images`、`uploads`、`lists`、`focus`、`markdown`、`stream`、`mobile`）全部通过。

- **多模型 `swarm` 子代理协同、护栏与隔离工作区（v0.13.0）**：
  - 共享契约（`src/shared/swarm.ts`、`session.ts`、`protocol.ts`）：新增 `SwarmAgentSummary`、`SwarmBoardTask`、`SwarmSessionSnapshot`、`SwarmAgentDetailResponse`、`SwarmGuardrailConfig`、`SwarmAvailableModel`、`ToolExecutionItem.swarmSnapshot`、`SessionHistoryResponse.swarm`、`ThreadSnapshot.swarm` 与 `swarmUpdated` WS 事件。
  - 后端编排与安全护栏（由 Codex CLI 实现并交叉互审）：新增 `src/server/swarm-config.ts`、`src/server/swarm-service.ts` 与 `test/swarm.test.ts`；在 `webui-tools-extension.ts` 注册 `swarm` 工具与 `/swarm` 斜杠命令（无状态 `context` 钩子展开）；接入 `server.ts`（`/api/system/swarm`、`/api/sessions/:id/swarm*`、`POST /api/internal/swarm` 令牌校验及非回环监听自动启用的专用回环通道）、`session-reader.ts` 与 `worker-pool.ts`。支持并发上限、空闲自动回收与唤醒续聊、独立中止、只读工具隔离与基于 `baseCommit` 的 Git worktree 差异/合并/冲突保护。
  - 前端体验（Gemini 实现）：新增 `swarmModel.ts`、`SwarmCard.tsx`、`SwarmAgentTab.tsx`、`SwarmSettingsModal.tsx` 与 `IconSwarm`；升级 `ReviewDrawer.tsx`（按需动态 2/3/4 标签滑块）、`SystemCapsule.tsx`、`AppProvider.tsx`（按修订号合并历史与实时快照）、`ChatPane.tsx`、`MessageBubble.tsx`、`stageModel.ts`、`SlashCommandPopover.tsx` 与样式文件。
  - 交叉审查闭环（2 项 P1 + 3 项 P2 全清）：持久化 worktree `baseCommit` 避免遗漏子代理提交；非回环绑定 IP 自动拉起专用回环内部通道并并发去重；`abortAgent` 保留已完成/失败终态；`refreshActiveHistory` 始终按更高 `revision` 选择协同快照；完整同步 `SPEC.md` §8 契约。

- **自主多阶段规划模式 `plan_set` / `plan_update`、`/plan` 与内联实时计划卡片（v0.12.0）**：
  - 共享契约（`src/shared/plan.ts`、`session.ts`、`protocol.ts`）：新增 `PlanStepStatus`、`PlanStep`、`PlanPhase`、`TaskPlanSnapshot`、`PlanProgressSummary` 及前后端共用的 `parseTaskPlanSnapshot` / `extractPlanSnapshotFromToolResult` / `summarizePlanProgress`；扩展 `ToolExecutionItem.planSnapshot`、`SessionHistoryResponse.latestPlan` 与 `ThreadSnapshot.latestPlan`。
  - 后端核心与内置扩展（由 Codex CLI 实现并经主 Agent 复核）：新增 `src/server/task-plan-core.ts` 与 `test/task-plan.test.ts`；在 `webui-tools-extension.ts` 注册 `plan_set`、`plan_update` 与 `/plan`（无状态 `context` 钩子隐藏内部提示词，不额外注册非 `context` 事件）；在 `session-reader.ts` 与 `worker-pool.ts` 接入 `webui-plan` 自定义条目及 `toolResult.details` 持久化与分支隔离恢复。
  - 前端体验（Gemini 实现）：新增 `src/web/components/chat/taskPlan.ts`、`TaskPlanCard.tsx` 与 `IconListChecks` / `IconMinus`，接入 `AppProvider.tsx`、`ChatPane.tsx`、`MessageBubble.tsx`、`stageModel.ts`、`SlashCommandPopover.tsx` 与 `chat.css`；对话流内联渲染单张实时更新的计划卡片（不吸顶、无额外 `[role="timer"]`），支持多阶段自动折叠与手动覆盖、明暗双主题与 390px 零横向溢出。
  - Codex CLI 交叉审查闭环：修复显式复用旧 `planId` 时重置 `revision` 的问题（新增 `findMaxPlanRevisionFromBranch`），修复延迟返回历史请求覆盖实时 `sessionLatestPlan` 的竞态（引入 `livePlanEpochRef` 与修订号双重保护），并将新增契约字段完整同步至 `SPEC.md`。
  - 验证：`typecheck`、`build`、全量单测（含真实 `pi --mode rpc` 加载 `/plan` 与 `/grill-me` 烟雾测试）及全套隔离浏览器回归（含新增 `test/browser-plan.mjs` 双视口测试）全部通过。

- **隐藏 `/grill-me` 内部引导提示词（v0.11.1，由 Codex CLI 修复与审查）**：
  - `src/server/webui-tools-extension.ts`：导出纯函数 `expandGrillMeUserMessages`，改用无状态 `context` 钩子在发往模型前于内存副本中展开 `/grill-me` 访谈指令（支持字符串与含图片数组消息，幂等且不修改原记录）；`/grill-me` 命令在空闲与流式态均仅调用一次 `pi.sendUserMessage(displayText, { expandPromptTemplates: false, ... })`，彻底消除前端大段内部提示词气泡以及双消息入队竞态/残留 `nextTurn` 问题。
  - `test/ask-question-and-web.test.ts`：补充 5 项 `/grill-me` 回归单测，覆盖空闲/流式单次投递、数组消息展开、幂等性、不修改原输入、普通消息保护以及历史/搜索隔离。
  - 验证：`typecheck`、`build`、**103/103** 单测与 `browser-ask-web.mjs` 双视口通过。

- **结构化问答卡 `ask_question`、`/grill-me` 与轻量联网工具（v0.11.0）**：
  - 在 `AGENTS.md` §1.1 明确「后端优先 Codex CLI、前端优先 Gemini」协作分工规范。
  - 共享契约（`src/shared/session.ts`、`src/shared/protocol.ts`）：新增 `AskQuestionOption` / `AskQuestionItem` / `AskQuestionPayload` / `AskQuestionAnswer`，扩展 `ExtensionUiRequest.kind` / `askQuestion`；新增 `WebSearchProvider`、`MaskedWebSearchConfig`、`WebSearchConfigUpdateRequest`、`WebSearchTestResponse`。
  - 服务端核心与内置扩展（`src/server/ask-question-core.ts`、`web-search-config.ts`、`web-tools-core.ts`、`webui-tools-extension.ts`）：复用 `ctx.ui.input` 通道传输结构化问答信封（纯 CLI 自动回退 `select` / `input`），注册 `ask_question`、`web_fetch`（SSRF 全地址/逐跳重定向拦截、`15s` 超时、`2 MB` 流式限长、HTML 转干净 Markdown）、`web_search`（DuckDuckGo 免 Key + Tavily/Brave/SearXNG）与 `/grill-me` 命令。
  - `WorkerPool` 与 `server.ts`：新增 `normalizePendingUiRequest` 清理原始占位符并在 `sendExtensionUiResponse` 中广播幂等可重放的 `extension_ui_resolved` 事件（由 Codex CLI 修复与补测）；`buildInteractiveWorkerArgs` 支持多扩展数组并自动挂载内置扩展；新增 `GET/POST /api/system/web-search` 与 `POST /api/system/web-search/test`（`0o600` 原子写盘、严格脱敏、损坏拒写）。
  - 前端体验（Gemini 实现与修复）：新增输入框上方内联问答卡 `AskQuestionCard.tsx`（多题进度、推荐徽标、单/多选、自定义输入、`Map` 防原型键冲突、非编辑态快捷键）、联网搜索设置弹窗 `WebSearchSettingsModal.tsx`（接入 `SystemCapsule`）、`SlashCommandPopover.tsx` 预置 `/grill-me` 并去重、`AppProvider.tsx` 支持 `extension_ui_resolved` 并修复失败回滚串会话问题、`stageModel.ts` 补齐语义标签。
  - 验证：`typecheck`、`build`、**98/98** 单测（含真实 `pi --mode rpc` 扩展加载与 `/grill-me` 命令烟雾测试）及全部 **10 组**隔离浏览器回归测试通过；经 Codex CLI（`gpt-6.3-astra`）两轮交叉互审并闭环全部 P1/P2 问题（`extension_ui_resolved` 重放与 `sendRaw` 成功后再提交、DNS 重绑定地址绑定、CLI 多选回退、WS 断线保留草稿、`Map` 原型键安全草稿、非编辑态快捷键、自定义文本 2000 字上限对齐与契约文档同步）。

- **Codex CLI 与 `pi` 子代理交叉互审加固（v0.10.1）**：
  - `src/server/resources.ts`：`applyUpdates` 在首次 `await` 前获取操作锁防止并发覆盖；区分 `ids: undefined`（全量）与显式 `ids: []`（零更新）；新增 `canContinue` 逐包空闲检查；`webui-plugin-updates.json` 内部按 `availableByScope` 汇总 `availableCount` 且不对外暴露，兼容仅含 `availableCount` 的旧版配置迁移（含部分更新递减）。
  - `src/server/feedback-service.ts`：`sanitizeSecretText` 拆分引号 JSON 键与普通键值规则，覆盖 JSON 引号、截断引号及含 `]`/`}` 的未引号密码脱敏；`readAll` 仅在 `ENOENT` 返回空数组，损坏或读取异常阻止写入避免覆盖历史记录。
  - `src/server/server.ts`：`POST /api/extensions/updates/apply` 保留显式空 `ids`；后台自动更新逐包复核空闲，中途变忙时标记待回收 Worker 并延迟释放 MCP 连接池直至全部空闲。
  - `test/feedback-and-updates.test.ts`：补充 3 组回归单测（JSON/截断/特殊字符凭据脱敏、损坏存储拒写、提前加锁/逐包空闲守卫/作用域汇总与旧版配置迁移）。
  - 经 `pi`（`custom/gemini-3.6-flash` 只读红线审查，6 项全过）与 Codex CLI（`gpt-6.3-astra` 三轮 `review` + `exec` 协作修复）交叉验收通过。

- **分阶段实时状态流、图文结合结论、反馈接口与插件自动更新（v0.10.0）**：
  - 在 `AGENTS.md` 新增 §1.1 多工具协作分工规范（Codex CLI 前后端联调与低价/免费 `pi` 子代理分担常规杂活）。
  - 共享契约与服务端（`src/shared/session.ts`、`src/shared/protocol.ts`、`src/server/worker-pool.ts`、`src/server/session-reader.ts`）：接入 `auto_retry_start/end`、`summarization_retry_*`、`compaction_start/end`（`reason` / `willRetry`）与 `agent_end`（`willRetry`）并写入 `ThreadSnapshot`；为 `GeneratedImageAsset` 写入 `sourceToolName` 与 `toolCallId`。
  - 新增 `src/server/feedback-service.ts` 与 `GET/POST/DELETE /api/feedback` 路由（原子落盘 `<agentDir>/feedback/items.json`，脱敏密钥/令牌，上限 `200` 条）；前端新增 `FeedbackModal.tsx` 与侧栏底部「反馈」入口。
  - 升级 `src/server/resources.ts`、`src/server/server.ts` 与 `PluginsModal.tsx`：新增 `POST /api/extensions/updates/check`、`POST /api/extensions/updates/apply` 与 `GET/POST /api/extensions/auto-update`（后台定时检查，开启 `autoApply` 仅在空闲时升级全局及已信任项目插件，保留自定义名称、`webuiGroup` 与 `webuiDisabled`）。
  - 前端分阶段实时流与图文结论（`stageModel.ts`、`imagePaths.ts`、`AppProvider.tsx`、`RunStatusRow.tsx`、`ChatPane.tsx`、`ProcessPanel.tsx`、`MarkdownRenderer.tsx`、`MessageBubble.tsx`）：新增固定在输入框正上方的单行 `LiveActivityBar`（全局唯一 `[role="timer"]`，琥珀色区分断线重连与接口重试倒计时/原因，点击快速滚回活跃阶段）；执行中按阶段自动展开当前步并自动折叠已完成步，阶段内展示紧凑缩略条；完成后自动收拢过程并按原文偏移顺序实现段落就近图文混排，排除纯 `read` 旧图，单组画廊超过 6 张默认折叠。
  - 新增 `test/stage-model.test.ts` 与 `test/feedback-and-updates.test.ts`，扩充 `test/worker-pool.test.ts`、`test/image-paths.test.ts`、`test/browser-stream.mjs`、`test/browser-images.mjs` 与 `test/browser-plugins.mjs`。

- **自动预览图片批量预检与零空灰条优化（v0.9.1，与 Codex 协作完成）**：
  - 在 `src/shared/protocol.ts` 新增 `FsExistsUploadRef`、`FsExistsRequest`、`FsExistsResponse`；在 `src/server/fs-service.ts` 导出 `checkFsFilesExist`（单批上限 `64` 路径，排除目录/缺失/越界/符号链接逃逸不中断整批），在 `src/server/server.ts` 新增 `POST /api/fs/exists`（同时支持最多 `32` 条会话上传文件校验），并接入 `CodexTransport.checkFsExists`。
  - 新增 `src/web/components/chat/useVerifiedAssets.ts`（`useVerifiedAutoAssets`、`clearVerifiedAssetsCache`）：按工作区微任务合并为单次批量校验请求，正缓存 `60s` / 负缓存 `5s`（网络错误不负缓存），缺失路径同步调用 `markImageFailed` 不进入灯箱胶片条，未确认存在前不挂载卡片、零无效 `404` 请求。
  - 在 `MessageBubble.tsx` 接入 `useVerifiedAutoAssets`；在 `AgentImageCard.tsx` 与 `chat.css` 让 `optional` 探测卡在 `onLoad` 完成前仅渲染离流 `1×1` 透明 `.agent-img-probe`（不渲染空灰卡片外壳），杜绝弱网满屏空灰条。
  - 扩充 `test/image-preview.test.ts` 与 `test/browser-images.mjs`（断言 `renders/missing.png` 触发 `0` 次 `/api/fs/raw` 请求），全套 **74/74** 单测与全部隔离浏览器回归通过。

- **图片缩略图极速预览与多批次防 502 上下文治理（v0.9.0，与 Codex 协作完成）**：
  - 在 `src/server/image-budget-core.ts` 与 `src/server/image-budget-extension.ts` 新增同轮次新批次读图覆盖旧批次 Read-Once 过期、`maxKeptImages` 数量硬上限（`2/4/8 MB` 默认 `6/8/12` 张）、自适应主动压缩（`>= 6` 张时 `1280px / 200 KiB`）、溢出二次收紧（`1024px`），并全链路透传 `targetMaxBytes` 至 `resizeImageInProcess` 与 `compressWithPillow`（补齐最终最小 JPEG 兜底写入）。
  - 新增零 npm 依赖 `src/server/image-preview-service.ts`（`PREVIEW_WIDTH_BUCKETS = [160, 480, 720, 1280]`、`snapPreviewWidth`、`isRasterImage`、`ImagePreviewService`），基于 Pillow 生成 WebP/JPEG 磁盘缓存（`<agentDir>/cache/thumbs/`，上限 `500` 文件 / `64 MiB`，并发限流 `3`、同键去重、原子写与原图回退）。
  - 为 `/api/fs/raw`、`/api/uploads/:sessionId/:id/raw`（含 `resolveUpload` 与中文文件名 `encodeURIComponent` ETag 修复）及 `/api/sessions/:id/images/:imageId` 统一接入 `?w=` 缩略图、`ETag`、`304`、`Cache-Control` 与 `HEAD`。
  - 前端 `imagePaths.ts`（`withImagePreviewWidth`、`imageSources`）、`AgentImageCard.tsx`、`MessageBubble.tsx`、`AppProvider.tsx` 与 `Lightbox.tsx` 接入渐进加载：卡片走 `720px`、用户缩略图走 `480px`、灯箱胶片条走 `160px`，灯箱先显 `720px` 预览并在后台静默升级无损原图（缩放/A-B 对比/下载均保留原图）。
  - 扩充 `test/image-budget.test.ts` 并新增 `test/image-preview.test.ts`，全套 **74/74** 单测与全部隔离浏览器回归通过。

- **服务端 JSONL 增量缓存与前端零击穿流式渲染优化（v0.8.0，阶段 2：C + D，与 Codex 协作完成）**：
  - 在 `src/server/session-reader.ts` 新增有界 LRU 内存缓存（`MAX_CACHE_ENTRIES = 24`、`MAX_CACHE_BYTES = 16 MiB`）、并发读盘去重、严格 LF 分帧的字节范围解析与 `tailSignature` 校验增量追加读取、内联图片数据剥离（保留 `lazyImages: false` 原盘读取）、`readSessionImage` 单行字节范围直读与竞态重试、`appendSessionRename` 末字节 LF 探测，以及 `invalidateSessionFileCache` / `clearSessionFileCache` / `getSessionFileCacheStats`。
  - 在 `src/server/session-index.ts` 优化 `refreshSession` 跳过未变更文件的重复写入，并在 `deleteSession` 与 `syncFromDisk` 清理消失文件时失效缓存。
  - 新增 `src/web/state/messageReconcile.ts`（`chatMessagesEqual`、`reuseUnchangedMessages`、`stepsEqual`）；在 `AppProvider.tsx` 拆分稳定 `ChatActionsContext`（`useChatActions`）、将 `sessionImages` 改为打开灯箱时按需 `collectSessionImages`，并在 `refreshActiveHistory` 复用未变更历史消息引用。
  - 在 `ChatPane.tsx`、`MessageBubble.tsx`、`ProcessPanel.tsx`、`AgentImageCard.tsx` 切换 `useChatActions` 并补齐自定义 `memo` 比较器与图片路径扫描拆分，消除流式 `text_delta` 期间历史气泡重渲染与正则扫描。
  - 在 `MarkdownRenderer.tsx` 抽出记忆化 `MarkdownBlock` 并新增流式安全增量前缀词法解析；在 `usePacedText.ts` 收紧平滑封顶窗口至 `520ms` 提升跟手度。
  - 新增 `test/session-cache.test.ts` 与 `test/message-reconcile.test.ts`，全套 **68/68** 单测与全部隔离浏览器回归通过。

- **交互式 Worker 只读工具、并发引导、图片预算缓存与 Worker 并发握手（v0.7.0，阶段 1：A + B，与 Codex 协作完成）**：
  - 在 `src/server/server.ts` 导出 `INTERACTIVE_TOOL_ADDITIONS = "+grep,+find,+ls"`、`INTERACTIVE_EFFICIENCY_PROMPT` 静态常量与 `buildInteractiveWorkerArgs(imageBudgetExtensionPath?)`，交互式会话自动附加只读检索工具与静态效率规则且不破坏 Prompt KV Cache；保留所有用户扩展与 MCP 工具，定时任务参数不变。
  - 在 `src/server/image-budget-core.ts` 与 `src/server/image-budget-extension.ts` 新增 `hasInlineImages` 零图快路径与状态去重；新增 `readImageBudgetConfigCached(agentDir)` 按 `ino + mtimeMs + size` 缓存配置文件与 `ENOENT` 避免每轮同步读盘（保留 `readImageBudgetConfigSync`）；`applyImageBudget` 非图片字节预留按 `128 KiB` 向上量化（`stats.nonImageBytes` 仍报精确值），超预算时启用 `75%` 低水位批量淘汰滞回（固定/近期 `tier >= 2` 图片保留至 `budgetBytes`，旧 `tier < 2` 收紧至 `75%`）。
  - 在 `src/server/worker-pool.ts` 新增 `WorkerPoolOptions.initialStateHandshake?: boolean`（默认 `!options.clientFactory`），将 `get_state` RPC 握手移出全局 `spawnMutex` 临界区实现跨会话并发握手，前置 `startingPromises` 检查，仅在 `workers.get(sessionId) === worker && !worker.stopping` 时写入状态。
  - 扩充 `test/image-budget.test.ts` 与 `test/worker-pool.test.ts`（含真实 `pi --mode rpc` 新参数烟雾测试），全套 **60/60** 单测与全部隔离浏览器回归通过。

- **前端图片画廊、路径自动预览、灯箱 A/B 对比与旧轮读图过期（v0.6.0，阶段 B）**：
  - 升级 `src/server/image-budget-core.ts`：对齐成熟 Agent（Read-Once），超过最近 2 轮且未固定的 `toolResult` 临时看图自动过期为带路径文本占位；对保留且 `> 300 KB` 的内联图片主动压缩至 `<= 280 KB`；扣减非图片文本/工具字节余量，避免超长对话叠加图片触发网关上限。
  - 新增 `src/web/components/chat/imagePaths.ts`（`extractLocalImageAssets`、`extractLiveToolImages`）：`tool_execution_end` 实时提取返回图片并直接渲染在可见画廊；安全提取工作区与上传目录图片路径懒加载预览（过滤外链与越界路径，缺失静默隐藏零破图）。
  - 升级 `AgentImageCard.tsx`、`MessageBubble.tsx`、`ProcessPanel.tsx` 与 `chat.css`：移除折叠过程面板内重复渲染；去除默认刺眼棋盘格改为干净纯色底；支持 `1` / `2` / `many` 自适应画廊与 `onLoad` 分辨率补全。
  - 升级 `Lightbox.tsx` 与 `drawer.css`：最高 `800%` 缩放、双击缩放与快捷键（`+`/`-`/`0`/`1`/`C`/`←`/`→`/`Esc`）、跨整场会话底部胶片条、A/B 并排对比与拖拽卷帘对比（双图同步缩放平移、选 B 图与一键交换 A/B）。
  - 新增 `test/image-paths.test.ts` 并扩充 `test/image-budget.test.ts`、`test/browser-images.mjs`。

- **图片上下文体积治理、双通道上传与历史图片懒加载（v0.5.0，阶段 A，与 Codex 协作完成）**：
  - 新增 `src/server/image-budget-core.ts` 与 `src/server/image-budget-extension.ts`：Worker 交互会话自动挂载 `-e image-budget-extension.js`，在 `context` 钩子内执行二段压缩（优先 `pi` 内置 `image-resize-core`，回退 `python3` + `PIL`）与分级淘汰（固定参考图 > 最近 1–2 轮 > 首轮参考图 > 更早 `read` 临时图），不改写磁盘 JSONL 原图，状态经 `setStatus("image-budget", ...)` 输出。
  - 新增 `GET /api/system/image-budget` 与 `POST /api/system/image-budget`（`2` / `4` / `8 MB`，默认 `4 MB`，原子写入 `webui-image-budget.json`），并在左下角 `SystemCapsule` 浮层新增分段切换开关。
  - 图片上传升级为双通道：无损原图流式落盘 `<agentDir>/uploads/<sessionId>/`（供工作流读取与灯箱查看原图），前端 Canvas（`imageCompress.ts`）自动压缩轻量看图版（`<= 1536px`、`<= 320 KB`）发送给模型；移除附件同步清理磁盘原图。
  - `GET /api/sessions/:id/history` 启用 `lazyImages: true`，新增 `GET/HEAD /api/sessions/:id/images/:imageId`（支持 `ETag` / `304`，SVG 附加 `sandbox` CSP）；前端重试历史消息时自动将懒加载 URL 还原为 base64。
  - 新增 `test/image-budget.test.ts` 与双视口自包含浏览器回归 `test/browser-images.mjs`。

- **插件侧栏开放接口与 MCP App 支持（v0.4.0，与 Codex 协作完成）**：
  - 新增共享契约 `src/shared/panels.ts` 并扩展 `ToolExecutionItem.uiResource`。
  - 新增零依赖 `src/server/mcp-client.ts`（`McpClientPool`，支持 stdio 严格 LF 分帧与 Streamable HTTP / SSE、`${VAR_NAME}` 环境变量展开、按内存档位限制并发与空闲自动回收、`ui://` 校验与 CSP 净化）。
  - 新增 `src/server/panels-service.ts`（扫描全局/项目 `webui-panels/*.json` 及已启用 `pi` 扩展包 `pi-webui.json` / `package.json#piWebui`、复用 `trust.json` 项目门禁、只读能力 `assetToken` 隔离静态托管、显式 origin CSP + `resourceDomains` + CORS、MCP App 资源读取与绑定工具调用代理）。
  - 接入 `server.ts` 路由（`/api/panels*`）与 `session-reader.ts` 工具结果 `_meta.ui.resourceUri` 解析。
  - 前端新增左侧栏面板快捷入口、右侧抽屉按需「扩展面板」Tab 与自定义切换浮层、沙箱宿主 `PanelFrame.tsx`（`sandbox="allow-scripts allow-forms"` + JSON-RPC 2.0 `postMessage` 桥：握手、主题与上下文同步、通知、文件预览、消息回填、隔离存储、`tools/call`）及工具卡片「在侧栏打开」按钮；空面板态自动回退至「变更审查」。
  - 新增后端单测 `test/panels.test.ts` 与双视口自包含浏览器回归 `test/browser-panels.mjs`。

- **修复思考与工具调用后的流式文字逐帧输出（v0.3.2，与 Codex 联调）**：
  - 解耦 `usePacedText` 的网络完成态与逐帧展示完成态（新增 `paceOnMount`），移除 `360ms` 硬截断并改为自适应平滑流速（基础 `120` 字/秒，大包文本温和加速封顶约 `1.6s`），支持历史刷新衔接不中断动画与 UTF-16 代理对安全。
  - 移除 `MessageBubble` 中前 `32` 字 / `280ms` 正文隐藏机制，移除会随工具步数重挂载的 `MarkdownRenderer` `key`，并让 `ProcessPanel` 内实时前言同步传入 `isStreaming`。
  - 在 `AppProvider` 中维护运行时 `liveRevealIds` 并在 `refreshActiveHistory` 合并时保留本地正在播完的消息身份；将 `setSessionRun`、`clearSessionRun`、`setStreamingStatus` 全部移出 `setMessagesState` 更新函数，修复工具事件归属匹配、未知 `targetId` 回退与 `text_end` 补全兜底，收窄 `error` 清理错误码范围。
  - 服务端 `worker-pool.ts` 的 `text_end` / `thinking_end` 仅在携带非空 `content` 时覆盖对应 block，防止空结束事件清空已累积正文。
  - 扩充 `test/browser-stream.mjs` 覆盖同帧 400 字突发、15 字短回复与工具链结束后 `agent_settled` 历史刷新场景；更新 `test/browser-markdown.mjs` 等待流式排版稳定后再断言最终 DOM。
- **对话等待状态机、流光动效与双主题视觉体验升级（v0.3.1）**：
  - 在 `AppProvider` 新增按会话持久化的 8 态运行阶段（`connecting` / `starting` / `waiting` / `thinking` / `tools` / `answering` / `stopping` / `compacting`）与轮次起始时间，修复冷启动 `starting` 被隐藏、`thinking=off` 误闪「思考中」、多轮工具间隙停留旧状态、`threadSnapshot` 缺少 `partialAssistant` 时无占位、`stopping` 缺少中间态防重复点击与 `error` 事件不清理残留流式态等边界问题。
  - 新增 `RunStatusRow` 组件在对话流尾部无缝展示真实阶段小字与同行紧凑耗时（如 `6s`、`1m 12s`，全局唯一 `[role="timer"]`，切会话不归零）；顶栏 `ChatHeader` 瘦身为纯连接状态，消除移动端发送时顶栏宽度跳变。
  - 折叠态 `ProcessPanel` 直接露出当前工具目标并内联运行耗时；`EmptyState` 在已配置模型时文案瘦身；桌面端流式态停止按钮固定最右侧；移动端切换插话/排队增加 Toast 提示与发送按钮 `data-mode` 视觉区分，修复小屏/键盘弹出时展开输入高度计算并按需保留右内边距，补全粗指针 44px 触控热区；上下文环点击压缩增加确认提示。
  - 升级明暗双主题与动效主次：浅色引入 `--bg-elevated` 消除白底白卡、暗色拉开侧栏与主区明度差并提升 `--ink-3` 对比度，统一 `--effort-fill` 与 `--status-running` 蓝色，新增 `--text-micro: 11px`；输入框流光调整为单主弧柔光（`4.2s`）并与聚焦环分离，状态文字扫光调整为 `2.4s` 并修复 hover 与 `prefers-reduced-motion` 实色兜底；统一 2px 旋圈（`1.1s`）与 `200ms` 面板展开曲线，顶栏增加轻量毛玻璃与滚动微影，对话流调整为同轮紧（`14px`）、跨轮松（`28px`）节奏，用户气泡改为柔底微指向圆角。
  - 扩充 `test/browser-stream.mjs` 覆盖等待状态机全链路、320px 顶栏零跳宽、`reducedMotion` 实色兜底、工具折叠目标与异常清理断言。
- **多格式本地文件上传与文档解析系统依赖（方案 A）**：
  - 后端新增零外部依赖流式上传服务 `src/server/uploads-service.ts` 与 `/api/uploads` 系列路由（单文件上限 `50 MB`），落盘至 `~/.pi/agent/uploads/<sessionId>/` 不污染工作区 Git 状态，含文件名安全净化、路径越界与符号链接拦截、`413` 超限清理、SVG/HTML `sandbox` CSP 及删除会话同步清理。
  - 前端适配多格式文件选择、拖拽与粘贴（单次最多 `10` 个附件），支持 XHR 上传进度、失败重试、移除即删，普通图片（`<= 10 MB` 且模型支持图像输入）保留多模态直传通道；发送后消息气泡将上传文件渲染为可点击卡片，可在右侧抽屉预览或下载。
  - 在 `README.md` 补充可选系统依赖 `poppler-utils`（`pdftotext`）与 `unzip` 的安装说明，用于增强 PDF 与 Office/ZIP 文档读取能力。
  - 新增自包含浏览器回归脚本 `test/browser-uploads.mjs`。
- **导入与新增模型默认值调整**：
  - 拉取导入或手动新增模型时，上下文窗口默认至少 `262144`（256K），最大输出 Token 默认至少 `65536`（64K）；若上游目录返回更大值则保留原值（`discoverModels` 同步解析 `max_output_tokens` / `maxOutputTokens` / `outputTokenLimit` / `max_tokens` / `maxTokens`）。
  - 「支持推理」「文本输入」「图像输入」三项开关在导入与新增时默认全部开启；已有已保存模型保持原值不被自动改写。
- **插件导入信任面板与改名修复**：
  - 新增 `GET /api/trust` 与 `POST /api/trust`（需 `X-Webui-Action: confirm`），支持 WebUI 内查看与更新工作区信任状态及上级目录继承判断。
  - 未信任项目执行插件管理操作时，`POST /api/extensions/prepare` 返回 `403` 与 `details.reason = "untrusted"`，前端自动弹出信任选项面板，支持「信任当前项目并继续」「改用个人全局（保留草稿）」「设为不信任」与「取消」。
  - 解除编辑态名称输入框只读限制，新增 `rename` 操作：扩展/技能自定义显示名称保存在 `settings.json` 的 `webuiPackageNames` 映射中（不改变 `packages` 原始字符串条目），MCP 服务支持键重命名与冲突校验并保留启用状态。
  - 增强 GitHub/Git 地址规范化（`.git`、尾部 `/`、`/tree/<ref>`、`/commit/<sha>`、`git:`、带注记标签 `^{}` 解析），并修复更新已停用包时未同步刷新 `webuiDisabled` 来源的问题。
  - 新增自包含浏览器回归测试 `test/browser-plugins.mjs`，并将「验证、更新文档、推送远端、同步部署与更新交接文档」固化为 `AGENTS.md` 第 1 节强制规则。
