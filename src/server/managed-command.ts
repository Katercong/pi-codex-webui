import { spawn } from "node:child_process";
import { sanitizeSecretText } from "./feedback-service.js";
export function utf8Prefix(text: string, max: number) {
  const bytes = Buffer.from(text);
  while (max > 0 && (bytes[max] & 0xc0) === 0x80) max--;
  return bytes.toString("utf8", 0, max);
}
export function cleanOutput(value: string, max = 2048) {
  const text = sanitizeSecretText(value.replace(/[\x00-\x09\x0b-\x1f\x7f]/g, "")).replace(
    /(\b[\w-]{0,128}(?:TOKEN|SECRET|PASSWORD|API_KEY)\s*=\s*)\S+/gi,
    "$1[已脱敏]",
  );
  return utf8Prefix(text, max);
}
export function runCommand(
  cwd: string,
  command: string,
  timeout: number,
  onData: (chunk: string, stderr: boolean) => void,
  extra: NodeJS.ProcessEnv = {},
) {
  const env = { ...process.env, ...extra };
  for (const key of Object.keys(env)) if (/^PI_WEBUI_INTERNAL_(TOKEN|URL)$/i.test(key)) delete env[key];
  const group = process.platform !== "win32";
  const child = spawn(command, { cwd, env, shell: true, detached: group, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout.setEncoding("utf8").on("data", (s) => onData(s, false));
  child.stderr.setEncoding("utf8").on("data", (s) => onData(s, true));
  let error: string | null = null,
    stopping = false,
    force: NodeJS.Timeout | undefined;
  function signal(sig: NodeJS.Signals | 0) {
    try {
      return group && child.pid ? process.kill(-child.pid, sig) : child.kill(sig);
    } catch {
      return false;
    }
  }
  let exited = false,
    closed = false,
    settled = false;
  let code: number | null = null,
    exitSignal: string | null = null;
  let drain: NodeJS.Timeout | undefined;
  let resolveDone!: (result: { code: number | null; signal: string | null; error: string | null }) => void;
  const done = new Promise<Parameters<typeof resolveDone>[0]>((resolve) => {
    resolveDone = resolve;
  });
  const timer = timeout
    ? setTimeout(() => {
        error = "命令超时";
        stop();
      }, timeout * 1000)
    : undefined;
  function finish() {
    if (settled || !closed || force) return;
    settled = true;
    clearTimeout(timer);
    clearTimeout(drain);
    resolveDone({ code, signal: exitSignal, error });
  }
  function drainPipes() {
    if (closed || drain) return;
    drain = setTimeout(() => {
      child.stdout.destroy();
      child.stderr.destroy();
      closed = true;
      finish();
    }, 500);
  }
  function stop() {
    if (stopping || settled) return;
    stopping = true;
    signal("SIGTERM");
    force = setTimeout(() => {
      signal("SIGKILL");
      force = undefined;
      drainPipes();
      finish();
    }, 3000);
  }
  child.on("error", (e) => {
    error = cleanOutput(e.message);
  });
  child.once("exit", (value, sig) => {
    exited = true;
    code = value;
    exitSignal = sig;
    clearTimeout(timer);
    if (group && child.pid && signal(0)) stop();
    else {
      clearTimeout(force);
      force = undefined;
    }
    drainPipes();
  });
  child.once("close", (value, sig) => {
    closed = true;
    if (!exited) {
      code = value;
      exitSignal = sig;
    }
    if (!group || !child.pid || !signal(0)) {
      clearTimeout(force);
      force = undefined;
    }
    finish();
  });
  return { stop, done };
}
