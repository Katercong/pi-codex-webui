import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AssistantMessage, ToolExecutionItem } from "../src/shared/index.js";
import {
  buildTurnStages,
  classifyTool,
  classifyToolName,
  describeLiveActivity,
  describeProcessHeaderStatus,
  formatRetryReason,
  hasTurnInlineLiveIndicator,
  reconcileRunStateFromWorkers,
  reconcileSessionWorkerStatus,
  shouldApplyMetricsSnapshot,
  shouldShowLiveActivityBar,
  summarizeTurnProcess,
} from "../src/web/components/chat/stageModel.js";
import {
  getDefaultPhaseOpenMap,
  getPhaseStatus,
  resolveRowPlans,
} from "../src/web/components/chat/taskPlan.js";
import {
  getSwarmAgentStatusLabel,
  getSwarmPermissionLabel,
  resolveRowSwarms,
  swarmMountEqual,
} from "../src/web/components/chat/swarmModel.js";
import type { SwarmAgentSummary, SwarmSessionSnapshot, TaskPlanSnapshot, UserMessage } from "../src/shared/index.js";

function makeTool(partial: Partial<ToolExecutionItem>): ToolExecutionItem {
  return {
    toolCallId: partial.toolCallId ?? "t1",
    toolName: partial.toolName ?? "read",
    args: partial.args ?? {},
    status: partial.status ?? "done",
    output: partial.output ?? null,
    isError: partial.isError ?? false,
    durationMs: partial.durationMs ?? 120,
    startedAt: "2026-12-28T00:00:00.000Z",
    finishedAt: "2026-12-28T00:00:00.120Z",
    miniDiff: null,
    ...(partial.planSnapshot !== undefined ? { planSnapshot: partial.planSnapshot } : {}),
    ...(partial.swarmSnapshot !== undefined ? { swarmSnapshot: partial.swarmSnapshot } : {}),
  };
}

function makeUser(id: string, timestamp: string): UserMessage {
  return {
    id,
    role: "user",
    entryId: id,
    timestamp,
    text: "user prompt",
    images: [],
  };
}

function makeAssistant(partial: Partial<AssistantMessage>): AssistantMessage {
  return {
    id: partial.id ?? "a1",
    role: "assistant",
    entryId: partial.entryId ?? null,
    timestamp: "2026-12-28T00:00:00.000Z",
    model: "test",
    provider: "mock",
    thinking: partial.thinking ?? "",
    thinkingDurationMs: partial.thinkingDurationMs ?? null,
    tools: partial.tools ?? [],
    phase: partial.phase ?? "done",
    text: partial.text ?? "",
    codeBlocks: [],
    images: partial.images ?? [],
    usageTokens: null,
    costUsd: null,
    durationMs: null,
    isStreaming: partial.isStreaming ?? false,
  };
}

