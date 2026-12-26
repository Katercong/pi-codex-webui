# 前端正式开发交接文档（HANDOFF）

> 本文档面向新对话中的正式前端工程开发，汇总当前仓库状态、已验收的原型交互定稿与红线约束，以及下一步直接落地的 React 19 工程拆分路线。

---

## 1. 当前进度与仓库状态

- **远端仓库**：`https://github.com/Katercong/pi-codex-webui`（Public，分支 `main`）
- **已完成阶段**：
  1. v1 架构与接口契约已锁定：[SPEC.md](./SPEC.md)
  2. 交互式高保真产品原型已通过多轮迭代验收（桌面 `1440×900`、移动端 `390×844`、深色/浅色双主题、流式自动收起，0 控制台报错 / 0 未捕获异常）：[prototype/index.html](./prototype/index.html)
- **已验证本地环境**：
  - OS：Windows（PowerShell 5.1；注意不支持 `&&` / `||`，命令串联使用 `;` 并检查 `$LASTEXITCODE`）
  - Node.js：`v24.15.0`
  - 包管理器：`pnpm 12.10.1`
  - `pi` CLI：`@earendil-works/pi-coding-agent@1.12.0`
  - GitHub CLI：`gh` 已登录账号 `Katercong`

---

## 2. 正式前端必须遵守的定稿规范（红线清单）

### 2.1 语言、文案与视觉纯洁度
- **全简体中文界面**：仅保留清晰专有名词（如 `Git`、`Diff`、`Token`、`Fork`、`Steer`、`Compact`、`Model`、`MCP`）。
- **极简文案红线**：正式前端界面保持克制纯粹，严禁在弹窗底栏、空状态或设置页展示实现原理、配置文件路径或底层机制说明（例如「同步写入 models.json」「按需懒启动子进程」等说明仅留在文档中）。
- **零无效装饰元素**：无实际功能的装饰性图标、标签、底栏提示行一律不画（如原型中已移除的思考滑块闪电图标、底部冗余快捷键提示行）。
- **零原生 `<select>`**：全部下拉与档位选择统一使用自定义 Codex 风格浮层。
- **排版与符号规范**：最多使用 2 套字体族（系统无衬线 + 等宽）；Token、费用、耗时、内存、行号统一启用 `font-variant-numeric: tabular-nums`；界面文案严禁使用全角破折号或带空格短横。

### 2.2 三栏浮层圆角卡片布局与动效
- **桌面端（`> 1180px`）**：柔和外框画布四周留白 `12px`，左/中/右三栏均为独立圆角浮层卡片（`border-radius: 14px`、细边框、轻阴影）；右侧审查抽屉支持拖拽调宽（`380px` 到 `680px`）。
- **窄屏与移动端（`<= 960px`）**：左/右侧抽屉保持浮层圆角卡片质感（`10px` 留白），且主页面严禁横向溢出（`scrollWidth <= viewportWidth`）。
- **双主题作用域**：支持浅色/深色双主题（跟随系统 + 手动切换持久化到 `localStorage`）；主题颜色变量严格限定在 `#app[data-theme="dark" | "light"]` 作用域下，不覆写 `:root` 颜色。
- **动效约束**：严禁 `transition: all`，只做显式属性过渡并严格尊重 `@media (prefers-reduced-motion: reduce)`；侧栏、抽屉、工作区分组支持平滑展开/收起滑动，弹窗、浮层、全屏 Lightbox 与面板切换带克制的缩放浮现动效（`scale` + `opacity`）。

### 2.3 左侧导航栏快捷入口
- `新建会话`（快捷键 `Alt+N`）：弹出项目选择器，支持选择已有项目或输入自定义目录。
- `搜索会话`（快捷键 `Ctrl+K`）：折叠式内联文本搜索（`type="text"`，避免浏览器原生重复清除按钮），单次 `Escape` 清空并收起。
- `插件与扩展`：扩展 / MCP / 技能 3 组开关控制，并保留分段式添加入口。
- `定时任务`：零 Cron 术语的白话自然语言调度器（项目标签、`每天` / `每周` / `每隔` / `仅一次`、实时执行预览、`立即试跑`）。

### 2.4 底部 Codex 极简 Composer
- **左侧控制组**：
  - 单个 `+` 合并菜单：聚合 `上传图片`、`引用工作区文件 @`、`调用命令与技能 /`。
  - **上下文进度环**：可视化显示 Token 占比，悬停看明细，点击直接触发 `/compact`。
- **右侧控制组**：
  - 运行态额外呈现 `插话引导（Steer）`、`排队下条（Follow-up）` 与待发队列条。
  - **合并式「模型 + 思考强度」单胶囊**：点击打开紧凑 4 档滑块浮层（`22px` 圆角槽 + `26×26` 齐平纯白圆钮 + 亮蓝进度填充条 + 顺滑拖拽回弹）；点击模型名无缝切入分组模型列表，底部 `管理模型与 Provider…` 首屏可见。
  - `34×34` 正圆发送/停止按钮。

