/**
 * 轻量联网工具核心：`web_fetch`（SSRF 防护 + 流式限长 + HTML 转 Markdown）与 `web_search`
 * （支持 DuckDuckGo 免 Key 轻量解析及 Tavily / Brave / 自建 SearXNG 增强）。
 * 零外部 npm 依赖，支持依赖注入以便单元测试。
 */

import dns from "node:dns/promises";
import http from "node:http";
import https from "node:https";
import { Readable } from "node:stream";
import net from "node:net";
import type { WebSearchProvider } from "../shared/index.js";
import type { StoredWebSearchConfig } from "./web-search-config.js";

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_FETCH_BYTES = 2 * 1024 * 1024;
const MAX_REDIRECTS = 5;
const DEFAULT_FETCH_CHARS = 16_000;
const MIN_FETCH_CHARS = 1_000;
const MAX_FETCH_CHARS = 40_000;
const DEFAULT_SEARCH_LIMIT = 5;
const MIN_SEARCH_LIMIT = 1;
const MAX_SEARCH_LIMIT = 10;

const BROWSER_USER_AGENT =
  "Mozilla/5.0 (compatible; pi-codex-webui/0.11; +https://github.com/Katercong/pi-codex-webui)";

export type LookupAddress = { address: string; family: number };
export type LookupFn = (hostname: string) => Promise<LookupAddress[]>;

export interface WebToolOptions {
  fetchImpl?: typeof fetch;
  lookupImpl?: LookupFn;
  signal?: AbortSignal;
  timeoutMs?: number;
}

export interface WebFetchResult {
  url: string;
  finalUrl: string;
  status: number;
  contentType: string;
  title: string | null;
  text: string;
  truncated: boolean;
  totalChars: number;
}

export interface WebSearchResultItem {
  title: string;
  url: string;
  snippet: string;
}

export interface WebSearchResult {
  provider: Exclude<WebSearchProvider, "auto">;
  query: string;
  results: WebSearchResultItem[];
  markdown: string;
}

/* -------------------------------------------------------------------------- */
/* SSRF 防护与公网地址校验                                                      */
/* -------------------------------------------------------------------------- */

function ipv4ToInt(ip: string): number | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    value = ((value << 8) | n) >>> 0;
  }
  return value;
}

function isPrivateIpv4Int(addr: number): boolean {
  const a = (addr >>> 24) & 0xff;
  const b = (addr >>> 16) & 0xff;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8
  if (a === 169 && b === 254) return true; // 169.254.0.0/16
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a >= 224) return true; // 224.0.0.0/4 multicast & 240.0.0.0/4 reserved
  return false;
}

