import { EventEmitter } from "node:events";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { readFile } from "node:fs/promises";
import {
  HANDOFF_CUSTOM_ENTRY_TYPE,
  type HandoffLinkInfo,
  type HandoffRuntimeState,
  type AutoHandoffConfig,
} from "../shared/handoff.js";
import { parseTaskPlanSnapshot, type TaskPlanSnapshot } from "../shared/plan.js";
import { summarizeSwarmProgress } from "../shared/swarm.js";
import { atomicHandoffWrite, readHandoffConfigSafe } from "./handoff-config.js";
import {
  atomicWriteWorkspaceFile,
  buildContinuationPrompt,
  buildHandoffMarkdown,
  checkAutoHandoffGates,
  deriveRolloverTitle,
  validateWorkspaceSyncTarget,
  type HandoffPayload,
} from "./handoff-core.js";
import type { SessionIndex } from "./session-index.js";
import type { WorkerPool } from "./worker-pool.js";
import type { UploadsService } from "./uploads-service.js";
import type { SwarmService } from "./swarm-service.js";
import { appendSessionCustomEntry, readSessionHistory } from "./session-reader.js";
import { readPermissionConfigCached } from "./permission-guard.js";
import { getPinnedForSession, readImageBudgetConfig } from "./image-budget-core.js";
import { ServerApiError } from "./path-guard.js";
import { isOrchestratorModel } from "./orchestrator-core.js";
import { latestSnapshot } from "./task-plan-core.js";

interface SessionHandoffSlot {
  state: HandoffRuntimeState;
  phaseKey?: string;
  allDoneStepIds: string[];
  handledPhaseKeys: string[];
  plan: TaskPlanSnapshot | null;
  sent?: boolean;
  timer?: NodeJS.Timeout;
}
interface Options {
  agentDir: string;
  sessionIndex: SessionIndex;
  workerPool: WorkerPool;
  uploadsService: UploadsService;
  swarmService: Pick<SwarmService, "getSnapshot">;
  sendContinuation: (id: string, message: string, active: () => boolean) => Promise<void>;
  ensureWorkerForSession: (id: string) => Promise<void>;
}
const now = () => new Date().toISOString();
const bad = (message: string) => new ServerApiError("BAD_REQUEST", message, 400);
const conflict = () => new ServerApiError("CONFLICT", "当前交接状态已变化", 409);
const doneIds = (plan: TaskPlanSnapshot | null) =>
  plan?.phases.flatMap((p) => p.steps.filter((s) => s.status === "done").map((s) => s.id)) ?? [];