### 2.5 统一流式过程信息流与自动收起
- 将思考增量与工具调用整合为统一的**可折叠过程面板**（`.process-shell`）。
- **运行中默认展开**：实时流式输出思考文本（带柔和光标），工具调用行从旋转加载切换为翠绿勾号，支持展开逐行输出与内联迷你 Diff，并展示等宽进度计数（如 `1/3`）。
- **完成后自动平滑收起**：思考与全部工具调用结束进入结论阶段时，使用 CSS Grid（`grid-template-rows: 1fr -> 0fr`，`260ms`）自动收起为单行摘要（例如 `已思考 3.8 秒 · 完成 3 项工具调用`），主视图聚焦展示最终结论、代码块与生成图片卡片。
- **手动展开与状态尊重**：随时点击摘要行平滑展开/收起详细过程；若用户在流式运行期间手动切换过展开状态（`userToggledProcess = true`），自动收起不得强行覆写用户选择。
- **零闪烁局部更新**：流式更新阶段只做原地细粒度状态/DOM 更新，避免整列表重渲染导致旋转动画复位或收起过渡被打断。

### 2.6 图片预览与全屏 Lightbox
- 对话流同时支持用户上传缩略图与 Agent 内嵌图片输出卡片（提供放大查看、右侧定位、下载）。
- 右侧抽屉「文件与图片预览」：目录树可收起，图片预览默认纯色底并铺满可用宽度。
- 全屏 Lightbox：基于真实舞台宽高动态计算「适应」与 `1:1` 缩放，支持滚轮缩放、拖拽平移、独立于图片框的按需棋盘底、左右切图、复制路径与原图下载。

### 2.7 阶段性自动推送协作规范
- 每完成一个阶段性目标并通过本地验证（`pnpm typecheck`、`pnpm build` 及对应自测）后，必须自动执行 `git add -A`、`git commit -m "<conventional commit>"` 并 `git push origin main`，确认工作区干净后再进入下一阶段。
- 完整协作规则与红线清单见 [AGENTS.md](./AGENTS.md)。

---

## 3. 新对话前端开发落地路线

推荐按以下 4 步直接开工（对应 [SPEC.md](./SPEC.md#L488-L495) 的 M2 与前端契约层）：

1. **Step A：初始化 `pnpm` 工程骨架**
   - 创建 `package.json`、`pnpm-lock.yaml`、`tsconfig.json`、`vite.config.ts`。
   - 依据 [SPEC.md](./SPEC.md#L263-L459) 创建 `src/shared/`（`protocol.ts`、`session.ts`、`system.ts`），把 HTTP / WS 联合类型锁死，配置前端产物输出至 `dist/web/`。
2. **Step B：迁移设计令牌与三栏浮层壳**
   - 从 [prototype/index.html](./prototype/index.html) 提取浅/深双主题令牌、字体/圆角/动效工具类到 `src/web/styles/`。
   - 实现 `AppShell`（`12px` 外框留白、`14px` 浮层卡片、右侧拖拽调宽、移动端响应式抽屉与遮罩）。
3. **Step C：模块化拆分核心前端组件（先接可切换 Mock 契约层）**
   - `sidebar/`：顶部 4 个快捷入口、可折叠 Workspace 分组、Thread 行状态与悬停操作、左下角 VPS 内存与 Worker 胶囊。
   - `chat/`：消息流、`ProcessPanel`（统一流式思考 + 工具调用 + 自动收起 + 手动覆盖保护）、代码高亮卡、Agent 图片卡、Compaction 分隔卡、Fork 按钮。
   - `composer/`：自动增高输入、`+` 合并菜单（图片/`@`/`/`）、上下文进度环、合并式模型与思考强度滑块浮层、Steer/Follow-up 队列与 Stop。
   - `drawer/`：Git 变更审查（Unified/Split Diff + 带 Undo 的 Discard）、文件树与图片预览、全屏 Lightbox。
   - `overlays/`：新建会话选项目弹窗、插件与扩展弹窗、白话定时任务弹窗、Model/Provider 管理弹窗、Extension UI 阻塞弹窗、Toast 通知与 SSH 重连横幅。
   - 完成后执行桌面（深/浅）与移动端 `390×844` 浏览器端到端自测，确保与原型视觉和交互一致。
4. **Step D：后续衔接 M1 后端与 M4 打包**
   - 对接严格 LF 分帧 `rpc-client.ts`（严禁 `node:readline`）、以 `agent_settled` 判定回合结束、交互式停止先 `clear_queue` 再 `abort`。
   - 对接 1GB VPS 自适应 Worker 池（`low <= 2GB`: 2 路 / 180s TTL，严格懒启动）、`node:sqlite` 会话索引与 `/ws` `lastSeq` 断线增量续接。
   - 最终完成独立 CLI（`pi-codex-webui`）与 `pi` 扩展入口（`pi --web`）双入口预编译打包。

---

## 4. 核心文件索引

- 工程规范与接口契约：[SPEC.md](./SPEC.md)
- 已验收交互原型（视觉与微交互基准）：[prototype/index.html](./prototype/index.html)
- 项目总览与快速上手：[README.md](./README.md)

## 5. 新对话启动建议

在新对话中可直接发送以下指令开始：

> 请先阅读 `HANDOFF.md` 与 `SPEC.md`，参考 `prototype/index.html` 的已验收视觉与交互定稿，使用 `pnpm` + React 19 + TypeScript + Tailwind v4 + Vite 开始正式前端工程开发。先初始化工程骨架与 `src/shared/` 契约类型，再拆分实现三栏浮层壳与各核心模块（先挂可切换的 Mock 契约层完成全交互自测）。
