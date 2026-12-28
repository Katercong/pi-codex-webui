"use client";

import { Fragment, memo, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { Marked, type MarkedToken, type Token, type Tokens } from "marked";
import type { ChatCodeBlock, GeneratedImageAsset } from "@shared/index";

import { extractOrderedImagePathsFromText } from "./imagePaths";
import { usePacedText } from "./usePacedText";
import { IconCheck, IconCopyCode } from "../ui/Icons";

/* -------------------------------------------------------------------------- */
/* 轻量语法高亮（复用 tokens.css / shell.css 中的 .tk-* 令牌类）                */
/* -------------------------------------------------------------------------- */

const KEYWORDS = new Set([
  "as",
  "async",
  "await",
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "default",
  "def",
  "delete",
  "do",
  "elif",
  "else",
  "enum",
  "export",
  "extends",
  "false",
  "finally",
  "for",
  "from",
  "function",
  "if",
  "implements",
  "import",
  "in",
  "interface",
  "let",
  "new",
  "null",
  "of",
  "pass",
  "private",
  "protected",
  "public",
  "raise",
  "readonly",
  "return",
  "static",
  "switch",
  "this",
  "throw",
  "true",
  "try",
  "type",
  "typeof",
  "undefined",
  "var",
  "void",
  "while",
  "with",
  "yield",
]);

const BUILTIN_TYPES = new Set([
  "any",
  "Array",
  "boolean",
  "Buffer",
  "Error",
  "Map",
  "never",
  "number",
  "object",
  "Promise",
  "Record",
  "Set",
  "string",
  "unknown",
]);

const TOKEN_RE =
  /(\/\/[^\n]*|\/\*[\s\S]*?\*\/|#[^\n]*)|("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`)|(\b0x[0-9a-fA-F]+\b|\b\d+(?:\.\d+)?\b)|(\b[A-Za-z_$][\w$]*\b)/g;

function highlightLine(line: string, lineIndex: number): ReactNode[] {
  if (!line) return [];
  const nodes: ReactNode[] = [];
  let lastIndex = 0;
  TOKEN_RE.lastIndex = 0;

  let match: RegExpExecArray | null;
  let tokenIdx = 0;
  while ((match = TOKEN_RE.exec(line)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(line.slice(lastIndex, match.index));
    }

    const [full, comment, str, num, ident] = match;
    const key = `${lineIndex}-${tokenIdx++}`;

    if (comment) {
      nodes.push(
        <span key={key} className="tk-com">
          {comment}
        </span>,
      );
    } else if (str) {
      nodes.push(
        <span key={key} className="tk-str">
          {str}
        </span>,
      );
    } else if (num) {
      nodes.push(
        <span key={key} className="tk-num">
          {num}
        </span>,
      );
    } else if (ident) {
      const nextChar = line[match.index + full.length];
      if (KEYWORDS.has(ident)) {
        nodes.push(
          <span key={key} className="tk-kw">
            {ident}
          </span>,
        );
      } else if (BUILTIN_TYPES.has(ident) || /^[A-Z][A-Za-z0-9_]*$/.test(ident)) {
        nodes.push(
          <span key={key} className="tk-ty">
            {ident}
          </span>,
        );
      } else if (nextChar === "(") {
        nodes.push(
          <span key={key} className="tk-fn">
            {ident}
          </span>,
        );
      } else {
        nodes.push(ident);
      }
    }

    lastIndex = match.index + full.length;
  }

  if (lastIndex < line.length) {
    nodes.push(line.slice(lastIndex));
  }
  return nodes;
}

/* -------------------------------------------------------------------------- */
/* 代码块卡片（.code-card）                                                    */
/* -------------------------------------------------------------------------- */

export interface CodeCardProps {
  language: string;
  code: string;
  filename?: string;
}

export async function copyText(text: string): Promise<boolean> {
  if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      /* 降级为选中复制 */
    }
  }
  if (typeof document === "undefined") return false;
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  textarea.select();
  const ok = document.execCommand("copy");
  document.body.removeChild(textarea);
  return ok;
}

