/**
 * 联网搜索配置存储（`<agentDir>/webui-web-search.json`）。
 * 严格脱敏密钥、原子写盘（0o600），并提供基于文件元数据的读取缓存。
 */

import { randomUUID } from "node:crypto";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import type {
  MaskedWebSearchConfig,
  WebSearchConfigUpdateRequest,
  WebSearchProvider,
} from "../shared/index.js";
import { maskApiKey, validateApiKey, validateBaseUrl } from "./models-service.js";
import { ServerApiError } from "./path-guard.js";

export const WEB_SEARCH_CONFIG_FILENAME = "webui-web-search.json";

export interface StoredWebSearchConfig {
  provider: WebSearchProvider;
  tavilyApiKey?: string;
  braveApiKey?: string;
  searxngUrl?: string;
}

const VALID_PROVIDERS = new Set<WebSearchProvider>(["auto", "duckduckgo", "tavily", "brave", "searxng"]);

const DEFAULT_CONFIG: StoredWebSearchConfig = {
  provider: "auto",
};

interface CacheEntry {
  signature: string;
  config: StoredWebSearchConfig;
}

const configCache = new Map<string, CacheEntry>();

export function getWebSearchConfigPath(agentDir: string): string {
  return path.join(agentDir, WEB_SEARCH_CONFIG_FILENAME);
}

function normalizeStoredConfig(raw: unknown): StoredWebSearchConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new ServerApiError("INTERNAL_ERROR", "联网搜索配置文件格式已损坏", 500);
  }
  const rec = raw as Record<string, unknown>;
  const provider =
    typeof rec.provider === "string" && VALID_PROVIDERS.has(rec.provider as WebSearchProvider)
      ? (rec.provider as WebSearchProvider)
      : "auto";
  const result: StoredWebSearchConfig = { provider };
  if (typeof rec.tavilyApiKey === "string" && rec.tavilyApiKey.trim()) {
    result.tavilyApiKey = rec.tavilyApiKey.trim();
  }
  if (typeof rec.braveApiKey === "string" && rec.braveApiKey.trim()) {
    result.braveApiKey = rec.braveApiKey.trim();
  }
  if (typeof rec.searxngUrl === "string" && rec.searxngUrl.trim()) {
    result.searxngUrl = rec.searxngUrl.trim().replace(/\/+$/, "");
  }
  return result;
}

/**
 * 同步读取配置并按 `ino + mtimeMs + size` 缓存（供 `pi` 扩展高频调用）。
 */
export function readWebSearchConfigCached(agentDir: string): StoredWebSearchConfig {
  const filePath = getWebSearchConfigPath(agentDir);
  let signature: string;
  try {
    const stat = fsSync.statSync(filePath);
    signature = `${stat.ino}:${stat.mtimeMs}:${stat.size}`;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      signature = "ENOENT";
      const cached = configCache.get(filePath);
      if (cached && cached.signature === signature) return cached.config;
      const fallback: StoredWebSearchConfig = { ...DEFAULT_CONFIG };
      configCache.set(filePath, { signature, config: fallback });
      return fallback;
    }
    return { ...DEFAULT_CONFIG };
  }

  const cached = configCache.get(filePath);
  if (cached && cached.signature === signature) {
    return cached.config;
  }

  try {
    const content = fsSync.readFileSync(filePath, "utf8");
    const parsed = normalizeStoredConfig(JSON.parse(content));
    configCache.set(filePath, { signature, config: parsed });
    return parsed;
  } catch {
    return { ...DEFAULT_CONFIG };
  }
}

/**
 * 异步严格读取配置：仅 `ENOENT` 返回默认值，JSON 损坏直接抛错防止覆盖。
 */
export async function readWebSearchConfig(agentDir: string): Promise<StoredWebSearchConfig> {
  const filePath = getWebSearchConfigPath(agentDir);
  let content: string;
  try {
    content = await fs.readFile(filePath, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      return { ...DEFAULT_CONFIG };
    }
    throw new ServerApiError("INTERNAL_ERROR", "读取联网搜索配置失败", 500);
  }

  try {
    return normalizeStoredConfig(JSON.parse(content));
  } catch (err) {
    if (err instanceof ServerApiError) throw err;
    throw new ServerApiError("INTERNAL_ERROR", "联网搜索配置文件已损坏，已拒绝覆盖", 500);
  }
}

