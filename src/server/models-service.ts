/**
 * Provider and model configuration manager backed by `<agentDir>/models.json`.
 * Strictly redacts API keys on all read paths, preserves unknown JSON fields,
 * and performs atomic writes via temp file + `fs.rename`.
 */

import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type {
  DiscoverModelsRequest,
  DiscoverModelsResponse,
  MaskedProviderConfig,
  ProbeProviderRequest,
  ProbeProviderResponse,
  ProviderModelConfig,
  ProviderProtocol,
  ProvidersResponse,
  ProviderUpsertRequest,
} from "../shared/index.js";

export interface ModelsServiceOptions {
  agentDir: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

interface RawModelsFile {
  providers?: Record<string, RawProviderEntry>;
  defaultProviderId?: string;
  defaultModelId?: string;
  defaultProvider?: string;
  defaultModel?: string;
  [key: string]: unknown;
}

interface RawProviderEntry {
  name?: unknown;
  api?: unknown;
  baseUrl?: unknown;
  apiKey?: unknown;
  models?: unknown;
  updatedAt?: unknown;
  [key: string]: unknown;
}

const DEFAULT_TIMEOUT_MS = 10_000;

/**
 * Redacts an API key for safe display (`sk-****abcd`). Returns `null` when empty.
 */
export function maskApiKey(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return null;
  }
  if (trimmed.length <= 4) {
    return "****";
  }
  if (trimmed.startsWith("sk-") && trimmed.length > 7) {
    return `sk-****${trimmed.slice(-4)}`;
  }
  if (trimmed.length <= 8) {
    return `${trimmed.slice(0, 1)}****${trimmed.slice(-2)}`;
  }
  return `${trimmed.slice(0, 3)}****${trimmed.slice(-4)}`;
}

/**
 * Validates an API key against whitespace, newlines, quotes, and env assignment syntax.
 */
export function validateApiKey(raw: string): string | null {
  if (/[\s\r\n"']/.test(raw)) {
    return "API 密钥不能包含空白字符、换行或引号";
  }
  if (/^[A-Z0-9_]+=/.test(raw)) {
    return "API 密钥不能包含环境变量赋值前缀";
  }
  return null;
}

/**
 * Validates that a base URL parses cleanly as `http:` or `https:`.
 */
export function validateBaseUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) {
    return "接口地址不能为空";
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return "接口地址必须使用 http 或 https 协议";
    }
    return null;
  } catch {
    return "接口地址格式无效";
  }
}

function protocolToPiApi(protocol: ProviderProtocol, existingApi?: unknown): string {
  switch (protocol) {
    case "anthropic":
      return "anthropic-messages";
    case "google":
      return "google-generative-ai";
    case "ollama":
    case "vllm":
    case "openai-compatible":
      if (existingApi === "openai-responses") {
        return "openai-responses";
      }
      return "openai-completions";
  }
}

function piApiToProtocol(api: unknown, id: string, baseUrl: string): ProviderProtocol {
  if (api === "anthropic-messages" || api === "anthropic") {
    return "anthropic";
  }
  if (api === "google-generative-ai" || api === "google") {
    return "google";
  }
  if (api === "ollama") {
    return "ollama";
  }
  if (api === "vllm") {
    return "vllm";
  }
  const idLower = id.toLowerCase();
  const urlLower = baseUrl.toLowerCase();
  if (idLower.includes("ollama") || urlLower.includes("11434") || urlLower.includes("ollama")) {
    return "ollama";
  }
  if (idLower.includes("vllm") || urlLower.includes("vllm")) {
    return "vllm";
  }
  return "openai-compatible";
}

