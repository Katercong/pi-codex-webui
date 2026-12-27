"use client";

import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import type { ChatCodeBlock } from "@shared/index";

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
  if (!line) return [" "];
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

export const CodeCard = memo(function CodeCard({ language, code, filename }: CodeCardProps) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  const handleCopy = useCallback(() => {
    void copyText(code).then((ok) => {
      if (!ok) return;
      setCopied(true);
      if (timerRef.current) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => setCopied(false), 1600);
    });
  }, [code]);

  const lines = useMemo(() => code.replace(/\n$/, "").split("\n"), [code]);
  const label = filename || language || "text";

  return (
    <div className="code-card">
      <div className="code-card-head">
        <span className="code-card-lang mono">{label}</span>
        <button
          type="button"
          className={`code-copy-btn${copied ? " is-copied" : ""}`}
          onClick={handleCopy}
          aria-label="复制代码"
        >
          {copied ? <IconCheck /> : <IconCopyCode />}
          <span>{copied ? "已复制" : "复制"}</span>
        </button>
      </div>
      <pre className="code-card-pre scroll-thin mono">
        <code>
          {lines.map((line, index) => (
            <span key={index} className="code-line">
              {highlightLine(line, index)}
              {index < lines.length - 1 ? "\n" : null}
            </span>
          ))}
        </code>
      </pre>
    </div>
  );
});

/* -------------------------------------------------------------------------- */
/* 行内 & 块级 Markdown 解析                                                   */
/* -------------------------------------------------------------------------- */

// Parse emphasis recursively, keeping code literal and never interpreting raw HTML.
function renderInline(text: string, keyPrefix: string, links = true, partial = false): ReactNode[] {
  const nodes: ReactNode[] = [];
  const tokens = /`[^`]+`|\*\*[^*]+\*\*|\[([^\]]+)\]\((https?:\/\/[^\s<>]+)|https?:\/\/[^\s<>`]+/gi;
  let offset = 0;
  for (let match; (match = tokens.exec(text));) {
    const [raw, label, destination] = match;
    if (match.index > offset) nodes.push(text.slice(offset, match.index));
    const key = keyPrefix + "-" + match.index;
    if (raw.startsWith("`")) {
      nodes.push(
        <code key={key} className="md-inline-code mono">
          {raw.slice(1, -1)}
        </code>,
      );
    } else if (raw.startsWith("**")) {
      nodes.push(<strong key={key}>{renderInline(raw.slice(2, -2), key, links, partial)}</strong>);
    } else {
      const candidate = destination ?? raw;
      let depth = 0,
        end = 0;
      for (; end < candidate.length; end++) {
        const c = candidate[end];
        if (c === "(") depth++;
        if (c === ")" && depth-- === 0) break;
        if (!destination && /[，。！？；、）】]/.test(c)) break;
      }
      const closed = !destination || candidate[end] === ")";
      const href = destination ? candidate.slice(0, end) : candidate.slice(0, end).replace(/[.,;:!?*]+$/, "");
      if (!closed) {
        // Do not expose half of a long destination as a clickable URL while streaming.
        nodes.push(partial ? label : raw);
      } else {
        tokens.lastIndex = match.index + (destination ? label.length + 4 : 0) + href.length;
        if (
          links &&
          (destination || !partial || tokens.lastIndex < text.length) &&
          URL.canParse(href) &&
          !/[\\\x00-\x1f]/.test(href)
        ) {
          nodes.push(
            <a
              key={key}
              className="md-link"
              href={href}
              title={href}
              target="_blank"
              rel="noopener noreferrer"
            >
              {label ? renderInline(label, key, false) : href}
            </a>,
          );
        } else nodes.push(text.slice(match.index, tokens.lastIndex));
      }
    }
    offset = tokens.lastIndex;
  }
  if (offset < text.length) nodes.push(text.slice(offset));
  return nodes;
}

type MdBlock =
  | { kind: "code"; language: string; filename?: string; code: string }
  | { kind: "heading"; level: 1 | 2 | 3; text: string }
  | { kind: "list"; ordered: boolean; items: string[] }
  | { kind: "quote"; lines: string[] }
  | { kind: "paragraph"; lines: string[] };