/**
 * 对存储配置执行密钥脱敏。
 */
export function maskWebSearchConfig(config: StoredWebSearchConfig): MaskedWebSearchConfig {
  return {
    provider: config.provider,
    hasTavilyKey: Boolean(config.tavilyApiKey),
    maskedTavilyKey: maskApiKey(config.tavilyApiKey ?? null),
    hasBraveKey: Boolean(config.braveApiKey),
    maskedBraveKey: maskApiKey(config.braveApiKey ?? null),
    searxngUrl: config.searxngUrl ?? null,
  };
}

/**
 * 基于已存配置合并补丁并校验（不落盘，供保存与测试共用）。
 */
export function mergeWebSearchConfig(
  current: StoredWebSearchConfig,
  patch: WebSearchConfigUpdateRequest,
): StoredWebSearchConfig {
  const next: StoredWebSearchConfig = { ...current };

  if (patch.provider !== undefined) {
    if (typeof patch.provider !== "string" || !VALID_PROVIDERS.has(patch.provider)) {
      throw new ServerApiError("BAD_REQUEST", "无效的搜索引擎选项", 400);
    }
    next.provider = patch.provider;
  }

  if (patch.clearTavilyKey === true) {
    delete next.tavilyApiKey;
  } else if (typeof patch.tavilyApiKey === "string") {
    const trimmed = patch.tavilyApiKey.trim();
    if (trimmed) {
      const keyErr = validateApiKey(trimmed);
      if (keyErr) throw new ServerApiError("BAD_REQUEST", `Tavily ${keyErr}`, 400);
      next.tavilyApiKey = trimmed;
    }
  }

  if (patch.clearBraveKey === true) {
    delete next.braveApiKey;
  } else if (typeof patch.braveApiKey === "string") {
    const trimmed = patch.braveApiKey.trim();
    if (trimmed) {
      const keyErr = validateApiKey(trimmed);
      if (keyErr) throw new ServerApiError("BAD_REQUEST", `Brave ${keyErr}`, 400);
      next.braveApiKey = trimmed;
    }
  }

  if (patch.searxngUrl !== undefined) {
    if (patch.searxngUrl === null || patch.searxngUrl === "") {
      delete next.searxngUrl;
    } else if (typeof patch.searxngUrl === "string") {
      const trimmed = patch.searxngUrl.trim().replace(/\/+$/, "");
      if (!trimmed) {
        delete next.searxngUrl;
      } else {
        const urlErr = validateBaseUrl(trimmed);
        if (urlErr) throw new ServerApiError("BAD_REQUEST", `SearXNG ${urlErr}`, 400);
        next.searxngUrl = trimmed;
      }
    } else {
      throw new ServerApiError("BAD_REQUEST", "SearXNG 地址格式无效", 400);
    }
  }

  return next;
}

/**
 * 原子写入联网搜索配置（0o600 权限），返回脱敏结果。
 */
export async function writeWebSearchConfig(
  agentDir: string,
  patch: WebSearchConfigUpdateRequest,
): Promise<MaskedWebSearchConfig> {
  const current = await readWebSearchConfig(agentDir);
  const next = mergeWebSearchConfig(current, patch);

  await fs.mkdir(agentDir, { recursive: true });
  const filePath = getWebSearchConfigPath(agentDir);
  const tempPath = `${filePath}.${randomUUID()}.tmp`;
  const payload = `${JSON.stringify(next, null, 2)}\n`;

  try {
    await fs.writeFile(tempPath, payload, { encoding: "utf8", mode: 0o600 });
    await fs.rename(tempPath, filePath);
    try {
      await fs.chmod(filePath, 0o600);
    } catch {
      // 忽略不支持 chmod 的文件系统
    }
  } catch (err) {
    await fs.rm(tempPath, { force: true }).catch(() => {});
    throw err;
  }

  configCache.delete(filePath);
  return maskWebSearchConfig(next);
}

export function clearWebSearchConfigCache(): void {
  configCache.clear();
}
