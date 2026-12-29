// Self-contained isolated browser E2E for Phase 2: /plan phase-boundary auto-handoff UI.
// Verifies:
// - CompactPopover segmented tabs: default "上下文压缩" intact, "自动交接" config save & reload echo
// - /handoff appears in cold-start slash command menu
// - HandoffBanner countdown display (zero extra role="timer"), cancel action, proceed -> auto-switch
// - Bidirectional HandoffLinkBar jump between source session and target session
// - Inherited TaskPlanCard renders cleanly in the target session
// - Zero native <select>, zero horizontal overflow at 1440px, zero pageerror
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createWebUiServer } from "../dist/src/server/server.js";

const staticDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../dist/web");
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE || "playwright-core");

const browser = await chromium.launch({ channel: "chrome" });
try {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "pi-webui-handoff-e2e-"));
  const agentDir = path.join(tempRoot, "agent");
  const workspaceDir = path.join(tempRoot, "workspace");
  await fs.mkdir(agentDir, { recursive: true });
  await fs.mkdir(workspaceDir, { recursive: true });
  await fs.writeFile(
    path.join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        mock: {
          baseUrl: "http://127.0.0.1:1/v1",
          apiKey: "test-key",
          models: [
            {
              id: "fast-test",
              name: "Fast Test",
              input: ["text"],
              contextWindow: 128000,
              maxTokens: 4096,
              reasoning: false,
            },
          ],
        },
      },
    }),
  );

  const server = await createWebUiServer({ host: "127.0.0.1", port: 0, agentDir, staticDir });
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.setDefaultTimeout(8000);
  const errors = [];
  page.on("pageerror", (err) => errors.push(err.message));

  let activeWsRoute = null;
  await page.routeWebSocket(/\/ws/, (ws) => {
    activeWsRoute = ws;
    const real = ws.connectToServer();
    ws.onMessage((msg) => real.send(msg));
    real.onMessage((msg) => ws.send(msg));
  });

  try {
    const wsRes = await fetch(`${server.url}/api/workspaces`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: workspaceDir }),
    });
    assert.equal(wsRes.status, 201);
    const realWs = (await wsRes.json()).path;

    // Seed source & target sessions linked bidirectionally with an inherited task plan.
    const s1 = await (
      await fetch(`${server.url}/api/sessions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd: realWs, title: "长期重构任务" }),
      })
    ).json();
    const s2 = await (
      await fetch(`${server.url}/api/sessions`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd: realWs, title: "长期重构任务（接力 2）" }),
      })
    ).json();

    const inheritedPlan = {
      version: 1,
      planId: "plan-ho-1",
      title: "重构任务计划",
      phases: [
        {
          id: "phase-1",
          title: "阶段一：契约与基础",
          steps: [{ id: "s1", title: "定义共享类型", status: "done" }],
        },
        {
          id: "phase-2",
          title: "阶段二：接线与验收",
          steps: [{ id: "s2", title: "运行端到端验证", status: "pending" }],
        },
      ],
      updatedAt: "2026-12-30T00:00:00.000Z",
      revision: 2,
    };

    const handoffFile = path.join(agentDir, "handoffs", "chain-demo.md");
    await fs.mkdir(path.dirname(handoffFile), { recursive: true });
    await fs.writeFile(handoffFile, "# 交接摘要\n已完成阶段一\n", "utf8");

    await fs.appendFile(
      s1.filePath,
      [
        JSON.stringify({
          type: "message",
          id: "u1",
          timestamp: "2026-12-30T00:00:01.000Z",
          message: { role: "user", content: "/plan 开始执行重构" },
        }),
        JSON.stringify({
          type: "message",
          id: "a1",
          parentId: "u1",
          timestamp: "2026-12-30T00:00:05.000Z",
          message: {
            role: "assistant",
            model: "fast-test",
            provider: "mock",
            content: [{ type: "text", text: "阶段一已完成。" }],
            usage: { totalTokens: 85000 },
          },
        }),
        JSON.stringify({
          type: "custom",
          customType: "webui-handoff",
          id: "ho1",
          parentId: "a1",
          timestamp: "2026-12-30T00:00:06.000Z",
          data: {
            direction: "outgoing",
            chainId: "chain-demo",
            depth: 0,
            sessionId: s2.id,
            title: s2.title,
            handoffFilePath: handoffFile,
            completedPhaseTitle: "阶段一：契约与基础",
            createdAt: "2026-12-30T00:00:06.000Z",
          },
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    await fs.appendFile(
      s2.filePath,
      [
        JSON.stringify({
          type: "custom",
          customType: "webui-plan",
          id: "pl2",
          timestamp: "2026-12-30T00:00:06.000Z",
          data: inheritedPlan,
        }),
        JSON.stringify({
          type: "custom",
          customType: "webui-handoff",
          id: "ho2",
          parentId: "pl2",
          timestamp: "2026-12-30T00:00:06.000Z",
          data: {
            direction: "incoming",
            chainId: "chain-demo",
            depth: 1,
            sessionId: s1.id,
            title: s1.title,
            handoffFilePath: handoffFile,
            completedPhaseTitle: "阶段一：契约与基础",
            doneStepIds: ["s1"],
            handledPhaseKeys: ["plan-ho-1:phase-1"],
            createdAt: "2026-12-30T00:00:06.000Z",
          },
        }),
        JSON.stringify({
          type: "message",
          id: "u2",
          parentId: "ho2",
          timestamp: "2026-12-30T00:00:07.000Z",
          message: { role: "user", content: "继续推进阶段二" },
        }),
        JSON.stringify({
          type: "message",
          id: "a2",
          parentId: "u2",
          timestamp: "2026-12-30T00:00:09.000Z",
          message: {
            role: "assistant",
            model: "fast-test",
            provider: "mock",
            content: [{ type: "text", text: "已承接交接文档，准备执行阶段二。" }],
          },
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    await page.goto(server.url);
    await page.getByRole("button", { name: /长期重构任务（接力 2）/ }).first().click();

    // 1. Target session displays incoming HandoffLinkBar & inherited TaskPlanCard
    const linkBar = page.getByRole("region", { name: "会话交接关联" });
    await linkBar.waitFor();
    assert.ok((await linkBar.textContent())?.includes("承接自会话"));
    assert.ok((await linkBar.textContent())?.includes("阶段一：契约与基础"));
    await page.getByText("重构任务计划").waitFor();

    // 2. Jump back to source session via HandoffLinkBar -> shows outgoing link bar
    await linkBar.getByRole("button", { name: /长期重构任务/ }).click();
    await page.getByText("已移交至新会话").waitFor();

    // 3. CompactPopover segmented tabs: default "上下文压缩" intact, "自动交接" persists across reload
    await page.locator(".composer-ctx-trigger").click();
    const pop = page.getByRole("dialog", { name: "上下文与压缩设置" });
    await pop.waitFor();
    assert.equal(
      await pop.getByRole("tab", { name: "上下文压缩" }).getAttribute("aria-selected"),
      "true",
    );
    await pop.getByRole("button", { name: "立即压缩上下文" }).waitFor();

    await pop.getByRole("tab", { name: "自动交接" }).click();
    await pop.getByRole("switch", { name: "自动交接开关" }).click();
    await pop.getByLabel("交接触发占比").fill("55");
    await pop.getByLabel("最大接力次数").fill("4");
    await pop.getByLabel("交接倒计时秒数").fill("8");
    await pop.getByLabel("交接最低 Token").fill("15000");
    await pop.getByRole("button", { name: "保存交接设置" }).click();
    await page.waitForTimeout(250);

    const savedCfg = await (await fetch(`${server.url}/api/system/handoff`)).json();
    assert.equal(savedCfg.enabled, true);
    assert.equal(savedCfg.thresholdPercent, 55);
    assert.equal(savedCfg.maxAutoHandoffs, 4);
    assert.equal(savedCfg.countdownSec, 8);
    assert.equal(savedCfg.minTokens, 15000);

    await page.reload();
    await page.getByRole("button", { name: /^长期重构任务(?!（)/ }).first().click();
    await page.locator(".composer-ctx-trigger").click();
    await pop.waitFor();
    await pop.getByRole("tab", { name: "自动交接" }).click();
    assert.equal(
      await pop.getByRole("switch", { name: "自动交接开关" }).getAttribute("aria-checked"),
      "true",
    );
    assert.equal(await pop.getByLabel("交接触发占比").inputValue(), "55");
    assert.equal(await pop.getByLabel("最大接力次数").inputValue(), "4");
    assert.equal(await pop.getByLabel("交接倒计时秒数").inputValue(), "8");
    assert.equal(await pop.getByLabel("交接最低 Token").inputValue(), "15000");
    await pop.getByRole("button", { name: "关闭" }).click();

    // 4. Cold-start /handoff appears in slash command menu
    const textarea = page.locator("textarea").first();
    await textarea.fill("/");
    await page.getByText("整理交接文档并在同项目新会话继续").waitFor();
    await textarea.fill("");

    // 5. HandoffBanner countdown display (no extra role="timer"), cancel & auto-switch on completed
    assert.ok(activeWsRoute, "Expected WS route to be connected");
    const executeAt = new Date(Date.now() + 9000).toISOString();
    activeWsRoute.send(
      JSON.stringify({
        type: "handoffUpdated",
        sessionId: s1.id,
        handoff: {
          status: "countdown",
          mode: "auto",
          chainId: "chain-demo",
          depth: 0,
          maxAutoHandoffs: 3,
          sourceSessionId: s1.id,
          completedPhaseId: "phase-1",
          completedPhaseTitle: "阶段一：契约与基础",
          countdownSec: 9,
          executeAt,
          updatedAt: new Date().toISOString(),
        },
      }),
    );
    const banner = page.getByRole("status", { name: "自动交接状态" });
    await banner.waitFor();
    assert.ok((await banner.textContent())?.includes("将在"));
    assert.ok((await banner.textContent())?.includes("第 1/3 次接力"));
    assert.ok((await page.locator('[role="timer"]').count()) <= 1, "At most one role=timer allowed");
    await banner.getByRole("button", { name: "取消接力" }).click();
    await page.waitForTimeout(200);

    // Completed event auto-switches user from s1 -> s2
    activeWsRoute.send(
      JSON.stringify({
        type: "handoffUpdated",
        sessionId: s1.id,
        handoff: {
          status: "completed",
          mode: "auto",
          chainId: "chain-demo",
          depth: 1,
          maxAutoHandoffs: 3,
          sourceSessionId: s1.id,
          targetSessionId: s2.id,
          targetTitle: s2.title,
          updatedAt: new Date().toISOString(),
        },
      }),
    );
    await page.getByText("承接自会话").waitFor();
    await page.getByText("重构任务计划").waitFor();

    // 6. Zero native <select>, zero horizontal overflow, zero pageerror
    assert.equal(await page.locator("select").count(), 0);
    const overflow = await page.evaluate(
      () => document.documentElement.scrollWidth - document.documentElement.clientWidth,
    );
    assert.ok(overflow <= 1, `Horizontal overflow detected: ${overflow}px`);
    assert.deepEqual(errors, [], `Unexpected page errors: ${errors.join("; ")}`);

    console.log("1440 handoff e2e pass");
  } finally {
    await page.close();
    await server.close();
    await fs.rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  }
} finally {
  await browser.close();
}
