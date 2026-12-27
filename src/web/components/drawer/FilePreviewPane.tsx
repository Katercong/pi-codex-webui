"use client";

import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import type { FsFilePreviewResponse } from "@shared/index";

import { useApp } from "../../state/AppProvider";
import { IconCopy, IconDownload, IconZoom } from "../ui/Icons";

export interface FilePreviewPaneProps {
  cwd: string;
  preview: FsFilePreviewResponse | null;
  onOpenLightbox?: (preview: FsFilePreviewResponse) => void;
}

const KEYWORDS = new Set([
  "import",
  "export",
  "from",
  "default",
  "const",
  "let",
  "var",
  "function",
  "return",
  "if",
  "else",
  "for",
  "while",
  "switch",
  "case",
  "break",
  "continue",
  "try",
  "catch",
  "finally",
  "throw",
  "async",
  "await",
  "type",
  "interface",
  "enum",
  "class",
  "extends",
  "implements",
  "new",
  "typeof",
  "keyof",
  "as",
  "in",
  "of",
  "true",
  "false",
  "null",
  "undefined",
  "void",
  "boolean",
  "string",
  "number",
  "unknown",
  "never",
  "readonly",
  "private",
  "public",
  "protected",
  "static",
]);

const TOKEN_RE =
  /(\/\/.*$|\/\*[\s\S]*?\*\/|#.*$|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`|\b0x[0-9a-fA-F]+\b|\b\d+(?:\.\d+)?\b|\b[A-Z][A-Za-z0-9_]*\b|\b[a-zA-Z_$][a-zA-Z0-9_$]*(?=\s*\()|\b[a-zA-Z_$][a-zA-Z0-9_$]*\b)/g;

function highlightCodeLine(line: string, lineIndex: number): ReactNode {
  if (!line) return "\u00a0";
  const nodes: ReactNode[] = [];
  let lastIndex = 0;
  TOKEN_RE.lastIndex = 0;

  let match: RegExpExecArray | null;
  let seq = 0;
  while ((match = TOKEN_RE.exec(line)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(line.slice(lastIndex, match.index));
    }
    const token = match[0];
    let cls: string | null = null;
    if (token.startsWith("//") || token.startsWith("/*") || token.startsWith("#")) {
      cls = "tk-com";
    } else if (token.startsWith('"') || token.startsWith("'") || token.startsWith("`")) {
      cls = "tk-str";
    } else if (/^(?:0x|\d)/.test(token)) {
      cls = "tk-num";
    } else if (KEYWORDS.has(token)) {
      cls = "tk-kw";
    } else if (/^[A-Z]/.test(token)) {
      cls = "tk-ty";
    } else if (line.slice(match.index + token.length).trimStart().startsWith("(")) {
      cls = "tk-fn";
    }

    if (cls) {
      nodes.push(
        <span key={`${lineIndex}-${seq++}`} className={cls}>
          {token}
        </span>,
      );
    } else {
      nodes.push(token);
    }
    lastIndex = match.index + token.length;
  }

  if (lastIndex < line.length) {
    nodes.push(line.slice(lastIndex));
  }
  return nodes;
}

function renderInlineMarkdown(text: string): ReactNode[] {
  const parts: ReactNode[] = [];
  const inlineRe = /(`[^`]+`|\*\*[^*]+\*\*)/g;
  let last = 0;
  let match: RegExpExecArray | null;
  let seq = 0;

  while ((match = inlineRe.exec(text)) !== null) {
    if (match.index > last) parts.push(text.slice(last, match.index));
    const seg = match[0];
    if (seg.startsWith("`")) {
      parts.push(<code key={seq++}>{seg.slice(1, -1)}</code>);
    } else if (seg.startsWith("**")) {
      parts.push(<strong key={seq++}>{seg.slice(2, -2)}</strong>);
    }
    last = match.index + seg.length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return parts;
}

