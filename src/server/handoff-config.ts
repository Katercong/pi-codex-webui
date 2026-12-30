import * as fs from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import {
  DEFAULT_AUTO_HANDOFF_CONFIG as defaults,
  type AutoHandoffConfig,
  type AutoHandoffConfigResponse,
} from "../shared/handoff.js";
import { ServerApiError } from "./path-guard.js";

const invalid = (field: string) => new ServerApiError("BAD_REQUEST", "自动交接配置无效 " + field, 400);
export function validateWorkspaceFilePath(value: unknown) {
  if (typeof value !== "string" || /[\x00-\x1f\x7f-\x9f]/.test(value)) throw invalid("workspaceFilePath");
  const rel = value.trim().replaceAll("\\", "/");
  if (
    !rel ||
    rel.length > 160 ||
    rel.startsWith("/") ||
    rel.includes("~") ||
    rel.split("/").some((s) => s === ".." || /^\.git|^[a-z]:/i.test(s)) ||
    ["", "."].includes(rel.split("/").at(-1)!)
  )
    throw invalid("workspaceFilePath");
  return rel;
}
const ranges = {
  thresholdPercent: [30, 95],
  minTokens: [0, 500000],
  maxAutoHandoffs: [1, 10],
  countdownSec: [0, 30],
} as const;
function validate(raw: unknown, base: AutoHandoffConfig): AutoHandoffConfig {
  if (
    !raw ||
    typeof raw !== "object" ||
    Array.isArray(raw) ||
    Object.keys(raw).some((k) => !Object.hasOwn(defaults, k))
  )
    throw invalid("字段");
  const config = { ...base, ...raw };
  for (const key of Object.keys(ranges) as (keyof typeof ranges)[]) {
    const [min, max] = ranges[key],
      value = config[key];
    if (!Number.isInteger(value) || value < min || value > max) throw invalid(key);
  }
  if (typeof config.enabled !== "boolean" || typeof config.syncWorkspaceFile !== "boolean") throw invalid("开关");
  config.workspaceFilePath = validateWorkspaceFilePath(config.workspaceFilePath);
  return config;
}
export async function atomicHandoffWrite(file: string, data: string) {
  await fs.mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = join(dirname(file), "." + randomUUID() + ".tmp");
  const handle = await fs.open(tmp, "wx", 0o600);
  try {
    try {
      await handle.writeFile(data);
    } finally {
      await handle.close();
    }
    await fs.rename(tmp, file);
  } finally {
    await fs.unlink(tmp).catch(() => {});
  }
}
const file = (dir: string) => join(dir, "webui-handoff.json");
export async function readHandoffConfig(dir: string): Promise<AutoHandoffConfigResponse> {
  let text: string;
  try {
    text = await fs.readFile(file(dir), "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { ...defaults, defaults: { ...defaults } };
    throw e;
  }
  try {
    return { ...validate(JSON.parse(text), defaults), defaults: { ...defaults } };
  } catch {
    throw new ServerApiError("BAD_REQUEST", "自动交接配置文件损坏，拒绝覆盖", 400);
  }
}
export async function readHandoffConfigSafe(dir: string) {
  try {
    return await readHandoffConfig(dir);
  } catch {
    return { ...defaults, defaults: { ...defaults } };
  }
}
export async function writeHandoffConfig(dir: string, patch: unknown) {
  const { defaults: initial, ...current } = await readHandoffConfig(dir);
  const config = validate(patch, current);
  await atomicHandoffWrite(file(dir), JSON.stringify(config, null, 2) + "\n");
  return { ...config, defaults: initial };
}
