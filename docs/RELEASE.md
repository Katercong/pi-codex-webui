# 发布与双端同步 SOP（RELEASE）

本流程区分**日常免发版同步 VPS**（常态实测排雷）与**正式发版**（升版本号、打 tag、发布 GitHub Release）：日常修复、微调、重构、测试或文档更新合入 `main` 后，可直接按下方常态步骤同步到目标 VPS 使用并积累反馈，待多个改动累积成里程碑后再统一发版。

## 日常常态同步 VPS（免发版）

适用于常规改动通过相关隔离验证并合入 `origin/main` 后，需要尽早在目标 VPS 实测排雷的场景（**不改版本号、不打 tag、不发 GitHub Release**）：

1. **上线前安全检查**：确认目标服务当前无活动 Worker、无运行中任务且无待确认交互；记录现有配置、会话与数据库文件数量及关键配置哈希基线。
2. **同步并构建**：在目标 VPS 源码目录快进同步至最新 `origin/main`，构建 `build:web` 与 `build:server`，并将打包产物解包至按修订号隔离的独立发布目录（核验无 `.DS_Store` 或私有文件）。
3. **备份并切换**：备份现有启动配置以备一键回滚，将启动入口切换至新修订发布目录，重载并重启服务。
4. **上线后核验**：确认服务处于运行态、健康接口 `/api/health` 返回正常、首页静态资源哈希与新发布目录一致，且既有配置/会话/数据库文件数量与关键配置哈希前后一致。
5. **更新私有交接**：将当前部署修订号、构建包校验摘要、最新回滚备份路径与本次实测要点写入仓库外本机私有交接文档（严禁提交到公开仓库）。

## 正式发版触发条件

仅在满足以下任一条件时，按顺序执行下方 1–5 步（升版本号、打 `v<version>` tag、发布 GitHub Release `.tgz`）：

- 用户明确要求发版。
- 多个常规提交已累积为可发布的功能里程碑或版本批次。
- 生产环境存在需要立即修复的紧急 Hotfix（经确认）。

## 1. 本地验证（隔离测试，禁用高价线上模型）

- 运行 `pnpm typecheck`、`pnpm build`、`pnpm test`，确认全部通过。
- 涉及前端交互、浮层、流式展示、文件上传或移动端时，在独立临时目录和回环模拟环境下运行对应浏览器回归脚本：
  - `test/browser-plugins.mjs`、`test/browser-uploads.mjs`、`test/browser-lists.mjs`
  - `test/browser-focus.mjs`、`test/browser-markdown.mjs`、`test/browser-stream.mjs`、`test/browser-mobile.mjs`
- 未经明确要求，禁止在测试中调用 Neon 或其他线上付费模型，也禁止向生产服务发送测试写请求。

## 2. 同步版本号与仓库文档

- 同步更新语义化版本号：`package.json`、`src/server/server.ts` 的 `DEFAULT_VERSION`、[HANDOFF.md](../HANDOFF.md) 标题三处保持一致。
- 将本阶段修复内容、新增交互、系统依赖与验证方式同步更新至 [README.md](../README.md)、[HANDOFF.md](../HANDOFF.md)；涉及接口、数据结构或协议契约变更时同步更新 [SPEC.md](../SPEC.md)。
- 公开仓库文档严禁写入私有 IP、SSH 配置、密钥、会话正文、备份路径或生产凭据。

## 3. 提交并推送到远端

```bash
git add -A
git commit -m "<conventional commit>"
git push origin main
```

- 提交信息使用 Conventional Commits（`feat:` / `fix:` / `chore:` / `docs:` / `refactor:` / `test:`）。
- 推送后确认 `git status` 干净，且本地 `HEAD` 与 `origin/main` 一致。

## 4. 发布 GitHub Release

- 打包：`COPYFILE_DISABLE=1 npm pack --ignore-scripts --pack-destination ..` 生成 `pi-codex-webui-<version>.tgz`。
- 核验清单（无 `.DS_Store`、`._*` 或私有文件，含 `bin/`、`dist/`、`dist/web/`、`package.json`、`README.md`、`LICENSE`）并记录 SHA256。
- 创建并推送附注标签 `v<version>`，运行：
  `gh release create v<version> ../pi-codex-webui-<version>.tgz --title "v<version>" --latest --notes-file <notes>`
- 更新日志严禁包含私有环境信息；核验 `v<version>` 已标记为 `Latest` 且附件 SHA256 与本地一致。

## 5. 部署 VPS 与更新本机交接文档

- 全量验收通过且远端推送与 Release 完成后，同步部署产物至目标 VPS 服务目录：确认无活动任务和待确认交互 → 备份回滚文件 → 核对包校验值、静态资源、健康接口版本及既有配置/会话文件哈希。
- 部署核验完成后，同步更新仓库外本机私有交接文档中的当前版本、修订号、Release 链接与校验摘要、运行路径、回滚指令与本阶段更新记录。
