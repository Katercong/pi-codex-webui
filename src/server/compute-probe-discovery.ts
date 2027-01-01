import { constants, promises as fs } from "node:fs";
import { execFile } from "node:child_process";
import { get } from "node:http";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { ComputeProbeCandidate, ComputeProbeDiscoverResponse, ComputeProbePresetId } from "../shared/jobs.js";
import { COMPUTE_PROBE_PRESETS as presets } from "./compute-probe-presets.js";

export interface DiscoveryOptions {
  env?: NodeJS.ProcessEnv;
  sshConfigPath?: string;
  probeGpu?: () => Promise<string>;
  probeComfyUI?: () => Promise<boolean>;
  probeComfyQueue?: () => Promise<{ running: number; pending: number } | null>;
}

export function gpuRows(text: string) {
  return text.split(/\r?\n/).map(line => line.match(/^\s*([^,]+),\s*(\d+)%\s*,\s*\d+\s*MiB,\s*\d+\s*MiB\s*$/i))
    .filter((m): m is RegExpMatchArray => !!m);
}

async function executable(name: string, env: NodeJS.ProcessEnv) {
  for (const dir of (env.PATH || "").split(path.delimiter)) {
    if (!path.isAbsolute(dir)) continue;
    const file = path.join(dir, process.platform === "win32" ? name + ".exe" : name);
    try {
      await fs.access(file, constants.X_OK);
      if ((await fs.stat(file)).isFile()) return file;
    } catch { /* 继续查找 */ }
  }
}

function comfyOnline() {
  return new Promise<boolean>(resolve => {
    const req = get("http://127.0.0.1:8188/system_stats", {
      agent: false, signal: AbortSignal.timeout(1400),
    }, res => {
      resolve(res.statusCode === 200);
      res.destroy();
    });
    req.on("error", () => resolve(false));
  });
}

async function builtIn(id: ComputeProbePresetId, options: DiscoveryOptions): Promise<ComputeProbeCandidate[]> {
  const env = options.env ?? process.env;
  let summary = "已检测到 Colab 工具";
  if (id === "local-comfyui") {
    if (!await (options.probeComfyUI ?? comfyOnline)()) return [];
    summary = "ComfyUI 在线";
  } else {
    const file = await executable(id === "local-gpu" ? "nvidia-smi" : id, env);
    if (!file) return [];
    if (id === "local-gpu") {
      const stdout = options.probeGpu ? await options.probeGpu() : (await promisify(execFile)(file, presets[id].statusCommand.split(" ").slice(1), {
        timeout: 1300, killSignal: "SIGKILL", maxBuffer: 32768, env: { PATH: env.PATH },
      })).stdout;
      const rows = gpuRows(stdout);
      summary = rows.length ? `检测到 ${rows.length} 张 GPU · 利用率 ${rows[0][2]}%` : "已检测到本机 GPU 工具";
    }
  }
  return [{ id, kind: id, ...presets[id], available: true, requiresConfirmation: false, presetId: id, summary }];
}

async function sshHosts(file: string): Promise<ComputeProbeCandidate[]> {
  const limit = 128 * 1024;
  const stat = await fs.lstat(file);
  if (!stat.isFile() || stat.size > limit) return [];
  const handle = await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
  const data = Buffer.alloc(limit);
  let text: string;
  try {
    const { bytesRead } = await handle.read(data);
    text = data.toString("utf8", 0, bytesRead);
  } finally { await handle.close(); }
  const hosts = new Map<string, ComputeProbeCandidate>();
  for (const line of text.split(/\r?\n/)) {
    const match = /^\s*Host(?:\s*=\s*|\s+)([^#]+)/i.exec(line);
    if (!match) continue;
    for (const alias of match[1].trim().split(/\s+/)) {
      if (!/^[a-z0-9][a-z0-9._-]{0,252}$/i.test(alias) || /^(github\.com|gitlab\.com|bitbucket\.org)$/i.test(alias)) continue;
      hosts.set(alias.toLowerCase(), {
        id: "ssh:" + alias, kind: "ssh-host", label: "SSH " + alias, summary: "已发现主机别名，尚未连接",
        available: true, requiresConfirmation: true, presetId: null, timeoutSec: 15, stopCommand: "",
        statusCommand: `ssh -o BatchMode=yes -o ConnectTimeout=5 ${alias} "${presets["local-gpu"].statusCommand} 2>/dev/null || uptime"`,
      });
      if (hosts.size === 8) return [...hosts.values()];
    }
  }
  return [...hosts.values()];
}

async function scripts(cwd: string) {
  const found: ComputeProbeCandidate[] = [];
  for (const prefix of ["", "scripts/"]) {
    if (prefix && !(await fs.lstat(path.resolve(cwd, prefix)).catch(() => null))?.isDirectory()) continue;
    for (const name of ["check-gpu.sh", "compute-status.sh", "gpu-status.sh", "probe-compute.sh"]) {
      const rel = prefix + name;
      const file = path.join(cwd, rel);
      if (!(await fs.lstat(file).catch(() => null))?.isFile() || await fs.realpath(file) !== file) continue;
      found.push({
        id: "script:" + rel, kind: "workspace-script", label: rel, summary: "已发现工作区脚本，尚未执行",
        available: true, requiresConfirmation: true, presetId: null, timeoutSec: 15, stopCommand: "",
        statusCommand: "bash ./" + rel,
      });
      if (found.length === 4) return found;
    }
  }
  return found;
}

async function bounded(source: Promise<ComputeProbeCandidate[]>, ms = 1900) {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([source, new Promise<ComputeProbeCandidate[]>(resolve => {
      timer = setTimeout(() => resolve([]), ms);
    })]);
  } catch { return []; }
  finally { clearTimeout(timer); }
}

export async function discoverProbes(cwd: string, options: DiscoveryOptions): Promise<ComputeProbeDiscoverResponse> {
  const groups = await Promise.all([
    bounded(builtIn("local-gpu", options)), bounded(builtIn("colabctl", options)),
    bounded(builtIn("local-comfyui", options), 1500),
    bounded(sshHosts(options.sshConfigPath ?? path.join(os.homedir(), ".ssh", "config"))),
    bounded(fs.realpath(cwd).then(scripts)),
  ]);
  return { cwd, candidates: groups.flat(), discoveredAt: new Date().toISOString() };
}
