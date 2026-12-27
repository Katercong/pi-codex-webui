# pi-codex-webui

面向 pi 的中文 Web 工作台。React 前端由 Node.js 服务提供，使用 SQLite 索引原有会话，通过 WebSocket 接入 pi RPC。正式版仅使用真实服务。

## 从源码构建

建议使用 Node.js 22.24 或更新版本、pnpm 12.10.1 和 pi 1.12.0。

```sh
pnpm install --frozen-lockfile
pnpm typecheck
pnpm build
pnpm test
node bin/pi-codex-webui.mjs --host 127.0.0.1 --port 5174 --no-open
```

在开发时可另开终端执行 `pnpm dev`。开发页面使用 5173，API 和 WebSocket 代理到 5174。运行 `npm pack --ignore-scripts` 可打包已构建产物。目标机安装该压缩包后使用 `pi-codex-webui` 启动。也可将构建后的包安装为 pi 扩展，通过 `pi --web` 启动。

### 可选系统依赖（文档解析增强）

`pi-codex-webui` 本身保持零 npm 运行时依赖。如需 Agent 在上传 PDF 或 Office/压缩包后更准确地提取正文与清单，建议在运行机安装轻量的 `poppler-utils`（提供 `pdftotext`）与 `unzip`：

```sh
# Ubuntu / Debian
sudo apt-get update && sudo apt-get install -y --no-install-recommends poppler-utils unzip

# macOS (Homebrew)
brew install poppler unzip
```

## 使用