// Format only whitespace. Parsing and re-serializing would round long IDs and discard duplicate keys.
function prettyJson(source: string) {
  if (!/^\s*[[{]/.test(source)) return null;
  try {
    JSON.parse(source);
  } catch {
    return null;
  }
  let level = 0,
    result = "";
  const indent = () => "\n" + "  ".repeat(Math.min(32, level));
  for (const [piece] of source.matchAll(/"(?:\\.|[^"\\])*"|\{\s*\}|\[\s*\]|[^\s]/g)) {
    if (piece === "[" || piece === "{") {
      level++;
      result += piece + indent();
    } else if (piece === "]" || piece === "}") {
      level--;
      result += indent() + piece;
    } else if (piece === ",") result += "," + indent();
    else if (piece === ":") result += ": ";
    else result += piece;
  }
  return result;
}

export const CodeCard = memo(function CodeCard({ language, code, filename }: CodeCardProps) {
  const [feedback, setFeedback] = useState("");
  const [raw, setRaw] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );
  async function handleCopy() {
    const ok = await copyText(code).catch(() => false);
    setFeedback(ok ? "已复制" : "复制失败");
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setFeedback(""), 1600);
  }
  const json = useMemo(() => (language.toLowerCase() === "json" ? prettyJson(code) : null), [language, code]);
  const formatted = json !== null && json !== code.trim();
  const source = formatted && !raw ? json : code;
  const lines = useMemo(() => source.split("\n"), [source]);
  const long = lines.length > 16;
  const compact = !filename && !formatted && lines.length === 1 && source.length <= 110;
  const label = filename || language || "text";
  const copy = (
    <button
      type="button"
      className={`code-copy-btn${feedback === "已复制" ? " is-copied" : ""}`}
      data-error={feedback === "复制失败"}
      onClick={handleCopy}
      aria-label="复制代码"
      title="复制代码"
    >
      {feedback === "已复制" ? <IconCheck /> : <IconCopyCode />}
      <span aria-live="polite">{feedback || "复制"}</span>
    </button>
  );
  const badge = (
    <span className="code-card-lang mono" title={label}>
      {label}
    </span>
  );
  return (
    <div className="code-card" data-compact={compact}>
      {compact ? (
        badge
      ) : (
        <div className="code-card-head">
          {badge}
          {formatted && (
            <button type="button" className="code-copy-btn" onClick={() => setRaw(!raw)}>
              {raw ? "格式化" : "原文"}
            </button>
          )}
          {copy}
        </div>
      )}
      <pre className="code-card-pre scroll-thin mono" aria-label={label}>
        <code>
          {lines.slice(0, long && !expanded ? 10 : undefined).map((line, index) => (
            <span key={index} className="code-line">
              {index > 0 ? "\n" : null}
              {line.length > 4096 ? line : highlightLine(line, index)}
            </span>
          ))}
        </code>
      </pre>
      {compact && copy}
      {long && (
        <button
          type="button"
          className="code-expand"
          aria-expanded={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? "收起代码" : `展开剩余 ${lines.length - 10} 行`}
        </button>
      )}
    </div>
  );
});

const markdown = new Marked({ gfm: true, breaks: true });
type BlockCache = { prefix: string; tokens: Token[] };

function lexLive(source: string, cache: BlockCache) {
  const definition = /(?:^|\n) {0,3}\[[^\]]+\]:/;
  if (!source.startsWith(cache.prefix) || definition.test(source.slice(cache.prefix.length))) {
    cache.prefix = "";
    cache.tokens = [];
  }
  const tail = source.slice(cache.prefix.length);
  const tokens = markdown.lexer(tail);
  const blocks = cache.tokens.concat(tokens);
  if (definition.test(tail) || tokens.some((t) => t.type === "def")) return blocks;

  // Freeze only at a blank line, leaving two blocks for lookahead and list continuation.
  let following = 0,
    hasNonList = false,
    boundary = 0;
  for (let i = tokens.length - 1; i >= 0; i--) {
    const token = tokens[i]!;
    if (token.type === "space") {
      if (!boundary && following >= 2) boundary = i + 1;
    } else {
      if (token.type === "list" && !hasNonList) boundary = 0;
      if (token.type !== "list") hasNonList = true;
      following++;
    }
  }
  if (boundary) {
    const frozen = tokens.slice(0, boundary);
    const raw = frozen.map((t) => t.raw).join("");
    if (raw && tail.startsWith(raw)) {
      cache.prefix += raw;
      cache.tokens = cache.tokens.concat(frozen);
    }
  }
  return blocks;
}

