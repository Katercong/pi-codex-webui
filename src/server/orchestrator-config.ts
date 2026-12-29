import fs from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import type {
  OrchestratorConfig,
  OrchestratorRoleModel,
} from "../shared/orchestrator.js";
import { ServerApiError } from "./path-guard.js";
const file = (dir: string) => join(dir, "webui-orchestrator.json");
const empty = (): OrchestratorConfig => ({ planner: null, executor: null });
function invalid(): never {
  throw new ServerApiError(
    "BAD_REQUEST",
    "Orchestrator 配置无效，请检查主模、底模和思考档位",
    400,
  );
}
function role(value: unknown): OrchestratorRoleModel | null {
  if (value === null) return null;
  if (!value || typeof value !== "object") return invalid();
  const { provider, modelId, thinkingLevel } = value as OrchestratorRoleModel;
  for (const id of [provider, modelId])
    if (typeof id !== "string" || !id.trim() || id.trim() === "orchestrator")
      invalid();
  if (!["off", "low", "medium", "high"].includes(thinkingLevel)) invalid();
  return { provider: provider.trim(), modelId: modelId.trim(), thinkingLevel };
}
function validate(
  value: unknown,
  base?: OrchestratorConfig,
): OrchestratorConfig {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    Object.keys(value).some((k) => k !== "planner" && k !== "executor")
  )
    invalid();
  const data = { ...base, ...value };
  return { planner: role(data.planner), executor: role(data.executor) };
}
export function readOrchestratorConfig(dir: string): OrchestratorConfig {
  try {
    return validate(JSON.parse(fs.readFileSync(file(dir), "utf8")));
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return empty();
    if (e instanceof SyntaxError) invalid();
    throw e;
  }
}
const cache = new Map<string, { key: string; config: OrchestratorConfig }>();
export function readOrchestratorConfigCached(dir: string): OrchestratorConfig {
  try {
    const s = fs.statSync(file(dir)),
      key = [s.ino, s.mtimeMs, s.size, s.ctimeMs].join(":");
    let hit = cache.get(dir);
    if (hit?.key !== key) {
      hit = { key, config: readOrchestratorConfig(dir) };
      cache.set(dir, hit);
    }
    return structuredClone(hit.config);
  } catch {
    return empty();
  }
}
export function writeOrchestratorConfig(dir: string, patch: unknown) {
  const next = validate(patch, readOrchestratorConfig(dir));
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const tmp = file(dir) + "." + randomUUID();
  try {
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + "\n", {
      flag: "wx",
      mode: 0o600,
    });
    fs.renameSync(tmp, file(dir));
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  return next;
}
