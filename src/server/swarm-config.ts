import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type {
  SwarmAvailableModel,
  SwarmGuardrailConfig as Config,
  SwarmGuardrailUpdateRequest,
} from "../shared/swarm.js";

export const getSwarmConfigPath = (dir: string) => path.resolve(dir, "webui-swarm.json");
const defaults: Config = {
  blockedModels: [],
  allowedExtensions: [],
  roleModelPreferences: {},
  maxConcurrencyByTier: { low: 2, standard: 3, high: 4 },
  idleReapSec: 30,
  allowWorktree: true,
};
const cache = new Map<string, { stamp: string; value: Config }>();
export function clearSwarmConfigCache() {
  cache.clear();
}
function record(x: unknown) {
  return !!x && typeof x === "object" && !Array.isArray(x);
}
function merge(base: Config, x: SwarmGuardrailUpdateRequest): Config {
  const invalid = () => {
    throw Error("协同配置无效，请检查配置文件");
  };
  if (!record(x) || Object.keys(x).some((k) => !Object.hasOwn(defaults, k))) return invalid();
  const { blockedModels, allowedExtensions, roleModelPreferences, idleReapSec, allowWorktree } = { ...base, ...x };
  const tiers = { ...base.maxConcurrencyByTier, ...x.maxConcurrencyByTier };
  if (
    !Array.isArray(blockedModels) ||
    !Array.isArray(allowedExtensions) ||
    !record(roleModelPreferences) ||
    [...blockedModels, ...allowedExtensions, ...Object.values(roleModelPreferences)].some(
      (v) => typeof v !== "string" || !v.trim(),
    ) ||
    typeof allowWorktree !== "boolean" ||
    !Number.isInteger(idleReapSec) ||
    idleReapSec < 5 ||
    idleReapSec > 300 ||
    ("maxConcurrencyByTier" in x && !record(x.maxConcurrencyByTier)) ||
    Object.keys(tiers).length !== 3 ||
    Object.values(tiers).some((n) => !Number.isSafeInteger(n) || n < 1)
  )
    return invalid();
  const dedupedAllowed = [...new Set(allowedExtensions.map((v) => v.trim()))];
  return structuredClone({
    blockedModels,
    allowedExtensions: dedupedAllowed,
    roleModelPreferences,
    idleReapSec,
    allowWorktree,
    maxConcurrencyByTier: tiers,
  });
}
function read(dir: string, cached = false) {
  const file = getSwarmConfigPath(dir),
    stat = fs.statSync(file, { throwIfNoEntry: false });
  if (!stat) return structuredClone(defaults);
  const stamp = [stat.ino, stat.mtimeMs, stat.ctimeMs, stat.size].join(":"),
    hit = cache.get(file);
  if (cached && hit?.stamp === stamp) return structuredClone(hit.value);
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    throw Error("协同配置文件损坏，拒绝覆盖");
  }
  const value = merge(defaults, raw);
  cache.set(file, { stamp, value });
  return structuredClone(value);
}
export const readSwarmConfigCached = (dir: string) => read(dir, true);
export async function readSwarmConfig(dir: string) {
  return read(dir);
}
export function atomicSwarmWrite(file: string, value: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = file + "." + randomUUID();
  try {
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600, flag: "wx" });
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}
export async function writeSwarmConfig(dir: string, patch: SwarmGuardrailUpdateRequest) {
  const value = merge(read(dir), patch);
  atomicSwarmWrite(getSwarmConfigPath(dir), value);
  cache.delete(getSwarmConfigPath(dir));
  return value;
}
export function isModelBlocked(
  ref: string,
  patterns: readonly string[],
  id = ref.slice(ref.indexOf("/") + 1),
) {
  return patterns.some((pattern) => {
    const parts = pattern.trim().toLowerCase().split("*");
    return [ref, id].some((key) => {
      const s = key.toLowerCase();
      if (parts.length === 1) return s === parts[0];
      const first = parts[0],
        last = parts.at(-1)!;
      if (!s.startsWith(first) || !s.endsWith(last)) return false;
      let pos = first.length;
      for (const p of parts.slice(1, -1)) {
        const i = s.indexOf(p, pos);
        if (i < 0) return false;
        pos = i + p.length;
      }
      return pos <= s.length - last.length;
    });
  });
}
export async function listAvailableSwarmModels(dir: string, config: Config): Promise<SwarmAvailableModel[]> {
  const file = path.join(dir, "models.json");
  if (!fs.existsSync(file)) return [];
  const out: SwarmAvailableModel[] = [];
  const providers: Record<string, { models?: SwarmAvailableModel[] }> =
    JSON.parse(fs.readFileSync(file, "utf8")).providers ?? {};
  for (const [provider, p] of Object.entries(providers))
    for (const m of p.models ?? []) {
      const id = m.id,
        ref = provider ? provider + "/" + id : id;
      if (typeof id !== "string" || !id || isModelBlocked(ref, config.blockedModels, id)) continue;
      out.push({
        ref,
        id,
        provider,
        name: typeof m.name === "string" ? m.name : id,
        reasoning: m.reasoning === true,
        contextWindow: Number.isFinite(m.contextWindow) ? m.contextWindow : null,
        input: Array.isArray(m.input) ? m.input.filter((v) => v === "text" || v === "image") : ["text"],
      });
    }
  return out;
}
