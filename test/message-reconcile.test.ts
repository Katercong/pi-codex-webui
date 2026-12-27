import assert from "node:assert/strict";
import { it } from "node:test";
import type { ChatMessage, AssistantMessage, UserMessage } from "../src/shared/index.js";
import { reuseUnchangedMessages } from "../src/web/state/messageReconcile.js";

const user: UserMessage = {
  role: "user",
  id: "u",
  entryId: null,
  text: "question",
  timestamp: "now",
  images: [{ type: "image", mimeType: "image/png", data: "abc" }],
};
const reply: AssistantMessage = {
  role: "assistant",
  id: "a",
  entryId: "entry",
  timestamp: "now",
  model: null,
  provider: null,
  thinking: "",
  thinkingDurationMs: null,
  phase: "done",
  text: "answer",
  codeBlocks: [],
  images: [],
  usageTokens: 5,
  costUsd: null,
  durationMs: null,
  isStreaming: false,
  tools: [
    {
      toolCallId: "t",
      toolName: "read",
      args: { path: "a" },
      status: "running",
      output: null,
      isError: false,
      durationMs: null,
      startedAt: "now",
      finishedAt: null,
      miniDiff: null,
    },
  ],
};
const prev: ChatMessage[] = [user, reply];
it("reuses identical history and preserves references across appended turns", () => {
  assert.equal(reuseUnchangedMessages(prev, structuredClone(prev)), prev);
  const next = reuseUnchangedMessages(prev, [...structuredClone(prev), { ...user, id: "next" }]);
  assert.equal(next[0], user);
  assert.equal(next[1], reply);
  assert.equal(next.length, 3);
});
it("replaces only changed messages including nested tool and image fields", () => {
  for (const change of [
    { entryId: "new" },
    { text: "new" },
    { usageTokens: 6 },
    { tools: [{ ...reply.tools[0]!, args: { path: "b" } }] },
  ]) {
    const updated = { ...reply, ...change };
    const result = reuseUnchangedMessages(prev, [structuredClone(user), updated]);
    assert.equal(result[0], user);
    assert.equal(result[1], updated);
  }
  const next = reuseUnchangedMessages(prev, [{ ...user, images: [] }, structuredClone(reply)]);
  assert.notEqual(next[0], user);
  assert.equal(next[1], reply);
});
