import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type {
  CompactionSettings,
  CompactionConfigResponse,
  CompactionConfigUpdateRequest,
} from "../shared/system.js";
import { ServerApiError } from "./path-guard.js";

export const DEFAULT_COMPACTION_SETTINGS: CompactionSettings = {
  enabled: true,
  reserveTokens: 16384,
  keepRecentTokens: 20000,
};

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function validate(value: unknown, patch: boolean): asserts value is CompactionConfigUpdateRequest {
  if (!object(value)) throw new ServerApiError("BAD_REQUEST", "压缩配置必须是对象", 400);
  for (const [key, v] of Object.entries(value)) {
    if (
      key === "enabled"
        ? typeof v !== "boolean"
        : key === "reserveTokens" || key === "keepRecentTokens"
          ? typeof v !== "number" || !Number.isSafeInteger(v) || v < 0 || (patch && v > 2_000_000)
          : patch
    )
      throw new ServerApiError("BAD_REQUEST", "压缩配置字段或取值无效", 400);
  }
}
function load(file: string) {
  let root: unknown;
  try {
    root = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!object(root)) throw Error();
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT")
      throw new ServerApiError("BAD_REQUEST", "settings.json 格式损坏，无法读取压缩配置", 400);
    root = {};
  }
  const settings = root as Record<string, unknown>;
  const compaction = settings.compaction === undefined ? {} : settings.compaction;
  validate(compaction, false);
  return { settings, compaction };
}
export function readCompactionConfig(agentDir: string): CompactionConfigResponse {
  const { compaction } = load(path.join(agentDir, "settings.json"));
  const { enabled, reserveTokens, keepRecentTokens } = { ...DEFAULT_COMPACTION_SETTINGS, ...compaction };
  return { enabled, reserveTokens, keepRecentTokens, defaults: DEFAULT_COMPACTION_SETTINGS };
}
export function writeCompactionConfig(
  agentDir: string,
  patch: CompactionConfigUpdateRequest,
): CompactionConfigResponse {
  validate(patch, true);
  const file = path.join(agentDir, "settings.json");
  const { settings, compaction } = load(file);
  settings.compaction = { ...compaction, ...patch };
  fs.mkdirSync(agentDir, { recursive: true });
  const tmp = file + "." + randomUUID();
  const mode = fs.statSync(file, { throwIfNoEntry: false })?.mode;
  try {
    fs.writeFileSync(tmp, JSON.stringify(settings, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    if (mode !== undefined) fs.chmodSync(tmp, mode & 0o777);
    fs.renameSync(tmp, file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  return readCompactionConfig(agentDir);
}