function expandIpv6(ip: string): number[] | null {
  let clean = ip.toLowerCase().split("%")[0] ?? "";
  if (!clean) return null;
  const lastColon = clean.lastIndexOf(":");
  if (lastColon !== -1 && clean.slice(lastColon + 1).includes(".")) {
    const v4 = ipv4ToInt(clean.slice(lastColon + 1));
    if (v4 === null) return null;
    const hi = ((v4 >>> 16) & 0xffff).toString(16);
    const lo = (v4 & 0xffff).toString(16);
    clean = `${clean.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = clean.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":").filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":").filter(Boolean) : [];
  if (halves.length === 1 && left.length !== 8) return null;
  const missing = 8 - left.length - right.length;
  if (missing < 0) return null;

  const groups = [...left, ...Array.from({ length: missing }, () => "0"), ...right];
  if (groups.length !== 8) return null;
  const nums: number[] = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    nums.push(parseInt(g, 16));
  }
  return nums;
}

/**
 * 判断 IP（IPv4 / IPv6 / IPv4-mapped IPv6）是否为非公网受限地址。
 */
export function isRestrictedIp(rawIp: string): boolean {
  const ip = rawIp.trim().replace(/^\[|\]$/g, "");
  const version = net.isIP(ip);
  if (version === 4) {
    const intVal = ipv4ToInt(ip);
    return intVal === null || isPrivateIpv4Int(intVal);
  }
  if (version === 6) {
    const groups = expandIpv6(ip);
    if (!groups) return true;
    const allZero = groups.every((g) => g === 0);
    if (allZero) return true; // ::
    const isLoopback = groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1;
    if (isLoopback) return true; // ::1
    const first = groups[0]!;
    if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7
    if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10
    if ((first & 0xff00) === 0xff00) return true; // ff00::/8
    // IPv4-mapped IPv6 (::ffff:a.b.c.d) 或 IPv4-compatible IPv6 (::a.b.c.d)
    const isV4Mapped =
      groups.slice(0, 5).every((g) => g === 0) && (groups[5] === 0xffff || groups[5] === 0);
    if (isV4Mapped) {
      const v4 = ((groups[6]! << 16) | groups[7]!) >>> 0;
      return isPrivateIpv4Int(v4);
    }
    return false;
  }
  return true;
}

const defaultLookup: LookupFn = async (hostname) => {
  const records = await dns.lookup(hostname, { all: true, verbatim: true });
  return records.map((r) => ({ address: r.address, family: r.family }));
};

/**
 * 校验目标 URL 是否安全可访问（仅放行公网 http/https，防 SSRF 与 DNS 重绑定内网地址）。
 */
export async function assertSafePublicUrl(rawUrl: string, lookupImpl: LookupFn = defaultLookup): Promise<{
  parsed: URL;
  resolvedAddresses: LookupAddress[];
}> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("无效的 URL 地址");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("仅支持访问 http 或 https 协议的网页");
  }
  if (parsed.username || parsed.password) {
    throw new Error("禁止访问包含账号密码信息的 URL");
  }

  const hostname = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!hostname) {
    throw new Error("URL 缺少主机名");
  }
  if (
    hostname === "localhost" ||
    hostname.endsWith(".localhost") ||
    hostname.endsWith(".local") ||
    hostname.endsWith(".internal")
  ) {
    throw new Error("禁止访问本机或内网地址");
  }

  if (net.isIP(hostname)) {
    if (isRestrictedIp(hostname)) {
      throw new Error("禁止访问内网或受限 IP 地址");
    }
    return { parsed, resolvedAddresses: [{ address: hostname, family: net.isIP(hostname) }] };
  }

  let resolved: LookupAddress[];
  try {
    resolved = (await lookupImpl(hostname)).map(({ address }) => ({ address, family: net.isIP(address) }));
  } catch {
    throw new Error(`无法解析域名：${hostname}`);
  }
  if (!resolved.length) {
    throw new Error(`域名未解析出有效地址：${hostname}`);
  }
  for (const record of resolved) {
    if (isRestrictedIp(record.address)) {
      throw new Error("目标域名解析到了受限或内网地址，已拒绝访问");
    }
  }
  return { parsed, resolvedAddresses: resolved };
}

function pinnedGet(url: URL, addresses: LookupAddress[], headers: Record<string, string>, signal: AbortSignal): Promise<Response> {
  const transport = url.protocol === "https:" ? https : http;
  return new Promise((resolve, reject) => {
    const first = addresses[0];
    if (!first) throw new Error("缺少已校验的目标地址");
    // 每跳独立建立连接，保留 URL 中的主机名用于 Host 和 TLS 校验。
    const request = transport.get(url, {
      agent: false,
      signal,
      headers,
      lookup(_hostname, options, callback) {
        if (options.all) callback(null, addresses);
        else callback(null, first.address, first.family);
      },
    }, (message) => {
      try {
        const status = message.statusCode ?? 200;
        const responseHeaders = new Headers();
        for (const [name, value] of Object.entries(message.headers)) {
          if (value !== undefined) responseHeaders.set(name, String(value));
        }
        const empty = status === 204 || status === 205 || status === 304;
        if (empty) message.resume();
        const body = empty ? null : Readable.toWeb(message) as ReadableStream<Uint8Array>;
        resolve(new Response(body, { status, headers: responseHeaders }));
      } catch (error) {
        message.destroy();
        reject(error);
      }
    });
    request.on("error", reject);
  });
}

/* -------------------------------------------------------------------------- */
/* 超时信号与流式限长读取                                                      */
/* -------------------------------------------------------------------------- */

function createTimedSignal(
  timeoutMs: number,
  externalSignal?: AbortSignal,
): { signal: AbortSignal; cleanup: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error("请求超时"));
  }, timeoutMs);
  const onAbort = () => controller.abort(externalSignal?.reason);
  if (externalSignal) {
    if (externalSignal.aborted) {
      onAbort();
    } else {
      externalSignal.addEventListener("abort", onAbort, { once: true });
    }
  }
  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      externalSignal?.removeEventListener("abort", onAbort);
    },
  };
}

async function readResponseTextLimited(response: Response, maxBytes: number): Promise<string> {
  const contentLengthHeader = response.headers.get("content-length");
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      void response.body?.cancel().catch(() => {});
      throw new Error(`响应体积过大（超过 ${Math.round(maxBytes / (1024 * 1024))} MB 上限）`);
    }
  }

  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new Error(`响应体积过大（超过 ${Math.round(maxBytes / (1024 * 1024))} MB 上限）`);
    }
    return text;
  }

  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`响应体积过大（超过 ${Math.round(maxBytes / (1024 * 1024))} MB 上限）`);
      }
      chunks.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
}

/* -------------------------------------------------------------------------- */
/* HTML 解码与 Markdown 转换                                                   */
/* -------------------------------------------------------------------------- */

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  copy: "©",
  reg: "®",
  mdash: "—",
  ndash: "–",
  hellip: "…",
  laquo: "«",
  raquo: "»",
};

export function decodeHtmlEntities(input: string): string {
  return input.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (full, entity: string) => {
    if (entity.startsWith("#x") || entity.startsWith("#X")) {
      const cp = parseInt(entity.slice(2), 16);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : full;
    }
    if (entity.startsWith("#")) {
      const cp = parseInt(entity.slice(1), 10);
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : full;
    }
    return NAMED_ENTITIES[entity.toLowerCase()] ?? full;
  });
}

function stripTags(html: string): string {
  return decodeHtmlEntities(html.replace(/<[^>]+>/g, " ")).replace(/\s+/g, " ").trim();
}

function resolveLink(href: string, baseUrl: string): string {
  const cleaned = decodeHtmlEntities(href).trim();
  if (!cleaned || /^javascript:/i.test(cleaned) || /^data:/i.test(cleaned)) return "";
  try {
    return new URL(cleaned, baseUrl).toString();
  } catch {
    return "";
  }
}

/**
 * 将 HTML 转换为适合 LLM 阅读的干净 Markdown，并提取 `<title>`。
 */
export function htmlToMarkdown(html: string, baseUrl: string): { title: string | null; markdown: string } {
  const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const title = titleMatch ? stripTags(titleMatch[1]!) || null : null;

  let text = html;
  // 移除不可见与噪声区块
  text = text.replace(/<!--[\s\S]*?-->/g, "");
  text = text.replace(/<(script|style|noscript|template|svg|iframe|canvas)\b[^>]*>[\s\S]*?<\/\1>/gi, "");

  // 代码块优先保护
  const codeBlocks: string[] = [];
  text = text.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_, inner: string) => {
    const code = decodeHtmlEntities(inner.replace(/<[^>]+>/g, "")).replace(/\r\n/g, "\n").trim();
    const token = `\n\n__WEB_FETCH_CODE_${codeBlocks.length}__\n\n`;
    codeBlocks.push(`\`\`\`\n${code}\n\`\`\``);
    return token;
  });

  // 标题
  text = text.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_, level: string, inner: string) => {
    const content = stripTags(inner);
    return content ? `\n\n${"#".repeat(Number(level))} ${content}\n\n` : "\n\n";
  });

  // 引用
  text = text.replace(/<blockquote\b[^>]*>([\s\S]*?)<\/blockquote>/gi, (_, inner: string) => {
    const content = stripTags(inner);
    return content ? `\n\n> ${content}\n\n` : "\n\n";
  });

  // 链接
  text = text.replace(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_, href: string, inner: string) => {
    const label = stripTags(inner);
    const resolved = resolveLink(href, baseUrl);
    if (!label) return "";
    if (!resolved) return label;
    return `[${label}](${resolved})`;
  });

  // 行内代码
  text = text.replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_, inner: string) => {
    const content = decodeHtmlEntities(inner.replace(/<[^>]+>/g, "")).trim();
    return content ? `\`${content}\`` : "";
  });

  // 列表项与换行语义标签
  text = text.replace(/<li\b[^>]*>/gi, "\n- ");
  text = text.replace(/<br\s*\/?>/gi, "\n");
  text = text.replace(/<\/?(?:p|div|section|article|header|footer|main|aside|nav|ul|ol|table|tr|hr)\b[^>]*>/gi, "\n\n");
  text = text.replace(/<\/?(?:td|th)\b[^>]*>/gi, " | ");

  // 剥离其余标签并解码实体
  text = text.replace(/<[^>]+>/g, "");
  text = decodeHtmlEntities(text);

  // 逐行清理空白并压缩空行
  text = text
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  // 还原代码块
  for (let i = 0; i < codeBlocks.length; i += 1) {
    text = text.replace(`__WEB_FETCH_CODE_${i}__`, codeBlocks[i]!);
  }

  return { title, markdown: text };
}

