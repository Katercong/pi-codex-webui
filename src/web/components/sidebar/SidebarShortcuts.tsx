"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { useApp } from "../../state/AppProvider";
import { IconClock, IconClose, IconNewSession, IconPlugins, IconSearch } from "../ui/Icons";

export type SidebarModalKind = "new" | "extensions" | "schedules" | "models";

export interface SidebarShortcutsProps {
  searchOpen: boolean;
  searchQuery: string;
  onToggleSearch: () => void;
  onSearchQueryChange: (value: string) => void;
  onClearSearch: () => void;
  onOpenModal: (kind: SidebarModalKind) => void;
}

/**
 * 顶部 4 个快捷入口与折叠式内联搜索框。
 * 搜索框严格使用 type="text"，由自定义清除按钮负责清空与收起。
 */
export function SidebarShortcuts({
  searchOpen,
  searchQuery,
  onToggleSearch,
  onSearchQueryChange,
  onClearSearch,
  onOpenModal,
}: SidebarShortcutsProps) {
  const { extensions, scheduleItems } = useApp();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [localOpen, setLocalOpen] = useState(searchOpen);

  useEffect(() => {
    setLocalOpen(searchOpen);
  }, [searchOpen]);

  useEffect(() => {
    if (!localOpen) return;
    const input = inputRef.current;
    if (!input) return;
    const frame = requestAnimationFrame(() => input.focus());
    return () => cancelAnimationFrame(frame);
  }, [localOpen]);

  const enabledExtensions = extensions.filter((item) => item.enabled).length;
  const enabledSchedules = scheduleItems.filter((item) => item.enabled).length;

  const toggle = useCallback(() => {
    setLocalOpen((prev) => {
      const next = !prev;
      if (!next) onSearchQueryChange("");
      return next;
    });
    onToggleSearch();
  }, [onSearchQueryChange, onToggleSearch]);

  const clearAndCollapse = useCallback(() => {
    onClearSearch();
    onSearchQueryChange("");
    setLocalOpen(false);
    if (localOpen) onToggleSearch();
  }, [localOpen, onClearSearch, onSearchQueryChange, onToggleSearch]);

  const createNew = useCallback(() => {
    onOpenModal("new");
  }, [onOpenModal]);

  return (
    <>
      <nav className="sidebar-nav" aria-label="快捷入口">
        <button className="nav-widget-btn is-primary" type="button" onClick={createNew}>
          <IconNewSession />
          <span>新建会话</span>
          <span className="nav-meta">Alt+N</span>
        </button>

        <button
          className={`nav-widget-btn${localOpen ? " is-active" : ""}`}
          type="button"
          aria-expanded={localOpen}
          aria-controls="sidebar-search"
          onClick={toggle}
        >
          <IconSearch />
          <span>搜索会话</span>
          <span className="nav-meta">Ctrl+K</span>
        </button>

        <button className="nav-widget-btn" type="button" onClick={() => onOpenModal("extensions")}>
          <IconPlugins />
          <span>插件与扩展</span>
          <span className="nav-meta tnum">{enabledExtensions}</span>
        </button>

        <button className="nav-widget-btn" type="button" onClick={() => onOpenModal("schedules")}>
          <IconClock />
          <span>定时任务</span>
          <span className="nav-meta tnum">{enabledSchedules}</span>
        </button>
      </nav>

      <div className={`sidebar-search${localOpen ? " open" : ""}`} id="sidebar-search">
        <div className="search-box">
          <IconSearch />
          <input
            ref={inputRef}
            type="text"
            value={searchQuery}
            placeholder="输入关键词过滤会话"
            autoComplete="off"
            spellCheck={false}
            aria-label="搜索会话"
            tabIndex={localOpen ? 0 : -1}
            onChange={(event) => onSearchQueryChange(event.target.value)}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.key !== "Escape") return;
              event.stopPropagation();
              event.preventDefault();
              clearAndCollapse();
            }}
          />
          <button
            className="search-clear"
            type="button"
            title="清空并收起"
            aria-label="清空搜索"
            tabIndex={localOpen ? 0 : -1}
            onClick={clearAndCollapse}
          >
            <IconClose />
          </button>
        </div>
      </div>
    </>
  );
}

export default SidebarShortcuts;