function normalizeModelConfig(raw: unknown): ProviderModelConfig | null {
  if (!raw || typeof raw !== "object") {
    return null;
  }
  const rec = raw as Record<string, unknown>;
  const id = typeof rec.id === "string" ? rec.id.trim() : "";
  if (!id) {
    return null;
  }
  const name = typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : id;
  const contextWindow =
    typeof rec.contextWindow === "number" && Number.isFinite(rec.contextWindow) ? rec.contextWindow : null;
  const maxTokens =
    typeof rec.maxTokens === "number" && Number.isFinite(rec.maxTokens) ? rec.maxTokens : null;
  const reasoning = Boolean(rec.reasoning);
  const rawInput = Array.isArray(rec.input) ? rec.input : ["text"];
  const input = rawInput.filter((item): item is "text" | "image" => item === "text" || item === "image");

  return {
    id,
    name,
    contextWindow,
    maxTokens,
    reasoning,
    input: input.length > 0 ? input : ["text"],
  };
}

function buildAuthHeaders(protocol: ProviderProtocol, apiKey: string | null): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "application/json",
  };
  if (!apiKey) {
    if (protocol === "anthropic") {
      headers["anthropic-version"] = "2023-06-01";
    }
    return headers;
  }
  if (protocol === "anthropic") {
    headers["x-api-key"] = apiKey;
    headers["anthropic-version"] = "2023-06-01";
  } else if (protocol === "google") {
    headers["x-goog-api-key"] = apiKey;
  } else {
    headers.Authorization = `Bearer ${apiKey}`;
  }
  return headers;
}

function buildModelsEndpoint(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  if (trimmed.endsWith("/models")) {
    return trimmed;
  }
  return `${trimmed}/models`;
}

