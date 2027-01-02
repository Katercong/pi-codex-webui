/**
 * 共享敏感信息脱敏工具（纯 TypeScript，零 Node 依赖，供前后端共用）。
 */

const SECRET_KEY_PATTERN = "(?:api[_-]?key|private[_-]?key|secret[_-]?key|access[_-]?key|authorization|token|secret|password)";
const SENSITIVE_KEY_EXACT_RE = new RegExp(`^[A-Za-z0-9_-]{0,64}${SECRET_KEY_PATTERN}$`, "i");
const NON_SECRET_KEY_PREFIX_RE = /^(?:is|has|max|min|cost|price|count|total|num|enable|allow|require)[A-Z_-]/i;

const URL_CREDENTIALS_RE = /([a-z][a-z0-9+.-]*:\/\/)([^/\s@"<>`]+)@([^/\s@"'<>`]+)/gi;
const BEARER_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
const AUTH_BASIC_RE = /\b(Authorization\s*:\s*Basic\s+)[A-Za-z0-9+/=_-]+/gi;
const STANDALONE_BASIC_RE = /\bBasic\s+(?=[A-Za-z0-9+/=_-]{8,}\b)(?=[A-Za-z0-9+/=_-]*(?:\d|[+/=]|_[A-Za-z0-9]|[A-Z][a-z]+[A-Z]))[A-Za-z0-9+/=_-]+/g;
const OPENAI_KEY_RE = /\bsk-[A-Za-z0-9_-]{8,}\b/gi;
const GOOGLE_KEY_RE = /\bAIza[0-9A-Za-z_-]{16,}\b/g;
const GOOGLE_ACCESS_TOKEN_RE = /\bya29\.[0-9A-Za-z._-]{16,}/g;
const GOOGLE_REFRESH_TOKEN_RE = /\b1\/\/[0-9A-Za-z._-]{16,}/g;
const GOOGLE_CLIENT_SECRET_RE = /\bGOCSPX-[0-9A-Za-z_-]{12,}/g;
const GOOGLE_CLIENT_ID_RE = /\b\d+-[0-9a-zA-Z_-]{16,}\.apps\.googleusercontent\.com\b/g;
const GITHUB_TOKEN_RE = /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g;
const PEM_PRIVATE_KEY_BLOCK_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g;
const PEM_PRIVATE_KEY_HEAD_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[^\r\n]*/g;
const PERCENT_ENCODING_RE = /%[0-9a-fA-F]{2}/;
const ENCODED_TOKEN_CANDIDATE_RE = /[A-Za-z0-9._~:/?#[\]@!$&'()*+,;=%-]{12,}/g;
const MAX_URL_DECODE_DEPTH = 3;
const MAX_URL_DECODE_INPUT_LEN = 8192;

const QUOTED_JSON_KV_RE = new RegExp(
  `((["'])([A-Za-z0-9_-]{0,64}${SECRET_KEY_PATTERN})\\2\\s*:\\s*)("(?:\\\\(?:.|$)|[^"\\\\])*(?:"|$)|'(?:\\\\(?:.|$)|[^'\\\\])*(?:'|$)|[^\\s'"&;,}\\]]+)`,
  "gi",
);
const PLAIN_KV_RE = new RegExp(
  `(\\b([A-Za-z0-9_-]{0,64}${SECRET_KEY_PATTERN})\\s*[:=]\\s*)("(?:\\\\(?:.|$)|[^"\\\\])*(?:"|$)|'(?:\\\\(?:.|$)|[^'\\\\])*(?:'|$)|[^\\s'"&;,]+)`,
  "gi",
);

function isSensitiveKeyName(key: string): boolean {
  if (!SENSITIVE_KEY_EXACT_RE.test(key)) return false;
  if (NON_SECRET_KEY_PREFIX_RE.test(key)) return false;
  if (/(?:^|[_-])(?:cost|price|per)[_-]?(?:token|secret|password|api[_-]?key)$/i.test(key)) return false;
  if (/(?:cost|price)PerToken$/i.test(key)) return false;
  return true;
}

function isNonSecretLiteralValue(value: string): boolean {
  return /^(?:true|false|null|\d+(?:\.\d+)?)$/i.test(value.trim());
}

function sanitizeJsonValue(value: unknown): { value: unknown; changed: boolean } {
  if (typeof value === "string") {
    const next = sanitizeSecretText(value);
    return { value: next, changed: next !== value };
  }
  if (Array.isArray(value)) {
    let changed = false;
    const out = value.map((item) => {
      const res = sanitizeJsonValue(item);
      if (res.changed) changed = true;
      return res.value;
    });
    return { value: out, changed };
  }
  if (value && typeof value === "object") {
    let changed = false;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (isSensitiveKeyName(k)) {
        if (typeof v === "boolean" || typeof v === "number" || v === null) {
          out[k] = v;
        } else {
          if (v !== "[已脱敏]") changed = true;
          out[k] = "[已脱敏]";
        }
      } else {
        const res = sanitizeJsonValue(v);
        if (res.changed) changed = true;
        out[k] = res.value;
      }
    }
    return { value: out, changed };
  }
  return { value, changed: false };
}

function scrubPatterns(raw: string): string {
  return raw
    .replace(PEM_PRIVATE_KEY_BLOCK_RE, "[已脱敏]")
    .replace(PEM_PRIVATE_KEY_HEAD_RE, "[已脱敏]")
    .replace(URL_CREDENTIALS_RE, "$1[已脱敏]@$3")
    .replace(BEARER_RE, "Bearer [已脱敏]")
    .replace(AUTH_BASIC_RE, "$1[已脱敏]")
    .replace(STANDALONE_BASIC_RE, "Basic [已脱敏]")
    .replace(OPENAI_KEY_RE, "sk-[已脱敏]")
    .replace(GOOGLE_KEY_RE, "AIza[已脱敏]")
    .replace(GOOGLE_ACCESS_TOKEN_RE, "[已脱敏]")
    .replace(GOOGLE_REFRESH_TOKEN_RE, "[已脱敏]")
    .replace(GOOGLE_CLIENT_SECRET_RE, "[已脱敏]")
    .replace(GOOGLE_CLIENT_ID_RE, "[已脱敏]")
    .replace(GITHUB_TOKEN_RE, "[已脱敏]")
    .replace(QUOTED_JSON_KV_RE, (full, prefix: string, keyQuote: string, keyName: string, value: string) => {
      if (!isSensitiveKeyName(keyName)) return full;
      if (!value.startsWith('"') && !value.startsWith("'") && isNonSecretLiteralValue(value)) return full;
      const quote = value.startsWith("'") ? "'" : value.startsWith('"') || keyQuote === '"' ? '"' : "";
      return prefix + quote + "[已脱敏]" + quote;
    })
    .replace(PLAIN_KV_RE, (full, prefix: string, keyName: string, value: string) => {
      if (!isSensitiveKeyName(keyName)) return full;
      if (/^authorization$/i.test(keyName) && /^(?:bearer|basic)$/i.test(value)) return full;
      if (!value.startsWith('"') && !value.startsWith("'") && isNonSecretLiteralValue(value)) return full;
      const quote = value.startsWith("'") ? "'" : value.startsWith('"') ? '"' : "";
      return prefix + quote + "[已脱敏]" + quote;
    });
}

function decodeBounded(raw: string): string {
  let current = raw;
  for (let i = 0; i < MAX_URL_DECODE_DEPTH; i++) {
    if (!PERCENT_ENCODING_RE.test(current) || current.length > MAX_URL_DECODE_INPUT_LEN) break;
    let next: string;
    try {
      next = decodeURIComponent(current);
    } catch {
      break;
    }
    if (next === current) break;
    current = next;
  }
  return current;
}

function scrubEncodedSecrets(raw: string): string {
  if (!PERCENT_ENCODING_RE.test(raw)) return raw;
  return raw.replace(ENCODED_TOKEN_CANDIDATE_RE, (segment) => {
    if (!PERCENT_ENCODING_RE.test(segment)) return segment;
    const decoded = decodeBounded(segment);
    if (decoded === segment) return segment;
    if (scrubPatterns(decoded) === decoded) return segment;
    // 含 query 参数时优先只替换敏感参数值或编码后的凭证本身，尽量保留 URL 结构。
    const redactedQuery = segment.replace(/([?&][^=&?#]+)=([^&#]*)/g, (pair, keyPart: string, valuePart: string) => {
      const decKey = decodeBounded(keyPart.slice(1));
      const decVal = decodeBounded(valuePart);
      if (isSensitiveKeyName(decKey) && decVal && !isNonSecretLiteralValue(decVal)) {
        return `${keyPart}=[已脱敏]`;
      }
      if (decVal && scrubPatterns(decVal) !== decVal) {
        return `${keyPart}=[已脱敏]`;
      }
      const decPair = `${decKey}=${decVal}`;
      if (scrubPatterns(decPair) !== decPair) {
        return `${keyPart}=[已脱敏]`;
      }
      return pair;
    });
    if (redactedQuery !== segment && scrubPatterns(decodeBounded(redactedQuery)) === decodeBounded(redactedQuery)) {
      return redactedQuery;
    }
    // 处理不含 = 的编码型凭据（例如单独出现的 1%2F%2F...、user%3Apass%40host、多重编码 URL）。
    return "[已脱敏]";
  });
}

function sanitizePlainText(raw: string): string {
  return scrubEncodedSecrets(scrubPatterns(raw));
}

export function sanitizeSecretText(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"))
  ) {
    try {
      const parsed: unknown = JSON.parse(raw);
      if (parsed && typeof parsed === "object") {
        const res = sanitizeJsonValue(parsed);
        return res.changed ? JSON.stringify(res.value) : raw;
      }
    } catch {
      // Fall through to text-based redaction for truncated or non-JSON payloads
    }
  }
  return sanitizePlainText(raw);
}
