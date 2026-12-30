"use client";

import { useApp } from "../../state/AppProvider";
import { useEffect, useMemo, useState } from "react";

import type { SlashCommandItem } from "@shared/index";

export const BUILTIN_SLASH_COMMANDS: SlashCommandItem[] = [
  {
    name: "grill-me",
    source: "extension",
    description: "深度访谈对齐方案，先查代码再逐分支提问",
    argumentHint: "可选主题",
  },
  {
    name: "plan",
    source: "extension",
    description: "多阶段规划并自主按步骤执行任务",
    argumentHint: "任务目标",
  },
  {
    name: "swarm",
    source: "extension",
    description: "调度多个不同模型子代理并行协作",
    argumentHint: "任务目标",
  },
  {
    name: "rewind",
    source: "builtin",
    description: "回滚到历史对话或代码检查点",
    argumentHint: null,
  },
  {
    name: "compact",
    source: "builtin",
    description: "压缩当前会话上下文",
    argumentHint: null,
  },
  {
    name: "handoff",
    source: "extension",
    description: "整理交接文档并在同项目新会话继续",
    argumentHint: "可选补充说明",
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
      const merged = new Map<string, SlashCommandItem>();
      for (const item of BUILTIN_SLASH_COMMANDS) {
        merged.set(item.name, item);
      }
      for (const item of items) {
        const name = item.name.replace(/^\//, "");
        if (!name) continue;
        merged.set(name, {
          ...item,
          name,
          description: item.description ?? "",
        });
      }
      setCommands([...merged.values()]);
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