function parseMarkdownBlocks(raw: string): MdBlock[] {
  if (!raw.trim()) return [];
  const lines = raw.replace(/\r\n/g, "\n").split("\n");
  const blocks: MdBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // 围栏代码块
    const fenceMatch = /^```([^\s:]*)(?::([^\s]+))?\s*$/.exec(line.trim());
    if (fenceMatch) {
      const language = fenceMatch[1] || "text";
      const filename = fenceMatch[2] || undefined;
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length && !/^```\s*$/.test(lines[i].trim())) {
        codeLines.push(lines[i]);
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push({ kind: "code", language, filename, code: codeLines.join("\n") });
      continue;
    }

    if (!line.trim()) {
      i += 1;
      continue;
    }

    // 标题
    const headingMatch = /^(#{1,3})\s+(.+)$/.exec(line);
    if (headingMatch) {
      blocks.push({
        kind: "heading",
        level: headingMatch[1].length as 1 | 2 | 3,
        text: headingMatch[2],
      });
      i += 1;
      continue;
    }

    // 引用
    if (line.startsWith("> ")) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i].startsWith("> ")) {
        quoteLines.push(lines[i].slice(2));
        i += 1;
      }
      blocks.push({ kind: "quote", lines: quoteLines });
      continue;
    }

    // 无序列表
    if (/^\s*[-*]\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*[-*]\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*[-*]\s+/, ""));
        i += 1;
      }
      blocks.push({ kind: "list", ordered: false, items });
      continue;
    }

    // 有序列表
    if (/^\s*\d+\.\s+/.test(line)) {
      const items: string[] = [];
      while (i < lines.length && /^\s*\d+\.\s+/.test(lines[i])) {
        items.push(lines[i].replace(/^\s*\d+\.\s+/, ""));
        i += 1;
      }
      blocks.push({ kind: "list", ordered: true, items });
      continue;
    }

    // 普通段落
    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !/^```/.test(lines[i].trim()) &&
      !/^#{1,3}\s+/.test(lines[i]) &&
      !lines[i].startsWith("> ") &&
      !/^\s*[-*]\s+/.test(lines[i]) &&
      !/^\s*\d+\.\s+/.test(lines[i])
    ) {
      paraLines.push(lines[i]);
      i += 1;
    }
    blocks.push({ kind: "paragraph", lines: paraLines });
  }

  return blocks;
}

/* -------------------------------------------------------------------------- */
/* 组件导出                                                                    */
/* -------------------------------------------------------------------------- */

export interface MarkdownRendererProps {
  text: string;
  codeBlocks?: ChatCodeBlock[];
  isStreaming?: boolean;
}

export const MarkdownRenderer = memo(function MarkdownRenderer({
  text,
  codeBlocks,
  isStreaming = false,
}: MarkdownRendererProps) {
  const shown = usePacedText(text, isStreaming);
  const catchingUp = shown !== text;
  const blocks = useMemo(() => parseMarkdownBlocks(shown), [shown]);
  const extraCodeBlocks = useMemo(() => {
    if (catchingUp || !codeBlocks || codeBlocks.length === 0) return [];
    const embeddedCodes = new Set(
      blocks
        .filter((b): b is Extract<MdBlock, { kind: "code" }> => b.kind === "code")
        .map((b) => b.code.trim()),
    );
    return codeBlocks.filter((cb) => !embeddedCodes.has(cb.code.trim()));
  }, [blocks, codeBlocks, catchingUp]);

  if (blocks.length === 0 && extraCodeBlocks.length === 0 && !isStreaming) {
    return null;
  }

  const lastBlockIndex = blocks.length - 1;
  const showCaretAfterText = (isStreaming || catchingUp) && extraCodeBlocks.length === 0;

  const inline = (line: string, key: string, last: boolean) =>
    renderInline(line, key, true, showCaretAfterText && last);
  return (
    <div className="md-content">
      {blocks.map((block, index) => {
        const isLast = index === lastBlockIndex;

        if (block.kind === "code") {
          return (
            <CodeCard key={index} language={block.language} filename={block.filename} code={block.code} />
          );
        }

        if (block.kind === "heading") {
          const Tag = block.level === 1 ? "h2" : block.level === 2 ? "h3" : "h4";
          return (
            <Tag key={index} className={`md-heading md-h${block.level}`}>
              {inline(block.text, `h-${index}`, isLast)}
              {isLast && showCaretAfterText && <span className="stream-caret" aria-hidden="true" />}
            </Tag>
          );
        }

        if (block.kind === "quote") {
          return (
            <blockquote key={index} className="md-quote">
              {block.lines.map((line, li) => (
                <p key={li}>
                  {inline(line, `q-${index}-${li}`, isLast && li === block.lines.length - 1)}
                  {isLast && li === block.lines.length - 1 && showCaretAfterText && (
                    <span className="stream-caret" aria-hidden="true" />
                  )}
                </p>
              ))}
            </blockquote>
          );
        }

        if (block.kind === "list") {
          const ListTag = block.ordered ? "ol" : "ul";
          return (
            <ListTag key={index} className="md-list">
              {block.items.map((item, li) => (
                <li key={li}>
                  {inline(item, `l-${index}-${li}`, isLast && li === block.items.length - 1)}
                  {isLast && li === block.items.length - 1 && showCaretAfterText && (
                    <span className="stream-caret" aria-hidden="true" />
                  )}
                </li>
              ))}
            </ListTag>
          );
        }

        return (
          <p key={index} className="md-para">
            {block.lines.map((line, li) => (
              <span key={li}>
                {inline(line, `p-${index}-${li}`, isLast && li === block.lines.length - 1)}
                {li < block.lines.length - 1 ? <br /> : null}
              </span>
            ))}
            {isLast && showCaretAfterText && <span className="stream-caret" aria-hidden="true" />}
          </p>
        );
      })}

      {blocks.length === 0 && showCaretAfterText && (
        <p className="md-para">
          <span className="stream-caret" aria-hidden="true" />
        </p>
      )}

      {extraCodeBlocks.map((block, index) => (
        <CodeCard key={`extra-${index}`} language={block.language} code={block.code} />
      ))}
    </div>
  );
});