- 远端部署建议仅监听回环地址。在本地执行 `ssh -L 5174:127.0.0.1:5174 your-host` 后打开 http://127.0.0.1:5174 。不要公开转发未鉴权端口。可使用 `--token` 启用鉴权。
- 新建会话时选择已有工作区或浏览服务器目录。移除工作区保留文件和历史。搜索覆盖标题和正文。SQLite 中包含可检索的聊天内容，请限制数据目录访问。
- 模型管理支持目录发现和短对话推理测试。拉取导入或手动新增模型时，默认至少 256K（`262144`）上下文窗口、64K（`65536`）最大输出 Token（上游返回更大值时保留原值），并默认开启「支持推理」「文本输入」「图像输入」三项能力。推理测试可能计费，目录可见并不保证推理权限。建议为兼容网关选用独立服务商标识。
- 在输入框里用 `@` 检索文件，用 `/` 获取进程可用命令。支持通过「＋」菜单、拖拽或粘贴上传多格式本地文件与图片（单文件上限 `50 MB`，单次最多 `10` 个附件）。支持的图片（`png`/`jpeg`/`webp`/`gif`/`bmp`，`<= 10 MB` 且模型声明图片输入能力）走多模态直传通道；其他格式（文档、表格、压缩包、音视频、代码、大图片等）通过流式接口落盘到 `~/.pi/agent/uploads/<sessionId>/`（不污染工作区 Git 状态），发送时附带路径供 Agent 直接读写，点击消息内的文件卡片可在右侧抽屉预览或下载；移除未发送附件或删除会话时会同步清理对应文件。消息排队、停止及重连通过当前会话的订阅处理。结果未知时先核对历史，避免重复执行。
- 插件默认配置到当前项目，可切换个人全局。打开项目范围时显示项目信任状态；若操作前项目尚未信任，界面会弹出信任选项面板，支持「信任当前项目并继续」「改用个人全局（保留当前表单草稿）」「设为不信任」或「取消」。安装和更新前核对实际来源、版本与范围，支持标准 GitHub 地址（含 `.git`、尾部 `/`、`/tree/<分支>` 与 `/commit/<提交>`）。无论是个人全局还是项目范围，已安装扩展、技能与 MCP 服务均支持在编辑区直接修改名称并保存（扩展/技能自定义显示名称保存在 `webuiPackageNames`，不改动 `packages` 原始字符串条目；留空可恢复默认来源名称）。更新已停用包时会同步刷新其停用记录内的来源版本。MCP 支持 HTTP 地址或标准输入输出命令的 JSON 数组，HTTP 令牌使用环境变量名。请勿在地址或命令中填写密钥。
- 扩展、MCP 进程和可写任务具有运行用户权限，务必检查来源。定时任务默认仅使用只读工具，按北京时间执行。只读限制不隔离文件读取范围，请使用权限适当的运行账户。服务端需持续运行，浏览器可以关闭。
- 图片缩略图秒开与多批次防 502 治理（v0.9.0 / v0.9.1）：新增零 npm 依赖的 `ImagePreviewService`（基于本机 `python3` + `Pillow` 生成 WebP/JPEG 磁盘缓存缩略图，`?w=160|480|720|1280`），并为 `/api/fs/raw` 与 `/api/uploads/:sessionId/:id/raw` 补齐 `ETag`、`304`、`Cache-Control` 与 `HEAD`；对话卡片改拉 `720px` 轻量预览、用户缩略图 `480px`、灯箱胶片条 `160px`，灯箱支持先秒出预览图再后台静默升级无损原图（缩放/对比/下载仍为原图）。`v0.9.1` 新增 `POST /api/fs/exists` 批量存在性预检，自动提取的不存在远端/缺失路径不挂载卡片、零无效 `404` 请求，且可选探测卡在加载完成前隐藏卡片外壳避免弱网出现空灰条。同时升级图片上下文治理：同一用户轮次内新批次读图自动替代旧批次临时看图，新增自适应压缩、溢出二次收紧、`targetMaxBytes` 全链路透传及总图数硬上限（`2/4/8 MB` 默认 `6/8/12` 张）。
- 长会话缓存与流式渲染优化（v0.8.0）：服务端新增有界 LRU JSONL 解析缓存（上限 `24` 个文件 / `16 MiB`），支持尾部签名校验的增量追加解析、内联图片数据剥离缓存、历史图片单行字节范围按需读取，并在 `SessionIndex.refreshSession` 中跳过未变更文件的重复写入。前端拆分 `ChatActionsContext`（`useChatActions`）消除流式期间历史气泡重渲染，补充消息引用复用（`reuseUnchangedMessages`）、图片路径扫描拆分与灯箱按需收集、流式 Markdown 增量前缀词法解析与块级记忆化，同时收紧逐帧吐字平滑封顶时长，显著提升长会话响应速度与流式跟手度。
- Worker 工具增强与性能优化（v0.7.0）：交互式 Worker 自动附加只读检索工具（`+grep,+find,+ls`）与静态效率引导规则，鼓励 Agent 批量并发调用独立只读工具，规则保持完全静态以复用 Prompt KV Cache。针对图片上下文，新增无图快路径、`webui-image-budget.json` 文件属性缓存（`ino + mtimeMs + size`）、`128 KiB` 向上量化预留及 `75%` 低水位批量淘汰机制；同时优化 WorkerPool 将 `get_state` 握手移出全局 `spawnMutex`，提升多会话并发拉起响应速度。
- 图片预览与上下文瘦身（v0.6.0）：对话流实时出图，自动按工作区/上传目录图片路径生成干净的自适应画廊预览卡（缺失路径自动隐藏，不占模型上下文）；点击任意图片可进入全屏灯箱，支持最高 `800%` 缩放、跨整场会话底部缩略图切换以及 A/B 并排 / 卷帘拖拽对比。同时旧轮工具看图自动过期为路径占位，单图主动瘦身并预留文本请求体余量，避免频繁读图撑爆上下文。
- 图片上下文上限（v0.5.0）：可在左下角系统状态浮层切换 `2 MB`、`4 MB` 或 `8 MB`（默认 `4 MB`）。发送图片时无损原图保存在会话上传目录（供工作流读取与原图预览），模型仅接收压缩后的看图副本；历史图片按需懒加载，长会话浏览更省流量与内存。
- 插件侧栏面板（v0.4.0）：支持通过 `~/.pi/agent/webui-panels/*.json`、`<workspace>/.pi/webui-panels/*.json` 或已启用 `pi` 扩展包内的 `pi-webui.json` / `package.json#piWebui` 注册独立静态前端（`static` iframe）与 MCP App（`mcpApp`，`ui://` 资源）面板。默认在左侧栏显示快捷入口并在右侧抽屉「扩展面板」Tab 渲染；对话流中携带 `_meta.ui.resourceUri` 的工具结果也可一键「在侧栏打开」。所有面板严格运行在无 `allow-same-origin` 沙箱与 CSP 下，通过 `postMessage` JSON-RPC 2.0 与宿主通信（主题同步、通知、文件预览、消息回填、隔离存储及受控 `tools/call`），项目级面板受 `trust.json` 信任门禁保护。
- 变更审查可预览统一或双栏差异。回滚前核对目标文件，撤销备份有时间限制。
- 分阶段实时状态流、图文结合结论、问题反馈与插件自动更新（v0.10.0）：
  - **分阶段实时状态流与固定活动条**：`WorkerPool` 接入 `auto_retry_start/end`、`summarization_retry_*`、`compaction_start/end`（含 `reason` 与 `willRetry`）与 `agent_end`（`willRetry`）并同步至 `ThreadSnapshot`；前端新增固定在输入框正上方的单行实时活动条（全局唯一 `[role="timer"]`，空闲自动收起，明确区分断线重连、接口重试次数/倒计时/原因、并行工具、准备调用工具、查看图片/读写/检索/命令/MCP 等语义状态，点击快速滚回活跃阶段）。对话流内按阶段实时加载：当前活跃阶段自动展开轻量预览（思考摘要限 3 行、过渡话术、并行工具、阶段内紧凑缩略条），已完成阶段自动折叠为单行摘要，整轮结束后自动收拢为总览（尊重用户手动展开）。
  - **图文结合结论与有序混排**：修复图片路径提取排序为单遍原文偏移顺序；结论落定后按正文段落/列表/表格提及位置就近渲染图片卡（全轮去重），未提路径时兜底展示本轮非 `read` 工具产出图（纯过程读图留在折叠过程阶段与灯箱胶片条），单组画廊超过 6 张默认折叠为「展开全部 N 张图片」。
  - **问题反馈接口与界面**：新增 `GET/POST /api/feedback`、`DELETE /api/feedback/:id`（原子持久化至 `~/.pi/agent/feedback/items.json`，自动脱敏诊断摘要中的密钥/令牌），侧栏底部新增「反馈」入口，支持提交反馈、查看/删除历史记录、一键复制 Issue Markdown 与跳转 GitHub 提交。
  - **插件更新检查与自动更新**：新增 `POST /api/extensions/updates/check`、`POST /api/extensions/updates/apply` 与 `GET/POST /api/extensions/auto-update`（严格遵守项目 `trust.json` 门禁，更新时保留自定义名称、技能分组与停用状态），支持手动批量/单项更新与可配置的后台空闲自动更新（默认开启定期检查、关闭自动安装）。`v0.10.1` 经 Codex CLI 与 `pi` 子代理交叉互审加固：提前加锁、空 `ids: []` 拒绝全量安装、按作用域汇总 `availableCount` 并兼容旧配置迁移、JSON 及截断凭据与含特殊字符密码脱敏、反馈存储损坏拒写、后台自动更新逐包空闲检查并延迟回收。
