import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import {
  PI_PACKAGE_NAME as pkg,
  PI_MIN_VERSION,
  type PiRuntimeStatus,
  type PiRuntimeActionResponse,
} from "../shared/system.js";
import {
  checkPiAvailability,
  resolvePiLaunch,
  evaluatePiCompatibility,
} from "./rpc-client.js";
import { ServerApiError } from "./path-guard.js";
import { compareSemver, parseVersion } from "./webui-update-service.js";
import { atomicSwarmWrite } from "./swarm-config.js";

export function validatePiTargetVersion(raw?: unknown) {
  if (raw === undefined || raw === "" || raw === "latest") return "latest";
  if (typeof raw !== "string" || !parseVersion(raw))
    throw new ServerApiError(
      "BAD_REQUEST",
      "请指定有效的 pi 版本或 latest",
      400,
    );
  return raw.replace(/^v/, "");
}
export function formatPiInstallError(err: unknown) {
  const e = err as NodeJS.ErrnoException & { killed?: boolean; stderr?: string };
  const s = [e?.code, e?.name, e?.message ?? String(err), e?.stderr ?? ""].join(" ");
  if (/EACCES|EPERM/i.test(s))
    return "权限不足，请检查 npm 全局安装目录的写入权限";
  if (e?.killed || /ETIMEDOUT|AbortError|timeout|timed out|超时/i.test(s))
    return "npm 操作超时，请检查网络后重试";
  if (/ENOENT/.test(s)) return "找不到 npm，请安装 Node.js 和 npm 并检查 PATH";
  if (/ENOTFOUND|ECONN|EAI_AGAIN|network|网络/i.test(s))
    return "网络连接失败，请检查网络和 npm 镜像设置";
  return "npm 操作失败，请检查 npm 日志或手动执行安装命令";
}
async function npm(args: string[], timeout: number) {
  const windows = process.platform === "win32";
  const cli = path.join(
    path.dirname(process.execPath),
    "node_modules/npm/bin/npm-cli.js",
  );
  if (windows && !fs.existsSync(cli))
    throw Object.assign(new Error("npm"), { code: "ENOENT" });
  return promisify(execFile)(
    windows ? process.execPath : "npm",
    windows ? [cli, ...args] : args,
    { timeout, shell: false, windowsHide: true },
  );
}
export async function installPi(target: string) {
  await npm(
    [
      "install",
      "-g",
      pkg + "@" + validatePiTargetVersion(target),
      "--no-audit",
      "--no-fund",
    ],
    120000,
  );
}
async function latest() {
  const { stdout } = await npm(
    ["view", pkg, "version", "--json", "--ignore-scripts"],
    15000,
  );
  return JSON.parse(stdout);
}
export interface PiRuntimeOptions {
  agentDir: string;
  piBin?: string;
  canApplyNow?: () => boolean | Promise<boolean>;
  checkAvailabilityFn?: typeof checkPiAvailability;
  resolveLaunchFn?: typeof resolvePiLaunch;
  fetchLatestVersionFn?: () => Promise<string>;
  runNpmInstallFn?: (target: string) => Promise<void>;
  onUpdatedFn?: () => void | Promise<void>;
}
type Metadata = Pick<
  PiRuntimeStatus,
  "latestVersion" | "lastCheckedAt" | "lastUpdatedAt" | "lastError"
