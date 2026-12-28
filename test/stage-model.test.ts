import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { AssistantMessage, ToolExecutionItem } from "../src/shared/index.js";
import {
  buildTurnStages,
  classifyTool,
  classifyToolName,
  describeLiveActivity,
  formatRetryReason,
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
  resolveRowSwarm,
} from "../src/web/components/chat/swarmModel.js";
import type { SwarmSessionSnapshot, TaskPlanSnapshot } from "../src/shared/index.js";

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

  it("classifies swarm tool and resolves inline swarm card", () => {
    const cls = classifyTool(makeTool({ toolName: "swarm", args: { action: "spawn" } }));
    assert.equal(cls.verb, "多代理协同");
    assert.equal(cls.activeLabel, "正在调度子代理");
    assert.equal(classifyToolName("swarm"), "多代理协同");
    assert.equal(getSwarmAgentStatusLabel("aborted"), "已中止");
    assert.equal(getSwarmPermissionLabel("read_only"), "只读");
    assert.equal(getSwarmPermissionLabel("workspace_write"), "可写");

    const snap: SwarmSessionSnapshot = {
      version: 1,
      sessionId: "s1",
      agents: [
        {
          id: "a1",
          name: "reviewer",
          role: "代码审查",
          model: "mock/fast",
          provider: "mock",
          modelId: "fast",
          thinkingLevel: "low",
          permission: "read_only",
          workspaceMode: "shared",
          status: "running",
          prompt: "检查变更",
          currentActivity: "正在读取 src/server/ws.ts",
          toolCount: 1,
          errorMessage: null,
          summary: null,
          processAlive: true,
          startedAt: "2026-12-28T00:00:00.000Z",
          updatedAt: "2026-12-28T00:00:01.000Z",
          finishedAt: null,
          durationMs: null,
        },
      ],
      board: [],
      activeCount: 1,
      maxConcurrency: 3,
      updatedAt: "2026-12-28T00:00:01.000Z",
      revision: 2,
    };
    const resolved = resolveRowSwarm([{ start: 0, message: makeAssistant({ id: "m1" }) }], snap);
    assert.deepEqual(resolved, { rowStart: 0, snapshot: snap });
  });
});
