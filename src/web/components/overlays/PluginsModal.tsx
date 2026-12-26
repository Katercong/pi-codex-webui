"use client";

import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";

import type { ExtensionItem, ExtensionItemGroup } from "@shared/index";

import { useApp } from "../../state/AppProvider";
import { IconPlus } from "../ui/Icons";
import { Modal } from "../ui/Modal";

export interface PluginsModalProps {
  open: boolean;
  onClose: () => void;
}

const GROUPS: Array<{ key: ExtensionItemGroup; label: string }> = [
  { key: "ext", label: "扩展" },
  { key: "mcp", label: "MCP 服务" },
  { key: "skill", label: "技能" },
];

/**
 * 插件与扩展管理弹窗：按「扩展 / MCP 服务 / 技能」分组切换开关，并支持新增条目。
 */
export function PluginsModal({ open, onClose }: PluginsModalProps) {
  const { extensions, toggleExtension, refreshExtensions, pushToast } = useApp();
  const [localItems, setLocalItems] = useState<ExtensionItem[]>([]);
  const [addGroup, setAddGroup] = useState<ExtensionItemGroup>("ext");
  const [addName, setAddName] = useState("");
  const [addSource, setAddSource] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      void refreshExtensions();
    } else {
      setFormError(null);
    }
  }, [open, refreshExtensions]);

  const allItems = useMemo(() => [...extensions, ...localItems], [extensions, localItems]);

  const handleToggle = useCallback(
    async (item: ExtensionItem, isLocal: boolean) => {
      if (busyId) return;
      const nextEnabled = !item.enabled;
      if (isLocal) {
        setLocalItems((prev) =>
          prev.map((entry) => (entry.id === item.id ? { ...entry, enabled: nextEnabled } : entry)),
        );
        pushToast(`${nextEnabled ? "已启用" : "已停用"} ${item.name}`);
        return;
      }

      setBusyId(item.id);
      try {
        await toggleExtension(item.id, nextEnabled);
        pushToast(`${nextEnabled ? "已启用" : "已停用"} ${item.name}`);
      } catch (error) {
        pushToast(error instanceof Error ? error.message : "切换状态失败", "err");
      } finally {
        setBusyId(null);
      }
    },
    [busyId, toggleExtension, pushToast],
  );

  const handleAdd = useCallback(
    (event: FormEvent) => {
      event.preventDefault();
      const name = addName.trim();
      const source = addSource.trim();
      if (!name || !source) {
        setFormError("请填写名称与来源地址");
        return;
      }

      const duplicate = allItems.some((item) => item.name.toLowerCase() === name.toLowerCase());
      if (duplicate) {
        setFormError("列表中已存在同名条目");
        return;
      }

      const created: ExtensionItem = {
        id: `local-${Date.now().toString(36)}`,
        group: addGroup,
        name,
        description: source,
        enabled: true,
      };
      setLocalItems((prev) => [...prev, created]);
      setAddName("");
      setAddSource("");
      setFormError(null);
      pushToast(`已添加${GROUPS.find((g) => g.key === addGroup)?.label ?? ""}：${name}`);
    },
    [addName, addSource, addGroup, allItems, pushToast],
  );

  const localIdSet = useMemo(() => new Set(localItems.map((item) => item.id)), [localItems]);

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="插件与扩展"
      className="ov-modal-wide"
      footer={
        <div className="ov-foot-bar">
          <button className="text-btn bordered" type="button" onClick={onClose}>
            关闭
          </button>
        </div>
      }
    >
      <div className="ov-stack">
        {GROUPS.map((group) => {
          const items = allItems.filter((item) => item.group === group.key);
          const enabledCount = items.filter((item) => item.enabled).length;
          return (
            <section className="ov-section" key={group.key}>
              <div className="ov-section-head">
                <h3 className="ov-section-title">{group.label}</h3>
                <span className="ov-hint tnum">
                  {enabledCount} / {items.length} 已启用
                </span>
              </div>
              {items.length === 0 ? (
                <div className="ov-empty">暂无{group.label}</div>
              ) : (
                items.map((item) => {
                  const isLocal = localIdSet.has(item.id);
                  return (
                    <div className="ov-row-card" key={item.id}>
                      <div className="ov-row-main">
                        <div className="ov-row-title">
                          <span>{item.name}</span>
                          {isLocal && <span className="ov-badge running">新增</span>}
                        </div>
                        <div className="ov-row-desc">{item.description}</div>
                      </div>
                      <button
                        type="button"
                        role="switch"
                        className="switch"
                        aria-checked={item.enabled}
                        aria-label={`切换 ${item.name}`}
                        disabled={busyId === item.id}
                        onClick={() => void handleToggle(item, isLocal)}
                      />
                    </div>
                  );
                })
              )}
            </section>
          );
        })}

        <section className="ov-section">
          <h3 className="ov-section-title">添加条目</h3>
          <form className="ov-card" onSubmit={handleAdd}>
            <div className="ov-seg-wrap" role="tablist" aria-label="选择添加类型">
              {GROUPS.map((group) => (
                <button
                  key={group.key}
                  type="button"
                  role="tab"
                  className="seg-tab"
                  aria-selected={addGroup === group.key}
                  onClick={() => setAddGroup(group.key)}
                >
                  {group.label}
                </button>
              ))}
            </div>

            <div className="ov-grid-2">
              <div className="ov-field">
                <label className="ov-label" htmlFor="plugin-add-name">
                  名称
                </label>
                <input
                  id="plugin-add-name"
                  className="ov-input"
                  type="text"
                  value={addName}
                  placeholder="例如 code-audit"
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(event) => {
                    setAddName(event.target.value);
                    if (formError) setFormError(null);
                  }}
                />
              </div>

              <div className="ov-field">
                <label className="ov-label" htmlFor="plugin-add-source">
                  来源
                </label>
                <input
                  id="plugin-add-source"
                  className="ov-input mono"
                  type="text"
                  value={addSource}
                  placeholder="包名、Git 地址或本地目录"
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(event) => {
                    setAddSource(event.target.value);
                    if (formError) setFormError(null);
                  }}
                />
              </div>
            </div>

            {formError && <p className="ov-error">{formError}</p>}

            <div className="ov-foot-bar">
              <button className="text-btn primary" type="submit">
                <IconPlus />
                <span>添加</span>
              </button>
            </div>
          </form>
        </section>
      </div>
    </Modal>
  );
}

export default PluginsModal;
