import { spawn } from "node:child_process";
import { sanitizeSecretText } from "./feedback-service.js";
export function cleanOutput(value: string, max = 2048) {
  const text = sanitizeSecretText(value.replace(/[\x00-\x09\x0b-\x1f\x7f]/g, "")).replace(
    /(\b[\w-]{0,128}(?:TOKEN|SECRET|PASSWORD|API_KEY)\s*=\s*)\S+/gi,
    "$1[已脱敏]",
  );
  return Buffer.from(text).subarray(0, max).toString().replace(/�$/, "");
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
  let resolveKill: () => void;
  const killed = new Promise<void>((r) => (resolveKill = r));
  function stop() {
    if (stopping) return;
    stopping = true;
    signal("SIGTERM");
    force = setTimeout(() => {
      signal("SIGKILL");
      resolveKill();
    }, 3000);
  }
  const timer = timeout
    ? setTimeout(() => {
        error = "命令超时";
        stop();
      }, timeout * 1000)
    : undefined;
  child.on("error", (e) => (error = cleanOutput(e.message)));
  const done = new Promise<{ code: number | null; signal: string | null; error: string | null }>((resolve) => {
    child.once("close", async (code, sig) => {
      clearTimeout(timer);
      if (stopping && group && signal(0)) await killed;
      clearTimeout(force);
      resolve({ code, signal: sig, error });
    });
  });
  return { stop, done };
}