describe("stageModel", () => {
  it("classifies image read, file read, search, bash, and MCP tools semantically", () => {
    const readImg = classifyTool(makeTool({ toolName: "read", args: { path: "renders/test_01.png" } }));
    assert.equal(readImg.kind, "read_image");
    assert.equal(readImg.verb, "查看图片");
    assert.equal(readImg.activeLabel, "正在查看图片");

    const readTxt = classifyTool(makeTool({ toolName: "read", args: { path: "src/app.ts" } }));
    assert.equal(readTxt.kind, "read_file");
    assert.equal(readTxt.activeLabel, "正在读取");

    const findTool = classifyTool(makeTool({ toolName: "find", args: { pattern: "*.png" } }));
    assert.equal(findTool.verb, "查找文件");

    const mcpTool = classifyTool(makeTool({ toolName: "mcp__comfy__render_image", args: {} }));
    assert.equal(mcpTool.kind, "mcp");
    assert.equal(mcpTool.shortTarget, "comfy · render_image");

    assert.equal(classifyToolName("bash"), "执行命令");
    assert.equal(classifyToolName("mcp__docs__search"), "docs · search");
  });

  it("formats retry reasons concisely in Chinese", () => {
    assert.equal(formatRetryReason("502 Bad Gateway"), "网关 502");
    assert.equal(formatRetryReason("429 Rate limit exceeded"), "请求限流");
    assert.equal(formatRetryReason("Request timed out"), "响应超时");
    assert.equal(formatRetryReason("ECONNRESET"), "网络波动");
  });

  it("builds ordered stages and marks only the last active stage while streaming", () => {
    const parts = [
      makeAssistant({
        id: "p1",
        thinking: "先看参考图",
        tools: [
          makeTool({ toolCallId: "c1", toolName: "read", args: { path: "a.png" }, durationMs: 400 }),
          makeTool({ toolCallId: "c2", toolName: "read", args: { path: "b.png" }, durationMs: 600 }),
        ],
        phase: "tools",
      }),
      makeAssistant({
        id: "p2",
        text: "开始执行脚本",
        tools: [
          makeTool({
            toolCallId: "c3",
            toolName: "bash",
            args: { command: "python gen.py" },
            status: "running",
            durationMs: null,
          }),
        ],
        phase: "tools",
        isStreaming: true,
      }),
    ];

    const stages = buildTurnStages(parts, true);
    assert.equal(stages.length, 2);
    assert.equal(stages[0]?.isActive, false);
    assert.equal(stages[0]?.summary, "查看了 2 张图片");
    assert.equal(stages[1]?.isActive, true);
    assert.equal(stages[1]?.activeLabel, "正在执行命令");

    const total = summarizeTurnProcess(stages);
    assert.match(total.label, /已完成 2 个阶段/);
    assert.match(total.label, /已调用 3 次工具/);
  });

  it("prioritizes reconnect, retry, compaction, parallel tools, and preparing state", () => {
    const reconnect = describeLiveActivity({
      connectionState: "reconnecting",
      runStage: "tools",
      streamingStatus: "running",
      retryState: null,
      preparingToolName: null,
      compactionReason: null,
      runningTools: [makeTool({ status: "running" })],
    });
    assert.equal(reconnect.tone, "warn");
    assert.match(reconnect.label, /断线重连/);

    const retry = describeLiveActivity({
      connectionState: "connected",
      runStage: "retrying",
      streamingStatus: "running",
      retryState: {
        kind: "model",
        attempt: 2,
        maxAttempts: 3,
        delayMs: 4000,
        errorMessage: "504 Gateway Timeout",
        startedAt: "2026-12-28T00:00:00.000Z",
      },
      preparingToolName: null,
      compactionReason: null,
      runningTools: [],
      retryRemainingSec: 3,
    });
    assert.equal(retry.tone, "warn");
    assert.equal(retry.label, "接口重试 2/3");
    assert.equal(retry.detail, "3s 后 · 网关超时");

    const parallel = describeLiveActivity({
      connectionState: "connected",
      runStage: "tools",
      streamingStatus: "running",
      retryState: null,
      preparingToolName: null,
      compactionReason: null,
      runningTools: [
        makeTool({ toolCallId: "1", toolName: "read", args: { path: "a.png" }, status: "running" }),
        makeTool({ toolCallId: "2", toolName: "grep", args: { query: "foo" }, status: "running" }),
      ],
    });
    assert.equal(parallel.label, "正在并行执行 2 项工具");
    assert.equal(parallel.target, "查看图片 / 检索");

    const preparing = describeLiveActivity({
      connectionState: "connected",
      runStage: "tool_preparing",
      streamingStatus: "running",
      retryState: null,
      preparingToolName: "bash",
      compactionReason: null,
      runningTools: [],
    });
    assert.equal(preparing.label, "准备调用工具");
    assert.equal(preparing.target, "执行命令");
  });

  it("classifies plan_set and plan_update and resolves inline row plans cleanly", () => {
    const setCls = classifyTool(makeTool({ toolName: "plan_set", args: { title: "重构模块" } }));
    assert.equal(setCls.verb, "制定计划");
    assert.equal(setCls.activeLabel, "正在制定执行计划");
    assert.equal(classifyToolName("plan_update"), "更新计划进度");

    const planRev1: TaskPlanSnapshot = {
      version: 1,
      planId: "plan-a",
      title: "重构模块",
      phases: [
        {
          id: "p1",
          title: "准备阶段",
          steps: [{ id: "s1", title: "读代码", status: "in_progress" }],
        },
        {
          id: "p2",
          title: "执行阶段",
          steps: [{ id: "s2", title: "改代码", status: "pending" }],
        },
      ],
      updatedAt: "2026-12-28T00:00:00.000Z",
      revision: 1,
    };

    const planRev2: TaskPlanSnapshot = {
      ...planRev1,
      phases: [
        {
          id: "p1",
          title: "准备阶段",
          steps: [{ id: "s1", title: "读代码", status: "done" }],
        },
        {
          id: "p2",
          title: "执行阶段",
          steps: [{ id: "s2", title: "改代码", status: "in_progress" }],
        },
      ],
      updatedAt: "2026-12-28T00:01:00.000Z",
      revision: 2,
    };

    assert.equal(getPhaseStatus(planRev2.phases[0]!), "done");
    assert.equal(getPhaseStatus(planRev2.phases[1]!), "in_progress");
    const openMap = getDefaultPhaseOpenMap(planRev2);
    assert.equal(openMap.get("p1"), false);
    assert.equal(openMap.get("p2"), true);

    const rows = [
      {
        start: 0,
        message: makeAssistant({
          id: "m1",
          tools: [makeTool({ toolCallId: "t1", toolName: "plan_set", planSnapshot: planRev1 })],
        }),
      },
      {
        start: 2,
        message: makeAssistant({
          id: "m2",
          tools: [makeTool({ toolCallId: "t2", toolName: "plan_update", planSnapshot: planRev2 })],
        }),
      },
    ];
    const resolved = resolveRowPlans(rows, null);
    assert.equal(resolved.get(0), undefined);
    assert.deepEqual(resolved.get(2), [planRev2]);

    // Fallback un-terminated plan attaches to last assistant/compact row when absent from tools
    const orphanPlan: TaskPlanSnapshot = { ...planRev1, planId: "plan-orphan" };
    const withFallback = resolveRowPlans(
      [{ start: 0, message: makeAssistant({ id: "m-only" }) }],
      orphanPlan,
    );
    assert.deepEqual(withFallback.get(0), [orphanPlan]);

    // Terminated fallback plan is not re-attached if no tool holds it
    const donePlan: TaskPlanSnapshot = {
      ...orphanPlan,
      phases: [{ id: "p1", title: "完成", steps: [{ id: "s1", title: "已做", status: "done" }] }],
    };
    const withoutDoneFallback = resolveRowPlans(
      [{ start: 0, message: makeAssistant({ id: "m-only" }) }],
      donePlan,
    );
    assert.equal(withoutDoneFallback.size, 0);
  });

  it("classifies swarm tool and resolves isolated per-turn swarm cards", () => {
    const cls = classifyTool(makeTool({ toolName: "swarm", args: { action: "spawn" } }));
    assert.equal(cls.verb, "多代理协同");
    assert.equal(cls.activeLabel, "正在调度子代理");
    assert.equal(classifyToolName("swarm"), "多代理协同");
    assert.equal(getSwarmAgentStatusLabel("aborted"), "已中止");
    assert.equal(getSwarmPermissionLabel("read_only"), "只读");
    assert.equal(getSwarmPermissionLabel("workspace_write"), "可写");

    const agent = (overrides: Partial<SwarmAgentSummary> & { id: string }): SwarmAgentSummary => ({
      name: overrides.id,
      role: "助手",
      model: "mock/fast",
      provider: "mock",
      modelId: "fast",
      thinkingLevel: "low",
      permission: "read_only",
      workspaceMode: "shared",
      status: "done",
      prompt: "task",
      currentActivity: null,
      toolCount: 1,
      errorMessage: null,
      summary: "ok",
      processAlive: false,
      startedAt: "2026-12-28T00:00:00.000Z",
      updatedAt: "2026-12-28T00:00:05.000Z",
      finishedAt: "2026-12-28T00:00:05.000Z",
      durationMs: 5000,
      ...overrides,
    });

    const snapOf = (revision: number, agents: SwarmAgentSummary[], board: SwarmSessionSnapshot["board"] = []): SwarmSessionSnapshot => ({
      version: 1,
      sessionId: "s1",
      agents,
      board,
      activeCount: agents.filter((a) => a.status === "starting" || a.status === "running").length,
      maxConcurrency: 3,
      updatedAt: `2026-12-28T00:00:${String(revision).padStart(2, "0")}.000Z`,
      revision,
    });

    // 1. Single-turn fallback mounts and defaults open
    const a1Run = agent({ id: "a1", status: "running", processAlive: true, finishedAt: null, durationMs: null });
    const single = resolveRowSwarms([{ start: 0, message: makeAssistant({ id: "m1" }) }], snapOf(2, [a1Run]));
    assert.equal(single.size, 1);
    assert.equal(single.get(0)?.defaultOpen, true);
    assert.deepEqual(single.get(0)?.snapshot.agents.map((a) => a.id), ["a1"]);

    // 2. Multi-turn: Turn 1 has [a1, a2] (auto-collapsed), Turn 2 has [a3, a4] (expanded)
    const a1Done = agent({ id: "a1", status: "error", errorMessage: "429", summary: null });
    const a2Done = agent({ id: "a2", status: "done" });
    const a3Done = agent({ id: "a3", status: "done", startedAt: "2026-12-28T00:10:00.000Z", updatedAt: "2026-12-28T00:10:05.000Z" });
    const a4Done = agent({ id: "a4", status: "done", startedAt: "2026-12-28T00:10:00.000Z", updatedAt: "2026-12-28T00:10:06.000Z" });
    const snap1 = snapOf(2, [a1Done, a2Done], [{ id: "b1", title: "old", status: "done", updatedAt: "2026-12-28T00:00:05.000Z" }]);
    const snap2 = snapOf(4, [a1Done, a2Done, a3Done, a4Done], [
      { id: "b1", title: "old", status: "done", updatedAt: "2026-12-28T00:00:05.000Z" },
      { id: "b2", title: "new", status: "done", updatedAt: "2026-12-28T00:10:05.000Z" },
    ]);
    const twoTurnRows = [
      { start: 0, message: makeUser("u1", "2026-12-28T00:00:00.000Z") },
      { start: 1, message: makeAssistant({ id: "m1", tools: [makeTool({ toolCallId: "sw1", toolName: "swarm", args: { action: "spawn" }, swarmSnapshot: snap1 })] }) },
      { start: 2, message: makeUser("u2", "2026-12-28T00:10:00.000Z") },
      { start: 3, message: makeAssistant({ id: "m2", tools: [makeTool({ toolCallId: "sw2", toolName: "swarm", args: { action: "spawn" }, swarmSnapshot: snap2 })] }) },
    ];
    const multi = resolveRowSwarms(twoTurnRows, snap2);
    assert.equal(multi.size, 2);
    assert.equal(multi.get(1)?.defaultOpen, false);
    assert.deepEqual(multi.get(1)?.snapshot.agents.map((a) => a.id), ["a1", "a2"]);
    assert.deepEqual(multi.get(1)?.snapshot.board.map((b) => b.id), ["b1"]);
    assert.equal(multi.get(3)?.defaultOpen, true);
    assert.deepEqual(multi.get(3)?.snapshot.agents.map((a) => a.id), ["a3", "a4"]);
    assert.deepEqual(multi.get(3)?.snapshot.board.map((b) => b.id), ["b2"]);

    // swarmMountEqual checks nested fields and defaultOpen
    assert.equal(swarmMountEqual(multi.get(1), multi.get(1)), true);
    assert.equal(
      swarmMountEqual(multi.get(1), { snapshot: multi.get(1)!.snapshot, defaultOpen: true }),
      false,
    );

    // 3. Live Turn 2 streaming (no tool.swarmSnapshot yet, WS pushes cumulative fallback)
    const a3Run = agent({ id: "a3", status: "running", processAlive: true, startedAt: "2026-12-28T00:10:00.000Z", updatedAt: "2026-12-28T00:10:02.000Z" });
    const liveRows = [
      { start: 0, message: makeUser("u1", "2026-12-28T00:00:00.000Z") },
      { start: 1, message: makeAssistant({ id: "m1", tools: [makeTool({ toolCallId: "sw1", toolName: "swarm", args: { action: "spawn" }, swarmSnapshot: snap1 })] }) },
      { start: 2, message: makeUser("u2", "2026-12-28T00:10:00.000Z") },
      { start: 3, message: makeAssistant({ id: "m2", isStreaming: true, tools: [makeTool({ toolCallId: "sw2", toolName: "swarm", args: { action: "spawn" }, status: "running" })] }) },
    ];
    const liveRes = resolveRowSwarms(liveRows, snapOf(3, [a1Done, a2Done, a3Run]));
    assert.equal(liveRes.get(1)?.defaultOpen, false);
    assert.deepEqual(liveRes.get(1)?.snapshot.agents.map((a) => a.id), ["a1", "a2"]);
    assert.equal(liveRes.get(3)?.defaultOpen, true);
    assert.deepEqual(liveRes.get(3)?.snapshot.agents.map((a) => a.id), ["a3"]);

    // 4. Turn 2 only calls swarm(action="models") -> no duplicate card
    const modelsOnlyRows = [
      ...twoTurnRows.slice(0, 3),
      { start: 3, message: makeAssistant({ id: "m2", tools: [makeTool({ toolCallId: "sw2", toolName: "swarm", args: { action: "models" }, swarmSnapshot: snap1 })] }) },
    ];
    const modelsRes = resolveRowSwarms(modelsOnlyRows, snap1);
    assert.equal(modelsRes.size, 1);
    assert.equal(modelsRes.has(3), false);

    // 5. Turn 2 wakes old agent via send (new startedAt / explicit agentId) -> shown in Turn 2 while Turn 1 keeps old status
    const a2Woken = agent({
      id: "a2",
      status: "running",
      processAlive: true,
      startedAt: "2026-12-28T00:12:00.000Z",
      updatedAt: "2026-12-28T00:12:01.000Z",
      finishedAt: null,
      durationMs: null,
    });
    const sendSnap = snapOf(5, [a1Done, a2Woken]);
    const sendRows = [
      ...twoTurnRows.slice(0, 3),
      { start: 3, message: makeAssistant({ id: "m2", tools: [makeTool({ toolCallId: "sw2", toolName: "swarm", args: { action: "send", agentId: "a2" }, swarmSnapshot: sendSnap })] }) },
    ];
    const sendRes = resolveRowSwarms(sendRows, sendSnap);
    assert.equal(sendRes.get(1)?.snapshot.agents.find((a) => a.id === "a2")?.status, "done");
    assert.deepEqual(sendRes.get(3)?.snapshot.agents.map((a) => a.id), ["a2"]);
    assert.equal(sendRes.get(3)?.snapshot.agents[0]?.status, "running");

    // 6. Background wait:false from Turn 1 refreshes final status without leaking into Turn 2
    const bgRun = agent({ id: "a-bg", status: "running", processAlive: true, startedAt: "2026-12-28T00:00:00.000Z", updatedAt: "2026-12-28T00:00:01.000Z" });
    const bgDone = agent({ id: "a-bg", status: "done", processAlive: false, startedAt: "2026-12-28T00:00:00.000Z", updatedAt: "2026-12-28T00:02:00.000Z" });
    const bgSnap1 = snapOf(2, [bgRun]);
    const bgSnap2 = snapOf(3, [bgDone, a3Done]);
    const bgRows = [
      { start: 0, message: makeUser("u1", "2026-12-28T00:00:00.000Z") },
      { start: 1, message: makeAssistant({ id: "m1", tools: [makeTool({ toolCallId: "sw1", toolName: "swarm", args: { action: "spawn", wait: false }, swarmSnapshot: bgSnap1 })] }) },
      { start: 2, message: makeUser("u2", "2026-12-28T00:10:00.000Z") },
      { start: 3, message: makeAssistant({ id: "m2", tools: [makeTool({ toolCallId: "sw2", toolName: "swarm", args: { action: "spawn" }, swarmSnapshot: bgSnap2 })] }) },
    ];
    const bgRes = resolveRowSwarms(bgRows, bgSnap2);
    assert.equal(bgRes.get(1)?.snapshot.agents[0]?.status, "done");
    assert.equal(bgRes.get(1)?.snapshot.activeCount, 0);
    assert.equal(bgRes.get(1)?.defaultOpen, false);
    assert.deepEqual(bgRes.get(3)?.snapshot.agents.map((a) => a.id), ["a3"]);

    // 7. Post-compact new turn drops terminal pre-compact agents
    const preCompact = agent({ id: "old-c", status: "done", updatedAt: "2026-12-28T00:00:05.000Z" });
    const postCompactNew = agent({ id: "new-c", status: "running", processAlive: true, startedAt: "2026-12-28T01:00:01.000Z", updatedAt: "2026-12-28T01:00:02.000Z" });
    const compactRows = [
      {
        start: 0,
        message: {
          id: "cmp1",
          role: "compact" as const,
          entryId: "cmp1",
          timestamp: "2026-12-28T00:50:00.000Z",
          summary: "compacted",
          tokensBefore: 10000,
          tokensAfter: 2000,
          auto: false,
        },
      },
      { start: 1, message: makeUser("u-new", "2026-12-28T01:00:00.000Z") },
      {
        start: 2,
        message: makeAssistant({
          id: "m-new",
          tools: [makeTool({ toolCallId: "sw-new", toolName: "swarm", args: { action: "spawn" }, swarmSnapshot: snapOf(10, [preCompact, postCompactNew]) })],
        }),
      },
    ];
    const compactRes = resolveRowSwarms(compactRows, snapOf(10, [preCompact, postCompactNew]));
    assert.deepEqual(compactRes.get(2)?.snapshot.agents.map((a) => a.id), ["new-c"]);
  });

  it("shows LiveActivityBar only for global/interrupt/initial waits or scrolled-out inline indicators", () => {
    const base = {
      connectionState: "connected" as const,
      runStage: "tools",
      streamingStatus: "running" as const,
      retryState: null,
      hasInlineIndicator: true,
      inlineIndicatorVisible: true,
    };

    // Idle connected -> hidden
    assert.equal(
      shouldShowLiveActivityBar({
        ...base,
        runStage: null,
        streamingStatus: "idle",
        hasInlineIndicator: false,
        inlineIndicatorVisible: false,
      }),
      false,
    );

    // Inline indicator visible at bottom -> hidden
    assert.equal(shouldShowLiveActivityBar(base), false);

    // Scrolled up (inline indicator out of view) -> shown
    assert.equal(shouldShowLiveActivityBar({ ...base, inlineIndicatorVisible: false }), true);

    // No inline indicator yet (waiting for first chunk) -> shown
    assert.equal(shouldShowLiveActivityBar({ ...base, hasInlineIndicator: false }), true);

    // Global / interrupt / pre-turn phases always force bar visible
    assert.equal(shouldShowLiveActivityBar({ ...base, connectionState: "reconnecting" }), true);
    assert.equal(
      shouldShowLiveActivityBar({
        ...base,
        retryState: {
          kind: "model",
          attempt: 1,
          maxAttempts: 3,
          delayMs: 3000,
          errorMessage: "502",
          startedAt: "2026-12-28T00:00:00.000Z",
        },
      }),
      true,
    );
    assert.equal(shouldShowLiveActivityBar({ ...base, runStage: "compacting" }), true);
    assert.equal(shouldShowLiveActivityBar({ ...base, streamingStatus: "compacting" }), true);
    assert.equal(shouldShowLiveActivityBar({ ...base, runStage: "stopping" }), true);
    assert.equal(shouldShowLiveActivityBar({ ...base, runStage: "starting" }), true);
    assert.equal(shouldShowLiveActivityBar({ ...base, runStage: "connecting" }), true);

    // hasTurnInlineLiveIndicator checks active process, non-empty answering text, and live swarm
    const emptyAnswering = [{ start: 0, message: makeAssistant({ id: "e1", isStreaming: true, phase: "answering", text: "   " }) }];
    assert.equal(hasTurnInlineLiveIndicator(emptyAnswering, new Map()), false);

    const visibleAnswering = [{ start: 0, message: makeAssistant({ id: "e2", isStreaming: true, phase: "answering", text: "你好" }) }];
    assert.equal(hasTurnInlineLiveIndicator(visibleAnswering, new Map()), true);

    const thinkingStreaming = [{ start: 0, message: makeAssistant({ id: "e3", isStreaming: true, phase: "thinking", thinking: "分析中" }) }];
    assert.equal(hasTurnInlineLiveIndicator(thinkingStreaming, new Map()), true);

    const runningTool = [{ start: 0, message: makeAssistant({ id: "e4", isStreaming: true, phase: "tools", tools: [makeTool({ status: "running" })] }) }];
    assert.equal(hasTurnInlineLiveIndicator(runningTool, new Map()), true);

    const swarmOnlyRow = [{ start: 0, message: makeAssistant({ id: "e5", isStreaming: false, phase: "done" }) }];
    assert.equal(
      hasTurnInlineLiveIndicator(swarmOnlyRow, new Map([[0, { snapshot: { activeCount: 1 } }]])),
      true,
    );
    assert.equal(
      hasTurnInlineLiveIndicator(swarmOnlyRow, new Map([[0, { snapshot: { activeCount: 0 } }]])),
      false,
    );
  });

  it("trails only the latest unfinished plan to the latest turn and pins terminal plans", () => {
    const planOldDone: TaskPlanSnapshot = {
      version: 1,
      planId: "plan-old",
      title: "旧计划",
      phases: [{ id: "p1", title: "阶段", steps: [{ id: "s1", title: "完成", status: "done" }] }],
      updatedAt: "2026-12-28T00:00:00.000Z",
      revision: 1,
    };
    const planUnfinished: TaskPlanSnapshot = {
      version: 1,
      planId: "plan-live",
      title: "进行中计划",
      phases: [{ id: "p1", title: "阶段", steps: [{ id: "s1", title: "待办", status: "in_progress" }] }],
      updatedAt: "2026-12-28T00:01:00.000Z",
      revision: 1,
    };
    const planLiveDone: TaskPlanSnapshot = {
      ...planUnfinished,
      phases: [{ id: "p1", title: "阶段", steps: [{ id: "s1", title: "待办", status: "done" }] }],
      updatedAt: "2026-12-28T00:03:00.000Z",
      revision: 2,
    };

    const trailingRows = [
      { start: 0, message: makeAssistant({ id: "a0", tools: [makeTool({ toolCallId: "p0", toolName: "plan_set", planSnapshot: planOldDone })] }) },
      { start: 1, message: makeAssistant({ id: "a1", tools: [makeTool({ toolCallId: "p1", toolName: "plan_set", planSnapshot: planUnfinished })] }) },
      { start: 2, message: makeUser("u1", "2026-12-28T00:02:00.000Z") },
      { start: 3, message: makeAssistant({ id: "a2", text: "继续推进" }) },
    ];
    const trailed = resolveRowPlans(trailingRows, null);
    assert.deepEqual(trailed.get(0), [planOldDone]);
    assert.equal(trailed.get(1), undefined);
    assert.deepEqual(trailed.get(3), [planUnfinished]);

    const doneRows = [
      { start: 0, message: makeAssistant({ id: "a0", tools: [makeTool({ toolCallId: "p0", toolName: "plan_set", planSnapshot: planOldDone })] }) },
      { start: 1, message: makeAssistant({ id: "a1", tools: [makeTool({ toolCallId: "p1", toolName: "plan_update", planSnapshot: planLiveDone })] }) },
      { start: 2, message: makeUser("u1", "2026-12-28T00:04:00.000Z") },
      { start: 3, message: makeAssistant({ id: "a2", text: "后续新问答" }) },
    ];
    const pinned = resolveRowPlans(doneRows, null);
    assert.deepEqual(pinned.get(0), [planOldDone]);
    assert.deepEqual(pinned.get(1), [planLiveDone]);
    assert.equal(pinned.get(3), undefined);
  });

  it("trails still-running background swarm agents to latest turn and returns them when settled", () => {
    const mkAgent = (id: string, status: SwarmAgentSummary["status"], updatedAt: string): SwarmAgentSummary => ({
      id,
      name: id,
      role: "助手",
      model: "mock/fast",
      provider: "mock",
      modelId: "fast",
      thinkingLevel: "low",
      permission: "read_only",
      workspaceMode: "shared",
      status,
      prompt: "task",
      currentActivity: null,
      toolCount: 1,
      errorMessage: null,
      summary: status === "done" ? "ok" : null,
      processAlive: status === "running" || status === "starting",
      startedAt: "2026-12-28T00:00:00.000Z",
      updatedAt,
      finishedAt: status === "done" ? updatedAt : null,
      durationMs: status === "done" ? 2000 : null,
    });
    const snapOf = (revision: number, agents: SwarmAgentSummary[]): SwarmSessionSnapshot => ({
      version: 1,
      sessionId: "s1",
      agents,
      board: [],
      activeCount: agents.filter((a) => a.status === "running" || a.status === "starting").length,
      maxConcurrency: 3,
      updatedAt: `2026-12-28T00:00:${String(revision).padStart(2, "0")}.000Z`,
      revision,
    });

    // Case A: Turn 1 has one done + one still-running wait:false agent -> running trails to Turn 2, done stays collapsed in Turn 1
    const settled1 = mkAgent("settled-1", "done", "2026-12-28T00:00:05.000Z");
    const running1 = mkAgent("bg-1", "running", "2026-12-28T00:00:06.000Z");
    const rowsA = [
      { start: 0, message: makeUser("u1", "2026-12-28T00:00:00.000Z") },
      { start: 1, message: makeAssistant({ id: "m1", tools: [makeTool({ toolCallId: "sw1", toolName: "swarm", args: { action: "spawn", wait: false }, swarmSnapshot: snapOf(1, [settled1, running1]) })] }) },
      { start: 2, message: makeUser("u2", "2026-12-28T00:01:00.000Z") },
      { start: 3, message: makeAssistant({ id: "m2", text: "主对话继续" }) },
    ];
    const resA = resolveRowSwarms(rowsA, snapOf(2, [settled1, running1]));
    assert.deepEqual(resA.get(1)?.snapshot.agents.map((a) => a.id), ["settled-1"]);
    assert.equal(resA.get(1)?.defaultOpen, false);
    assert.deepEqual(resA.get(3)?.snapshot.agents.map((a) => a.id), ["bg-1"]);
    assert.equal(resA.get(3)?.defaultOpen, true);

    // Case B: Turn 1 only had the single running agent -> removed from Turn 1, no duplicate card
    const rowsB = [
      { start: 0, message: makeUser("u1", "2026-12-28T00:00:00.000Z") },
      { start: 1, message: makeAssistant({ id: "m1", tools: [makeTool({ toolCallId: "sw1", toolName: "swarm", args: { action: "spawn", wait: false }, swarmSnapshot: snapOf(1, [running1]) })] }) },
      { start: 2, message: makeUser("u2", "2026-12-28T00:01:00.000Z") },
      { start: 3, message: makeAssistant({ id: "m2", text: "主对话继续" }) },
    ];
    const resB = resolveRowSwarms(rowsB, snapOf(2, [running1]));
    assert.equal(resB.has(1), false);
    assert.deepEqual(resB.get(3)?.snapshot.agents.map((a) => a.id), ["bg-1"]);

    // Case C: Once the background agent finishes, it returns to Turn 1 (collapsed since Turn 2 follows) without polluting Turn 2
    const running1Done = mkAgent("bg-1", "done", "2026-12-28T00:02:00.000Z");
    const resC = resolveRowSwarms(rowsA, snapOf(3, [settled1, running1Done]));
    assert.deepEqual(resC.get(1)?.snapshot.agents.map((a) => a.id), ["settled-1", "bg-1"]);
    assert.equal(resC.get(1)?.defaultOpen, false);
    assert.equal(resC.has(3), false);
  });

  it("formats fine-grained states and prevents tools.length from masking thinking in process header", () => {
    const submitting = describeLiveActivity({
      connectionState: "connected",
      runStage: "submitting_tools",
      streamingStatus: "running",
      retryState: null,
      preparingToolName: null,
      compactionReason: null,
      runningTools: [],
      turnCount: 3,
    });
    assert.equal(submitting.label, "回传工具结果，准备下一轮…");
    assert.equal(submitting.detail, "第 3 步");

    const submittingLate = describeLiveActivity({
      connectionState: "connected",
      runStage: "submitting_tools",
      streamingStatus: "running",
      retryState: null,
      preparingToolName: null,
      compactionReason: null,
      runningTools: [],
      stageElapsedMs: 16_000,
    });
    assert.equal(submittingLate.label, "等待模型分析工具结果…");

    const connected = describeLiveActivity({
      connectionState: "connected",
      runStage: "model_connected",
      streamingStatus: "running",
      retryState: null,
      preparingToolName: null,
      compactionReason: null,
      runningTools: [],
      stageElapsedMs: 13_000,
    });
    assert.equal(connected.label, "模型深度推理中，等待首包…");

    const connectedVeryLate = describeLiveActivity({
      connectionState: "connected",
      runStage: "model_connected",
      streamingStatus: "running",
      retryState: null,
      preparingToolName: null,
      compactionReason: null,
      runningTools: [],
      stageElapsedMs: 36_000,
    });
    assert.equal(connectedVeryLate.label, "模型持续思考中，请稍候…");

    const preparingBytes = describeLiveActivity({
      connectionState: "connected",
      runStage: "tool_preparing",
      streamingStatus: "running",
      retryState: null,
      preparingToolName: "write",
      preparingToolTarget: "src/server/demo.ts",
      preparingToolBytes: 2048,
      compactionReason: null,
      runningTools: [],
    });
    assert.equal(preparingBytes.label, "正在生成工具参数");
    assert.equal(preparingBytes.target, "server/demo.ts");
    assert.equal(preparingBytes.detail, "写入文件 · 已生成 2.0 KB");

    const headerThinkingAfterTools = describeProcessHeaderStatus({
      aborted: false,
      processRunning: true,
      runStage: "thinking",
      retryState: null,
      activeTool: null,
      preparingToolName: null,
      thinkingChars: 1200,
      hasThinking: true,
      hasTools: true,
      turnSummaryLabel: "已调用 2 次工具",
    });
    assert.equal(headerThinkingAfterTools.label, "深度思考中…");
    assert.equal(headerThinkingAfterTools.detail, "约 1.2k 字");

    const headerThinkingBuffering = describeProcessHeaderStatus({
      aborted: false,
      processRunning: true,
      runStage: "thinking",
      retryState: null,
      activeTool: null,
      preparingToolName: null,
      thinkingChars: 0,
      stageElapsedMs: 6000,
      hasThinking: false,
      hasTools: true,
      turnSummaryLabel: "已调用 1 次工具",
    });
    assert.equal(headerThinkingBuffering.label, "深度思考中…");
    assert.equal(headerThinkingBuffering.detail, "缓冲中");
  });

  it("classifies artifact_review verdict enums in Simplified Chinese", () => {
    const cases: Array<[string, string]> = [
      ["pending", "待评"],
      ["pass", "通过"],
      ["revise", "返工"],
      ["reject", "驳回"],
    ];
    for (const [verdict, expected] of cases) {
      const cls = classifyTool(
        makeTool({ toolCallId: `ar-${verdict}`, toolName: "artifact_review", args: { artifactId: "a1", verdict } }),
      );
      assert.equal(cls.target, expected);
      assert.equal(cls.shortTarget, expected);
    }
  });

  it("reconciles stale running state against backend worker list while protecting cold start", () => {
    // Missing worker after OOM restart settles stale running state and timer
    assert.deepEqual(
      reconcileRunStateFromWorkers({
        sessionId: "s1",
        workers: [],
        currentStage: "tools",
        streamingStatus: "running",
        hasStreamingAssistant: true,
        hasPendingPrompt: false,
      }),
      { shouldSettle: true, nextStatus: null },
    );

    // Backend idle/error settles stale frontend running state
    for (const status of ["idle", "error"] as const) {
      assert.deepEqual(
        reconcileRunStateFromWorkers({
          sessionId: "s1",
          workers: [{ sessionId: "s1", status }],
          currentStage: "waiting",
          streamingStatus: "running",
          hasStreamingAssistant: false,
          hasPendingPrompt: false,
        }),
        { shouldSettle: true, nextStatus: status },
      );
    }

    // Active backend states never get cleared
    for (const status of ["running", "compacting", "starting", "waitingUi"] as const) {
      assert.deepEqual(
        reconcileRunStateFromWorkers({
          sessionId: "s1",
          workers: [{ sessionId: "s1", status }],
          currentStage: "tools",
          streamingStatus: "running",
          hasStreamingAssistant: true,
          hasPendingPrompt: false,
        }),
        { shouldSettle: false, nextStatus: status },
      );
    }

    // Cold-start connecting/starting with a pending prompt stays protected
    assert.deepEqual(
      reconcileRunStateFromWorkers({
        sessionId: "s1",
        workers: [],
        currentStage: "connecting",
        streamingStatus: null,
        hasStreamingAssistant: false,
        hasPendingPrompt: true,
      }),
      { shouldSettle: false, nextStatus: null },
    );

    // P2-6: Stale waitingUi on frontend settles when worker disappears or goes idle
    assert.deepEqual(
      reconcileRunStateFromWorkers({
        sessionId: "s1",
        workers: [],
        currentStage: null,
        streamingStatus: "waitingUi",
        hasStreamingAssistant: false,
        hasPendingPrompt: false,
      }),
      { shouldSettle: true, nextStatus: null },
    );
    assert.deepEqual(
      reconcileRunStateFromWorkers({
        sessionId: "s1",
        workers: [{ sessionId: "s1", status: "idle" }],
        currentStage: null,
        streamingStatus: "waitingUi",
        hasStreamingAssistant: false,
        hasPendingPrompt: false,
      }),
      { shouldSettle: true, nextStatus: "idle" },
    );

    // P2-6: Background session workerStatus reconciles running -> idle, waitingUi -> null, and protects cold start
    const workerMap = new Map<string, "starting" | "idle" | "running" | "compacting" | "waitingUi" | "error">([
      ["bg-idle", "idle"],
      ["bg-active", "running"],
      ["bg-wait", "waitingUi"],
    ]);
    assert.equal(
      reconcileSessionWorkerStatus({
        sessionId: "bg-idle",
        currentStatus: "running",
        liveStatus: workerMap.get("bg-idle"),
        currentStage: null,
        hasPendingPrompt: false,
      }),
      "idle",
    );
    assert.equal(
      reconcileSessionWorkerStatus({
        sessionId: "bg-gone-wait",
        currentStatus: "waitingUi",
        liveStatus: workerMap.get("bg-gone-wait"),
        currentStage: null,
        hasPendingPrompt: false,
      }),
      null,
    );
    assert.equal(
      reconcileSessionWorkerStatus({
        sessionId: "bg-cold",
        currentStatus: "starting",
        liveStatus: undefined,
        currentStage: "starting",
        hasPendingPrompt: true,
      }),
      "starting",
    );
    assert.equal(
      reconcileSessionWorkerStatus({
        sessionId: "bg-wait",
        currentStatus: "running",
        liveStatus: workerMap.get("bg-wait"),
        currentStage: null,
        hasPendingPrompt: false,
      }),
      "waitingUi",
    );

    // P1-3: Late HTTP visibilitychange metrics or older WS timestamps must be ignored
    assert.equal(
      shouldApplyMetricsSnapshot({
        updatedAt: "2026-12-30T10:00:05.000Z",
        lastUpdatedAtMs: Date.parse("2026-12-30T10:00:04.000Z"),
        requestEpoch: 3,
        currentEpoch: 3,
        requestSessionId: "s1",
        currentSessionId: "s1",
      }),
      true,
    );
    // Epoch advanced because new turn started on WS before HTTP returned -> reject
    assert.equal(
      shouldApplyMetricsSnapshot({
        updatedAt: "2026-12-30T10:00:06.000Z",
        lastUpdatedAtMs: Date.parse("2026-12-30T10:00:04.000Z"),
        requestEpoch: 3,
        currentEpoch: 4,
        requestSessionId: "s1",
        currentSessionId: "s1",
      }),
      false,
    );
    // Session switched mid-flight -> reject
    assert.equal(
      shouldApplyMetricsSnapshot({
        updatedAt: "2026-12-30T10:00:06.000Z",
        lastUpdatedAtMs: Date.parse("2026-12-30T10:00:04.000Z"),
        requestEpoch: 3,
        currentEpoch: 3,
        requestSessionId: "s1",
        currentSessionId: "s2",
      }),
      false,
    );
    // Older metrics timestamp arrives out of order -> reject
    assert.equal(
      shouldApplyMetricsSnapshot({
        updatedAt: "2026-12-30T10:00:03.000Z",
        lastUpdatedAtMs: Date.parse("2026-12-30T10:00:04.000Z"),
      }),
      false,
    );
    // Same-millisecond guarded HTTP metrics after WS already processed that ms -> reject
    assert.equal(
      shouldApplyMetricsSnapshot({
        updatedAt: "2026-12-30T10:00:04.000Z",
        lastUpdatedAtMs: Date.parse("2026-12-30T10:00:04.000Z"),
        requestEpoch: 3,
        currentEpoch: 3,
      }),
      false,
    );
    // Missing/unparseable updatedAt on a guarded HTTP metrics response -> reject when a newer watermark exists
    assert.equal(
      shouldApplyMetricsSnapshot({
        updatedAt: "",
        lastUpdatedAtMs: Date.parse("2026-12-30T10:00:04.000Z"),
        requestEpoch: 3,
        currentEpoch: 3,
      }),
      false,
    );
  });
});
