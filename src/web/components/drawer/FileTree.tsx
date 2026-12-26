"use client";

import { useCallback, useEffect, useState, type ReactNode } from "react";
import type { FsTreeNode } from "@shared/index";

import { useApp } from "../../state/AppProvider";
import { IconChevronRight, IconFile, IconFolder, IconImage } from "../ui/Icons";
import { isImageFilePath } from "./DiffViewer";

export interface FileTreeProps {
  cwd: string;
  selectedRel: string | null;
  onSelectFile: (rel: string) => void;
  onNodesLoaded?: (nodes: FsTreeNode[]) => void;
}

function formatSize(bytes: number | null): string {
  if (bytes === null) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * 懒加载可折叠目录树：按需调用 transport.listFsTree(cwd, rel)。
 */
export function FileTree({ cwd, selectedRel, onSelectFile, onNodesLoaded }: FileTreeProps) {
  const { transport } = useApp();
  const [childrenByRel, setChildrenByRel] = useState<Record<string, FsTreeNode[]>>({});
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [loadingRel, setLoadingRel] = useState<Record<string, boolean>>({});
  const [more, setMore] = useState<Record<string, boolean>>({});
  const [rootError, setRootError] = useState<string | null>(null);

  useEffect(() => {
    if (!cwd) return;
    let cancelled = false;
    setChildrenByRel({});
    setExpanded({});
    setLoadingRel({ "": true });
    setRootError(null);

    void transport
      .listFsTree(cwd, "")
      .then((res) => {
        if (cancelled) return;
        setMore({ "": res.truncated });
        setChildrenByRel({ "": res.entries });
        onNodesLoaded?.(res.entries);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setRootError(error instanceof Error ? error.message : "加载目录树失败");
      })
      .finally(() => {
        if (!cancelled) setLoadingRel((prev) => ({ ...prev, "": false }));
      });

    return () => {
      cancelled = true;
    };
  }, [transport, cwd, onNodesLoaded]);

  const toggleDir = useCallback(
    async (node: FsTreeNode) => {
      const nextOpen = !expanded[node.rel];
      setExpanded((prev) => ({ ...prev, [node.rel]: nextOpen }));

      if (nextOpen && !childrenByRel[node.rel] && !loadingRel[node.rel]) {
        setLoadingRel((prev) => ({ ...prev, [node.rel]: true }));
        try {
          const res = await transport.listFsTree(cwd, node.rel);
          setMore((prev) => ({ ...prev, [node.rel]: res.truncated }));
          setChildrenByRel((prev) => ({ ...prev, [node.rel]: res.entries }));
          onNodesLoaded?.(res.entries);
        } finally {
          setLoadingRel((prev) => ({ ...prev, [node.rel]: false }));
        }
      }
    },
    [expanded, childrenByRel, loadingRel, transport, cwd, onNodesLoaded],
  );

  const nextPage = (rel: string) =>
    more[rel] && (
      <button
        className="text-btn"
        disabled={loadingRel[rel]}
        onClick={async () => {
          setLoadingRel((p) => ({ ...p, [rel]: true }));
          try {
            const page = await transport.listFsTree(cwd, rel, childrenByRel[rel].length);
            setChildrenByRel((p) => ({ ...p, [rel]: [...p[rel], ...page.entries] }));
            setMore((p) => ({ ...p, [rel]: page.truncated }));
            onNodesLoaded?.(page.entries);
          } catch {
            setRootError("加载失败");
          } finally {
            setLoadingRel((p) => ({ ...p, [rel]: false }));
          }
        }}
      >
        加载更多
      </button>
    );
  const renderNodes = (nodes: FsTreeNode[], depth: number): ReactNode => {
    return nodes.map((node) => {
      const isDir = node.isDirectory;
      const isOpen = Boolean(expanded[node.rel]);
      const isSelected = !isDir && selectedRel === node.rel;
      const children = childrenByRel[node.rel];
      const isLoading = Boolean(loadingRel[node.rel]);

      return (
        <div key={node.rel}>
          <button
            type="button"
            className="tree-row"
            style={{ paddingLeft: `${8 + depth * 14}px` }}
            aria-selected={isSelected}
            aria-expanded={isDir ? isOpen : undefined}
            onClick={() => {
              if (isDir) void toggleDir(node);
              else onSelectFile(node.rel);
            }}
            title={node.rel}
          >
            {isDir ? (
              <span className={`tree-chevron${isOpen ? " expanded" : ""}`}>
                <IconChevronRight />
              </span>
            ) : (
              <span className="tree-chevron" />
            )}
            <span className="tree-icon">
              {isDir ? <IconFolder /> : isImageFilePath(node.name) ? <IconImage /> : <IconFile />}
            </span>
            <span className="tree-name">{node.name}</span>
            {!isDir && node.sizeBytes !== null && (
              <span className="tree-size tnum">{formatSize(node.sizeBytes)}</span>
            )}
          </button>

          {isDir && isOpen && (
            <div>
              {isLoading && !children && (
                <div
                  className="tree-row"
                  style={{ paddingLeft: `${22 + depth * 14}px`, color: "var(--ink-3)" }}
                >
                  加载中…
                </div>
              )}
              {children && children.length > 0 && renderNodes(children, depth + 1)}
              {nextPage(node.rel)}
              {children && children.length === 0 && (
                <div
                  className="tree-row"
                  style={{ paddingLeft: `${22 + depth * 14}px`, color: "var(--ink-3)" }}
                >
                  空目录
                </div>
              )}
            </div>
          )}
        </div>
      );
    });
  };

  if (rootError) {
    return <div className="drawer-empty-state">{rootError}</div>;
  }

  const rootNodes = childrenByRel[""] ?? [];
  if (loadingRel[""] && rootNodes.length === 0) {
    return <div className="drawer-empty-state">正在读取目录…</div>;
  }

  if (rootNodes.length === 0) {
    return <div className="drawer-empty-state">工作区暂无文件</div>;
  }

  return (
    <div className="file-tree scroll-thin" role="tree" aria-label="工作区文件目录">
      {renderNodes(rootNodes, 0)}
      {nextPage("")}
    </div>
  );
}

export default FileTree;
