# pi-codex-webui

对标 **Codex Desktop GUI** 视觉与交互质感、专为原生 [pi](https://github.com/earendil-works/pi)（`@earendil-works/pi-coding-agent`）打造的轻量化 WebUI。针对 **1GB 内存 VPS（SSH 端口转发）** 深度优化，同时在高内存主机上自动放宽并发与缓存策略。

> 当前已完成前后端全栈 v1 落地：React 19 + Tailwind v4 正式前端、零外部运行时依赖 Node.js ESM 服务端（`node:http` + RFC 6455 WS + `node:sqlite` + 严格 LF `pi` RPC 池）、双启动入口及全套单测与真实 `pi v1.12.0` 实机联调验收（详见下方状态与验证摘要）。

## 核心特性

- **经典 Codex 三栏浮层卡片界面**：桌面端 `12px` 外框留白与 `14px` 圆角浮层卡片；左侧快捷入口（新建会话选项目、折叠内联搜索、插件与扩展、零 Cron 白话定时任务）与 Workspace / Thread 导航；中间流式对话与 Codex 极简 Composer（`+` 合并菜单、上下文进度环、合并式模型与思考强度滑块胶囊）；右侧可拖拽调宽「Git 变更审查（Unified / Split Diff + 回滚） / 文件与图片预览」抽屉，内置全屏 Lightbox。全简体中文，支持浅色 / 深色双主题（跟随系统 + 手动切换）。
- **流式过程自动收起**：思考增量与工具调用实时流式展开，完成后自动平滑收起为单行摘要，仅保留最终结论与代码/图片卡片；随时支持手动点击展开回看完整过程，且尊重运行期间用户的手动切换状态。
- **轻量极致、适配 1GB VPS**：
  - 前端预编译为纯静态产物（`dist/web/`），VPS 端免构建依赖；
  - 零冗余 Node 原生 HTTP + WebSocket + `node:sqlite` 服务端（目标常驻 RSS `<= 50MB`）；
  - **严格懒启动**：浏览历史会话、查看 Diff、预览文件/图片、管理模型配置均不拉起 `pi` 子进程；
  - **内存自适应 Worker 池**：按宿主机 `os.totalmem()` 自动调整并发上限、空闲回收 TTL 与事件环形缓冲区，并支持手动回收与底栏内存监控。
- **SSH 隧道断线无感续接**：活跃 Worker 维护带自增 `seq` 的有界事件缓冲与实时快照，隧道闪断重连后自动补发增量或重建当前流式状态。
- **原生 `pi` 深度适配**：
  - **双启动入口**：独立 CLI（`pi-codex-webui`）与 `pi` 扩展入口（`pi --web`），完全复用原 `~/.pi/agent` 配置与 v3 JSONL 会话数据；
  - **完整交互能力**：Extension UI 阻塞/通知弹窗（`select` / `confirm` / `input` / `editor` / `notify` / `setStatus` / `setWidget`）、运行中 Steer / Queue 与一键停止、Session Fork、`@` 文件模糊引用、图片粘贴、`/` 斜杠命令、上下文用量与 Compact、内置 Model / Provider 管理器（脱敏管理 `~/.pi/agent/models.json`）。

## 架构概览

```text
浏览器 (React 19 + Tailwind v4, 预编译静态资源)
   ⇅  本地回环 / SSH 端口转发 (HTTP + WebSocket)
Node.js 轻量服务端 (node:http + RFC 6455 WS + node:sqlite + Worker Pool)
   ⇅  严格 LF 分帧 JSONL (stdin / stdout)
pi --mode rpc 子进程池 (按需懒启动 + 空闲自动回收)
   ⇅
~/.pi/agent/ (sessions JSONL v3 / models.json / auth.json / pi-codex-webui.sqlite)
```

## 快速上手

### 零构建直接安装（推荐，GitHub Release `v0.1.0`）

无需克隆仓库或构建，预编译包零运行时依赖（`~214 kB`）：

```bash
# 全局安装
npm install -g https://github.com/Katercong/pi-codex-webui/releases/download/v0.1.0/pi-codex-webui-0.1.0.tgz

# 启动服务（1GB VPS 回环监听，配合 ssh -L 5174:127.0.0.1:5174 访问）
pi-codex-webui --port 5174 --host 127.0.0.1 --no-open
```

或免全局安装直接作为 `pi` 扩展安装：

```bash
pi install npm:https://github.com/Katercong/pi-codex-webui/releases/download/v0.1.0/pi-codex-webui-0.1.0.tgz
pi --web
```

### 本地开发与测试

```bash
pnpm install
pnpm dev         # 前端开发服务（http://127.0.0.1:5174，默认 Mock 契约层）
pnpm typecheck   # 前后端全量 TypeScript 检查
pnpm build       # 构建 dist/web/ 与 dist/ 服务端产物
pnpm test        # 运行 node:test 单测、HTTP/WS 测试与 pi 实机握手烟雾测试
```

> 可通过 URL 参数 `?mode=mock` 或 `?mode=live` 随时切换前端数据源（开发模式默认 `mock`，生产构建默认 `live`）。

### 场景 1：1GB VPS 通过 SSH 端口转发使用

```bash
# VPS 端（仅监听回环地址，免鉴权零阻尼）
pi-codex-webui --port 5174 --host 127.0.0.1 --no-open
# 若从源码仓库运行：node bin/pi-codex-webui.mjs --port 5174 --host 127.0.0.1 --no-open

# 本地电脑建立 SSH 隧道后访问 http://127.0.0.1:5174
ssh -L 5174:127.0.0.1:5174 user@your-vps
```

### 场景 2：局域网 / 非回环访问（自动启用 Token 鉴权）

```bash
pi-codex-webui --host 0.0.0.0 --port 5174
# 或显式指定令牌
pi-codex-webui --host 0.0.0.0 --port 5174 --token <your-secret>
```

### 场景 3：作为 `pi` 扩展使用

```bash
pi install npm:https://github.com/Katercong/pi-codex-webui/releases/download/v0.1.0/pi-codex-webui-0.1.0.tgz
pi --web
```

> 运行前置要求：Node.js `>= 22.5`（使用内置 `node:sqlite`）、已安装 `pi`（`@earendil-works/pi-coding-agent >= 1.12`）。

## 验证状态

- **自动化测试（`pnpm test`）**：12 个测试套件 / **27 项测试全部通过**（0 失败、0 跳过），覆盖 `LfJsonlDecoder`（`U+2028`/`U+2029` 与分片 UTF-8）、请求 ID 乱序关联、自适应 `WorkerPool` 档位/LRU 驱逐/`WORKER_LIMIT_REACHED`、`agent_settled` 状态机、`clear_queue → abort` 交互停止、`lastSeq` 增量重放与快照回退、`PathGuard` 路径与符号链接越界拦截、SVG `sandbox` CSP、`models.json` 原子脱敏读写、`node:sqlite` WAL 索引自动重建、Git Diff/Discard/Undo、RFC 6455 分片帧与鉴权、以及真实 `pi v1.12.0` `--mode rpc` 握手。
- **浏览器端到端验收**：桌面 `1440×900`（深/浅双主题）与移动端 `390×844` 全交互通过（含 Mock 模式流式 `ProcessPanel` 自动收起、合并 4 档滑块、Lightbox 与 Diff 回滚撤销，以及 Live 生产服务直连 `~/.pi/agent` 真实工作区与脱敏 Provider 列表，0 控制台报错）。
- **资源基线与 1GB Linux VPS 实机压测（`aws-vps`：Ubuntu 24.04，909.4 MB RAM，Node `v22.24.0`，`pi 1.11.0`）**：
  - 零运行时依赖安装包（`213.8 kB` / 23 个文件）`npm install --omit=dev` **1s 内完成**，`node_modules/` 仅含 `pi-codex-webui`。
  - **并发 HTTP 压测（300 次 / 20 并发）**：**0 失败**，吞吐 **`308.9 req/s`**，延迟 **`p50 = 56.45 ms` / `p95 = 133.71 ms` / `max = 179.91 ms`**（修复前因 `/api/health` 每次拉起 `pi --version` 导致 `p95 = 15.8s` 与 2 次超时；加入 single-flight TTL 缓存后提速 23.4×），SVG `Content-Security-Policy: sandbox` 与 `X-Content-Type-Options: nosniff` 均生效，全程 `activeWorkerCount = 0`。
  - **20 路并发 WebSocket（2 轮重连）**：全部 `ping/pong` 与订阅正常通过。
  - **真实 `pi 1.11.0` Worker 治理**：`memoryTier = "low"`、`maxWorkers = 2`；连续触发 3 个会话按预期执行 LRU 驱逐（`1 → 2 → 2`）；`--idle-timeout 10` 后 **`17.5s` 内自动回收至 `0`**；双真实 Worker 并发峰值下宿主机仍剩 **`276.6 MB`** 可用物理内存。
  - **内存与鉴权**：`heapUsed` 空闲 **`8.76 MB`** / 压测后 **`11.48 MB`**；Node v22 V8 `VmRSS` 空闲 **`64.41 MB`** / 峰值 **`79.09 MB`**（换页稳态可回落至 `38.5–41.6 MB`）；非回环 `--host 0.0.0.0` 未带令牌返回 `401`、带 Bearer Token 返回 `200`。
  - **Windows 本地空闲基线（Node `v24.15.0`）**：`activeWorkerCount = 0`，`heapUsed = 8.27 MB`，`RSS = 67.12 MB`。

## 开发里程碑

- **M1**：✅ 工程骨架、共享契约、`src/server/` 核心后端（LF 分帧 Client、自适应 Worker Pool、SQLite 索引、HTTP+RFC 6455 WS 服务）与单元/集成测试
- **M2**：✅ Codex 风格前端壳与核心对话流（双主题、三栏浮层卡片、统一 `ProcessPanel` 自动收起、Composer、Steer/Queue、Stop、断线续接）
- **M3**：✅ 完整 `pi` 生态特性与右侧 Diff / 文件图片预览（Extension UI 四形态、Fork、`@`/`/`/图片、Compact、Model 管理器、Git Diff + 全屏 Lightbox）
- **M4**：✅ 双入口预编译打包（`bin/pi-codex-webui.mjs` 与 `index.ts` `pi --web`）、零运行时依赖包验证、本机 `pi v1.12.0` Live 联调、真实 909 MB Linux VPS 全量压测及 **GitHub Release `v0.1.0`** 分发上线

## 文档与协议

- 完整工程架构与接口契约：[SPEC.md](./SPEC.md)
- 协作规范与自动推送规则：[AGENTS.md](./AGENTS.md)
- 开发交接与模块状态：[HANDOFF.md](./HANDOFF.md)
- 已验收交互原型基准：[prototype/index.html](./prototype/index.html)
- 代码仓库：[Katercong/pi-codex-webui](https://github.com/Katercong/pi-codex-webui)