>;
export class PiRuntimeService {
  private operation: PiRuntimeStatus["operation"] = "idle";
  private checking?: Promise<PiRuntimeStatus>;
  private file: string;
  private meta: Metadata = {
    latestVersion: null,
    lastCheckedAt: null,
    lastUpdatedAt: null,
    lastError: null,
  };
  private damaged = false;
  constructor(private options: PiRuntimeOptions) {
    this.file = path.join(options.agentDir, "webui-pi-runtime.json");
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, "utf8"));
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw Error();
      const parsed = { ...this.meta };
      for (const key of Object.keys(this.meta) as (keyof Metadata)[]) {
        const value = raw[key] ?? null;
        if (
          value !== null &&
          (typeof value !== "string" ||
            (key === "latestVersion" && !parseVersion(value)))
        )
          throw Error();
        parsed[key] = value;
      }
      this.meta = parsed;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") this.damaged = true;
    }
  }
  private save() {
    if (this.damaged) return;
    try {
      atomicSwarmWrite(this.file, this.meta);
    } catch {
      this.damaged = true;
    }
  }
  private async probe() {
    return evaluatePiCompatibility(
      await (this.options.checkAvailabilityFn ?? checkPiAvailability)(
        this.options.piBin,
      ),
    );
  }
  async getStatus(): Promise<PiRuntimeStatus> {
    const local = await this.probe();
    const spec = (this.options.resolveLaunchFn ?? resolvePiLaunch)(
      this.options.piBin,
    );
    return {
      ...local,
      ...this.meta,
      packageName: pkg,
      minVersion: PI_MIN_VERSION,
      operation: this.operation,
      launchLabel: spec?.label ?? null,
      updateAvailable: !!(
        local.piVersion &&
        this.meta.latestVersion &&
        compareSemver(this.meta.latestVersion, local.piVersion) > 0
      ),
      hint: this.damaged
        ? "运行时记录无法读写，已暂停保存"
        : local.piCompatible
          ? null
          : local.reason === "error"
            ? "无法识别 pi 版本，请检查启动命令"
            : "请安装或升级 pi 至 " + PI_MIN_VERSION + " 或更高版本",
      recommendedCommand:
        "npm install -g " + pkg + "@latest --no-audit --no-fund",
    };
  }
  checkForUpdates() {
    if (this.checking) return this.checking;
    if (this.operation !== "idle") return Promise.reject(this.conflict());
    this.operation = "checking";
    this.checking = this.refresh().finally(() => {
      this.checking = undefined;
      this.operation = "idle";
    });
    return this.checking;
  }
  private async refresh() {
    try {
      const v = await (this.options.fetchLatestVersionFn ?? latest)();
      if (typeof v !== "string" || !parseVersion(v)) throw Error();
      this.meta.latestVersion = v.replace(/^v/, "");
      this.meta.lastError = null;
    } catch (e) {
      this.meta.lastError = formatPiInstallError(e);
    }
    this.meta.lastCheckedAt = new Date().toISOString();
    this.save();
    return { ...(await this.getStatus()), operation: "idle" as const };
  }
  private conflict() {
    return new ServerApiError("CONFLICT", "pi 操作进行中，请稍后重试", 409);
  }
  async installOrUpgrade(
    requestedVersion?: string,
  ): Promise<PiRuntimeActionResponse> {
    const target = validatePiTargetVersion(requestedVersion);
    if (this.operation !== "idle") throw this.conflict();
    this.operation = "installing";
    try {
      const { piAvailable, piVersion: previousVersion } = await this.probe();
      if (piAvailable) {
        this.operation = "upgrading";
        if (this.options.canApplyNow && !(await this.options.canApplyNow()))
          throw new ServerApiError(
            "CONFLICT",
            "请先结束活动任务或处理待确认交互",
            409,
          );
      }
      const install = this.options.runNpmInstallFn ?? installPi;
      try {
        await install(target);
      } catch (e) {
        let message = "pi 安装失败，" + formatPiInstallError(e);
        let rolledBack = false;
        if (previousVersion && previousVersion !== target) {
          try {
            await install(previousVersion);
            rolledBack = true;
            message += "。已回退至 " + previousVersion;
          } catch (err) {
            message += "。回退失败，" + formatPiInstallError(err);
          }
        }
        this.meta.lastError = message;
        this.save();
        throw new ServerApiError("INTERNAL_ERROR", message, 500, {
          rolledBack,
          previousVersion,
        });
      }
      this.meta.lastUpdatedAt = new Date().toISOString();
      this.meta.lastError = null;
      await this.options.onUpdatedFn?.();
      this.save();
      const status = await this.getStatus();
      return {
        ok: true,
        status: { ...status, operation: "idle" },
        message: status.piCompatible
          ? "pi 已更新"
          : "安装完成，请检查 pi 启动路径或版本",
        previousVersion,
      };
    } finally {
      this.operation = "idle";
    }
  }
}
