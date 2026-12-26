# pi-codex-webui

对标 **Codex Desktop GUI** 视觉与交互质感、专为原生 [pi](https://github.com/earendil-works/pi)（`@earendil-works/pi-coding-agent`）打造的轻量化 WebUI。针对 **1GB 内存 VPS（SSH 端口转发）** 深度优化，同时在高内存主机上自动放宽并发与缓存策略。

> 当前已完成 v1 架构契约（[SPEC.md](./SPEC.md)）、交互式产品原型（[prototype/index.html](./prototype/index.html)）与前端交接文档（[HANDOFF.md](./HANDOFF.md)），即将进入正式前端工程开发。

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

## 预期快速上手（规划）

### 场景 1：1GB VPS 通过 SSH 端口转发使用

```bash
# VPS 端（仅监听回环地址，免鉴权零阻尼）
npx pi-codex-webui --port 5174 --host 127.0.0.1 --no-open

# 本地电脑建立 SSH 隧道后访问 http://127.0.0.1:5174
ssh -L 5174:127.0.0.1:5174 user@your-vps
```

### 场景 2：局域网 / 非回环访问（自动启用 Token 鉴权）

```bash
npx pi-codex-webui --host 0.0.0.0 --port 5174
# 或显式指定令牌
npx pi-codex-webui --host 0.0.0.0 --port 5174 --token <your-secret>
```

### 场景 3：作为 `pi` 扩展使用

```bash
pi install npm:pi-codex-webui
pi --web
```

> 运行前置要求：Node.js `>= 22.5`（使用内置 `node:sqlite`）、已安装 `pi`（`@earendil-works/pi-coding-agent >= 1.12`）。

## 开发里程碑

- **M1**：基础工程骨架 + 核心后端与 `pi` RPC 桥接（LF 分帧 Client、自适应 Worker Pool、SQLite 索引、HTTP+WS 服务与单元测试）
- **M2**：Codex 风格前端骨架与核心对话流（双主题、三栏布局、流式渲染、Composer、Steer/Queue、Stop、断线续接）
- **M3**：完整 `pi` 生态特性与右侧 Diff / 文件图片预览（Extension UI、Fork、`@`/`/`/图片、Compact、Model 管理器、Git Diff + 图片预览）
- **M4**：双入口打包、1GB VPS 内存压测与验收发布

## 文档与协议

- 完整工程架构与接口契约：[SPEC.md](./SPEC.md)
- 前端正式开发交接文档：[HANDOFF.md](./HANDOFF.md)
- 已验收交互原型基准：[prototype/index.html](./prototype/index.html)
- 代码仓库：[Katercong/pi-codex-webui](https://github.com/Katercong/pi-codex-webui)
