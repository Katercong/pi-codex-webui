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
});