function renderMarkdownBlocks(source: string): ReactNode[] {
  const lines = source.split(/\r?\n/);
  const blocks: ReactNode[] = [];
  let index = 0;
  let key = 0;

  while (index < lines.length) {
    const line = lines[index];
    if (line.trim().startsWith("```")) {
      const codeLines: string[] = [];
      index += 1;
      while (index < lines.length && !lines[index].trim().startsWith("```")) {
        codeLines.push(lines[index]);
        index += 1;
      }
      index += 1;
      blocks.push(
        <pre key={key++}>
          <code>{codeLines.join("\n")}</code>
        </pre>,
      );
      continue;
    }

    const heading = /^(#{1,4})\s+(.*)$/.exec(line);
    if (heading) {
      const level = heading[1].length;
      const content = renderInlineMarkdown(heading[2]);
      if (level === 1) blocks.push(<h1 key={key++}>{content}</h1>);
      else if (level === 2) blocks.push(<h2 key={key++}>{content}</h2>);
      else if (level === 3) blocks.push(<h3 key={key++}>{content}</h3>);
      else blocks.push(<h4 key={key++}>{content}</h4>);
      index += 1;
      continue;
    }

    if (/^\s*[-*]\s+/.test(line)) {
      const items: ReactNode[] = [];
      while (index < lines.length && /^\s*[-*]\s+/.test(lines[index])) {
        items.push(<li key={key++}>{renderInlineMarkdown(lines[index].replace(/^\s*[-*]\s+/, ""))}</li>);
        index += 1;
      }
      blocks.push(<ul key={key++}>{items}</ul>);
      continue;
    }

    if (!line.trim()) {
      index += 1;
      continue;
    }

    const paraLines: string[] = [];
    while (
      index < lines.length &&
      lines[index].trim() &&
      !lines[index].trim().startsWith("```") &&
      !/^#{1,4}\s+/.test(lines[index]) &&
      !/^\s*[-*]\s+/.test(lines[index])
    ) {
      paraLines.push(lines[index]);
      index += 1;
    }
    blocks.push(<p key={key++}>{renderInlineMarkdown(paraLines.join(" "))}</p>);
  }

  return blocks;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * 文件内容预览面板：支持语法着色代码行号视图、Markdown 源码/预览切换、大文件截断下载与图片实底预览。
 */
export function FilePreviewPane({ cwd, preview, onOpenLightbox }: FilePreviewPaneProps) {
  const { transport, pushToast, openLightbox } = useApp();
  const [mdMode, setMdMode] = useState<"source" | "preview">("preview");
  const [imgZoom, setImgZoom] = useState<number | "fit">("fit");
  const [checkerboard, setCheckerboard] = useState(false);

  useEffect(() => {
    setImgZoom("fit");
    setCheckerboard(false);
  }, [preview?.rel]);

  const isMarkdown = useMemo(() => {
    if (!preview) return false;
    return preview.language === "markdown" || /\.mdx?$/i.test(preview.rel);
  }, [preview]);

  const lines = useMemo(() => {
    if (!preview || preview.kind !== "text" || preview.content === null) return [];
    return preview.content.split(/\r?\n/);
  }, [preview]);

  const markdownNodes = useMemo(() => {
    if (!isMarkdown || !preview?.content || mdMode !== "preview") return null;
    return renderMarkdownBlocks(preview.content);
  }, [isMarkdown, preview?.content, mdMode]);

  const handleCopyPath = useCallback(() => {
    if (!preview) return;
    void navigator.clipboard?.writeText(preview.rel);
    pushToast("已复制路径");
  }, [preview, pushToast]);

  if (!preview) {
    return (
      <div className="drawer-empty-state">
        <p className="drawer-empty-title">未选择文件</p>
        <p className="drawer-empty-desc">从上方目录树选择文件以查看代码或图片。</p>
      </div>
    );
  }

  const rawUrl = preview.uploadRef
    ? transport.rawUploadUrl(preview.uploadRef.sessionId, preview.uploadRef.id)
    : transport.rawFileUrl(cwd, preview.rel);
  const imageSrc =
    preview.kind === "image" &&
    preview.content &&
    (preview.content.startsWith("data:") || preview.content.startsWith("/") || preview.content.startsWith("http"))
      ? preview.content
      : rawUrl;

  const triggerLightbox = () => {
    if (onOpenLightbox) {
      onOpenLightbox(preview);
      return;
    }
    openLightbox([{ src: imageSrc, title: preview.rel, path: preview.rel }], 0);
  };

  return (
    <div className="preview-pane">
      <div className="preview-head">
        <div className="preview-file-meta">
          <span className="preview-file-name mono" title={preview.rel}>
            {preview.rel}
          </span>
          <span className="preview-file-size tnum">{formatBytes(preview.sizeBytes)}</span>
        </div>

        <div className="preview-head-actions">
          {isMarkdown && preview.kind === "text" && (
            <div className="segmented" role="tablist" aria-label="Markdown 视图切换">
              <button
                type="button"
                role="tab"
                className="seg-tab"
                aria-selected={mdMode === "source"}
                onClick={() => setMdMode("source")}
              >
                源码
              </button>
              <button
                type="button"
                role="tab"
                className="seg-tab"
                aria-selected={mdMode === "preview"}
                onClick={() => setMdMode("preview")}
              >
                预览
              </button>
            </div>
          )}

          <button type="button" className="text-btn bordered" onClick={handleCopyPath}>
            <IconCopy />
            <span>复制路径</span>
          </button>
        </div>
      </div>

      {preview.kind === "image" ? (
        <>
          <div className="preview-img-toolbar">
            <div className="preview-img-group">
              <button
                type="button"
                className="text-btn bordered"
                aria-label="缩小"
                onClick={() =>
                  setImgZoom((prev) => {
                    const current = prev === "fit" ? 1 : prev;
                    return Math.max(0.25, Number((current - 0.25).toFixed(2)));
                  })
                }
              >
                −
              </button>
              <span className="preview-img-pct tnum">
                {imgZoom === "fit" ? "适应" : `${Math.round(imgZoom * 100)}%`}
              </span>
              <button
                type="button"
                className="text-btn bordered"
                aria-label="放大"
                onClick={() =>
                  setImgZoom((prev) => {
                    const current = prev === "fit" ? 1 : prev;
                    return Math.min(3, Number((current + 0.25).toFixed(2)));
                  })
                }
              >
                +
              </button>
              <button
                type="button"
                className={`text-btn bordered${imgZoom === "fit" ? " is-active" : ""}`}
                onClick={() => setImgZoom("fit")}
              >
                适应
              </button>
            </div>

            <div className="preview-img-group">
              <button
                type="button"
                className={`text-btn bordered${checkerboard ? " is-active" : ""}`}
                aria-pressed={checkerboard}
                onClick={() => setCheckerboard((prev) => !prev)}
              >
                棋盘格
              </button>
              <button type="button" className="text-btn bordered" onClick={triggerLightbox}>
                <IconZoom />
                <span>放大查看</span>
              </button>
              <a className="text-btn bordered" href={imageSrc} download={preview.name}>
                <IconDownload />
                <span>下载原图</span>
              </a>
            </div>
          </div>

          <div className={`preview-img-stage scroll-thin${checkerboard ? " checker" : ""}`}>
            <img
              src={imageSrc}
              alt={preview.rel}
              className={imgZoom === "fit" ? "preview-img-fit" : "preview-img-scaled"}
              style={imgZoom === "fit" ? undefined : { width: `${Math.round(imgZoom * 100)}%` }}
              onClick={triggerLightbox}
            />
          </div>
        </>
      ) : preview.kind === "binary" ? (
        <div className="drawer-empty-state">
          <p className="drawer-empty-title">二进制文件</p>
          <p className="drawer-empty-desc">二进制文件不支持文本预览。</p>
          <a className="text-btn bordered" href={rawUrl} download={preview.name}>
            <IconDownload />
            <span>下载完整文件</span>
          </a>
        </div>
      ) : (
        <>
          {preview.truncated && (
            <div className="drawer-banner">
              <span>文件超过 512 KB，仅展示部分内容</span>
              <a className="text-btn bordered" href={rawUrl} download={preview.name}>
                <IconDownload />
                <span>下载完整文件</span>
              </a>
            </div>
          )}

          <div className="preview-scroll scroll-thin">
            {isMarkdown && mdMode === "preview" ? (
              <div className="md-preview">{markdownNodes}</div>
            ) : (
              <div className="code-view mono">
                {lines.map((line, index) => (
                  <div key={index} className="code-row">
                    <span className="code-ln tnum">{index + 1}</span>
                    <span className="code-line">{highlightCodeLine(line, index)}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
}

export default FilePreviewPane;
