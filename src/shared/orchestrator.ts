import type { ThinkingLevel } from "./session.js";
export const ORCHESTRATOR_PROVIDER_ID = "orchestrator";
export const ORCHESTRATOR_MODEL_ID = "orchestrator";
export const ORCHESTRATOR_MODEL_REF = "orchestrator/orchestrator";
export type OrchestratorPhase = "plan" | "execute" | "review";
export type OrchestratorRole = "planner" | "executor";
export type OrchestratorRoleModel = {
  provider: string;
  modelId: string;
  thinkingLevel: ThinkingLevel;
};
export type OrchestratorConfig = {
  planner: OrchestratorRoleModel | null;
  executor: OrchestratorRoleModel | null;
};
export type OrchestratorConfigUpdateRequest = Partial<OrchestratorConfig>;
export type OrchestratorRuntimeState = {
  phase: OrchestratorPhase;
  activeRole: OrchestratorRole;
  activeProvider: string | null;
  activeModelId: string | null;
  handoffCount: number;
};
export function parseOrchestratorRuntimeState(
  raw: unknown,
): OrchestratorRuntimeState | null {
  if (!raw || typeof raw !== "object") return null;
  const { phase, activeRole, activeProvider, activeModelId, handoffCount } =
    raw as Record<string, unknown>;
  const valid = (x: unknown): x is string | null =>
    x === null || (typeof x === "string" && !!x.trim());
  if (
    (phase !== "plan" && phase !== "execute" && phase !== "review") ||
    (activeRole !== "planner" && activeRole !== "executor") ||
    activeRole !== (phase === "execute" ? "executor" : "planner") ||
    !valid(activeProvider) ||
    !valid(activeModelId) ||
    typeof handoffCount !== "number" ||
    !Number.isSafeInteger(handoffCount) ||
    handoffCount < 0
  )
    return null;
  return { phase, activeRole, activeProvider, activeModelId, handoffCount };
}