/* -------------------------------------------------------------------------- */
/* web_fetch                                                                  */
/* -------------------------------------------------------------------------- */

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.round(value)));
}

/**
 * 抓取单个公网网页并转为干净 Markdown（含 SSRF 校验、重定向逐跳复检、超时与体积限制）。
 */
export async function webFetch(
  params: { url: string; maxChars?: number },
  options: WebToolOptions = {},
): Promise<WebFetchResult> {
  const lookupImpl = options.lookupImpl ?? defaultLookup;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxChars = clampInt(params.maxChars, DEFAULT_FETCH_CHARS, MIN_FETCH_CHARS, MAX_FETCH_CHARS);

  if (typeof params.url !== "string" || !params.url.trim()) {
    throw new Error("请提供有效的网页 URL");
  }

  const { parsed: initialUrl, resolvedAddresses: initialAddresses } = await assertSafePublicUrl(params.url.trim(), lookupImpl);
  let currentUrl = initialUrl;
  let resolvedAddresses = initialAddresses;

  const { signal, cleanup } = createTimedSignal(timeoutMs, options.signal);
  try {
    let response: Response | null = null;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      const headers = {
        "User-Agent": BROWSER_USER_AGENT,
        Accept: "text/html,application/xhtml+xml,text/plain,application/json;q=0.9,*/*;q=0.1",
      };
      response = options.fetchImpl
        ? await options.fetchImpl(currentUrl.toString(), { method: "GET", redirect: "manual", signal, headers })
        : await pinnedGet(currentUrl, resolvedAddresses, headers, signal);

      const isRedirect = response.status >= 300 && response.status < 400;
      if (!isRedirect) break;
      const location = response.headers.get("location");
      void response.body?.cancel().catch(() => {});
      if (!location) {
        throw new Error(`目标网页返回重定向（HTTP ${response.status}）但缺少 Location 头`);
      }
      if (hop === MAX_REDIRECTS) {
        throw new Error("重定向次数过多（超过 5 次）");
      }
      const nextUrl = new URL(location, currentUrl).toString();
      ({ parsed: currentUrl, resolvedAddresses } = await assertSafePublicUrl(nextUrl, lookupImpl));
    }

    if (!response) {
      throw new Error("未收到网页响应");
    }

    const contentType = (response.headers.get("content-type") ?? "application/octet-stream").split(";")[0]!.trim().toLowerCase();
    const isText =
      contentType.startsWith("text/") ||
      contentType.includes("html") ||
      contentType.includes("json") ||
      contentType.includes("xml") ||
      contentType.includes("javascript");

    if (!isText) {
      void response.body?.cancel().catch(() => {});
      const sizeHeader = response.headers.get("content-length") ?? "未知";
      const summary = `无法将二进制内容转为文本（Content-Type: ${contentType}，大小：${sizeHeader} 字节）。`;
      return {
        url: initialUrl.toString(),
        finalUrl: currentUrl.toString(),
        status: response.status,
        contentType,
        title: null,
        text: summary,
        truncated: false,
        totalChars: summary.length,
      };
    }

    const rawBody = await readResponseTextLimited(response, MAX_FETCH_BYTES);
    let title: string | null = null;
    let bodyText: string;

    if (contentType.includes("html") || /^\s*<(?:!doctype|html)\b/i.test(rawBody)) {
      const converted = htmlToMarkdown(rawBody, currentUrl.toString());
      title = converted.title;
      bodyText = converted.markdown;
    } else if (contentType.includes("json")) {
      try {
        bodyText = `\`\`\`json\n${JSON.stringify(JSON.parse(rawBody), null, 2)}\n\`\`\``;
      } catch {
        bodyText = rawBody.trim();
      }
    } else {
      bodyText = rawBody.trim();
    }

    const totalChars = bodyText.length;
    const truncated = totalChars > maxChars;
    const text = truncated
      ? `${bodyText.slice(0, maxChars).trimEnd()}\n\n[内容已截断：共 ${totalChars} 字符，仅展示前 ${maxChars} 字符]`
      : bodyText;

    return {
      url: initialUrl.toString(),
      finalUrl: currentUrl.toString(),
      status: response.status,
      contentType,
      title,
      text,
      truncated,
      totalChars,
    };
  } finally {
    cleanup();
  }
}

