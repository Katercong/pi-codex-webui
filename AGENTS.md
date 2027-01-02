# 协作规范（AGENTS）

本文件约束 `pi-codex-webui` 仓库协作行为。架构与接口契约以 [SPEC.md](./SPEC.md) 为唯一真值源，视觉验收使用真实服务。

## 1. 提交与发版规范

按改动体量分层收尾，日常小改动**不要**触发完整发版：

- **常规改动（默认，不发版）**：适用于日常修复、样式微调、重构、测试/文档更新及阶段中间提交。
  1. 运行与改动匹配的隔离验证（`pnpm typecheck`、`pnpm test`；涉及构建或前端交互时补跑 `pnpm build` 及对应浏览器回归；**禁用 Neon 等高价线上模型**）。
  2. 仅在接口/契约或对外能力变化时同步更新 `SPEC.md`、`README.md`、`HANDOFF.md`。
  3. 按 Conventional Commits 提交并推送至 `origin/main`（多对话并行推进时按需开启 PR 合入）；**不改版本号、不打 tag、不发 GitHub Release**。
  4. **常态同步 VPS（推荐）**：合入 `main` 后，可直接按 [docs/RELEASE.md](./docs/RELEASE.md) 中的“日常免发版同步 VPS”安全步骤将最新 `main` 构建产物同步部署到目标 VPS 实测排雷，并更新仓库外本机私有交接文档（仍不改版本号、不打 tag、不发 Release）。
- **正式发版（按需触发）**：仅在**用户明确要求发版**、**多个改动累积成可发布里程碑**或**需立即修复生产环境的紧急 Hotfix（经确认）**时，按 [docs/RELEASE.md](./docs/RELEASE.md) 执行完整流程：全量验证 → 同步版本号与文档 → 推送至 `origin/main` → 打包并发布 `v<version>` GitHub Release（SHA256 核验）→ 若目标 VPS 尚未运行该修订则同步部署并更新仓库外私有交接文档。
- **保密红线**：公开提交与文档严禁写入私有 IP、SSH、密钥、会话正文或备份路径。

## 2. 协作分工与兼容性

- **后端优先 Codex CLI**（服务、协议状态机、安全防护、持久化、后端单测）；**前端优先 Gemini**（React、交互、双主题、移动端、浏览器回归）；杂活可委派低价/免费 `pi` 子代理。主 Agent 负责架构把关、diff 复核与验收。
- **不确定先提问**：意图、交互细节或边界不明确时，先做只读调研，再发起精简结构化提问对齐；目标明确的小改动直接推进。
- **`pi-gemini-purge` 兼容保护**：涉及 Swarm 子代理启动、环境变量透传（`PI_WEBUI_SUBAGENT`、`PI_WEBUI_AGENT_DIR`、`PI_WEBUI_SESSION_ID`、`PI_WEBUI_AGENT_ID`）、扩展白名单（`allowedExtensions`、`/api/system/swarm/extensions`）、模型护栏（`blockedModels` / `webui-swarm.json`）或扩展启停的改动，必须保持向后兼容。
- **禁用高价模型红线**：测试和子代理中严禁调用 Neon 等高价线上模型。

## 3. 开发红线

- **全简体中文界面**（仅保留 `Git`、`Diff`、`Token`、`Fork`、`Steer`、`Compact`、`Model`、`MCP` 等必要专有名词）；**极简文案**，不展示实现原理/配置路径，禁用全角破折号与带空格短横。
- **零无效装饰**；**零原生 `<select>`**（下拉均用自定义浮层）。
- **字体与数字**：最多 2 套字体族（系统无衬线 + 等宽）；Token、费用、耗时、内存、行号统一 `tabular-nums`。
- **主题与动效**：主题变量严格限定在 `#app[data-theme="light" | "dark"]`，不覆写 `:root` 颜色；禁用 `transition: all`，尊重 `prefers-reduced-motion`。
- **契约与 Shell**：`src/shared/` 统一 `camelCase` 并与 `SPEC.md` §8 对齐；Windows PowerShell 5.1 用 `;` 串联并检查 `$LASTEXITCODE`，禁用 `&&` / `||`。

## 4. 常用命令

| 命令 | 用途 |
| --- | --- |
| `pnpm dev` | 前端开发服务（`127.0.0.1:5173`，代理 `5174`） |
| `pnpm typecheck` | 全量 TypeScript 类型检查 |
| `pnpm build` | 构建前后端产物（`dist/web/` + `dist/`） |
| `pnpm test` | 运行全套单测、HTTP/WS 集成与 `pi` 烟雾测试 |
| `node bin/pi-codex-webui.mjs` | 启动独立全栈服务 |
