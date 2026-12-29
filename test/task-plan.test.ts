import assert from "node:assert/strict";
import { test } from "node:test";
import { spawnSync } from "node:child_process";
import { appendFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { summarizePlanProgress, type TaskPlanSnapshot } from "../src/shared/plan.js";
import { applyPlanUpdate, normalizePlanSetInput, restoreLatestPlanFromBranch, formatPlanSummary } from "../src/server/task-plan-core.js";
import register, { expandPlanUserMessages } from "../src/server/webui-tools-extension.js";
import { readSessionHistory, readSessionIndexEntry } from "../src/server/session-reader.js";
import { WorkerPool } from "../src/server/worker-pool.js";
import { PiRpcClient } from "../src/server/rpc-client.js";

const input = { title: " 验证 ", steps: ["编译", "测试"] };
const first = normalizePlanSetInput(input);
const second = applyPlanUpdate(first, { stepId: "s1", status: "completed" }).plan;
const custom = (data: TaskPlanSnapshot) => ({ type: "custom", customType: "webui-plan", data });
const result = (plan: TaskPlanSnapshot) => ({
  role: "toolResult", toolCallId: "call", content: [], details: { kind: "taskPlan", action: "update", plan },
});

test("计划格式、全局唯一 ID 和修订号", () => {
  assert.equal(first.phases[0].title, "执行步骤");
  assert.equal(first.title, "验证");
  assert.equal(new Date(first.updatedAt).toISOString(), first.updatedAt);
  const plan = normalizePlanSetInput({ ...input, planId: first.planId, phases: [
    { id: "constructor", title: "甲", steps: [{ id: "toString", title: "一", status: " TODO " }] },
    { id: "constructor", title: "乙", steps: ["running", "active", "in-progress", "Completed"].map(status =>
      ({ id: "toString", title: "二", status })) },
  ] }, first);
  assert.equal(plan.revision, 2);
  assert.equal(plan.phases[0].id, "constructor");
  assert.equal(plan.phases[1].id, "phase-2");
  const steps = plan.phases.flatMap(p => p.steps);
  assert.deepEqual(steps.map(s => s.id), ["toString", "s2", "s3", "s4", "s5"]);
  assert.deepEqual(steps.map(s => s.status), ["pending", "in_progress", "in_progress", "in_progress", "done"]);
  assert.equal(normalizePlanSetInput(input, second).revision, 1);
});

test("拒绝空字段和超限计划", () => {
  const phase = { title: "阶段", steps: Array(11).fill("任务") };
  for (const invalid of [
    { title: " " }, { steps: [] }, { steps: [" "] }, { phases: [] }, { title: "字".repeat(121) },
    { steps: Array(13).fill("任务") }, { phases: Array(9).fill(phase) }, { phases: Array(4).fill(phase) },
    { steps: [{ title: "任务", status: "bad" }] },
  ]) assert.throws(() => normalizePlanSetInput({ ...input, ...invalid }), /空|超过|无效/);
  assert.throws(() => applyPlanUpdate(first, { addSteps: Array(11).fill("任务") }), /10/);
});

test("原子批量更新、追加、清空、无变化", () => {
  const before = structuredClone(first);
  const { plan, changedStepIds } = applyPlanUpdate(first, {
    title: "新版", summary: "说明", updates: [{ stepId: "s1", status: "done", note: "通过" }, { stepId: "s2", status: "active" }],
  });
  assert.deepEqual(changedStepIds, ["s1", "s2"]);
  assert.deepEqual(first, before);
  for (const note of ["", null]) {
    const next = applyPlanUpdate(plan, { stepId: "s1", title: "构建", note, summary: null }).plan;
    assert.equal(next.title, "新版");
    assert.equal(next.summary, undefined);
    assert.equal(next.phases[0].steps[0].note, undefined);
    assert.equal(next.phases[0].steps[0].title, "构建");
  }
  const added = applyPlanUpdate(plan, { addPhases: [{ title: "结束", steps: ["归档"] }],
    addSteps: ["完成", { phaseId: "phase-1", title: "复核" }] });
  assert.deepEqual(added.plan.phases.map(p => p.steps.length), [3, 2]);
  assert.equal(added.changedStepIds.length, 3);
  assert.throws(() => applyPlanUpdate(first, { planId: "other" }), /不匹配/);
  assert.throws(() => applyPlanUpdate(first, { stepId: "unknown" }), /s1.*s2/);
  assert.throws(() => applyPlanUpdate(first, { addSteps: [{ phaseId: "missing", title: "甲" }] }), /phase-1/);
  const same = applyPlanUpdate(first, { stepId: "s1", status: "todo" });
  assert.equal(same.plan, first);
  assert.deepEqual(same.changedStepIds, []);
});

test("进度优先级与跳过计数", () => {
  assert.equal(summarizePlanProgress(first).state, "pending");
  const failed = applyPlanUpdate(second, { stepId: "s2", status: "failed" }).plan;
  assert.equal(summarizePlanProgress(failed).state, "failed");
  assert.equal(summarizePlanProgress(applyPlanUpdate(failed, { stepId: "s1", status: "active" }).plan).state, "in_progress");
  const done = applyPlanUpdate(second, { stepId: "s2", status: "skipped" }).plan;
  assert.equal(summarizePlanProgress(done).state, "done");
  assert.equal(summarizePlanProgress(done).percent, 100);
  assert.match(formatPlanSummary(done, "update"), /已完成 2\/2/);
});

function extension(branch: unknown[]) {
  type Api = Parameters<typeof register>[0];
  const tools = new Map<string, Parameters<Api["registerTool"]>[0]>();
  const commands = new Map<string, Parameters<Api["registerCommand"]>[1]>();
  let context!: Parameters<Api["on"]>[1];
  const sent: unknown[] = [];
  let leaf = "root";
  register({
    registerTool(tool) { tools.set(tool.name, tool); },
    registerCommand(name, command) { commands.set(name, command); },
    on(name, fn) { assert.ok(name === "context" || name === "tool_call" || name === "session_shutdown"); if (name === "context") context = fn; },
    appendEntry(customType, data) { branch.push({ type: "custom", customType, data }); leaf += "+"; },
    sendUserMessage(...args) { sent.push(args); },
  });
  return { sent, commands, context, fork() { leaf = "fork"; },
    run: (name: string, params: Record<string, unknown>) => tools.get(name)!.execute("x", params, undefined, undefined,
      { sessionManager: { getLeafId: () => leaf, getBranch: () => branch } }),
  };
}

test("/plan 单条发送与上下文幂等展开", async () => {
  for (const idle of [true, false]) {
    const api = extension([]);
    await api.commands.get("plan")!.handler(" 任务 ", { isIdle: () => idle });
    assert.deepEqual(api.sent, [["/plan 任务", { expandPromptTemplates: false, ...(idle ? {} : { deliverAs: "followUp" }) }]]);
    const messages = ["/plan", "/plan 任务", [{ type: "image" }, { type: "text", text: "/plan\n任务" }], "/planner"]
      .map(content => ({ role: "user", content }));
    const before = structuredClone(messages);
    const expanded = api.context({ messages })!;
    assert.deepEqual(messages, before);
    for (const msg of expanded.messages.slice(0, 3)) assert.match(JSON.stringify(msg), /plan_set/);
    assert.equal(expanded.messages[3], messages[3]);
    assert.equal(expandPlanUserMessages(expanded.messages).changed, false);
  }
});

test("计划工具持久化、重启和分叉恢复", async () => {
  const branch: unknown[] = [];
  const api = extension(branch);
  assert.equal((await api.run("plan_update", {})).isError, true);
  assert.equal((await api.run("plan_set", {})).isError, true);
  const set = await api.run("plan_set", input);
  assert.equal(set.details?.kind, "taskPlan");
  assert.equal(set.details?.action, "set");
  assert.deepEqual(branch, [custom(set.details?.plan as TaskPlanSnapshot)]);
  const restarted = extension(branch);
  const update = await restarted.run("plan_update", { stepId: "s1", status: "done" });
  assert.equal(update.details?.action, "update");
  assert.equal((update.details?.plan as TaskPlanSnapshot).revision, 2);
  await restarted.run("plan_update", {});
  assert.equal(branch.length, 2);
  branch.pop();
  restarted.fork();
  const fork = await restarted.run("plan_update", { stepId: "s2", status: "done" });
  assert.equal((fork.details?.plan as TaskPlanSnapshot).revision, 2);
  // 切换新计划后再次显式复用旧 planId，必须基于分支内该 ID 的最高修订号递增，不能重置为 1
  const planB = await restarted.run("plan_set", { title: "计划 B", steps: ["步骤 B"] });
  assert.equal((planB.details?.plan as TaskPlanSnapshot).revision, 1);
  const firstId = (set.details?.plan as TaskPlanSnapshot).planId;
  const revivedA = await restarted.run("plan_set", { planId: firstId, title: "计划 A 重启", steps: ["新步骤"] });
  assert.equal((revivedA.details?.plan as TaskPlanSnapshot).planId, firstId);
  assert.equal((revivedA.details?.plan as TaskPlanSnapshot).revision, 3);
  assert.deepEqual(restoreLatestPlanFromBranch([null, custom(second), { type: "message", message: result(first) }]), second);
});

test("JSONL 增量恢复、分支隔离与索引", async t => {
  const dir = await mkdtemp(join(tmpdir(), "plan-history-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "test.jsonl");
  const append = (...entries: unknown[]) => appendFile(file, entries.map(e => JSON.stringify(e) + "\n").join(""));
  await append({ type: "session", id: "test", cwd: dir, timestamp: first.updatedAt },
    { id: "a", parentId: null, ...custom(first) });
  assert.deepEqual((await readSessionHistory(file)).latestPlan, first);
  const index = await readSessionIndexEntry(file);
  assert.equal(index?.messageCount, 0);
  assert.equal(index?.searchText, "");
  await append({ type: "message", id: "b", parentId: "a", message: { role: "assistant",
    content: [{ type: "toolCall", id: "call", name: "plan_update", arguments: {} }] } },
    { type: "message", id: "c", parentId: "b", message: result(second) },
    { id: "d", parentId: "c", ...custom(first) });
  const history = await readSessionHistory(file);
  assert.deepEqual(history.latestPlan, second);
  const msg = history.messages[0];
  assert.ok(msg.role === "assistant");
  assert.deepEqual(msg.tools[0].planSnapshot, second);
  await append({ id: "e", parentId: "a", type: "message", message: { role: "user", content: "分叉" } });
  assert.deepEqual((await readSessionHistory(file)).latestPlan, first);
});

test("实时工具结果和线程快照保持最新版本", () => {
  const pool = WorkerPool.prototype;
  const worker = { activeTools: {}, latestPlan: null, widgets: {}, availableThinkingLevels: [],
    queue: { steering: [], followUp: [] }, pendingUiRequests: [] };
  for (const plan of [second, first]) pool["applyEventToSnapshot"](worker as never, {
    type: "tool_execution_end", toolCallId: String(plan.revision), result: result(plan),
  });
  const snapshot = pool["buildSnapshot"](worker as never);
  assert.deepEqual((snapshot.activeTools["2"] as { planSnapshot: unknown }).planSnapshot, second);
  assert.deepEqual(snapshot.latestPlan, second);
  assert.notEqual(snapshot.latestPlan, worker.latestPlan);
});

test("真实 pi RPC 加载两个命令", async t => {
  const probe = spawnSync("pi", ["--version"]);
  if ((probe.error as NodeJS.ErrnoException)?.code === "ENOENT") return t.skip("未安装 pi");
  assert.equal(probe.status, 0);
  const cwd = await mkdtemp(join(tmpdir(), "plan-rpc-"));
  const client = new PiRpcClient({ cwd, sessionFile: join(cwd, "session.jsonl"),
    extraArgs: ["-e", resolve("dist/src/server/webui-tools-extension.js")],
    extraEnv: { PI_CODING_AGENT_DIR: cwd, PI_WEBUI_AGENT_DIR: cwd } });
  try {
    client.start();
    const response = await client.sendCommand("get_commands", undefined, 15000);
    assert.ok(response.success, client.getStderrTail());
    const names = (response.data as { commands: { name: string }[] }).commands.map(c => c.name);
    for (const name of ["plan", "grill-me"]) assert.ok(names.includes(name), client.getStderrTail());
    assert.doesNotMatch(client.getStderrTail(), /error|failed to load/i);
  } finally {
    await client.gracefulClose();
    await rm(cwd, { recursive: true, force: true });
  }
});
