import { isPureComputeProbePreset } from "./compute-probe-presets.js";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { randomUUID } from "node:crypto";
import type { AgentPermissionMode, AgentPermissionStatus } from "../shared/system.js";
import { ServerApiError } from "./path-guard.js";

export const DEFAULT_PERMISSION_MODE: AgentPermissionMode = "unrestricted";
export const VALID_PERMISSION_MODES = ["read_only", "workspace_only", "guardrail", "unrestricted"] as const;
function valid(mode: unknown): mode is AgentPermissionMode {
  return VALID_PERMISSION_MODES.some((m) => m === mode);
}
const filename = (dir: string) => path.resolve(dir, "webui-permissions.json");
const defaults = (): AgentPermissionStatus => ({ mode: DEFAULT_PERMISSION_MODE, updatedAt: null });
const cache = new Map<string, { key: string; status: AgentPermissionStatus }>();
export function readPermissionConfig(dir: string): AgentPermissionStatus {
  const file = filename(dir);
  try {
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!valid(data?.mode) || (data.updatedAt != null && typeof data.updatedAt !== "string")) throw Error();
    return { mode: data.mode, updatedAt: data.updatedAt ?? null };
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT" && !fs.lstatSync(file, { throwIfNoEntry: false }))
      return defaults();
    throw new ServerApiError("BAD_REQUEST", "权限配置损坏或无法读取", 400);
  }
}
export function readPermissionConfigCached(dir: string): AgentPermissionStatus {
  const file = filename(dir);
  try {
    const stat = fs.statSync(file, { throwIfNoEntry: false });
    if (!stat) {
      cache.delete(file);
      return readPermissionConfig(dir);
    }
    const key = [stat.ino, stat.mtimeMs, stat.size, stat.ctimeMs].join(":");
    const hit = cache.get(file);
    if (hit?.key === key) return { ...hit.status };
    const status = readPermissionConfig(dir);
    cache.set(file, { key, status });
    return { ...status };
  } catch {
    return { mode: "guardrail", updatedAt: null };
  }
}
export function writePermissionConfig(dir: string, mode: unknown): AgentPermissionStatus {
  if (!valid(mode)) throw new ServerApiError("BAD_REQUEST", "权限模式无效", 400);
  readPermissionConfig(dir);
  const file = filename(dir),
    tmp = file + "." + randomUUID();
  const status = { mode, updatedAt: new Date().toISOString() };
  fs.mkdirSync(dir, { recursive: true });
  try {
    fs.writeFileSync(tmp, JSON.stringify(status, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    fs.renameSync(tmp, file);
    cache.delete(file);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  return status;
}

function real(target: string): string {
  const rest: string[] = [];
  for (;;) {
    try {
      return path.join(fs.realpathSync(target), ...rest);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT" || fs.lstatSync(target, { throwIfNoEntry: false }))
        throw e;
      if (path.dirname(target) === target) throw e;
      rest.unshift(path.basename(target));
      target = path.dirname(target);
    }
  }
}
// Resolve links before walking ".." so a linked directory cannot hide an escape.
function resolveTarget(cwd: string, target: string): string {
  const root = path.parse(target).root;
  let current = real(root || cwd);
  for (const part of target.slice(root.length).split(path.sep)) {
    if (part && part !== ".") current = real(path.join(current, part));
  }
  return current;
}

function inside(root: string, target: string) {
  const rel = path.relative(root, target);
  return !path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + path.sep);
}
const sensitive =
  /(?:^|[\s/\\="'~:])(?:\.(?:ssh|aws|gnupg|kube|npmrc|netrc)|\.env(?:\.(?!(?:example|sample|template)(?=$|[\s"';&|]))[^/\\\s"';&|]*)?)(?=$|[\s/\\"';&|])|\/etc\/(?:shadow|sudoers)\b/i;
const dangerous = [
  /\b(?:sudo|su|doas|docker|podman|mkfs|fdisk|parted|shutdown|reboot|poweroff|halt)\b/,
  /\b(?:dd\s+[^;&|]*\bif=|init\s+[06]\b)/,
  /\b(?:chmod\s+(?:-R\s+0?777|0?777\s+-R)|chown\s+-R)\b/i,
  /\brm\s+(?=[^;&|]*-[a-z]*r)(?=[^;&|]*-[a-z]*f)[^;&|]*\s(?:\/(?:\*)?|~(?:\/\*?)?|\.\.(?:\/\*?)?|\*)(?=$|[\s;&|])/i,
  /\b(?:curl|wget)\b[^;&\n]*\|\s*(?:\/\S*\/)?(?:sh|bash|zsh)\b/,
  /\bgit\s+(?:push\b[^;&|]*\s(?:--force|-f)\b|reset\b[^;&|]*--hard\b)/,
  /\b(?:auth|models|webui-[^/\s]+)\.json\b/i,
];
function stripSafeRedirects(command: string): string {
  return command.replace(/\b[12]>&[12]\b|[12]?>\s*\/dev\/null(?=\s|$|[;&|])|=>/g, "");
}

function unquoteToken(token: string): string {
  return token.replace(/^["']|["']$/g, "");
}

function splitShellWords(segment: string): string[] {
  const matches = segment.match(/(?:"[^"]*"|'[^']*'|\\.|[^\s"'])+/g);
  return matches ? matches.map(unquoteToken) : [];
}

function hasOutsideShellWrite(command: string, cwd: string, homeDir: string): boolean {
  const clean = stripSafeRedirects(command);
  const cwdReal = real(cwd);
  const checkTarget = (raw: string): boolean => {
    const trimmed = raw.trim();
    if (!trimmed || trimmed === "-") return false;
    if (/\$|\`|[*?[]/.test(trimmed)) return true;
    try {
      const expanded = trimmed.replace(/^~(?=$|[/\\])/, () => homeDir);
      const resolved = resolveTarget(cwd, expanded);
      return !inside(cwdReal, resolved);
    } catch {
      return true;
    }
  };

  // Output redirections: >, >>, >|, 1>, 1>>, etc.
  for (const match of clean.matchAll(/(?:^|[\s;&|])(?:\d?>>?\|?)\s*("[^"]*"|'[^']*'|[^\s;&|]+)/g)) {
    const target = unquoteToken(match[1] ?? "");
    if (checkTarget(target)) return true;
  }

  for (const part of clean.split(/[;&|\n]/)) {
    const words = splitShellWords(part.trim());
    if (!words.length) continue;
    const bin = path.basename(words[0]!).toLowerCase();
    const args = words.slice(1);
    const positionals = args.filter((w) => !w.startsWith("-"));
    if (bin === "tee" && positionals.some(checkTarget)) return true;
    if ((bin === "touch" || bin === "mkdir" || bin === "rmdir" || bin === "rm" || bin === "chmod" || bin === "chown") && positionals.some(checkTarget)) {
      return true;
    }
    if ((bin === "cp" || bin === "mv" || bin === "ln") && positionals.length > 0 && checkTarget(positionals[positionals.length - 1]!)) {
      return true;
    }
    if (bin === "sed" && args.some((a) => /^-\w*i/.test(a) || a === "--in-place") && positionals.slice(1).some(checkTarget)) {
      return true;
    }
    if (bin === "sort") {
      for (let i = 0; i < args.length; i += 1) {
        const a = args[i]!;
        if (a === "-o" || a === "--output") {
          if (checkTarget(args[i + 1] ?? "")) return true;
        } else if (a.startsWith("-o") && a.length > 2) {
          if (checkTarget(a.slice(2))) return true;
        } else if (a.startsWith("--output=")) {
          if (checkTarget(a.slice("--output=".length))) return true;
        }
      }
    }
    if (bin === "dd") {
      for (const a of args) {
        if (a.startsWith("of=") && checkTarget(a.slice(3))) return true;
      }
    }
    if (bin === "git") {
      for (const a of args) {
        if (a.startsWith("--output=") && checkTarget(a.slice("--output=".length))) return true;
      }
    }
  }
  return false;
}

function mutating(command: string) {
  const clean = stripSafeRedirects(command);
  if (/\$\(|`/.test(clean)) return true;
  const commands = clean
    .split(/[;&|\n]/)
    .map((item) => item.trim())
    .filter(Boolean);
  if (
    commands.some(
      (item) =>
        !/^(?:ls|dir|pwd|cd|cat|head|tail|less|more|wc|sort|uniq|cut|tr|diff|file|stat|du|df|tree|grep|rg|find|sed|awk|git|echo|printf|which|whoami|date|uname|ps|test|true|false|get-childitem|get-content|get-location|select-string|select-object|where-object|format-table)(?:\s|$)/i.test(
          item,
        ),
    )
  )
    return true;
  for (const item of commands) {
    const words = splitShellWords(item);
    if (!words.length) continue;
    const bin = path.basename(words[0]!).toLowerCase();
    const args = words.slice(1);
    const positionals = args.filter((w) => !w.startsWith("-"));
    if (bin === "git") {
      if (args.some((a) => a === "-c" || a === "--config-env" || a.startsWith("--output") || a === "-o")) return true;
      if (!/^git\s+(?:status|diff|log|show|ls-files|rev-parse|blame|grep|shortlog|describe)(?:\s|$)/i.test(item)) return true;
    }
    if (bin === "sort" && args.some((a) => a === "-o" || a.startsWith("-o") || a === "--output" || a.startsWith("--output="))) {
      return true;
    }
    if (bin === "uniq" && positionals.length >= 2) return true;
    if (bin === "tree" && args.some((a) => a === "-o" || a.startsWith("-o"))) return true;
    if (bin === "find" && args.some((a) => /^-(?:delete|exec|execdir|ok|okdir|fprint|fprint0|fprintf|fls)$/i.test(a))) {
      return true;
    }
    if (bin === "sed" && args.some((a) => /^-\w*i/.test(a) || a === "--in-place")) return true;
    if (bin === "awk" && (/\b(?:system|getline)\s*\(|\bprint(?:f)?\b[^;]*>/i.test(item) || args.some((a) => a === "-i" || a === "--include"))) {
      return true;
    }
  }
  return /-(?:delete|exec|execdir|ok|okdir|fprint|fprintf|fls)\b|--output\b|\bsystem\s*\(|>|\b(?:tee|rm|mv|cp|mkdir|rmdir|touch|chmod|chown|ln|out-file|set-content|add-content|remove-item|new-item|move-item|copy-item)\b|\bsed\s+-\w*i|\bgit\s+(?:commit|push|reset|checkout|clean|apply|merge|rebase|cherry-pick|stash)\b|\b(?:npm|pnpm|yarn)\s+(?:install|i|uninstall|add|remove|publish)\b|\b(?:python[\d.]*\s+-c|node\s+-e)/i.test(
    clean,
  );
}
type Decision = { decision: "allow" | "block" | "confirm"; reason?: string; title?: string; detail?: string };
export function evaluateToolCallPermission({
  mode,
  cwd,
  toolName,
  args,
  agentDir,
  homeDir = os.homedir(),
  interactive,
}: {
  mode: AgentPermissionMode;
  cwd: string;
  toolName: string;
  args: Record<string, unknown>;
  agentDir?: string;
  homeDir?: string;
  interactive: boolean;
}): Decision {
  const allow = { decision: "allow" } as const;
  if (toolName === "compute_probe") {
    if (args.action === "discover" || args.action === "status" || args.action === "check") return allow;
    if (args.action !== "configure" || mode === "read_only")
      return { decision: "block", reason: "禁止执行此算力探针操作" };
    if (isPureComputeProbePreset(args)) return allow;
    for (const command of [args.statusCommand, args.stopCommand]) {
      if (!command) continue;
      const result = evaluateToolCallPermission({
        mode: "workspace_only", cwd, agentDir, homeDir, interactive: false, toolName: "bash", args: { command },
      });
      if (result.decision !== "allow") return result;
    }
    return allow;
  }
  if (mode === "unrestricted") return allow;
  function risk(reason: string, target: string): Decision {
    return mode === "guardrail" && interactive
      ? { decision: "confirm", title: "需要确认高风险操作", detail: reason + "：" + target }
      : { decision: "block", reason };
  }
  if (["artifact_list", "job_status", "job_logs"].includes(toolName)) return allow;
  if (["artifact_register", "artifact_review", "artifact_import_dir"].includes(toolName))
    return mode === "read_only" ? { decision: "block", reason: "只读模式禁止变更产物" } : allow;
  if (["job_cancel", "job_start", "job_retry"].includes(toolName) && mode === "read_only")
    return { decision: "block", reason: "只读模式禁止变更后台任务" };
  if (toolName === "job_cancel") return allow;
  if (toolName === "job_start" || toolName === "job_retry" || toolName === "bash" || toolName === "powershell") {
    const command = String(args.command ?? args.script ?? "");
    const clean = command.replace(/["']/g, "");
    if (sensitive.test(clean) || dangerous.some((re) => re.test(clean)))
      return risk("命令涉及敏感文件或高风险操作", command);
    if (mode === "read_only" && mutating(clean))
      return { decision: "block", reason: "只读模式禁止执行写入命令" };
    if ((mode === "workspace_only" || mode === "guardrail") && hasOutsideShellWrite(command, cwd, homeDir))
      return risk("命令可能写入工作区外的文件", command);
    return allow;
  }
  const write = toolName === "write" || toolName === "edit";
  if (!write && !["ls", "grep", "find", "read"].includes(toolName)) return allow;
  if (write && mode === "read_only") return { decision: "block", reason: "只读模式禁止修改文件" };
  const raw = String(args.path ?? args.filePath ?? ".");
  try {
    const target = path.resolve(
      cwd,
      raw.replace(/^~(?=$|[/\\])/, () => homeDir),
    );
    const resolved = resolveTarget(
      cwd,
      raw.replace(/^~(?=$|[/\\])/, () => homeDir),
    );
    const agent = agentDir ?? path.join(homeDir, ".pi", "agent");
    const protectedFile = (p: string, dir: string) =>
      inside(dir, p) && /^(?:auth|models|webui-.*)\.json$/i.test(path.basename(p));
    if (
      sensitive.test(raw) ||
      sensitive.test(target) ||
      sensitive.test(resolved) ||
      protectedFile(target, agent) ||
      protectedFile(resolved, real(agent))
    )
      return risk("操作涉及敏感文件", raw);
    if (write && !inside(real(cwd), resolved)) return risk("禁止未经确认修改工作区外的文件", raw);
  } catch {
    return risk("无法核实文件路径", raw);
  }
  return allow;
}
