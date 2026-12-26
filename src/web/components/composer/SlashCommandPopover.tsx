"use client";

import { useApp } from "../../state/AppProvider";
import { useEffect, useMemo, useState } from "react";

import type { SlashCommandItem } from "@shared/index";

export const BUILTIN_SLASH_COMMANDS: SlashCommandItem[] = [
  {
    name: "compact",
    source: "builtin",
    description: "压缩当前会话上下文",
    argumentHint: null,
  },
];

const SOURCE_LABELS: Record<SlashCommandItem["source"], string> = {
  builtin: "内建",
  skill: "技能",
  prompt: "模板",
  extension: "扩展",
};

export interface SlashCommandPopoverProps {
  query: string;
  activeIndex: number;
  onActiveIndexChange: (index: number) => void;
  onItemsChange?: (items: SlashCommandItem[]) => void;
  onSelect: (item: SlashCommandItem) => void;
  onClose: () => void;
}

export function SlashCommandPopover({
  query,
  activeIndex,
  onActiveIndexChange,
  onItemsChange,
  onSelect,
}: SlashCommandPopoverProps) {
  const { transport, activeSessionId } = useApp();
  const [commands, setCommands] = useState(BUILTIN_SLASH_COMMANDS);
  useEffect(() => {
    setCommands(BUILTIN_SLASH_COMMANDS);
    if (!activeSessionId || !transport) return;
    const requestId = crypto.randomUUID();
    const off = transport.onMessage((m) => {
      if (m.type !== "commandResult" || m.requestId !== requestId || !m.success) return;
      const items = (m.data as { commands?: SlashCommandItem[] })?.commands ?? [];
      setCommands([
        ...BUILTIN_SLASH_COMMANDS,
        ...items.map((item) => ({
          ...item,
          name: item.name.replace(/^\//, ""),
          description: item.description ?? "",
        })),
      ]);
    });
    transport.send({ type: "getCommands", sessionId: activeSessionId, requestId });
    return off;
  }, [transport, activeSessionId]);
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return commands;
    return commands.filter(
      (item) => item.name.toLowerCase().includes(q) || item.description.toLowerCase().includes(q),
    );
  }, [query, commands]);

  useEffect(() => {
    onItemsChange?.(filtered);
  }, [filtered, onItemsChange]);

  return (
    <div className="composer-popover slash-popover" role="listbox" aria-label="命令与技能">
      <div className="composer-popover-header">
        <span>命令与技能</span>
        {query && <span className="mono popover-query">/{query}</span>}
      </div>
      <div className="composer-popover-list scroll-thin">
        {filtered.length === 0 ? (
          <div className="composer-popover-empty">未找到匹配命令</div>
        ) : (
          filtered.map((item, index) => {
            const active = index === activeIndex;
            return (
              <button
                key={item.name}
                type="button"
                role="option"
                aria-selected={active}
                className={`popover-row${active ? " is-active" : ""}`}
                onMouseEnter={() => onActiveIndexChange(index)}
                onMouseDown={(event) => {
                  event.preventDefault();
                  onSelect(item);
                }}
              >
                <span className="popover-row-main">
                  <span className="popover-row-title mono">/{item.name}</span>
                  <span className="popover-row-sub">{item.description}</span>
                </span>
                <span className="slash-source-badge">{SOURCE_LABELS[item.source]}</span>
              </button>
            );
          })
        )}
      </div>
    </div>
  );
}

export default SlashCommandPopover;