/* -------------------------------------------------------------------------- */
/* web_search                                                                 */
/* -------------------------------------------------------------------------- */

export function resolveEffectiveSearchProvider(
  config: StoredWebSearchConfig,
): Exclude<WebSearchProvider, "auto"> {
  if (config.provider !== "auto") {
    return config.provider;
  }
  if (config.tavilyApiKey) return "tavily";
  if (config.braveApiKey) return "brave";
  if (config.searxngUrl) return "searxng";
  return "duckduckgo";
}

function unwrapDuckDuckGoUrl(rawHref: string): string {
  const decoded = decodeHtmlEntities(rawHref).trim();
  if (!decoded) return "";
  const full = decoded.startsWith("//") ? `https:${decoded}` : decoded;
  try {
    const parsed = new URL(full, "https://duckduckgo.com");
    const uddg = parsed.searchParams.get("uddg");
    if (uddg) return uddg;
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return parsed.toString();
    }
  } catch {
    return "";
  }
  return "";
}

export function parseDuckDuckGoHtml(html: string, limit: number): WebSearchResultItem[] {
  const results: WebSearchResultItem[] = [];
  const seen = new Set<string>();

  // HTML 版：result__a + result__snippet
  const linkRe = /<a\b[^>]*class=["'][^"']*result__a[^"']*["'][^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  const matches: Array<{ index: number; end: number; href: string; title: string }> = [];
  let match: RegExpExecArray | null;
  while ((match = linkRe.exec(html)) !== null) {
    matches.push({
      index: match.index,
      end: match.index + match[0].length,
      href: match[1]!,
      title: stripTags(match[2]!),
    });
  }

  for (let i = 0; i < matches.length && results.length < limit; i += 1) {
    const item = matches[i]!;
    const url = unwrapDuckDuckGoUrl(item.href);
    if (!url || !item.title || seen.has(url)) continue;
    seen.add(url);
    const nextStart = matches[i + 1]?.index ?? Math.min(html.length, item.end + 1600);
    const chunk = html.slice(item.end, nextStart);
    const snippetMatch = /class=["'][^"']*result__snippet[^"']*["'][^>]*>([\s\S]*?)<\/(?:a|div|span|td)>/i.exec(chunk);
    const snippet = snippetMatch ? stripTags(snippetMatch[1]!) : "";
    results.push({ title: item.title, url, snippet });
  }

  if (results.length > 0) return results;

  // Lite 版回退：result-link + result-snippet
  const liteLinkRe = /<a\b[^>]*rel=["']nofollow["'][^>]*class=["'][^"']*result-link[^"']*["'][^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi;
  const liteMatches: Array<{ index: number; end: number; href: string; title: string }> = [];
  while ((match = liteLinkRe.exec(html)) !== null) {
    liteMatches.push({
      index: match.index,
      end: match.index + match[0].length,
      href: match[1]!,
      title: stripTags(match[2]!),
    });
  }
  for (let i = 0; i < liteMatches.length && results.length < limit; i += 1) {
    const item = liteMatches[i]!;
    const url = unwrapDuckDuckGoUrl(item.href);
    if (!url || !item.title || seen.has(url)) continue;
    seen.add(url);
    const nextStart = liteMatches[i + 1]?.index ?? Math.min(html.length, item.end + 1200);
    const chunk = html.slice(item.end, nextStart);
    const snippetMatch = /class=["'][^"']*result-snippet[^"']*["'][^>]*>([\s\S]*?)<\/td>/i.exec(chunk);
    const snippet = snippetMatch ? stripTags(snippetMatch[1]!) : "";
    results.push({ title: item.title, url, snippet });
  }

  return results;
}

function formatSearchResultsMarkdown(
  provider: string,
  query: string,
  results: WebSearchResultItem[],
): string {
  if (results.length === 0) {
    return provider === "duckduckgo"
      ? `未获取到「${query}」的搜索结果（可能触发了免 Key 搜索限流或无匹配）。可在系统浮层的「联网搜索」中配置 Tavily、Brave 或自建 SearXNG 提升稳定性。`
      : `未获取到「${query}」的搜索结果。`;
  }
  const lines = [`搜索「${query}」（${provider}，${results.length} 条结果）：`];
  for (let i = 0; i < results.length; i += 1) {
    const r = results[i]!;
    lines.push(`${i + 1}. [${r.title}](${r.url})`);
    if (r.snippet) lines.push(`   ${r.snippet}`);
  }
  return lines.join("\n");
}

async function searchTavily(
  query: string,
  limit: number,
  apiKey: string,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
): Promise<WebSearchResultItem[]> {
  const res = await fetchImpl("https://api.tavily.com/search", {
    method: "POST",
    signal,
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ api_key: apiKey, query, max_results: limit, include_answer: false }),
  });
  if (!res.ok) {
    throw new Error(`Tavily 搜索请求失败（HTTP ${res.status}）`);
  }
  const data = (await res.json()) as { results?: Array<Record<string, unknown>> };
  const raw = Array.isArray(data.results) ? data.results : [];
  return raw
    .map((item) => ({
      title: typeof item.title === "string" ? item.title.trim() : "",
      url: typeof item.url === "string" ? item.url.trim() : "",
      snippet: typeof item.content === "string" ? item.content.replace(/\s+/g, " ").trim().slice(0, 400) : "",
    }))
    .filter((item) => item.title && item.url)
    .slice(0, limit);
}

async function searchBrave(
  query: string,
  limit: number,
  apiKey: string,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
): Promise<WebSearchResultItem[]> {
  const url = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${limit}`;
  const res = await fetchImpl(url, {
    method: "GET",
    signal,
    headers: {
      Accept: "application/json",
      "X-Subscription-Token": apiKey,
    },
  });
  if (!res.ok) {
    throw new Error(`Brave 搜索请求失败（HTTP ${res.status}）`);
  }
  const data = (await res.json()) as { web?: { results?: Array<Record<string, unknown>> } };
  const raw = Array.isArray(data.web?.results) ? data.web.results : [];
  return raw
    .map((item) => ({
      title: typeof item.title === "string" ? item.title.trim() : "",
      url: typeof item.url === "string" ? item.url.trim() : "",
      snippet:
        typeof item.description === "string"
          ? stripTags(item.description).slice(0, 400)
          : "",
    }))
    .filter((item) => item.title && item.url)
    .slice(0, limit);
}

async function searchSearxng(
  query: string,
  limit: number,
  baseUrl: string,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
): Promise<WebSearchResultItem[]> {
  const cleanBase = baseUrl.trim().replace(/\/+$/, "");
  const url = `${cleanBase}/search?q=${encodeURIComponent(query)}&format=json`;
  const res = await fetchImpl(url, {
    method: "GET",
    signal,
    headers: { Accept: "application/json" },
  });
  if (!res.ok) {
    throw new Error(`SearXNG 搜索请求失败（HTTP ${res.status}）`);
  }
  const rawText = await readResponseTextLimited(res, MAX_FETCH_BYTES);
  const data = JSON.parse(rawText) as { results?: Array<Record<string, unknown>> };
  const raw = Array.isArray(data.results) ? data.results : [];
  return raw
    .map((item) => ({
      title: typeof item.title === "string" ? stripTags(item.title) : "",
      url: typeof item.url === "string" ? item.url.trim() : "",
      snippet: typeof item.content === "string" ? stripTags(item.content).slice(0, 400) : "",
    }))
    .filter((item) => item.title && item.url)
    .slice(0, limit);
}

async function searchDuckDuckGo(
  query: string,
  limit: number,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
): Promise<WebSearchResultItem[]> {
  const endpoints = [
    `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`,
    `https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(query)}`,
  ];
  let lastError: Error | null = null;
  for (const endpoint of endpoints) {
    try {
      const res = await fetchImpl(endpoint, {
        method: "GET",
        signal,
        headers: {
          "User-Agent": BROWSER_USER_AGENT,
          Accept: "text/html,application/xhtml+xml",
          "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
        },
      });
      if (!res.ok) {
        lastError = new Error(`DuckDuckGo 请求返回 HTTP ${res.status}`);
        continue;
      }
      const html = await readResponseTextLimited(res, MAX_FETCH_BYTES);
      const parsed = parseDuckDuckGoHtml(html, limit);
      if (parsed.length > 0) return parsed;
    } catch (err) {
      lastError = err instanceof Error ? err : new Error(String(err));
    }
  }
  if (lastError) {
    throw new Error(`${lastError.message}；可在「联网搜索」设置中配置 Tavily、Brave 或自建 SearXNG。`);
  }
  return [];
}

/**
 * 执行联网搜索（自动按配置优先级路由）。
 */
export async function webSearch(
  params: { query: string; limit?: number },
  config: StoredWebSearchConfig,
  options: WebToolOptions = {},
): Promise<WebSearchResult> {
  const query = typeof params.query === "string" ? params.query.trim() : "";
  if (!query) {
    throw new Error("请提供搜索关键词");
  }
  const limit = clampInt(params.limit, DEFAULT_SEARCH_LIMIT, MIN_SEARCH_LIMIT, MAX_SEARCH_LIMIT);
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const provider = resolveEffectiveSearchProvider(config);

  const { signal, cleanup } = createTimedSignal(timeoutMs, options.signal);
  try {
    let results: WebSearchResultItem[];
    if (provider === "tavily") {
      if (!config.tavilyApiKey) {
        throw new Error("未配置 Tavily API Key，请在「联网搜索」设置中填写或切换为自动模式");
      }
      results = await searchTavily(query, limit, config.tavilyApiKey, fetchImpl, signal);
    } else if (provider === "brave") {
      if (!config.braveApiKey) {
        throw new Error("未配置 Brave API Key，请在「联网搜索」设置中填写或切换为自动模式");
      }
      results = await searchBrave(query, limit, config.braveApiKey, fetchImpl, signal);
    } else if (provider === "searxng") {
      if (!config.searxngUrl) {
        throw new Error("未配置 SearXNG 地址，请在「联网搜索」设置中填写或切换为自动模式");
      }
      results = await searchSearxng(query, limit, config.searxngUrl, fetchImpl, signal);
    } else {
      results = await searchDuckDuckGo(query, limit, fetchImpl, signal);
    }

    return {
      provider,
      query,
      results,
      markdown: formatSearchResultsMarkdown(provider, query, results),
    };
  } finally {
    cleanup();
  }
}