const gitExec = promisify(execFile);
async function git(cwd: string, ...args: string[]) {
  try {
    return (await gitExec("git", ["--no-optional-locks", ...args], { cwd, timeout: 5000 })).stdout.trimEnd();
  } catch {
    return "不可用";
  }
}
export class HandoffService extends EventEmitter {
  private slots = new Map<string, SessionHandoffSlot>();
  private inFlightRollover = new Set<string>();
  private inFlightCommit = new Map<string, Promise<unknown>>();
  private epochs = new Map<string, number>();
  private manual = new Map<string, number>();
  private epoch(id: string) {
    return this.epochs.get(id) ?? 0;
  }
  authorizeManualHandoff(id: string) {
    this.manual.set(id, this.epoch(id));
  }
  private busy(id: string) {
    return this.inFlightCommit.has(id) || this.inFlightRollover.has(id);
  }
  private disposed = false;
  constructor(private opts: Options) {
    super();
  }
  private session(id: string) {
    const session = typeof id === "string" && this.opts.sessionIndex.getSession(id);
    if (!session) throw new ServerApiError("NOT_FOUND", "会话不存在", 404);
    return session;
  }
  private history(id: string) {
    return readSessionHistory(this.session(id).filePath, id, { lazyImages: true });
  }
  private async running(id: string) {
    const swarm = await this.opts.swarmService.getSnapshot(id);
    return swarm ? summarizeSwarmProgress(swarm).running : 0;
  }
  private initial(
    id: string,
    config: AutoHandoffConfig,
    incoming: HandoffLinkInfo | null | undefined,
    mode: HandoffRuntimeState["mode"],
  ): SessionHandoffSlot {
    return {
      state: {
        mode,
        status: "idle",
        chainId: incoming?.chainId ?? randomUUID(),
        depth: incoming?.depth ?? 0,
        maxAutoHandoffs: config.maxAutoHandoffs,
        sourceSessionId: id,
        updatedAt: now(),
      },
      handledPhaseKeys: incoming?.handledPhaseKeys ?? [],
      allDoneStepIds: [],
      plan: null,
    };
  }
  private update(slot: SessionHandoffSlot, patch: Partial<HandoffRuntimeState>) {
    slot.state = { ...slot.state, ...patch, updatedAt: now() };
    const sessionId = slot.state.sourceSessionId;
    this.slots.set(sessionId, slot);
    this.emit("handoffUpdated", { sessionId, handoff: slot.state });
    return slot.state;
  }
  getState(id: string) {
    return this.slots.get(id)?.state ?? null;
  }
  async getSessionHandoff(id: string) {
    const h = await this.history(id);
    return {
      handoffState: this.getState(id),
      handoffIncoming: h.handoffIncoming ?? null,
      handoffOutgoing: h.handoffOutgoing ?? null,
    };
  }
  async evaluateFromPlanUpdate({
    sessionId: id,
    prevPlan,
    nextPlan,
  }: {
    sessionId: string;
    prevPlan: TaskPlanSnapshot | null;
    nextPlan: TaskPlanSnapshot;
  }) {
    const myEpoch = this.epoch(id);
    const stale = () => this.disposed || this.epoch(id) !== myEpoch;
    const config = await readHandoffConfigSafe(this.opts.agentDir);
    if (stale()) return { shouldHandoff: false, reason: "交接已取消" };
    if (!config.enabled) return { shouldHandoff: false, reason: "未开启自动交接" };
    const next = parseTaskPlanSnapshot(nextPlan);
    if (!next) throw bad("计划无效");
    const [history, runningSwarmCount] = await Promise.all([this.history(id), this.running(id)]);
    if (stale()) return { shouldHandoff: false, reason: "交接已取消" };
    const incoming = history.handoffIncoming;
    const snap = this.opts.workerPool.getSnapshot(id);
    const gate = checkAutoHandoffGates({
      config,
      prevPlan: parseTaskPlanSnapshot(prevPlan),
      nextPlan: next,
      contextUsage: snap?.contextUsage ?? null,
      currentDepth: incoming?.depth ?? 0,
      handledPhaseKeys: [
        ...(incoming?.handledPhaseKeys ?? []),
        ...(history.handoffOutgoing?.handledPhaseKeys ?? []),
      ],
      baselineDoneStepIds: incoming?.doneStepIds ?? [],
      pendingUiCount: snap?.pendingUiRequests.length ?? 0,
      runningSwarmCount,
      currentStatus: this.getState(id)?.status,
    });
    if (!gate.shouldHandoff) return gate;
    if (this.busy(id) || this.disposed) return { shouldHandoff: false, reason: "交接处理中" };
    const slot = this.initial(id, config, incoming, "auto");
    const { phaseId, phaseTitle, phaseKey, allDoneStepIds, triggerPercent, triggerTokens } = gate.trigger;
    Object.assign(slot, { phaseKey, allDoneStepIds, plan: next });
    const state = this.update(slot, {
      status: "awaiting_commit",
      completedPhaseId: phaseId,
      completedPhaseTitle: phaseTitle,
      triggerPercent,
      triggerTokens,
    });
    return {
      shouldHandoff: true,
      state,
      instruction:
        "已到达自动交接边界。必须暂停，不得开启下一阶段，不再执行其他工具。只汇总当前进度并调用 handoff_commit（mode 为 auto），随后简短汇报并等待切换。",
    };
  }
  private model(id: string, h: Awaited<ReturnType<typeof readSessionHistory>>) {
    const snap = this.opts.workerPool.getSnapshot(id);
    const live = snap?.model as { id?: string; provider?: string } | null;
    const modelId = live?.id || h.model;
    const provider = live?.provider || h.provider;
    const model =
      isOrchestratorModel(live) || (!live?.id && h.model === "orchestrator")
        ? "orchestrator/orchestrator"
        : modelId && provider
          ? provider + "/" + modelId
          : modelId || undefined;
    return { model, thinkingLevel: snap?.thinkingLevel || h.thinkingLevel || undefined };
  }
  async commitHandoff(input: HandoffPayload & { sessionId: string; mode?: "auto" | "manual" }) {
    const { sessionId: id, mode } = input;
    if (this.busy(id)) throw conflict();
    const myEpoch = this.epoch(id);
    const { agentDir, uploadsService } = this.opts;
    const { cwd } = this.session(id);
    for (const value of [
      input.summary,
      input.completedWork,
      input.decisionsAndPitfalls,
      input.verificationStatus,
      input.nextInstructions,
    ])
      if (typeof value !== "string" || !value.trim()) throw bad("交接内容不完整");
    if (mode !== undefined && mode !== "manual" && mode !== "auto") throw bad("交接模式无效");
    const previous = this.slots.get(id);
    const auto = previous?.state.status === "awaiting_commit";
    if (
      this.disposed ||
      (!auto && (mode === "auto" || this.manual.get(id) !== myEpoch)) ||
      ["committed", "countdown", "rolling_over"].includes(previous?.state.status ?? "")
    )
      throw conflict();
    const write = async () => {
      const [h, config, branch, head, status, uploads, budget] = await Promise.all([
        this.history(id),
        readHandoffConfigSafe(agentDir),
        git(cwd, "branch", "--show-current"),
        git(cwd, "rev-parse", "HEAD"),
        git(cwd, "status", "--short"),
        uploadsService.listSessionUploads(id),
        readImageBudgetConfig(agentDir),
      ]);
      const slot = auto ? previous : this.initial(id, config, h.handoffIncoming, "manual");
      const { chainId, depth } = slot.state;
      if (![id, chainId].every((v) => /^[a-zA-Z0-9_-]+$/.test(v))) throw bad("交接标识无效");
      const plan = latestSnapshot(
        latestSnapshot(slot.plan, this.opts.workerPool.getSnapshot(id)?.latestPlan ?? null),
        h.latestPlan ?? null,
      );
      const pinned = [...getPinnedForSession(budget, id)].map(
        (k) => uploads.find((u) => u.id === k || id + "/" + u.id === k)?.path ?? k,
      );
      const md = buildHandoffMarkdown(input, {
        plan,
        branch,
        head,
        status,
        uploads,
        pinned,
        ...this.model(id, h),
      });
      const root = join(agentDir, "handoffs");
      const handoffFilePath = await validateWorkspaceSyncTarget(
        agentDir,
        "handoffs/" + chainId + "/step-" + (depth + 1) + "-" + id + ".md",
      );
      let workspaceSyncSkippedReason: string | undefined,
        workspaceSyncPath: string | null = null;
      if (config.syncWorkspaceFile) {
        if (readPermissionConfigCached(agentDir).mode === "read_only")
          workspaceSyncSkippedReason = "只读模式已跳过工作区同步";
        else workspaceSyncPath = await validateWorkspaceSyncTarget(cwd, config.workspaceFilePath);
      }
      const check = () => {
        if (this.disposed || this.epoch(id) !== myEpoch || (auto && slot.state.status !== "awaiting_commit"))
          throw conflict();
      };
      check();
      await atomicHandoffWrite(handoffFilePath, md);
      check();
      await atomicHandoffWrite(join(root, chainId + ".md"), md);
      if (workspaceSyncPath) {
        check();
        if (readPermissionConfigCached(agentDir).mode === "read_only") {
          workspaceSyncPath = null;
          workspaceSyncSkippedReason = "只读模式已跳过工作区同步";
        } else await atomicWriteWorkspaceFile(cwd, config.workspaceFilePath, md);
      }
      check();
      this.manual.delete(id);
      slot.plan = plan;
      slot.allDoneStepIds = doneIds(plan);
      const state = this.update(slot, {
        status: "committed",
        summary: input.summary,
        handoffFilePath,
        workspaceSyncPath,
        countdownSec: config.countdownSec,
      });
      return { state, handoffFilePath, workspaceSyncPath, workspaceSyncSkippedReason };
    };
    const commit = write();
    this.inFlightCommit.set(id, commit);
    try {
      return await commit;
    } finally {
      this.inFlightCommit.delete(id);
    }
  }
  async onAgentSettled(id: string, { aborted }: { aborted: boolean }) {
    const slot = this.slots.get(id);
    if (!slot || this.disposed) return;
    if (aborted) {
      if (["awaiting_commit", "committed"].includes(slot.state.status)) this.cancel(id);
      return;
    }
    if (slot.state.status !== "committed") return;
    const config = await readHandoffConfigSafe(this.opts.agentDir);
    if (
      this.disposed ||
      this.slots.get(id) !== slot ||
      slot.state.status !== "committed" ||
      this.inFlightRollover.has(id)
    )
      return;
    const ms = config.countdownSec * 1000;
    if (!ms) return this.executeRollover(id);
    slot.timer = setTimeout(() => void this.executeRollover(id), ms).unref();
    this.update(slot, {
      status: "countdown",
      countdownSec: config.countdownSec,
      executeAt: new Date(Date.now() + ms).toISOString(),
    });
  }
  cancel(id: string) {
    const slot = this.slots.get(id);
    this.epochs.set(id, this.epoch(id) + 1);
    this.manual.delete(id);
    if (
      slot &&
      ["awaiting_commit", "committed", "countdown", "rolling_over", "failed"].includes(slot.state.status)
    ) {
      clearTimeout(slot.timer);
      this.update(slot, { status: "cancelled", executeAt: null });
    }
    return this.getState(id);
  }
  async cancelAsync(id: string) {
    this.cancel(id);
    await this.inFlightCommit.get(id)?.catch(() => undefined);
    return this.getState(id);
  }
  onUserInterrupt(id: string) {
    this.cancel(id);
  }
  async proceedNow(id: string) {
    await this.executeRollover(id);
    return this.getState(id);
  }
  async executeRollover(id: string): Promise<void> {
    if (this.busy(id)) throw conflict();
    const slot = this.slots.get(id);
    if (
      this.disposed ||
      !slot?.state.handoffFilePath ||
      !["committed", "countdown", "failed"].includes(slot.state.status)
    )
      return;
    clearTimeout(slot.timer);
    const myEpoch = this.epoch(id);
    const active = () => !this.disposed && this.epoch(id) === myEpoch;
    this.inFlightRollover.add(id);
    try {
      this.update(slot, { status: "rolling_over", executeAt: null, errorMessage: null });
      await this.rollover(slot, active);
    } catch (error) {
      if (active())
        this.update(slot, {
          status: "failed",
          errorMessage: String(error instanceof Error ? error.message : error),
          executeAt: null,
        });
    } finally {
      this.inFlightRollover.delete(id);
    }
  }
  private async rollover(slot: SessionHandoffSlot, active: () => boolean) {
    const { sessionIndex, workerPool, ensureWorkerForSession } = this.opts;
    const state = slot.state;
    const { sourceSessionId: id, chainId, handoffFilePath } = state;
    const source = this.session(id);
    const [history, md, running] = await Promise.all([
      this.history(id),
      readFile(handoffFilePath!, "utf8"),
      this.running(id),
    ]);
    const snap = workerPool.getSnapshot(id);
    if (!active()) return;
    if (
      running ||
      snap?.pendingUiRequests.length ||
      snap?.isStreaming ||
      snap?.isCompacting ||
      (snap && workerPool.getWorkerStatus(id) !== "idle")
    )
      throw conflict();
    const depth = state.depth + 1;
    const plan = latestSnapshot(
      latestSnapshot(slot.plan, snap?.latestPlan ?? null),
      history.latestPlan ?? null,
    );
    const link = {
      chainId,
      depth,
      handoffFilePath: handoffFilePath!,
      workspaceSyncPath: state.workspaceSyncPath,
      completedPhaseTitle: state.completedPhaseTitle,
      summary: state.summary,
      doneStepIds: plan ? doneIds(plan) : slot.allDoneStepIds,
      handledPhaseKeys: [...new Set([...slot.handledPhaseKeys, ...(slot.phaseKey ? [slot.phaseKey] : [])])],
      createdAt: now(),
    };

    const model = this.model(id, history);
    if (workerPool.hasWorker(id)) {
      if (workerPool.getWorkerStatus(id) !== "idle") throw conflict();
      await workerPool.stopWorker(id, "handoff");
    }
    if (!active()) return;
    if (await this.running(id)) throw conflict();
    if (!active()) return;
    const current = workerPool.getSnapshot(id);
    if (
      current?.pendingUiRequests.length ||
      current?.isStreaming ||
      current?.isCompacting ||
      workerPool.hasWorker(id)
    )
      throw conflict();
    let target = state.targetSessionId ? this.session(state.targetSessionId) : null;
    const createdTarget = !target;
    const cleanupDraft = async (targetId: string) => {
      if (!createdTarget) return;
      if (workerPool.hasWorker(targetId)) await workerPool.stopWorker(targetId, "handoff_cancel");
      await sessionIndex.deleteSession(targetId);
      if (slot.state.targetSessionId === targetId)
        this.update(slot, { targetSessionId: null, targetTitle: null });
    };
    if (!target) {
      target = await sessionIndex.createSessionDraft({
        cwd: source.cwd,
        title: deriveRolloverTitle(source.title, depth),
        parentSession: id,
        ...model,
        initialPlan: plan,
        incomingHandoff: { ...link, direction: "incoming", sessionId: id, title: source.title },
      });
      if (!active()) return cleanupDraft(target.id);
      slot.state = { ...slot.state, targetSessionId: target.id, targetTitle: target.title };
    } else if (!slot.sent) {
      // RPC 超时不代表指令未送达，重试前先查运行状态和已落盘的用户消息。
      const snapshot = workerPool.getSnapshot(target.id);
      if (snapshot?.isStreaming || snapshot?.isCompacting ||
          (await this.history(target.id)).messages.some(message => message.role === "user"))
        slot.sent = true;
      if (!active()) return;
    }
    if (!slot.sent) {
      await ensureWorkerForSession(target.id);
      if (!active()) return cleanupDraft(target.id);
      await this.opts.sendContinuation(
        target.id,
        buildContinuationPrompt(md, { sourceSessionId: id, depth }),
        active,
      );
      slot.sent = true;
    }
    // 已发送的指令不可重发，重试时仅补记谱系和索引。
    if (history.handoffOutgoing?.sessionId !== target.id)
      await appendSessionCustomEntry(source.filePath, HANDOFF_CUSTOM_ENTRY_TYPE, {
        ...link,
        direction: "outgoing",
        sessionId: target.id,
        title: target.title,
      });
    const sessions = await Promise.all([
      sessionIndex.refreshSession(id),
      sessionIndex.refreshSession(target.id),
    ]);
    for (const session of sessions) if (session) this.emit("sessionUpdated", session);
    if (active()) this.update(slot, { status: "completed" });
  }
  dispose() {
    this.disposed = true;
    for (const slot of this.slots.values()) clearTimeout(slot.timer);
  }
}