function parseBlocks(text: string, live: boolean, cache?: BlockCache): Token[] {
  if (!text.trim()) return [];
  if (!live && /^\s*[[{]/.test(text)) {
    try {
      JSON.parse(text);
      return [{ type: "code", lang: "json", text, raw: text }];
    } catch {
      /* Markdown link or unfinished object */
    }
  }
  // A partial destination should never be exposed as a clickable link.
  const source = live
    ? text.replace(
        /(?:\*\*)?\[([^\]\n]+)\]\((https?:\/\/\S*)$/i,
        (whole, label: string, destination: string) => {
          let depth = 1;
          for (const c of destination) {
            if (c === "(") depth++;
            if (c === ")" && --depth === 0) return whole;
          }
          return label;
        },
      )
    : text;
  try {
    return (cache ? lexLive(source, cache) : markdown.lexer(source)).filter(
      (t) => t.type !== "space" && t.type !== "def",
    );
  } catch {
    return [{ type: "text", raw: text, text }];
  }
}

// Render a restricted set of elements. Never inject model HTML or load model-provided images.
function renderTokens(tokens: Token[], live = false, depth = 0): ReactNode {
  if (depth > 40) return tokens.map((t) => t.raw).join("");
  return tokens.map((item, i) => {
    const t = item as MarkedToken;
    const last = live && i === tokens.length - 1;
    const children = (parts: Token[]) => renderTokens(parts, last, depth + 1);
    const caret = last ? <span className="stream-caret" aria-hidden="true" /> : null;
    switch (t.type) {
      case "def":
      case "space":
        return null;
      case "hr":
        return <hr key={i} className="md-rule" />;
      case "heading": {
        const Tag = `h${t.depth}` as "h1" | "h2" | "h3" | "h4" | "h5" | "h6";
        return (
          <Tag key={i} className={`md-heading md-h${t.depth}`}>
            {children(t.tokens)}
            {caret}
          </Tag>
        );
      }
      case "paragraph":
        return (
          <p key={i} className="md-para">
            {children(t.tokens)}
            {caret}
          </p>
        );
      case "blockquote":
        return (
          <blockquote key={i} className="md-quote">
            {children(t.tokens)}
          </blockquote>
        );
      case "list": {
        const List = t.ordered ? "ol" : "ul";
        return (
          <List key={i} className="md-list" start={typeof t.start === "number" ? t.start : undefined}>
            {children(t.items)}
          </List>
        );
      }
      case "list_item":
        return (
          <li key={i} className={t.task ? "md-task" : undefined}>
            {children(t.tokens)}
          </li>
        );
      case "checkbox":
        return (
          <input
            key={i}
            type="checkbox"
            checked={t.checked}
            disabled
            aria-label={t.checked ? "已完成" : "未完成"}
          />
        );
      case "table": {
        const row = (cells: Tokens.TableCell[], head = false) => {
          const Cell = head ? "th" : "td";
          return cells.map((cell, j) => (
            <Cell key={j} scope={head ? "col" : undefined} style={{ textAlign: t.align[j] ?? undefined }}>
              {renderTokens(cell.tokens, false, depth + 1)}
            </Cell>
          ));
        };
        return (
          <div key={i} className="md-table scroll-thin" tabIndex={0} role="region" aria-label="表格">
            <table>
              <thead>
                <tr>{row(t.header, true)}</tr>
              </thead>
              <tbody>
                {t.rows.map((cells, k) => (
                  <tr key={k}>{row(cells)}</tr>
                ))}
              </tbody>
            </table>
          </div>
        );
      }
      case "code": {
        const [lang, filename] = t.lang?.split(/\s+/)[0].split(":") ?? [];
        return <CodeCard key={i} language={lang || "text"} filename={filename} code={t.text} />;
      }
      case "codespan":
        return (
          <code key={i} className="md-inline-code mono">
            {t.text}
          </code>
        );
      case "br":
        return <br key={i} />;
      case "strong":
        return <strong key={i}>{children(t.tokens)}</strong>;
      case "em":
        return <em key={i}>{children(t.tokens)}</em>;
      case "del":
        return <del key={i}>{children(t.tokens)}</del>;
      case "image":
      case "link": {
        const bare = t.raw === t.href;
        const href = bare ? t.href.split(/[，。！？；、）】]/)[0] : t.href;
        if (
          (bare && last) ||
          !/^https?:\/\//i.test(href) ||
          /[\\\x00-\x1f]/.test(href) ||
          !URL.canParse(href)
        )
          return t.raw;
        return (
          <Fragment key={i}>
            <a className="md-link" href={href} title={href} target="_blank" rel="noopener noreferrer">
              {bare ? href : t.type === "image" ? t.text || href : children(t.tokens)}
            </a>
            {bare ? t.raw.slice(href.length) : null}
          </Fragment>
        );
      }
      case "text":
        return t.tokens ? (
          <Fragment key={i}>
            {children(t.tokens)}
            {last && depth === 0 ? caret : null}
          </Fragment>
        ) : (
          t.text
        );
      case "escape":
        return t.text;
      default:
        return item.raw;
    }
  });
}

export interface MarkdownRendererProps {
  text: string;
  codeBlocks?: ChatCodeBlock[];
  isStreaming?: boolean;
  paceOnMount?: boolean;
  liveIndicator?: boolean;
  inlineImages?: GeneratedImageAsset[];
  allGalleryAssets?: GeneratedImageAsset[];
  renderGallery?: (
    items: GeneratedImageAsset[],
    allAssets: GeneratedImageAsset[],
    galleryKey: string,
  ) => ReactNode;
}

function normalizeImageKey(value: string): string {
  return value.trim().replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase();
}

function matchAssetByCandidate(
  candidate: string,
  available: GeneratedImageAsset[],
  consumed: Set<string>,
): GeneratedImageAsset | null {
  const norm = normalizeImageKey(candidate);
  const tail = norm.split("/").pop() ?? norm;
  for (const asset of available) {
    if (consumed.has(asset.id)) continue;
    const assetPath = asset.path ? normalizeImageKey(asset.path) : "";
    const assetAlt = asset.alt ? normalizeImageKey(asset.alt) : "";
    if (
      assetPath === norm ||
      (assetPath && norm.endsWith(`/${assetPath}`)) ||
      (assetPath && assetPath.endsWith(`/${norm}`)) ||
      (assetAlt && assetAlt === tail)
    ) {
      return asset;
    }
  }
  return null;
}

const MarkdownBlock = memo(function MarkdownBlock({ token, live }: { token: Token; live: boolean }) {
  return <>{renderTokens([token], live)}</>;
});

export const MarkdownRenderer = memo(function MarkdownRenderer({
  text,
  codeBlocks,
  isStreaming = false,
  paceOnMount = false,
  liveIndicator = false,
  inlineImages,
  allGalleryAssets,
  renderGallery,
}: MarkdownRendererProps) {
  const shown = usePacedText(text, isStreaming, paceOnMount);
  const live = isStreaming || shown !== text;
  const cache = useRef<BlockCache>({ prefix: "", tokens: [] });
  const blocks = useMemo(() => {
    if (live && shown.length > 512) return parseBlocks(shown, true, cache.current);
    cache.current = { prefix: "", tokens: [] };
    return parseBlocks(shown, live);
  }, [shown, live]);

  const { byBlock, leftovers } = useMemo(() => {
    const map = new Map<number, GeneratedImageAsset[]>();
    if (live || !inlineImages?.length || !renderGallery) {
      return { byBlock: map, leftovers: [] as GeneratedImageAsset[] };
    }
    const consumed = new Set<string>();
    for (let i = 0; i < blocks.length; i += 1) {
      const token = blocks[i]!;
      if (token.type === "code" || token.type === "hr") continue;
      const candidates = extractOrderedImagePathsFromText(token.raw ?? "");
      if (candidates.length === 0) continue;
      const attached: GeneratedImageAsset[] = [];
      for (const candidate of candidates) {
        const matched = matchAssetByCandidate(candidate, inlineImages, consumed);
        if (matched) {
          consumed.add(matched.id);
          attached.push(matched);
        }
      }
      if (attached.length > 0) map.set(i, attached);
    }
    const remaining = inlineImages.filter((asset) => !consumed.has(asset.id));
    return { byBlock: map, leftovers: remaining };
  }, [blocks, live, inlineImages, renderGallery]);

  // History also includes code extracted from the same Markdown. Nested fences may be de-indented.
  const extras = useMemo(() => {
    if (live || !codeBlocks?.length) return [];
    let embedded = false;
    markdown.walkTokens(blocks, (t) => {
      if (t.type === "code") embedded = true;
    });
    return embedded ? [] : codeBlocks;
  }, [blocks, live, codeBlocks]);

  const fullGallery = allGalleryAssets ?? inlineImages ?? [];

  if (!blocks.length && !extras.length && !live && !leftovers.length) return null;
  return (
    <div className="md-content">
      {blocks.map((token, i) => {
        const attached = byBlock.get(i);
        return (
          <Fragment key={i}>
            <MarkdownBlock token={token} live={live && i === blocks.length - 1} />
            {attached && renderGallery && renderGallery(attached, fullGallery, `blk-${i}`)}
          </Fragment>
        );
      })}
      {!blocks.length && live && <span className="stream-caret" aria-hidden="true" />}
      {extras.map((block, index) => (
        <CodeCard key={`extra-${index}`} language={block.language} code={block.code} />
      ))}
      {leftovers.length > 0 && renderGallery && renderGallery(leftovers, fullGallery, "tail")}
      {liveIndicator && <span className="stream-tail-anchor" data-live-indicator="answering" aria-hidden="true" />}
    </div>
  );
});
