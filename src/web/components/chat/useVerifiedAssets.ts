import { useEffect, useMemo, useReducer } from "react";
import type { FsExistsUploadRef, GeneratedImageAsset } from "@shared/index";
import type { CodexTransport } from "../../api/transport";

type Target = { value: string; upload?: FsExistsUploadRef };
type Check = Target & { finish: (exists: boolean | undefined) => void };

function targetFor(asset: GeneratedImageAsset): Target | undefined {
  if (asset.id.startsWith("path-ws-") && asset.path) return { value: asset.path };
  if (!asset.id.startsWith("path-up-")) return;
  const match = asset.data.match(/\/api\/uploads\/([^/?]+)\/([^/?]+)\/raw(?:[?#]|$)/);
  if (!match) return;
  try {
    const sessionId = decodeURIComponent(match[1]);
    const id = decodeURIComponent(match[2]);
    return { value: `${sessionId}/${id}`, upload: { sessionId, id } };
  } catch {
    return;
  }
}

class WorkspaceChecks {
  cache = new Map<string, { exists: boolean; until: number }>();
  pending = new Map<string, Promise<boolean | undefined>>();
  files: Check[] = [];
  uploads: Check[] = [];

  constructor(private transport: CodexTransport, private cwd: string) {}

  lookup(key: string) {
    const entry = this.cache.get(key);
    return entry && entry.until > Date.now() ? entry.exists : undefined;
  }

  check(key: string, target: Target) {
    const current = this.pending.get(key);
    if (current) return current;
    const promise = new Promise<boolean | undefined>((resolve) => {
      if (!this.files.length && !this.uploads.length) queueMicrotask(() => this.flush());
      const queue = target.upload ? this.uploads : this.files;
      queue.push({
        ...target,
        finish: (exists) => {
          this.pending.delete(key);
          if (exists !== undefined) {
            this.cache.set(key, { exists, until: Date.now() + (exists ? 60_000 : 5_000) });
          }
          resolve(exists);
        },
      });
    });
    this.pending.set(key, promise);
    return promise;
  }

  flush() {
    const now = Date.now();
    for (const [key, entry] of this.cache) {
      if (entry.until <= now) this.cache.delete(key);
    }
    while (this.files.length || this.uploads.length) {
      void this.send(this.files.splice(0, 64), this.uploads.splice(0, 32));
    }
  }

  async send(files: Check[], uploads: Check[]) {
    try {
      const refs = uploads.map((item) => item.upload!);
      const result = await this.transport.checkFsExists(this.cwd, files.map((item) => item.value), refs.length ? refs : undefined);
      for (const file of files) file.finish(result.existing.includes(file.value));
      for (const upload of uploads) upload.finish(result.existingUploads?.includes(upload.value));
    } catch {
      for (const item of [...files, ...uploads]) item.finish(undefined);
    }
  }
}

let workspaces = new WeakMap<CodexTransport, Map<string, WorkspaceChecks>>();

export function clearVerifiedAssetsCache(): void {
  workspaces = new WeakMap();
}

function checksFor(transport: CodexTransport, cwd: string) {
  let scopes = workspaces.get(transport);
  if (!scopes) workspaces.set(transport, scopes = new Map());
  let checks = scopes.get(cwd);
  if (!checks) scopes.set(cwd, checks = new WorkspaceChecks(transport, cwd));
  return checks;
}

export function useVerifiedAutoAssets(
  cwd: string | null,
  candidates: GeneratedImageAsset[],
  transport: CodexTransport | null,
  markImageFailed: (src: string) => void,
): GeneratedImageAsset[] {
  const [revision, refresh] = useReducer((n: number) => n + 1, 0);
  const checks = cwd && transport ? checksFor(transport, cwd) : null;
  const items = useMemo(() => candidates.flatMap((asset) => {
    const target = targetFor(asset);
    return target ? [{ asset, target, key: (target.upload ? "upload:" : "file:") + target.value }] : [];
  }), [candidates]);

  // 已展示的图片保持稳定，缓存过期后在下次收集候选时重新验证。
  const verified = useMemo(
    () => items.filter(({ key }) => checks?.lookup(key)).map(({ asset }) => asset),
    [items, checks, revision],
  );

  useEffect(() => {
    if (!checks) return;
    let active = true;
    for (const { asset, target, key } of items) {
      const cached = checks.lookup(key);
      if (cached && !verified.includes(asset)) refresh();
      if (cached === false) markImageFailed(asset.data);
      if (cached !== undefined) continue;
      void checks.check(key, target).then((exists) => {
        if (!active) return;
        if (exists === false) markImageFailed(asset.data);
        if (exists) refresh();
      });
    }
    return () => { active = false; };
  }, [checks, items, markImageFailed, verified]);

  return verified;
}
