import { EventEmitter } from "node:events";
import { get as httpGet } from "node:http";
import type { PathGuard } from "./path-guard.js";
import { evaluateToolCallPermission, readPermissionConfig } from "./permission-guard.js";
import { COMPUTE_PROBE_PRESETS, isPureComputeProbePreset, resolveComputeProbePreset } from "./compute-probe-presets.js";
export * from "./compute-probe-presets.js";
import { discoverProbes, gpuRows, type DiscoveryOptions } from "./compute-probe-discovery.js";
import * as fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { ComputeProbeConfig, ComputeProbeSnapshot, ComputeProbeActionResponse } from "../shared/jobs.js";
import { ServerApiError } from "./path-guard.js";
import { runCommand, cleanOutput } from "./managed-command.js";
function safeProbeText(value: string) {
  if (/-----((BEGIN|END) [^\n]*PRIVATE KEY)-----/.test(value)) return "已隐藏敏感内容";
  return cleanOutput(value, 32768);
}

export function inferProbeHint(input: {
  ok: boolean;
  exitCode: number | null;
  error: string | null;
  output: string;
  command: string;
}): string | null {
  if (input.ok) return null;
  const combined = `${input.error ?? ""}\n${input.output ?? ""}`;
  if (input.error === "命令超时" || /\b(timed?\s*out|ETIMEDOUT)\b/i.test(combined)) {
    return "连接或探测超时，请检查远端网络、代理或适当调大超时秒数";
  }
  if (
    input.exitCode === 127 ||
    /\b(command not found|not recognized as an internal or external command|ENOENT)\b/i.test(combined)
  ) {
    return "本机未找到检测命令，请确认已安装对应工具并在 PATH 中";
  }
  if (
    (/127\.0\.0\.1:8188|localhost:8188/i.test(input.command) ||
      /127\.0\.0\.1:8188|localhost:8188/i.test(combined)) &&
    (input.exitCode === 7 || /\b(Connection refused|Failed to connect|ECONNREFUSED)\b/i.test(combined))
  ) {
    return "本地 ComfyUI 未启动或端口未监听，请先启动服务后再检测";
  }
  if (
    /\b(401|403|Reauthentication|invalid_grant|unauthorized|unauthenticated)\b/i.test(combined) ||
    /\b(ADC|credentials?)\b/i.test(combined)
  ) {
    return "远端账号授权已失效，请在终端重新登录后重试";
  }
  if (
    /\b(502|503|504|429|quota|exhausted|rate limit|too many requests|no gpu|unavailable)\b/i.test(combined)
  ) {
    return "远端算力池暂不可用或配额受限，请稍后重试或切换机型";
  }
  if (
    /\b(Permission denied|Host key verification|Could not resolve hostname|Connection reset by peer)\b/i.test(
      combined,
    ) ||
    (/^\s*ssh\b/i.test(input.command) && input.exitCode === 255)
  ) {
    return "SSH 认证失败或目标主机不可达，请检查免密配置与网络连通性";
  }
  if (/\b(NVIDIA-SMI has failed|Failed to initialize NVML)\b/i.test(combined)) {
    return "GPU 驱动或 NVML 异常，请检查显卡驱动与容器映射";
  }
  return null;
}

