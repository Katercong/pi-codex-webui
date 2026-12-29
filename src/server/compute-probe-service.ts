import * as fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { ComputeProbeConfig, ComputeProbeSnapshot, ComputeProbeActionResponse } from "../shared/jobs.js";
import { ServerApiError } from "./path-guard.js";
import { runCommand, cleanOutput } from "./managed-command.js";
const invalid = () => new ServerApiError("BAD_REQUEST", "算力探针配置无效", 400);
const defaults: ComputeProbeConfig = {
  enabled: false,
  label: "",
  statusCommand: "",
  stopCommand: "",
  timeoutSec: 30,
  updatedAt: null,
};
export class ComputeProbeService {
  private file: string;
  private snapshots = new Map<string, ComputeProbeSnapshot>();
  private inFlight = new Map<string, ReturnType<typeof runCommand>>();
  private closed = false;
  constructor(options: { agentDir: string }) {
    fs.mkdirSync(options.agentDir, { recursive: true });
    this.file = path.join(options.agentDir, "webui-compute-probes.json");
  }
  private read(): Record<string, ComputeProbeConfig> {
    try {
      const data = JSON.parse(fs.readFileSync(this.file, "utf8"));
      if (
        !data ||
        typeof data !== "object" ||
        Array.isArray(data) ||
        Object.values<ComputeProbeConfig>(data).some(
          (v) =>
            !v ||
            typeof v !== "object" ||
            Array.isArray(v) ||
            typeof v.enabled !== "boolean" ||
            ![v.label, v.statusCommand, v.stopCommand].every(
              (x) => typeof x === "string" && !x.includes("\0"),
            ) ||
            !Number.isInteger(v.timeoutSec) ||
            v.timeoutSec < 5 ||
            v.timeoutSec > 300 ||
            (v.updatedAt !== null && typeof v.updatedAt !== "string"),
        )
      )
        throw invalid();
      return data;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return {};
      throw new ServerApiError("BAD_REQUEST", "算力探针配置损坏或无法读取", 400);
    }
  }
  getSnapshot(dir: string): ComputeProbeSnapshot {
    const cwd = path.resolve(dir),
      config = this.read()[cwd] ?? defaults;
    const prev = this.snapshots.get(cwd);
    if (prev && prev.config.updatedAt === config.updatedAt) return prev;
    return {
      cwd,
      config,
      status: config.enabled && config.statusCommand ? "unknown" : "unconfigured",
      summary: null,
      outputTail: null,
      exitCode: null,
      durationMs: null,
      lastCheckedAt: null,
      lastError: null,
      activeCount: null,
    };
  }
  private checkLock(cwd: string) {
    if (this.closed || this.inFlight.has(cwd)) throw new ServerApiError("CONFLICT", "探针忙碌或已关闭", 409);
  }
  saveConfig(dir: string, patch: Partial<ComputeProbeConfig>) {
    const cwd = path.resolve(dir);
    this.checkLock(cwd);
    const data = this.read(),
      { enabled, label, statusCommand, stopCommand, timeoutSec } = { ...defaults, ...data[cwd], ...patch };
    if (
      typeof enabled !== "boolean" ||
      ![label, statusCommand, stopCommand].every((x) => typeof x === "string" && !x.includes("\0")) ||
      !Number.isFinite(timeoutSec)
    )
      throw invalid();
    data[cwd] = {
      enabled,
      label,
      statusCommand,
      stopCommand,
      timeoutSec: Math.min(300, Math.max(5, Math.floor(timeoutSec))),
      updatedAt: new Date().toISOString(),
    };
    const temp = this.file + "." + randomUUID();
    try {
      fs.writeFileSync(temp, JSON.stringify(data, null, 2), { mode: 0o600, flag: "wx" });
      fs.renameSync(temp, this.file);
    } finally {
      fs.rmSync(temp, { force: true });
    }
    this.snapshots.delete(cwd);
    return this.getSnapshot(cwd);
  }
  runCheck(cwd: string) {
    return this.run(cwd, false);
  }
  runStop(cwd: string) {
    return this.run(cwd, true);
  }
  private async run(dir: string, stop: boolean): Promise<ComputeProbeActionResponse> {
    const { cwd, config } = this.getSnapshot(dir);
    this.checkLock(cwd);
    const command = stop ? config.stopCommand : config.statusCommand;
    if (!config.enabled || !command.trim()) throw invalid();
    let output = "";
    const start = Date.now(),
      proc = runCommand(cwd, command, config.timeoutSec, (s) => {
        const bytes = Buffer.from(output + s);
        let start = Math.max(0, bytes.length - 32768);
        while ((bytes[start] & 0xc0) === 0x80) start++;
        output = bytes.toString("utf8", start);
      });
    this.inFlight.set(cwd, proc);
    try {
      const { code, error } = await proc.done;
      const text = cleanOutput(output, 32768).trim(),
        ok = !error && code === 0;
      let count: number | null = null,
        state = text;
      try {
        const obj = JSON.parse(text);
        if (Array.isArray(obj) && !obj.length) count = 0;
        if (Number.isSafeInteger(obj?.activeCount) && obj.activeCount >= 0) count = obj.activeCount;
        state = typeof obj === "string" ? obj : typeof obj?.status === "string" ? obj.status : "";
      } catch {}
      const status = !ok
        ? "error"
        : /\boffline\b/i.test(state)
          ? "offline"
          : count !== null
            ? count > 0
              ? "active"
              : "idle"
            : /\b(idle|0 sessions?|no active|no sessions?|inactive|stopped)\b/i.test(state)
              ? "idle"
              : /\bnot (active|running)\b/i.test(state)
                ? "unknown"
                : /\b(active|running|[1-9]\d* sessions?)\b/i.test(state)
                  ? "active"
                  : "unknown";
      const message = error || text.split("\n")[0] || (ok ? "执行成功" : "执行失败");
      const snapshot: ComputeProbeSnapshot = {
        cwd,
        config,
        status,
        summary: message,
        outputTail: text,
        exitCode: code,
        durationMs: Date.now() - start,
        lastCheckedAt: new Date().toISOString(),
        lastError: ok ? null : message,
        activeCount: count,
      };
      this.snapshots.set(cwd, snapshot);
      return { ok, message, snapshot };
    } finally {
      this.inFlight.delete(cwd);
    }
  }
  async close() {
    this.closed = true;
    await Promise.all(
      [...this.inFlight.values()].map((p) => {
        p.stop();
        return p.done;
      }),
    );
  }
}
