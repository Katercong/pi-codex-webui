import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { MemoryTier, PresetMemoryTier } from "../shared/system.js";
import { ServerApiError } from "./path-guard.js";

export const MIN_CUSTOM_WORKERS = 1;
export const MAX_CUSTOM_WORKERS = 64;
export const MIN_CUSTOM_IDLE_TTL_SEC = 10;
export const MAX_CUSTOM_IDLE_TTL_SEC = 86400;

export type PersistedMemoryPolicy =
  | { memoryTier: PresetMemoryTier }
  | { memoryTier: "custom"; maxWorkers: number; idleTtlSec: number };

export function isPresetMemoryTier(value: unknown): value is PresetMemoryTier {
  return value === "low" || value === "standard" || value === "high";
}

export function isValidMemoryTier(value: unknown): value is MemoryTier {
  return isPresetMemoryTier(value) || value === "custom";
}

export function resolvePresetMemoryTier(tier: MemoryTier, maxWorkers?: number): PresetMemoryTier {
  if (tier !== "custom") return tier;
  if (maxWorkers === undefined) return "standard";
  return maxWorkers <= 2 ? "low" : maxWorkers <= 4 ? "standard" : "high";
}

export function validateMemoryPolicyInput(raw: unknown): PersistedMemoryPolicy {
  if (!raw || typeof raw !== "object" || ![Object.prototype, null].includes(Object.getPrototypeOf(raw))) {
    throw new ServerApiError("BAD_REQUEST", "内存策略必须为对象", 400);
  }
  const { memoryTier, maxWorkers, idleTtlSec } = raw as Record<string, unknown>;
  if (!Object.hasOwn(raw, "memoryTier") || !isValidMemoryTier(memoryTier)) {
    throw new ServerApiError("BAD_REQUEST", "无效的内存档位", 400);
  }
  const allowed = memoryTier === "custom" ? ["memoryTier", "maxWorkers", "idleTtlSec"] : ["memoryTier"];
  if (Reflect.ownKeys(raw).some(key => typeof key !== "string" || !allowed.includes(key))) {
    throw new ServerApiError("BAD_REQUEST", "内存策略包含不支持的字段", 400);
  }
  if (memoryTier !== "custom") return { memoryTier };
  if (typeof maxWorkers !== "number" || !Number.isSafeInteger(maxWorkers) ||
      maxWorkers < MIN_CUSTOM_WORKERS || maxWorkers > MAX_CUSTOM_WORKERS) {
    throw new ServerApiError("BAD_REQUEST", "Worker 数量须为 1 至 64 的整数", 400);
  }
  if (typeof idleTtlSec !== "number" || !Number.isSafeInteger(idleTtlSec) ||
      idleTtlSec < MIN_CUSTOM_IDLE_TTL_SEC || idleTtlSec > MAX_CUSTOM_IDLE_TTL_SEC) {
    throw new ServerApiError("BAD_REQUEST", "空闲回收时间须为 10 至 86400 秒的整数", 400);
  }
  return { memoryTier, maxWorkers, idleTtlSec };
}

const configPath = (dir: string) => join(dir, "webui-memory-policy.json");

export function readMemoryPolicyConfigStrict(agentDir: string): PersistedMemoryPolicy | null {
  try {
    return validateMemoryPolicyInput(JSON.parse(readFileSync(configPath(agentDir), "utf8")));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw new ServerApiError("BAD_REQUEST", "内存策略配置文件损坏，拒绝覆盖", 400);
  }
}

export function readMemoryPolicyConfigSync(agentDir: string): PersistedMemoryPolicy | null {
  try {
    return readMemoryPolicyConfigStrict(agentDir);
  } catch {
    return null;
  }
}

export async function writeMemoryPolicyConfig(agentDir: string, input: unknown): Promise<PersistedMemoryPolicy> {
  readMemoryPolicyConfigStrict(agentDir);
  const policy = validateMemoryPolicyInput(input);
  await mkdir(agentDir, { recursive: true });
  const file = configPath(agentDir);
  const tmp = file + "." + randomUUID() + ".tmp";
  try {
    await writeFile(tmp, JSON.stringify(policy, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    await rename(tmp, file);
  } finally {
    await unlink(tmp).catch(() => {});
  }
  return policy;
}