- 结构化问答、深度访谈 `/grill-me` 与轻量联网工具（v0.11.0）：
  - **结构化问答卡（`ask_question`）**：交互式 Worker 自动挂载内置工具扩展。Agent 发起选择题时，WebUI 在输入框正上方内联渲染问答卡片（不遮挡上下文与代码），支持推荐徽标、单/多选、「其他」自定义输入、多题进度与非编辑态数字快捷键；断线重连与多标签页通过可重放的 `extension_ui_resolved` 事件同步关闭已回答请求；纯终端 CLI 自动回退原生 `select` / `input`。
  - **`/grill-me` 深度访谈**：冷启动即可在 `/` 命令菜单选择 `/grill-me`，驱动 Agent 先只读查阅代码，再逐分支通过问答卡对齐方案并给出推荐项；对话栏仅保留简洁命令文本，内部访谈指令在发往模型前无感展开（`v0.11.1`）。
  - **轻量联网工具（`web_fetch` & `web_search`）**：`web_fetch` 内置 SSRF 防护、逐跳重定向校验、`2 MB` 体积上限与 HTML 转干净 Markdown 截断；`web_search` 默认开箱支持免 Key DuckDuckGo 搜索，也可在左下角系统状态浮层的「联网搜索」设置中可选配置 Tavily / Brave / 自建 SearXNG（密钥全程脱敏落盘，支持在线测试连通）。

