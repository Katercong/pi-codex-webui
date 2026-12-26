# 协作规范（AGENTS）

本文件约束 `pi-codex-webui` 仓库内所有开发协作行为。架构与接口契约以 [SPEC.md](./SPEC.md) 为唯一真值源，原型基准为 [prototype/index.html](./prototype/index.html)。

## 1. 阶段性自动推送规范（强制协作规则）

每完成一个阶段性目标并通过本地验证，必须自动执行以下收尾动作，确认工作区干净后再进入下一阶段：

1. 本地验证：`pnpm typecheck`、`pnpm build` 以及该阶段对应的自测（单测 / 浏览器端到端自测），全部通过。
2. 提交推送：

   ```bash
   git add -A
   git commit -m "<conventional commit>"
   git push origin main
   ```

3. 提交信息使用 Conventional Commits（`feat:` / `fix:` / `chore:` / `docs:` / `refactor:` / `test:`），如 `feat: add shared contract types and vite scaffold`。
4. 推送后确认工作区干净（`git status` 无未提交变更）再进入下一阶段。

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
| `pnpm dev` | 启动本地前端开发服务（`127.0.0.1:5174`，默认 Mock 契约层） |
| `pnpm typecheck` | 前后端全量 TypeScript 类型检查 |
| `pnpm build:web` | 构建前端产物至 `dist/web/` |
| `pnpm build:server` | 编译纯 Node.js ESM 服务端与扩展入口至 `dist/` |
| `pnpm build` | 构建前后端完整产物 |
| `pnpm test` | 运行 `node:test` 全套单测、HTTP/WS 集成测试与真实 `pi` 烟雾测试 |
| `node bin/pi-codex-webui.mjs` | 启动独立全栈服务（生产模式默认接入真实服务端） |