function fetchLocalComfyQueue(url = "http://127.0.0.1:8188/queue"): Promise<{ running: number; pending: number } | null> {
  return new Promise((resolve) => {
    const req = httpGet(
      url,
      { agent: false, signal: AbortSignal.timeout(1200) },
      (res) => {
        if (res.statusCode !== 200) {
          res.destroy();
          resolve(null);
          return;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        res.on("data", (chunk: Buffer) => {
          total += chunk.length;
          if (total > 256 * 1024) {
            res.destroy();
            resolve(null);
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          try {
            const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
            if (Array.isArray(parsed?.queue_running) && Array.isArray(parsed?.queue_pending)) {
              resolve({ running: parsed.queue_running.length, pending: parsed.queue_pending.length });
              return;
            }
          } catch {
            /* 静默回退 */
          }
          resolve(null);
        });
        res.on("error", () => resolve(null));
      },
    );
    req.on("error", () => resolve(null));
  });
}
const invalid = () => new ServerApiError("BAD_REQUEST", "算力探针配置无效", 400);
const defaults: ComputeProbeConfig = {
  enabled: false,
  label: "",
  statusCommand: "",
  stopCommand: "",
  timeoutSec: 30,
  updatedAt: null,
};
export class ComputeProbeService extends EventEmitter {
  private file: string;
  private snapshots = new Map<string, ComputeProbeSnapshot>();
  private inFlight = new Map<string, ReturnType<typeof runCommand>>();
  private closed = false;
  constructor(private readonly options: { agentDir: string } & DiscoveryOptions) {
    super();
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
      stored = this.read()[cwd] ?? defaults;
    const config = {
      ...stored, label: safeProbeText(stored.label),
      statusCommand: safeProbeText(stored.statusCommand), stopCommand: safeProbeText(stored.stopCommand),
    };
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
      hint: null,
      activeCount: null,
    };
  }
  private checkLock(cwd: string) {
    if (this.closed || this.inFlight.has(cwd)) throw new ServerApiError("CONFLICT", "探针忙碌或已关闭", 409);
  }
  discover(dir: string) {
    return discoverProbes(path.resolve(dir), this.options);
  }
  async handleInternalAction(payload: Record<string, unknown>, opts: { pathGuard: PathGuard; agentDir: string }) {
    if (!payload || typeof payload !== "object") throw invalid();
    const { action } = payload;
    const forbidden = (message: string) => new ServerApiError("FORBIDDEN_PATH", message, 403);
    if (action === "stop") throw forbidden("仅允许用户手动确认停机");
    const cwd = await opts.pathGuard.assertAllowedWorkspace(payload.cwd as string);
    if (action === "discover") return this.discover(cwd);
    if (action === "status") return this.getSnapshot(cwd);
    if (action === "check") return this.runCheck(cwd);
    if (action !== "configure") throw invalid();
    const p = (payload.params ?? payload) as Record<string, unknown>;
    if (!p || typeof p !== "object" || Array.isArray(p)) throw invalid();
    const mode = readPermissionConfig(opts.agentDir).mode;
    const decision = evaluateToolCallPermission({
      mode, agentDir: opts.agentDir, cwd, toolName: "compute_probe", args: { ...p, action }, interactive: false,
    });
    if (decision.decision !== "allow") throw forbidden(decision.reason ?? "不允许配置算力探针");
    if (p.presetId != null && p.presetId !== "" && !resolveComputeProbePreset(p.presetId)) throw invalid();
    const pure = isPureComputeProbePreset(p);
    if (!pure && p.userConfirmed !== true) throw forbidden("自定义探针命令需要用户确认");
    // 自定义配置仅执行确认过的命令，不继承旧配置中未展示的命令。
    if (!pure && (typeof p.statusCommand !== "string" || !p.statusCommand.trim())) throw invalid();
    const snapshot = this.saveConfig(cwd, {
      ...defaults, ...p, enabled: (p.enabled ?? true) as boolean,
      presetId: pure ? p.presetId : null,
    });
    if (p.autoCheck === false || !snapshot.config.enabled) return snapshot;
    try {
      return (await this.runCheck(cwd)).snapshot;
    } catch {
      return snapshot;
    }
  }
  saveConfig(dir: string, patch: Partial<ComputeProbeConfig> & { presetId?: unknown }) {
    const cwd = path.resolve(dir);
    this.checkLock(cwd);
    const preset = resolveComputeProbePreset(patch.presetId);
    if (patch.presetId != null && patch.presetId !== "" && !preset) throw invalid();
    if (preset) {
      patch = {
        label: typeof patch.label === "string" && patch.label.trim() ? patch.label : preset.label,
        timeoutSec: patch.timeoutSec !== undefined ? patch.timeoutSec : preset.timeoutSec,
        enabled: patch.enabled ?? true,
        statusCommand: preset.statusCommand,
        stopCommand: preset.stopCommand,
      };
    }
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
    const snapshot = this.getSnapshot(cwd);
    this.emit("updated", snapshot);
    return snapshot;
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
    const stored = this.read()[cwd] ?? defaults;
    const command = stop ? stored.stopCommand : stored.statusCommand;
    if (!config.enabled || !command.trim()) throw invalid();
    // 忽略 curl 的全局配置与代理，固定请求回环地址。
    const local = command === COMPUTE_PROBE_PRESETS["local-comfyui"].statusCommand;
    const executable = local ? command.replace("curl ", 'curl -q --noproxy "*" ') : command;
    let output = "";
    const start = Date.now(),
      proc = runCommand(cwd, executable, config.timeoutSec, (s) => {
        const bytes = Buffer.from(output + s);
        let start = Math.max(0, bytes.length - 32768);
        while ((bytes[start] & 0xc0) === 0x80) start++;
        output = bytes.toString("utf8", start);
      }, this.options.env);
    this.inFlight.set(cwd, proc);
    try {
      const { code, error } = await proc.done;
      const text = safeProbeText(output).trim(),
        ok = !error && code === 0;
      let summary: string | undefined;
      let count: number | null = null,
        state = text;
      try {
        const obj = JSON.parse(text);
        if (Array.isArray(obj) && !obj.length) count = 0;
        if (Number.isSafeInteger(obj?.activeCount) && obj.activeCount >= 0) count = obj.activeCount;
        if (Array.isArray(obj?.queue_running) && Array.isArray(obj?.queue_pending)) {
          count = obj.queue_running.length;
          summary = `ComfyUI 运行中 ${count} · 排队 ${obj.queue_pending.length}`;
        } else if (obj?.system && Array.isArray(obj.devices)) {
          count = 0;
          summary = "ComfyUI 在线";
          if (local) {
            const queue = await (this.options.probeComfyQueue ?? fetchLocalComfyQueue)();
            if (queue) {
              count = queue.running;
              summary = `ComfyUI 运行中 ${queue.running} · 排队 ${queue.pending}`;
            }
          }
        }
        state = typeof obj === "string" ? obj : typeof obj?.status === "string" ? obj.status : "";
      } catch {}
      const rows = gpuRows(state);
      if (rows.length) {
        count = rows.length;
        summary = `${rows[0][1]} · ${count} 张 GPU · 利用率 ${rows.map(row => row[2] + "%").join("、")}`;
      }
      const status = !ok
        ? "error"
        : rows.length ? (rows.some(row => Number(row[2]) >= 10) ? "active" : "idle")
        : /load average:/i.test(state) ? "idle"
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
      const message = ok ? summary || text.split("\n")[0] || "执行成功" : error === "命令超时" ? error : "探针命令执行失败";
      const hint = inferProbeHint({ ok, exitCode: code, error, output: text, command });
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
        hint,
        activeCount: count,
      };
      this.snapshots.set(cwd, snapshot);
      this.emit("updated", snapshot);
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
