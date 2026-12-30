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
const GITHUB_TOKEN_RE = /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g;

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

function sanitizePlainText(raw: string): string {
  return raw
    .replace(URL_CREDENTIALS_RE, "$1[已脱敏]@$3")
    .replace(BEARER_RE, "Bearer [已脱敏]")
    .replace(AUTH_BASIC_RE, "$1[已脱敏]")
    .replace(STANDALONE_BASIC_RE, "Basic [已脱敏]")
    .replace(OPENAI_KEY_RE, "sk-[已脱敏]")
    .replace(GOOGLE_KEY_RE, "AIza[已脱敏]")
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