详见 [接口规范](SPEC.md)、[升级与验收](HANDOFF.md)。

### 浏览器对话回归

在仅配置一个模型、有可用工作区的隔离实例上运行。需要 Chrome 和可导入的 `playwright-core`。该脚本会创建新会话并发送真实请求，默认两轮，最多二十轮。请先核对费用。它检查首发即时显示、逐轮回复、消息数量、刷新恢复和最终模型。

```sh
WEBUI_TEST_URL=http://127.0.0.1:15976 WEBUI_TEST_MODEL=your-model-id node test/browser-live.mjs 2
```

### 管理界面回归

以下脚本使用 Chrome 与 `playwright-core`，只在本机隔离实例运行。需要至少一个工作区、一个已配置且支持图片输入的测试模型，以及可浏览的测试主目录。将工作区建在测试主目录下。列表脚本会创建临时会话，服务商和任务写入、扩展安装确认用浏览器拦截测试，不会发起模型推理。

```sh
export WEBUI_TEST_URL=http://127.0.0.1:17652
node test/browser-focus.mjs
node test/browser-models.mjs
node test/browser-lists.mjs
node test/browser-plugins.mjs
node test/browser-panels.mjs
node test/browser-images.mjs
node test/browser-uploads.mjs
```

`test/browser-images.mjs` 自建临时隔离服务（无需预设 `WEBUI_TEST_URL`），在桌面（1440px）与移动端（390px）视口验证双通道图片上传（原图落盘与移除清理）、系统浮层 `2/4/8 MB` 图片上下文上限切换持久化、历史图片 URL 懒加载、工作区路径自动预览卡（缺失路径静默隐藏）、灯箱胶片条、`800%` 缩放以及并排 / 卷帘 A/B 对比。

`test/browser-panels.mjs` 自建临时隔离服务（无需预设 `WEBUI_TEST_URL`），在桌面（1440px）与移动端（390px）视口验证扩展包静态 iframe 面板（ES Module + 不透明源沙箱隔离）、左侧栏快捷入口、主题同步、通知/预览/回填桥接、stdio MCP App（`ui://` 与 `tools/call`）、自定义面板切换器以及项目信任门禁。

`test/browser-uploads.mjs` 自建临时隔离服务（无需预设 `WEBUI_TEST_URL`），在桌面和移动端视口验证多格式文件上传、零工作区污染、移除即删、10 个附件上限、删除会话同步清理以及消息气泡文件卡片在右侧抽屉的预览联动。

`test/browser-plugins.mjs` 自建临时隔离服务与临时 `agentDir`（无需预设 `WEBUI_TEST_URL`），在桌面和移动端视口验证项目信任状态栏、信任选项面板与「信任并继续 / 改用个人全局保留草稿」、以及全局 Git 扩展和项目 MCP 服务改名与持久化。

模型编辑使用单份草稿。新增、移除、导入和编辑均在「保存配置」时提交。已暂停任务修改后保留暂停状态。

### 对话和移动端

桌面端回车发送，Shift+Enter 换行。窄屏和触控小屏默认回车换行，可在「＋」菜单开启「回车发送」。发送后对话流尾部会按真实阶段显示「连接中…」「启动会话中…」「等待模型响应…」「思考中…」「正在读取…」及紧凑耗时（如 `6s`、`1m 12s`），工具过程折叠时也可看到当前操作目标；顶栏仅保留连接状态。生成中桌面端停止按钮固定在最右侧，移动端可点「插话」或「排队」切换发送方式再点发送。点击上下文环压缩前会弹窗确认。向上阅读时点击「有新回复」回到底部。

文字草稿、阅读位置和上次打开的会话保存在当前标签页的 sessionStorage。浏览器禁用存储或空间不足时，刷新恢复可能不可用。附件只保存在内存中，刷新后需要重新添加。发送结果未知时先核对历史，界面不会自动重发。