async function writeJsonAtomic(filePath: string, payload: unknown): Promise<void> {
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${Date.now()}.${randomUUID().slice(0, 8)}.tmp`;
  const serialized = `${JSON.stringify(payload, null, 2)}\n`;
  try {
    await fs.writeFile(tempPath, serialized, { encoding: "utf8", mode: 0o600 });
    await fs.rename(tempPath, filePath);
  } catch (error) {
    await fs.rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

export class ModelsService {
  private readonly modelsFilePath: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(private readonly options: ModelsServiceOptions) {
    this.modelsFilePath = path.join(options.agentDir, "models.json");
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  private async readRawModelsFile(): Promise<{ data: RawModelsFile; mtimeIso: string | null }> {
    let rawText: string;
    let mtimeIso: string | null = null;
    try {
      const [stat, content] = await Promise.all([
        fs.stat(this.modelsFilePath),
        fs.readFile(this.modelsFilePath, "utf8"),
      ]);
      mtimeIso = new Date(stat.mtimeMs).toISOString();
      rawText = content;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        return { data: { providers: {} }, mtimeIso: null };
      }
      throw error;
    }

    if (!rawText.trim()) {
      return { data: { providers: {} }, mtimeIso };
    }

    const parsed: unknown = JSON.parse(rawText);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { data: { providers: {} }, mtimeIso };
    }
    const obj = parsed as RawModelsFile;
    if (!obj.providers || typeof obj.providers !== "object" || Array.isArray(obj.providers)) {
      obj.providers = {};
    }
    return { data: obj, mtimeIso };
  }

  private resolveStoredApiKey(rawData: RawModelsFile, providerId?: string): string | null {
    if (!providerId) {
      return null;
    }
    const entry = rawData.providers?.[providerId];
    if (!entry || typeof entry !== "object") {
      return null;
    }
    return typeof entry.apiKey === "string" && entry.apiKey.trim().length > 0 ? entry.apiKey.trim() : null;
  }

  async listProviders(): Promise<ProvidersResponse> {
    const { data, mtimeIso } = await this.readRawModelsFile();
    const rawProviders = data.providers ?? {};
    const providers: MaskedProviderConfig[] = [];

    for (const [id, entry] of Object.entries(rawProviders)) {
      if (!entry || typeof entry !== "object") {
        continue;
      }
      const baseUrl = typeof entry.baseUrl === "string" ? entry.baseUrl : "";
      const name = typeof entry.name === "string" && entry.name.trim() ? entry.name.trim() : id;
      const rawKey = typeof entry.apiKey === "string" ? entry.apiKey : null;
      const maskedKey = maskApiKey(rawKey);
      const rawModels = Array.isArray(entry.models) ? entry.models : [];
      const models = rawModels
        .map(normalizeModelConfig)
        .filter((item): item is ProviderModelConfig => item !== null);

      providers.push({
        id,
        name,
        protocol: piApiToProtocol(entry.api, id, baseUrl),
        baseUrl,
        hasKey: maskedKey !== null,
        maskedKey,
        models,
        updatedAt: typeof entry.updatedAt === "string" ? entry.updatedAt : mtimeIso,
      });
    }

    const settings = await fs
      .readFile(path.join(path.dirname(this.modelsFilePath), "settings.json"), "utf8")
      .then((s) => JSON.parse(s))
      .catch(() => ({}));
    const defaultProviderId =
      typeof data.defaultProviderId === "string"
        ? data.defaultProviderId
        : typeof data.defaultProvider === "string"
          ? data.defaultProvider
          : null;
    const defaultModelId =
      typeof data.defaultModelId === "string"
        ? data.defaultModelId
        : typeof data.defaultModel === "string"
          ? data.defaultModel
          : null;

    return {
      providers,
      defaultProviderId: settings.defaultProvider ?? defaultProviderId,
      defaultModelId: settings.defaultModel ?? defaultModelId,
    };
  }

  async upsertProvider(id: string, body: ProviderUpsertRequest): Promise<ProvidersResponse> {
    const targetId = (id || body.id).trim();
    if (!targetId || /[\s/\\]/.test(targetId)) {
      throw new Error("Provider 标识无效");
    }

    const urlError = validateBaseUrl(body.baseUrl);
    if (urlError) {
      throw new Error(urlError);
    }

    if (typeof body.apiKey === "string" && body.apiKey.length > 0) {
      const keyError = validateApiKey(body.apiKey);
      if (keyError) {
        throw new Error(keyError);
      }
    }

    const { data } = await this.readRawModelsFile();
    const providers: Record<string, RawProviderEntry> = { ...(data.providers ?? {}) };
    const existing =
      providers[targetId] && typeof providers[targetId] === "object" ? providers[targetId]! : {};

    const existingModelsById = new Map<string, Record<string, unknown>>();
    if (Array.isArray(existing.models)) {
      for (const item of existing.models) {
        if (item && typeof item === "object" && typeof (item as Record<string, unknown>).id === "string") {
          existingModelsById.set(
            (item as Record<string, unknown>).id as string,
            item as Record<string, unknown>,
          );
        }
      }
    }

    const mergedModels = body.models.map((model) => {
      const prev = existingModelsById.get(model.id) ?? {};
      return {
        ...prev,
        id: model.id.trim(),
        name: model.name.trim() || model.id.trim(),
        contextWindow: model.contextWindow,
        maxTokens: model.maxTokens,
        reasoning: model.reasoning,
        input: model.input.length > 0 ? model.input : ["text"],
      };
    });

    const nextEntry: RawProviderEntry = {
      ...existing,
      name: body.name.trim() || targetId,
      api: protocolToPiApi(body.protocol, existing.api),
      baseUrl: body.baseUrl.trim(),
      models: mergedModels,
    };

    if (body.clearApiKey === true) {
      delete nextEntry.apiKey;
    } else if (typeof body.apiKey === "string" && body.apiKey.trim().length > 0) {
      nextEntry.apiKey = body.apiKey.trim();
    } else if (typeof existing.apiKey === "string" && existing.apiKey.trim().length > 0) {
      nextEntry.apiKey = existing.apiKey;
    } else {
      delete nextEntry.apiKey;
    }

    providers[targetId] = nextEntry;

    const nextFile: RawModelsFile = {
      ...data,
      providers,
    };

    await writeJsonAtomic(this.modelsFilePath, nextFile);
    return this.listProviders();
  }

  async deleteProvider(id: string): Promise<ProvidersResponse> {
    const targetId = id.trim();
    const { data } = await this.readRawModelsFile();
    const providers: Record<string, RawProviderEntry> = { ...(data.providers ?? {}) };
    delete providers[targetId];

    const nextFile: RawModelsFile = {
      ...data,
      providers,
    };
    await writeJsonAtomic(this.modelsFilePath, nextFile);
    return this.listProviders();
  }

  async probeProvider(body: ProbeProviderRequest): Promise<ProbeProviderResponse> {
    const urlError = validateBaseUrl(body.baseUrl);
    if (urlError) {
      return {
        ok: false,
        statusCode: null,
        latencyMs: 0,
        message: urlError,
      };
    }

    let resolvedKey: string | null = null;
    if (typeof body.apiKey === "string" && body.apiKey.trim().length > 0) {
      const keyError = validateApiKey(body.apiKey);
      if (keyError) {
        return {
          ok: false,
          statusCode: null,
          latencyMs: 0,
          message: keyError,
        };
      }
      resolvedKey = body.apiKey.trim();
    } else if (body.providerId) {
      const { data } = await this.readRawModelsFile();
      if (data.providers?.[body.providerId]?.baseUrl !== body.baseUrl) throw new Error("请先保存服务地址");
      resolvedKey = this.resolveStoredApiKey(data, body.providerId);
    }

    const endpoint = buildModelsEndpoint(body.baseUrl);
    const headers = buildAuthHeaders(body.protocol, resolvedKey);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), body.modelId ? 30000 : this.timeoutMs);
    const start = Date.now();

    try {
      if (body.modelId) {
        const model = body.modelId,
          prompt = "Reply only OK";
        const google = body.protocol === "google",
          anthropic = body.protocol === "anthropic";
        const route = google
          ? "/models/" + encodeURIComponent(model) + ":generateContent"
          : anthropic
            ? "/messages"
            : "/chat/completions";
        const payload = google
          ? { contents: [{ parts: [{ text: prompt }] }], generationConfig: { maxOutputTokens: 128 } }
          : { model, max_tokens: 128, stream: !anthropic, messages: [{ role: "user", content: prompt }] };
        const response = await this.fetchImpl(endpoint.slice(0, -7) + route, {
          method: "POST",
          headers: { ...headers, "Content-Type": "application/json" },
          body: JSON.stringify(payload),
          redirect: "error",
          signal: controller.signal,
        });
        const raw = await response.text();
        const extract = (line: string) => {
          try {
            const x = JSON.parse(line);
            return (
              x.choices?.[0]?.delta?.content ??
              x.choices?.[0]?.message?.content ??
              x.content?.[0]?.text ??
              x.candidates?.[0]?.content?.parts?.[0]?.text ??
              ""
            );
          } catch {
            return "";
          }
        };
        const output =
          extract(raw) ||
          raw
            .split("\n")
            .filter((l) => l.startsWith("data:"))
            .map((l) => extract(l.slice(5)))
            .join("");
        const ok = response.ok && Boolean(output.trim());
        const errors: Record<number, string> = {
          401: "密钥无效",
          403: "无权限",
          404: "模型或接口不存在",
          429: "请求限流",
        };
        return {
          ok,
          statusCode: response.status,
          latencyMs: Date.now() - start,
          message: ok ? "推理成功" : (errors[response.status] ?? "未获得文本回复"),
        };
      }
      const response = await this.fetchImpl(endpoint, {
        method: "GET",
        headers,
        redirect: "error",
        signal: controller.signal,
      });
      const latencyMs = Date.now() - start;
      return {
        ok: response.ok,
        statusCode: response.status,
        latencyMs,
        message: response.ok ? "连接成功" : `接口返回状态 ${response.status}`,
      };
    } catch (error) {
      const latencyMs = Date.now() - start;
      const isAbort = error instanceof Error && error.name === "AbortError";
      return {
        ok: false,
        statusCode: null,
        latencyMs,
        message: isAbort ? "连接探测超时" : "无法连接到模型接口",
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async discoverModels(body: DiscoverModelsRequest): Promise<DiscoverModelsResponse> {
    const urlError = validateBaseUrl(body.baseUrl);
    if (urlError) {
      return {
        ok: false,
        models: [],
        statusCode: null,
        message: urlError,
      };
    }

    let resolvedKey: string | null = null;
    if (typeof body.apiKey === "string" && body.apiKey.trim().length > 0) {
      const keyError = validateApiKey(body.apiKey);
      if (keyError) {
        return {
          ok: false,
          models: [],
          statusCode: null,
          message: keyError,
        };
      }
      resolvedKey = body.apiKey.trim();
    } else if (body.providerId) {
      const { data } = await this.readRawModelsFile();
      if (data.providers?.[body.providerId]?.baseUrl !== body.baseUrl) throw new Error("请先保存服务地址");
      resolvedKey = this.resolveStoredApiKey(data, body.providerId);
    }

    const endpoint = buildModelsEndpoint(body.baseUrl);
    const headers = buildAuthHeaders(body.protocol, resolvedKey);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    try {
      const response = await this.fetchImpl(endpoint, {
        method: "GET",
        redirect: "error",
        headers,
        signal: controller.signal,
      });

      if (!response.ok) {
        return {
          ok: false,
          models: [],
          statusCode: response.status,
          message: `拉取模型列表失败（状态 ${response.status}）`,
        };
      }

      const payload: unknown = await response.json();
      const rawList: unknown[] =
        payload && typeof payload === "object"
          ? Array.isArray((payload as Record<string, unknown>).data)
            ? ((payload as Record<string, unknown>).data as unknown[])
            : Array.isArray((payload as Record<string, unknown>).models)
              ? ((payload as Record<string, unknown>).models as unknown[])
              : []
          : [];

      const models: { id: string; name: string; contextWindow: number | null; maxTokens: number | null }[] =
        [];
      for (const item of rawList) {
        if (!item || typeof item !== "object") {
          continue;
        }
        const rec = item as Record<string, unknown>;
        const rawId =
          typeof rec.id === "string"
            ? rec.id
            : typeof rec.name === "string"
              ? rec.name.replace(/^models\//, "")
              : "";
        if (!rawId.trim()) {
          continue;
        }
        const displayName =
          typeof rec.display_name === "string" && rec.display_name.trim()
            ? rec.display_name.trim()
            : typeof rec.displayName === "string" && rec.displayName.trim()
              ? rec.displayName.trim()
              : typeof rec.name === "string" && rec.name.trim()
                ? rec.name.trim().replace(/^models\//, "")
                : rawId.trim();
        const contextWindow =
          typeof rec.context_window === "number"
            ? rec.context_window
            : typeof rec.contextWindow === "number"
              ? rec.contextWindow
              : typeof rec.inputTokenLimit === "number"
                ? rec.inputTokenLimit
                : null;
        const rawMaxTokens =
          rec.max_output_tokens ??
          rec.maxOutputTokens ??
          rec.outputTokenLimit ??
          rec.max_tokens ??
          rec.maxTokens;
        const maxTokens =
          typeof rawMaxTokens === "number" && Number.isFinite(rawMaxTokens) && rawMaxTokens > 0
            ? rawMaxTokens
            : null;

        models.push({
          id: rawId.trim(),
          name: displayName,
          contextWindow,
          maxTokens,
        });
      }

      return {
        ok: true,
        models,
        statusCode: response.status,
        message: null,
      };
    } catch (error) {
      const isAbort = error instanceof Error && error.name === "AbortError";
      return {
        ok: false,
        models: [],
        statusCode: null,
        message: isAbort ? "拉取模型列表超时" : "无法连接到模型接口",
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async hasConfiguredProvider(): Promise<boolean> {
    const { providers } = await this.listProviders();
    return providers.some(
      (p) =>
        Boolean(p.baseUrl) &&
        (p.hasKey || p.models.length > 0 || p.protocol === "ollama" || p.protocol === "vllm"),
    );
  }
}
