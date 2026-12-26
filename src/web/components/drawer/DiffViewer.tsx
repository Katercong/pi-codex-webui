"use client";

import { useEffect, useMemo, useState } from "react";
import type { GitDiffLine, GitDiffResponse } from "@shared/index";

import { useApp, type DiffMode } from "../../state/AppProvider";
import { IconZoom } from "../ui/Icons";

export interface DiffViewerProps {
  cwd: string;
  path: string;
  diffMode: DiffMode;
}

interface SplitRowHunk {
  kind: "hunk";
  text: string;
}

interface SplitRowPair {
  kind: "pair";
  left: GitDiffLine | null;
  right: GitDiffLine | null;
}

type SplitRow = SplitRowHunk | SplitRowPair;

const IMAGE_EXT_RE = /\.(png|jpe?g|gif|webp|svg|bmp|ico|avif)$/i;

export function isImageFilePath(path: string): boolean {
  return IMAGE_EXT_RE.test(path.trim());
}

/** 将 Unified Diff 行流按连续删/增块压缩对齐为 Split 双栏行。 */
function buildSplitRows(lines: GitDiffLine[]): SplitRow[] {
  const rows: SplitRow[] = [];
  let index = 0;

  while (index < lines.length) {
    const line = lines[index];
    if (line.kind === "hunk") {
      rows.push({ kind: "hunk", text: line.text });
      index += 1;
      continue;
    }

    if (line.kind === "ctx") {
      rows.push({ kind: "pair", left: line, right: line });
      index += 1;
      continue;
    }

    const dels: GitDiffLine[] = [];
    while (index < lines.length && lines[index].kind === "del") {
      dels.push(lines[index]);
      index += 1;
    }

    const adds: GitDiffLine[] = [];
    while (index < lines.length && lines[index].kind === "add") {
      adds.push(lines[index]);
      index += 1;
    }

    const count = Math.max(dels.length, adds.length);
    for (let k = 0; k < count; k += 1) {
      rows.push({
        kind: "pair",
        left: dels[k] ?? null,
        right: adds[k] ?? null,
      });
    }
  }

  return rows;
}

function lineSign(kind: GitDiffLine["kind"]): string {
  if (kind === "add") return "+";
  if (kind === "del") return "-";
  return " ";
}

/**
 * Git Diff 视图：支持 Unified 三列与 Split 双栏压缩对齐，以及图片变更实底预览。
 */
export function DiffViewer({ cwd, path, diffMode }: DiffViewerProps) {
  const { transport, openLightbox } = useApp();
  const [diff, setDiff] = useState<GitDiffResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const isImage = useMemo(() => isImageFilePath(path), [path]);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setErrorMsg(null);

    void transport
      .getGitDiff(cwd, path)
      .then((res) => {
        if (cancelled) return;
        setDiff(res);
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        setErrorMsg(err instanceof Error ? err.message : "加载 Diff 失败");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [transport, cwd, path]);

  const splitRows = useMemo(() => {
    if (!diff || diffMode !== "split") return [];
    return buildSplitRows(diff.lines);
  }, [diff, diffMode]);

  if (isImage) {
    const src = transport.rawFileUrl(cwd, path);
    return (
      <div className="diff-pane scroll-thin">
        <div className="diff-image-wrap">
          <button
            type="button"
            className="diff-image-card"
            onClick={() => openLightbox([{ src, title: path, path }], 0)}
            aria-label={`放大查看图片 ${path}`}
          >
            <img src={src} alt={path} />
            <span className="diff-image-hint">
              <IconZoom />
              <span>点击放大查看图片</span>
            </span>
          </button>
        </div>
      </div>
    );
  }

  if (loading) {
    return <div className="drawer-empty-state">正在加载 Diff…</div>;
  }

  if (errorMsg) {
    return <div className="drawer-empty-state">{errorMsg}</div>;
  }

  if (!diff) {
    return <div className="drawer-empty-state">暂无文本差异</div>;
  }

  if (diff.isBinary) {
    return <div className="drawer-empty-state">二进制文件暂不支持文本 Diff 预览</div>;
  }

  if (diff.lines.length === 0) {
    return <div className="drawer-empty-state">暂无文本差异</div>;
  }

  return (
    <div className="diff-pane scroll-thin">
      {diff.truncated && <div className="drawer-banner">Diff 内容过长，已截断显示</div>}

      {diffMode === "unified" ? (
        <table className="diff-table diff-unified">
          <colgroup>
            <col className="col-ln" />
            <col className="col-ln" />
            <col />
          </colgroup>
          <tbody>
            {diff.lines.map((line, index) => {
              if (line.kind === "hunk") {
                return (
                  <tr key={index} className="diff-row hunk">
                    <td colSpan={3} className="diff-hunk mono">
                      {line.text}
                    </td>
                  </tr>
                );
              }
              return (
                <tr key={index} className={`diff-row ${line.kind}`}>
                  <td className="diff-ln tnum">{line.oldLine ?? ""}</td>
                  <td className="diff-ln tnum">{line.newLine ?? ""}</td>
                  <td className="diff-code mono">
                    <span className="diff-sign">{lineSign(line.kind)}</span>
                    {line.text}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      ) : (
        <table className="diff-table diff-split">
          <colgroup>
            <col className="col-ln" />
            <col className="col-code" />
            <col className="col-ln" />
            <col className="col-code" />
          </colgroup>
          <tbody>
            {splitRows.map((row, index) => {
              if (row.kind === "hunk") {
                return (
                  <tr key={index} className="diff-row hunk">
                    <td colSpan={4} className="diff-hunk mono">
                      {row.text}
                    </td>
                  </tr>
                );
              }

              const left = row.left;
              const right = row.right;
              const leftCls = left?.kind === "del" ? " diff-cell-del" : "";
              const rightCls = right?.kind === "add" ? " diff-cell-add" : "";

              return (
                <tr key={index} className="diff-row">
                  {left ? (
                    <>
                      <td className={`diff-ln tnum${leftCls}`}>{left.oldLine ?? ""}</td>
                      <td className={`diff-code mono${leftCls}`}>
                        <span className="diff-sign">{lineSign(left.kind)}</span>
                        {left.text}
                      </td>
                    </>
                  ) : (
                    <>
                      <td className="diff-ln empty" />
                      <td className="diff-code empty" />
                    </>
                  )}

                  {right ? (
                    <>
                      <td className={`diff-ln tnum${rightCls}`}>{right.newLine ?? ""}</td>
                      <td className={`diff-code mono${rightCls}`}>
                        <span className="diff-sign">{lineSign(right.kind)}</span>
                        {right.text}
                      </td>
                    </>
                  ) : (
                    <>
                      <td className="diff-ln empty" />
                      <td className="diff-code empty" />
                    </>
                  )}
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </div>
  );
}

export default DiffViewer;
