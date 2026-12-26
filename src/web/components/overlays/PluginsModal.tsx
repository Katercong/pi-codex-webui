"use client";

import { useEffect, useState, type FormEvent } from "react";

import type { ExtensionItem, ExtensionItemGroup } from "@shared/index";

import { useApp } from "../../state/AppProvider";
import { IconPlus } from "../ui/Icons";
import { InlineEditor } from "../ui/InlineEditor";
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
  const { transport, activeSession, refreshExtensions, pushToast } = useApp();
  const [allItems, setItems] = useState<ExtensionItem[]>([]);
  const [editing, setEditing] = useState<ExtensionItem | null>(null);
  const [global, setGlobal] = useState(false);
  const [tokenEnv, setTokenEnv] = useState("");
  const [status, setStatus] = useState("");
  const cwd = global ? undefined : activeSession?.cwd;
  const [addGroup, setAddGroup] = useState<ExtensionItemGroup>("ext");
  const [addName, setAddName] = useState("");
  const [addSource, setAddSource] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

  function clearDraft() {
    setEditing(null);
    setAddGroup("ext");
    setAddName("");
    setAddSource("");
    setTokenEnv("");
    setFormError(null);
  }
  function discard() {
    return !((!editing && addName) || addSource || tokenEnv) || confirm("放弃当前条目修改？");
  }
  useEffect(() => {
    if (!open) {
      setGlobal(false);
      clearDraft();
    }
  }, [open]);
  useEffect(() => {
    clearDraft();
  }, [cwd, global]);
  useEffect(() => {
    if (!open || !transport) return;
    let current = true;
    setItems([]);
    setStatus("");
    setFormError(null);
    if (!global && !cwd) {
      setFormError("请先选择工作区会话");
      return;
    }
    transport
      .listExtensions(cwd)
      .then((items) => {
        if (current) setItems(items);
      })
      .catch(() => {
        if (current) setFormError("读取配置失败");
      });
    return () => {
      current = false;
    };
  }, [open, cwd, global, transport]);

  async function act(action: import("@shared/index").ResourceChange["action"], item?: ExtensionItem) {
    if (!transport.manage || busyId || (!global && !cwd)) return;
    setBusyId(item?.id ?? "new");
    setFormError(null);
    const name = item?.name ?? addName.trim(),
      group = item?.group ?? addGroup;
    try {
      const preview = await transport.manage<{ source: string; scope: string; ticket: string; name: string }>(
        "extensions/prepare",
        {
          cwd,
          group,
          id: item?.id,
          action,
          name,
          source: addSource.trim(),
          tokenEnv: group === "mcp" ? tokenEnv : undefined,
        },
      );
      const verb = {
        install: "安装或更新",
        check: "连接已启用的 MCP 服务",
        disable: "停用",
        enable: "启用",
        remove: "移除",
      }[action];
      if (
        !window.confirm(
          [
            verb,
            preview.scope,
            preview.name,
            preview.source,
            group === "mcp" && tokenEnv ? "凭据变量 " + tokenEnv : "",
            "第三方代码可能以当前用户权限运行，请核对来源及范围。",
          ]
            .filter(Boolean)
            .join("\n"),
        )
      )
        return;
      const { result } = await transport.manage<{ result: string }>("extensions/apply", {
        ticket: preview.ticket,
      });
      setStatus(result);
      setItems(await transport.listExtensions(cwd));
      await refreshExtensions();
      if (action === "install" || (action === "remove" && editing?.id === item?.id)) clearDraft();
      pushToast("操作完成");
    } catch (e) {
      setFormError(e instanceof Error ? e.message : "操作失败");
    } finally {
      setBusyId(null);
    }
  }
  const handleAdd = (event: FormEvent) => {
    event.preventDefault();
    if (!addSource.trim()) {
      setFormError("请填写来源");
      return;
    }
    void act("install", editing ?? undefined);
  };

  const form = (
    <section className="ov-section inline-edit">
      <div className="ov-section-head">
        <h3 className="ov-section-title">{editing ? "更新 " + editing.name : "添加条目"}</h3>
        {editing && (
          <button className="text-btn" onClick={clearDraft}>
            取消编辑
          </button>
        )}
      </div>
      {editing && (
        <span className="ov-hint">
          {global ? "个人全局" : "当前项目"} · 当前来源{" "}
          {editing.group === "mcp" ? editing.description : editing.name}
          {editing.group !== "mcp" && "。请输入同一包的新版本。不同来源可能另行安装。"}
        </span>
      )}
      <form className="ov-card" onSubmit={handleAdd}>
        {!editing && (
          <div className="ov-seg-wrap" role="tablist" aria-label="选择添加类型">
            {GROUPS.map((group) => (
              <button
                key={group.key}
                type="button"
                role="tab"
                className="seg-tab"
                aria-selected={addGroup === group.key}
                onClick={() => {
                  if (group.key !== addGroup && discard()) {
                    clearDraft();
                    setAddGroup(group.key);
                  }
                }}
              >
                {group.label}
              </button>
            ))}
          </div>
        )}

        <div className="ov-grid-2">
          <div className="ov-field">
            <label className="ov-label" htmlFor="plugin-add-name">
              名称
            </label>
            <input
              id="plugin-add-name"
              readOnly={!!editing}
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
              {editing ? "新来源" : "来源"}
            </label>
            <input
              id="plugin-add-source"
              className="ov-input mono"
              type="text"
              value={addSource}
              placeholder={
                addGroup === "mcp" ? 'HTTPS 地址或 ["命令","参数"]' : "npm 包名、Git 地址或本地目录"
              }
              autoComplete="off"
              spellCheck={false}
              onChange={(event) => {
                setAddSource(event.target.value);
                if (formError) setFormError(null);
              }}
            />
          </div>
        </div>

        {addGroup === "mcp" && (
          <input
            className="ov-input"
            aria-label="令牌环境变量"
            placeholder="HTTP 令牌环境变量名（可选，请勿填写密钥）"
            value={tokenEnv}
            onChange={(e) => setTokenEnv(e.target.value)}
          />
        )}
        {formError && <p className="ov-error">{formError}</p>}

        <div className="ov-foot-bar">
          <button className="text-btn primary" type="submit" disabled={!!busyId || (!global && !cwd)}>
            <IconPlus />
            <span>{busyId ? "处理中…" : "安装或更新"}</span>
          </button>
        </div>
      </form>
    </section>
  );

  return (
    <Modal
      open={open}
      onClose={() => {
        if (!busyId && discard()) onClose();
      }}
      title="插件与扩展"
      className="ov-modal-wide"
      footer={
        <div className="ov-foot-bar">
          <button
            className="text-btn bordered"
            type="button"
            onClick={() => {
              if (!busyId && discard()) onClose();
            }}
          >
            关闭
          </button>
        </div>
      }
    >
      <div className="ov-stack" inert={!!busyId}>
        <div className="ov-seg-wrap">
          {["当前项目", "个人全局"].map((s, i) => (
            <button
              type="button"
              className="seg-tab"
              key={s}
              aria-selected={global === Boolean(i)}
              disabled={!!busyId}
              onClick={() => {
                if (global !== Boolean(i) && discard()) {
                  clearDraft();
                  setGlobal(Boolean(i));
                }
              }}
            >
              {s}
            </button>
          ))}
        </div>
        <button
          type="button"
          className="text-btn bordered"
          disabled={!!busyId}
          onClick={() => void act("check")}
        >
          检查 MCP 连接
        </button>
        {status && (
          <div className="ov-hint" style={{ whiteSpace: "pre-wrap" }}>
            {status}
          </div>
        )}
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
                  return (
                    <div key={item.id} className="plugin-entry">
                      <div className="ov-row-card">
                        <div className="ov-row-main">
                          <div className="ov-row-title">
                            <span>{item.name}</span>
                          </div>
                          <div className="ov-row-desc">{item.description}</div>
                        </div>
                        <button
                          className="text-btn"
                          disabled={!!busyId}
                          onClick={() => {
                            if (editing?.id === item.id || !discard()) return;
                            clearDraft();
                            setEditing(item);
                            setAddGroup(item.group);
                            setAddName(item.name);
                            requestAnimationFrame(() => {
                              const input = document.getElementById("plugin-add-source");
                              input?.focus({ preventScroll: true });
                              input?.closest(".plugin-entry")?.scrollIntoView({ block: "nearest" });
                            });
                          }}
                        >
                          编辑
                        </button>
                        <button
                          className="text-btn"
                          disabled={!!busyId}
                          onClick={() => void act("remove", item)}
                        >
                          移除
                        </button>
                        <button
                          type="button"
                          role="switch"
                          className="switch"
                          aria-checked={item.enabled}
                          aria-label={`切换 ${item.name}`}
                          disabled={!!busyId}
                          onClick={() => void act(item.enabled ? "disable" : "enable", item)}
                        />
                      </div>
                      <InlineEditor>{editing?.id === item.id && form}</InlineEditor>
                    </div>
                  );
                })
              )}
            </section>
          );
        })}

        {!editing && form}
      </div>
    </Modal>
  );
}

export default PluginsModal;
