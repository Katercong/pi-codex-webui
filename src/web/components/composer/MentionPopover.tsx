"use client";

import { useEffect, useState } from "react";

import type { WorkspaceFileHint } from "@shared/index";

import { useApp } from "../../state/AppProvider";
import { IconFile, IconFolder } from "../ui/Icons";

export interface MentionPopoverProps {
  cwd: string;
  query: string;
  activeIndex: number;
  onActiveIndexChange: (index: number) => void;
  onHitsChange?: (hits: WorkspaceFileHint[]) => void;
  onSelect: (hit: WorkspaceFileHint) => void;
  onClose: () => void;
}

export function MentionPopover({
  cwd,
  query,
  activeIndex,
  onActiveIndexChange,
  onHitsChange,
  onSelect,
}: MentionPopoverProps) {
  const { transport } = useApp();
  const [hits, setHits] = useState<WorkspaceFileHint[]>([]);
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    const timer = setTimeout(() => {
      void (async () => {
        try {
          const res = await transport.searchFs(cwd, query);
          if (cancelled) return;
          setHits(res.hits);
          onHitsChange?.(res.hits);
        } catch {
          if (cancelled) return;
          setHits([]);
          onHitsChange?.([]);
        } finally {
          if (!cancelled) setLoading(false);
        }
      })();
    }, 90);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [transport, cwd, query, onHitsChange]);

  return (
    <div className="composer-popover mention-popover" role="listbox" aria-label="引用工作区文件">
      <div className="composer-popover-header">
        <span>引用工作区文件</span>
        {query && <span className="mono popover-query">@{query}</span>}
      </div>
      <div className="composer-popover-list scroll-thin">
        {loading && hits.length === 0 ? (
          <div className="composer-popover-empty">正在检索文件…</div>
        ) : hits.length === 0 ? (
          <div className="composer-popover-empty">未找到匹配文件</div>
        ) : (
          hits.map((hit, index) => {
            const active = index === activeIndex;
            return (
              <button
                key={hit.rel}
                type="button"
                role="option"
                aria-selected={active}
                className={`popover-row${active ? " is-active" : ""}`}
                onMouseEnter={() => onActiveIndexChange(index)}
                onMouseDown={(event) => {
                  event.preventDefault();
                  onSelect(hit);
                }}
              >
                <span className="popover-row-icon">
                  {hit.isDirectory ? <IconFolder width={14} height={14} /> : <IconFile width={14} height={14} />}
                </span>
                <span className="popover-row-main">
                  <span className="popover-row-title">{hit.name}</span>
                  <span className="popover-row-sub mono">{hit.rel}</span>
                </span>
              </button>
            );
          })
        )}
      </div>
    </div>
  );
}

export default MentionPopover;
