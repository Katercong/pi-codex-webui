# 协作规范（AGENTS）

本文件约束 `pi-codex-webui` 仓库内所有开发协作行为。架构与接口契约以 [SPEC.md](./SPEC.md) 为唯一真值源，视觉验收使用真实服务。

## 1. 阶段性验证、文档、Release 与双端同步规范（强制协作规则）

每完成一个阶段性修复或功能更新，必须按顺序完成以下全部收尾动作，确认工作区干净后再进入下一阶段：

1. **本地验证（隔离测试，禁用高价线上模型）**：
   - 运行 `pnpm typecheck`、`pnpm build`、`pnpm test`，确认全部通过。
   - 涉及前端交互、浮层、流式展示、文件上传或移动端时，在独立临时目录和回环模拟环境下运行对应浏览器回归脚本（如 `node test/browser-plugins.mjs`、`node test/browser-uploads.mjs`、`node test/browser-lists.mjs`、`node test/browser-focus.mjs`、`node test/browser-markdown.mjs`、`node test/browser-stream.mjs`、`node test/browser-mobile.mjs`）。
   - 未经明确要求，禁止在测试中调用 Neon 或其他线上付费模型，也禁止向生产服务发送测试写请求。
2. **同步版本号与仓库文档**：
   - 同步更新语义化版本号（保持 `package.json`、`src/server/server.ts` 的 `DEFAULT_VERSION` 与仓库 [HANDOFF.md](./HANDOFF.md) 标题一致）。
   - 将本阶段修复内容、新增交互、系统依赖与验证方式同步更新至 [README.md](./README.md)、[HANDOFF.md](./HANDOFF.md)；若涉及接口、数据结构或协议契约变更，必须同步更新 [SPEC.md](./SPEC.md)。
   - 公开仓库文档严禁写入私有 IP、SSH 配置、密钥、会话正文、备份路径或生产凭据。
3. **提交并推送到远端 GitHub 仓库**：

   ```bash
   git add -A
   git commit -m "<conventional commit>"
   git push origin main
   ```

   - 提交信息使用 Conventional Commits（`feat:` / `fix:` / `chore:` / `docs:` / `refactor:` / `test:`），如 `fix: add project trust prompt panel and plugin renaming`。
   - 推送后确认 `git status` 无未提交变更，且本地 `HEAD` 与远端 `origin/main` 一致。
4. **同步发布 GitHub Release 资源**：
   - 使用 `COPYFILE_DISABLE=1 npm pack --ignore-scripts --pack-destination ..` 生成免构建安装包 `pi-codex-webui-<version>.tgz`。
   - 核验压缩包文件清单（无 `.DS_Store`、`._*` 或私有文件，含 `bin/`、`dist/`、`dist/web/`、`package.json`、`README.md`、`LICENSE`）并记录 SHA256。
   - 创建并推送附注标签 `v<version>`，使用 `gh release create v<version> ../pi-codex-webui-<version>.tgz --title "v<version>" --latest --notes-file <notes>` 发布最新版 Release（更新日志严禁包含私有环境信息）。
   - 核验 `v<version>` 已标记为 `Latest` 且附件 SHA256 摘要与本地一致。
5. **同步部署 VPS 与更新本机交接文档**：
   - 全量阶段验收通过且远端推送与 Release 发布完成后，将对应 Git 修订产物同步部署至目标 VPS 服务目录（先确认无活动任务和待确认交互，备份回滚覆盖文件，核对包校验值、静态资源、健康接口版本以及既有配置和会话文件哈希前后一致）。
   - 部署核验完成后，同步更新仓库外本机私有交接文档中的当前版本、修订号、Release 链接与校验摘要、运行路径、回滚指令与本阶段更新记录。

### 1.1 多工具协作分工规范

- **后端优先 Codex CLI**：涉及后端服务、协议状态机、安全防护（如 SSRF/路径校验）、持久化存储与后端单测时，优先交由本机 Codex CLI 实现、联调与交叉审查；主 Agent 负责架构把关、逐行 diff 复核、契约与边界核验及最终验收闭环。
- **前端优先 Gemini**：涉及 React 组件、交互体验、双主题视觉、移动端适配与浏览器回归验收时，优先交由 Gemini 负责实现与打磨；文档同步、常规检索与只读红线检查等杂活可按需委派免费/低价 `pi` 子代理并行处理。
- **把握不准意图或需求边界时自动先提问确认**：无论任务大小，只要对用户真实意图、交互细节、边界条件或多种合理实现方案存在不确定性，必须先完成只读调研，再自动发起精简结构化提问（优先提供带推荐项的选项）对齐边界后再实施；目标与边界已完全明确的小改动则直接推进，不做无意义打断。
- **`pi-gemini-purge` 生态绑定与兼容性保护**：本项目后续维护与升级将持续与 `pi-gemini-purge` 高度绑定；任何涉及 Swarm 子代理进程启动、环境变量透传（`PI_WEBUI_SUBAGENT`、`PI_WEBUI_AGENT_DIR`、`PI_WEBUI_SESSION_ID`、`PI_WEBUI_AGENT_ID`）、扩展白名单解析（`allowedExtensions`、`/api/system/swarm/extensions`）、模型护栏（`blockedModels` / `webui-swarm.json`）或扩展启停机制的改动，必须保持向后兼容并核验与 `pi-gemini-purge` 协同不受破坏。
- 严格遵守禁止在测试或子代理中调用 Neon 等高价线上模型的红线，所有合入前均须由主 Agent 核对关键字段与验收结果。

## 2. 核心开发红线

- **全简体中文界面**：仅保留必要专有名词（`Git`、`Diff`、`Token`、`Fork`、`Steer`、`Compact`、`Model`、`MCP`）。
- **极简文案**：严禁在界面展示实现原理、配置文件路径或底层机制说明；文案中禁止全角破折号与带空格短横。
- **零无效装饰元素**：无实际功能的装饰性图标、标签、提示行一律不画。
- **零原生 `<select>`**：所有下拉与档位选择使用自定义浮层。
- **字体与数字**：最多 2 套字体族（系统无衬线 + 等宽）；Token、费用、耗时、内存、行号统一启用 `tabular-nums`。
- **主题作用域**：主题颜色变量严格限定在 `#app[data-theme="light" | "dark"]` 作用域下，不覆写 `:root` 颜色。
- **动效**：严禁 `transition: all`，只做显式属性过渡，并严格尊重 `prefers-reduced-motion`。
- **契约字段**：共享契约（`src/shared/`）字段统一 `camelCase`，与 `SPEC.md` §8 逐字对齐。
- **Shell 约束**：Windows PowerShell 5.1 下命令串联使用 `;` 并检查 `$LASTEXITCODE`，禁用 `&&` / `||`。

## 3. 当前推荐命令

| 命令 | 用途 |
| --- | --- |
| `pnpm dev` | 启动本地前端开发服务（`127.0.0.1:5173`，代理 5174 的真实服务） |
| `pnpm typecheck` | 前后端全量 TypeScript 类型检查 |
| `pnpm build:web` | 构建前端产物至 `dist/web/` |
| `pnpm build:server` | 编译纯 Node.js ESM 服务端与扩展入口至 `dist/` |
| `pnpm build` | 构建前后端完整产物 |
| `pnpm test` | 运行 `node:test` 全套单测、HTTP/WS 集成测试与真实 `pi` 烟雾测试 |
| `node bin/pi-codex-webui.mjs` | 启动独立全栈服务（生产模式默认接入真实服务端） |
