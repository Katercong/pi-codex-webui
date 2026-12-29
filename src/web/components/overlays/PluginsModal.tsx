"use client";

import { useEffect, useRef, useState, type FormEvent } from "react";

import type {
  ExtensionAutoUpdateConfig,
  ExtensionItem,
  ExtensionItemGroup,
  ExtensionUpdateItem,
  GeminiPurgeActionRequest,
  GeminiPurgeStatus,
  ProjectTrustStatus,
  ResourceChange,
} from "@shared/index";

import { ApiRequestError } from "../../api/transport";
import { useApp } from "../../state/AppProvider";
import { IconPlus } from "../ui/Icons";
import { InlineEditor } from "../ui/InlineEditor";
import { Modal } from "../ui/Modal";

export interface PluginsModalProps {
  open: boolean;
  onClose: () => void;
}

interface TrustPromptState {
  action: ResourceChange["action"];
  item?: ExtensionItem;
  cwd: string;
}

const GROUPS: Array<{ key: ExtensionItemGroup; label: string }> = [
  { key: "ext", label: "扩展" },
  { key: "mcp", label: "MCP 服务" },
  { key: "skill", label: "技能" },
];

const MCP_NAME_RE = /^[\w-]+$/;

function isUntrustedError(err: unknown): err is ApiRequestError {
  if (err instanceof ApiRequestError) {
    if (err.details?.reason === "untrusted") return true;
    if (err.status === 403 && /trust|信任/i.test(err.message)) return true;
  }
  return false;
}

/**
 * 插件与扩展管理弹窗：按「扩展 / MCP 服务 / 技能」分组切换开关，支持项目信任确认、新增、改名与更新。
 */
export function PluginsModal({ open, onClose }: PluginsModalProps) {
  const { transport, activeSession, refreshExtensions, refreshPanels, pushToast } = useApp();
  const [allItems, setItems] = useState<ExtensionItem[]>([]);
  const [editing, setEditing] = useState<ExtensionItem | null>(null);
  const [global, setGlobal] = useState(false);
  const [trustState, setTrustState] = useState<ProjectTrustStatus | null>(null);
  const [trustPrompt, setTrustPrompt] = useState<TrustPromptState | null>(null);
  const [trustBusy, setTrustBusy] = useState(false);
  const [tokenEnv, setTokenEnv] = useState("");
  const [status, setStatus] = useState("");
  const [autoUpdate, setAutoUpdate] = useState<ExtensionAutoUpdateConfig | null>(null);
  const [autoUpdateOpen, setAutoUpdateOpen] = useState(false);
  const [updatesById, setUpdatesById] = useState<Record<string, ExtensionUpdateItem>>({});
  const [checkingUpdates, setCheckingUpdates] = useState(false);
  const [applyingUpdates, setApplyingUpdates] = useState(false);
  const [purgeStatus, setPurgeStatus] = useState<GeminiPurgeStatus | null>(null);
  const [purgeBusy, setPurgeBusy] = useState(false);
  const cwd = global ? undefined : activeSession?.cwd;
  const [addGroup, setAddGroup] = useState<ExtensionItemGroup>("ext");
  const [addName, setAddName] = useState("");
  const [addSource, setAddSource] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const trustPanelRef = useRef<HTMLDivElement | null>(null);
  const prevCwdRef = useRef<string | undefined>(activeSession?.cwd);

  function clearDraft() {
    setEditing(null);
    setAddGroup("ext");
    setAddName("");
    setAddSource("");
    setTokenEnv("");
    setFormError(null);
    setTrustPrompt(null);
  }

  function isDirty() {
    if (editing) {
      return addName.trim() !== editing.name || Boolean(addSource.trim() || tokenEnv.trim());
    }
    return Boolean(addName.trim() || addSource.trim() || tokenEnv.trim());
  }

  function discard() {
    return !isDirty() || confirm("放弃当前条目修改？");
  }

  useEffect(() => {
    if (!open) {
      setGlobal(false);
      setTrustState(null);
      clearDraft();
    }
  }, [open]);

  useEffect(() => {
    if (prevCwdRef.current !== activeSession?.cwd) {
      prevCwdRef.current = activeSession?.cwd;
      setTrustState(null);
      setTrustPrompt(null);
      if (!global) clearDraft();
    }
  }, [activeSession?.cwd, global]);

  useEffect(() => {
    if (!open || !transport) return;
    let current = true;
    setItems([]);
    setStatus("");
    setUpdatesById({});
    setFormError(null);
    transport
      .getExtensionAutoUpdate()
      .then((cfg) => {
        if (current) setAutoUpdate(cfg);
      })
      .catch(() => {});
    transport
      .getGeminiPurgeStatus()
      .then((next) => {
        if (current) setPurgeStatus(next);
      })
      .catch(() => {});
    if (!global && !cwd) {
      setTrustState(null);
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
    if (!global && cwd) {
      transport
        .getProjectTrust(cwd)
        .then((trust) => {
          if (current) setTrustState(trust);
        })
        .catch(() => {
          if (current) setTrustState(null);
        });
    } else {
      setTrustState(null);
    }
    return () => {
      current = false;
    };
  }, [open, cwd, global, transport]);

  useEffect(() => {
    if (trustPrompt) {
      requestAnimationFrame(() => {
        trustPanelRef.current?.scrollIntoView({ block: "nearest" });
        trustPanelRef.current?.querySelector<HTMLButtonElement>("button.primary")?.focus({
          preventScroll: true,
        });
      });
    }
  }, [trustPrompt]);

  async function handleCheckUpdates() {
    if (!transport || checkingUpdates || applyingUpdates || (!global && !cwd)) return;
    setCheckingUpdates(true);
    setFormError(null);
    try {
      const res = await transport.checkExtensionUpdates(cwd);
      const map: Record<string, ExtensionUpdateItem> = {};
      for (const item of res.items) map[item.id] = item;
      setUpdatesById(map);
      setAutoUpdate((prev) =>
        prev ? { ...prev, lastCheckedAt: res.checkedAt, availableCount: res.updateCount } : prev,
      );
      pushToast(res.updateCount > 0 ? `发现 ${res.updateCount} 项可更新插件` : "当前插件均为最新");
    } catch (e) {
      setFormError(e instanceof Error ? e.message : "检查更新失败");
    } finally {
      setCheckingUpdates(false);
    }
  }

  async function handleApplyUpdates(ids?: string[]) {
    if (!transport || applyingUpdates || checkingUpdates || (!global && !cwd)) return;
    const countLabel = ids?.length ? `${ids.length} 项` : "全部可更新";
    if (!window.confirm(`确定更新${countLabel}插件？第三方代码可能以当前用户权限运行。`)) return;
    setApplyingUpdates(true);
    setFormError(null);
    try {
      const res = await transport.applyExtensionUpdates({ cwd, ids });
      const msg =
        res.updatedCount > 0
          ? `已更新 ${res.updatedCount} 项${res.failedCount > 0 ? `，失败 ${res.failedCount} 项` : ""}`
          : res.failedCount > 0
            ? `更新失败 ${res.failedCount} 项`
            : "暂无可更新插件";
      setStatus(msg);
      pushToast(msg, res.failedCount > 0 ? "warn" : "ok");
      await reloadScopeList(cwd);
      const refreshedCfg = await transport.getExtensionAutoUpdate().catch(() => null);
      if (refreshedCfg) setAutoUpdate(refreshedCfg);
      if (res.updatedCount > 0) {
        setUpdatesById((prev) => {
          const next = { ...prev };
          for (const r of res.results) {
            if (r.updated) delete next[r.id];
          }
          return next;
        });
      }
    } catch (e) {
      if (!global && cwd && isUntrustedError(e)) {
        setFormError("请先信任当前项目后再更新");
        return;
      }
      setFormError(e instanceof Error ? e.message : "更新失败");
    } finally {
      setApplyingUpdates(false);
    }
  }

  async function handleUpdateAutoCfg(
    patch: Partial<Pick<ExtensionAutoUpdateConfig, "checkEnabled" | "autoApply" | "intervalHours">>,
  ) {
    if (!transport) return;
    if (
      patch.autoApply === true &&
      !window.confirm("开启后将在后台空闲时自动升级全局及已信任项目的插件。确定启用？")
    ) {
      return;
    }
    try {
      const next = await transport.setExtensionAutoUpdate(patch);
      setAutoUpdate(next);
      pushToast("已保存自动更新设置");
    } catch (e) {
      setFormError(e instanceof Error ? e.message : "保存自动更新设置失败");
    }
  }

  async function handlePurgeAction(action: GeminiPurgeActionRequest["action"]) {
    if (!transport || purgeBusy || busyId || trustBusy) return;
    if (
      action === "uninstall" &&
      !window.confirm("确定卸载 pi-gemini-purge？Swarm 白名单将保留，随时可重新挂载。")
    ) {
      return;
    }
    if (
      action === "mount" &&
      !window.confirm("确定将 pi-gemini-purge 挂载到个人全局并加入 Swarm 白名单？")
    ) {
      return;
    }
    setPurgeBusy(true);
    setFormError(null);
    try {
      const res = await transport.applyGeminiPurgeAction(action);
      setPurgeStatus(res.status);
      pushToast(res.message, "ok");
      if (global || cwd) {
        await reloadScopeList(cwd);
      } else {
        await refreshExtensions();
        await refreshPanels();
      }
    } catch (e) {
      const msg = e instanceof Error ? e.message : "操作失败";
      setFormError(msg);
      pushToast(msg, "err");
    } finally {
      setPurgeBusy(false);
    }
  }

  const updateAvailableIds = Object.values(updatesById)
    .filter((item) => item.status === "updateAvailable")
    .map((item) => item.id);

  async function reloadScopeList(targetCwd: string | undefined) {
    const items = await transport.listExtensions(targetCwd);
    setItems(items);
    if (targetCwd) {
      const trust = await transport.getProjectTrust(targetCwd).catch(() => null);
      if (trust) setTrustState(trust);
    }
    await refreshExtensions();
    await refreshPanels();
  }

  async function applyTrustDecision(
    targetCwd: string,
    decision: boolean | null,
    followUp?: TrustPromptState | null,
  ) {
    if (!transport.setProjectTrust || trustBusy) return;
    setTrustBusy(true);
    setFormError(null);
    try {
      const next = await transport.setProjectTrust(targetCwd, decision);
      setTrustState(next);
      setTrustPrompt(null);
      if (decision === true) {
        pushToast("已信任当前项目");
        if (followUp) {
          setTrustBusy(false);
          await act(followUp.action, followUp.item, { skipBusyCheck: true });
          return;
        }
        await reloadScopeList(targetCwd);
      } else if (decision === false) {
        pushToast("已将当前项目设为不信任");
        await reloadScopeList(targetCwd);
      }
    } catch (e) {
      setFormError(e instanceof Error ? e.message : "更新项目信任状态失败");
    } finally {
      setTrustBusy(false);
    }
  }

  async function act(
    action: ResourceChange["action"],
    item?: ExtensionItem,
    options?: { skipBusyCheck?: boolean },
  ) {
    if (!transport.manage || (!options?.skipBusyCheck && busyId) || (!global && !cwd)) return;
    setBusyId(item?.id ?? "new");
    setFormError(null);
    const group = item?.group ?? addGroup;
    const isNameEdit = action === "install" || action === "rename";
    const name = isNameEdit ? addName.trim() : (item?.name ?? addName.trim());
    try {
      const preview = await transport.manage<{ source: string; scope: string; ticket: string; name: string }>(
        "extensions/prepare",
        {
          cwd,
          group,
          id: item?.id,
          action,
          name,
          source: action === "rename" ? "" : addSource.trim(),
          tokenEnv: group === "mcp" && action === "install" ? tokenEnv.trim() || undefined : undefined,
        },
      );
      setTrustPrompt(null);
      if (action !== "rename") {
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
              group === "mcp" && tokenEnv.trim() ? "凭据变量 " + tokenEnv.trim() : "",
              "第三方代码可能以当前用户权限运行，请核对来源及范围。",
            ]
              .filter(Boolean)
              .join("\n"),
          )
        )
          return;
      }
      const { result } = await transport.manage<{ result: string }>("extensions/apply", {
        ticket: preview.ticket,
      });
      setStatus(result);
      await reloadScopeList(cwd);
      if (action === "install" || action === "rename" || (action === "remove" && editing?.id === item?.id)) {
        clearDraft();
      }
      pushToast(action === "rename" ? "名称已更新" : "操作完成");
    } catch (e) {
      if (!global && cwd && isUntrustedError(e)) {
        const targetCwd = typeof e.details?.cwd === "string" ? e.details.cwd : cwd;
        setTrustPrompt({ action, item, cwd: targetCwd });
        setFormError(null);
        return;
      }
      setFormError(e instanceof Error ? e.message : "操作失败");
    } finally {
      setBusyId(null);
    }
  }

  const handleAdd = (event: FormEvent) => {
    event.preventDefault();
    const trimmedName = addName.trim();
    const trimmedSource = addSource.trim();
    const trimmedTokenEnv = tokenEnv.trim();

    if (editing) {
      const onlyNameChange = !trimmedSource && !(editing.group === "mcp" && trimmedTokenEnv);
      if (onlyNameChange) {
        if (trimmedName === editing.name) {
          setFormError("请修改名称或填写新来源");
          return;
        }
        if (editing.group === "mcp" && !MCP_NAME_RE.test(trimmedName)) {
          setFormError("请填写有效的 MCP 服务名称（字母、数字、下划线或短横）");
          return;
        }
        void act("rename", editing);
        return;
      }
      if (editing.group === "mcp" && !MCP_NAME_RE.test(trimmedName)) {
        setFormError("请填写有效的 MCP 服务名称（字母、数字、下划线或短横）");
        return;
      }
      void act("install", editing);
      return;
    }

    if (addGroup === "mcp" && !MCP_NAME_RE.test(trimmedName)) {
      setFormError("请填写有效的 MCP 服务名称（字母、数字、下划线或短横）");
      return;
    }
    if (!trimmedSource) {
      setFormError("请填写来源");
      return;
    }
    void act("install");
  };

  const isRenameOnly = Boolean(
    editing && !addSource.trim() && !(editing.group === "mcp" && tokenEnv.trim()),
  );

  const form = (
    <section className="ov-section inline-edit">
      <div className="ov-section-head">
        <h3 className="ov-section-title">{editing ? "更新 " + editing.name : "添加条目"}</h3>
        {editing && (
          <button type="button" className="text-btn" onClick={clearDraft}>
            取消编辑
          </button>
        )}
      </div>
      {editing && (
        <span className="ov-hint">
          {global ? "个人全局" : "当前项目"} · 当前来源{" "}
          {editing.source ?? (editing.group === "mcp" ? editing.description : editing.name)}
          {editing.group !== "mcp"
            ? "。可直接修改名称后保存，或输入同一包的新版本。不同来源可能另行安装。"
            : "。可直接修改服务名称后保存，或填写新地址与命令。"}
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
              className="ov-input"
              type="text"
              value={addName}
              placeholder={editing && editing.group !== "mcp" ? "留空恢复默认来源名称" : "例如 code-audit"}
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
          <button
            className="text-btn primary"
            type="submit"
            disabled={!!busyId || trustBusy || (!global && !cwd)}
          >
            {!isRenameOnly && <IconPlus />}
            <span>{busyId ? "处理中…" : isRenameOnly ? "保存名称" : "安装或更新"}</span>
          </button>
        </div>
      </form>
    </section>
  );

  const trustPanel = trustPrompt && !global && (
    <div ref={trustPanelRef} className="ov-card ov-trust-panel" role="alertdialog" aria-label="项目信任确认">
      <div className="ov-section-head">
        <div className="ov-row-title">
          <span className="ov-badge warn">待确认</span>
          <span>需要信任当前项目</span>
        </div>
      </div>
      <div className="ov-row-meta mono">{trustPrompt.cwd}</div>
      <p className="ov-hint">
        信任后将允许在此项目安装并加载扩展、MCP 服务与技能，第三方代码可能以当前用户权限运行。
      </p>
      <div className="ov-foot-bar ov-trust-actions">
        <button
          type="button"
          className="text-btn primary"
          disabled={trustBusy || !!busyId}
          onClick={() => void applyTrustDecision(trustPrompt.cwd, true, trustPrompt)}
        >
          {trustBusy ? "处理中…" : "信任当前项目并继续"}
        </button>
        {trustPrompt.action === "install" && !trustPrompt.item && (
          <button
            type="button"
            className="text-btn bordered"
            disabled={trustBusy || !!busyId}
            onClick={() => {
              setTrustPrompt(null);
              setFormError(null);
              setGlobal(true);
              pushToast("已切换到个人全局，可直接安装");
            }}
          >
            改用个人全局
          </button>
        )}
        {trustState?.decision !== false && (
          <button
            type="button"
            className="text-btn"
            disabled={trustBusy || !!busyId}
            onClick={() => void applyTrustDecision(trustPrompt.cwd, false)}
          >
            设为不信任
          </button>
        )}
        <button
          type="button"
          className="text-btn"
          disabled={trustBusy || !!busyId}
          onClick={() => setTrustPrompt(null)}
        >
          取消
        </button>
      </div>
    </div>
  );

  return (
    <Modal
      open={open}
      onClose={() => {
        if (!busyId && !trustBusy && discard()) onClose();
      }}
      title="插件与扩展"
      className="ov-modal-wide"
      footer={
        <div className="ov-foot-bar">
          <button
            className="text-btn bordered"
            type="button"
            onClick={() => {
              if (!busyId && !trustBusy && discard()) onClose();
            }}
          >
            关闭
          </button>
        </div>
      }
    >
      <div className="ov-stack" inert={!!busyId || trustBusy || purgeBusy}>
        {purgeStatus && (
          <section className="ov-card pi-purge-card">
            <div className="ov-section-head">
              <div className="ov-row-title">
                <span>pi-gemini-purge</span>
                <span className="ov-badge">个人全局</span>
                {purgeStatus.installed ? (
                  <span className={`ov-badge ${purgeStatus.enabled ? "ok" : "warn"}`}>
                    {purgeStatus.enabled ? "已启用" : "已停用"}
                  </span>
                ) : (
                  <span className="ov-badge">未安装</span>
                )}
                {purgeStatus.inSwarmAllowlist && <span className="ov-badge ok">Swarm 白名单</span>}
              </div>
              <div className="ov-row-actions">
                {!purgeStatus.installed ? (
                  <button
                    type="button"
                    className="text-btn primary"
                    disabled={purgeBusy || !!busyId || trustBusy}
                    onClick={() => void handlePurgeAction("mount")}
                  >
                    {purgeBusy ? "挂载中…" : "一键挂载"}
                  </button>
                ) : (
                  <>
                    <button
                      type="button"
                      className="text-btn bordered"
                      disabled={purgeBusy || !!busyId || trustBusy}
                      onClick={() => void handlePurgeAction(purgeStatus.enabled ? "disable" : "enable")}
                    >
                      {purgeStatus.enabled ? "停用" : "启用"}
                    </button>
                    <button
                      type="button"
                      className="text-btn"
                      disabled={purgeBusy || !!busyId || trustBusy}
                      onClick={() => void handlePurgeAction("uninstall")}
                    >
                      卸载
                    </button>
                  </>
                )}
              </div>
            </div>
            <div className="ov-row-meta mono">{purgeStatus.repo}</div>
          </section>
        )}
        <div className="ov-seg-wrap">
          {["当前项目", "个人全局"].map((s, i) => (
            <button
              type="button"
              className="seg-tab"
              key={s}
              aria-selected={global === Boolean(i)}
              disabled={!!busyId || trustBusy}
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
        {!global && cwd && trustState && !trustPrompt && (
          trustState.trusted ? (
            <div className="ov-worker-summary ov-trust-summary">
              <div className="ov-trust-info">
                <span className="ov-badge ok">已信任</span>
                <span>{trustState.inherited ? "已继承上级目录信任" : "当前项目已信任"}</span>
                <span className="ov-row-meta mono">{trustState.cwd}</span>
              </div>
              {!trustState.inherited && (
                <button
                  type="button"
                  className="text-btn"
                  disabled={trustBusy || !!busyId}
                  onClick={() => {
                    if (window.confirm(`确定取消信任以下项目？\n${trustState.cwd}`)) {
                      void applyTrustDecision(trustState.cwd, false);
                    }
                  }}
                >
                  取消信任
                </button>
              )}
            </div>
          ) : (
            <div className="ov-card ov-trust-card">
              <div className="ov-section-head">
                <div className="ov-row-title">
                  <span className="ov-badge warn">未信任</span>
                  <span>{trustState.decision === false ? "当前项目已设为不信任" : "当前项目尚未信任"}</span>
                </div>
                <button
                  type="button"
                  className="text-btn primary"
                  disabled={trustBusy || !!busyId}
                  onClick={() => {
                    if (
                      window.confirm(
                        `信任当前项目？\n${trustState.cwd}\n信任后可在此项目安装与管理扩展、MCP 服务及技能。第三方代码将以当前用户权限运行。`,
                      )
                    ) {
                      void applyTrustDecision(trustState.cwd, true);
                    }
                  }}
                >
                  信任当前项目
                </button>
              </div>
              <div className="ov-row-meta mono">{trustState.cwd}</div>
              <p className="ov-hint">
                信任后可在此项目安装与管理扩展、MCP 服务及技能。第三方代码将以当前用户权限运行。
              </p>
            </div>
          )
        )}
        {trustPanel}
        <div className="ov-update-toolbar">
          <button
            type="button"
            className="text-btn bordered"
            disabled={!!busyId || trustBusy || checkingUpdates || applyingUpdates || (!global && !cwd)}
            onClick={() => void handleCheckUpdates()}
          >
            {checkingUpdates ? "检查中…" : "检查更新"}
          </button>
          {updateAvailableIds.length > 0 && (
            <button
              type="button"
              className="text-btn primary tnum"
              disabled={!!busyId || trustBusy || checkingUpdates || applyingUpdates}
              onClick={() => void handleApplyUpdates(updateAvailableIds)}
            >
              {applyingUpdates ? "更新中…" : `全部更新 (${updateAvailableIds.length})`}
            </button>
          )}
          <button
            type="button"
            className="text-btn bordered"
            aria-expanded={autoUpdateOpen}
            onClick={() => setAutoUpdateOpen((prev) => !prev)}
          >
            自动更新设置
          </button>
          <button
            type="button"
            className="text-btn bordered"
            disabled={!!busyId || trustBusy}
            onClick={() => void act("check")}
          >
            检查 MCP 连接
          </button>
        </div>
        {autoUpdateOpen && autoUpdate && (
          <div className="ov-card ov-stack">
            <label className="ov-check-row">
              <input
                type="checkbox"
                checked={autoUpdate.checkEnabled}
                onChange={(e) => void handleUpdateAutoCfg({ checkEnabled: e.target.checked })}
              />
              <span>定期检查插件更新</span>
            </label>
            <label className="ov-check-row">
              <input
                type="checkbox"
                checked={autoUpdate.autoApply}
                onChange={(e) => void handleUpdateAutoCfg({ autoApply: e.target.checked })}
              />
              <span>自动安装已信任更新（仅在无活跃任务时执行）</span>
            </label>
            <div className="ov-field">
              <span className="ov-label">检查间隔</span>
              <div className="ov-seg-wrap" role="tablist" aria-label="插件更新检查间隔">
                {([6, 12, 24] as const).map((hours) => (
                  <button
                    key={hours}
                    type="button"
                    role="tab"
                    className="seg-tab tnum"
                    aria-selected={autoUpdate.intervalHours === hours}
                    onClick={() => void handleUpdateAutoCfg({ intervalHours: hours })}
                  >
                    {hours} 小时
                  </button>
                ))}
              </div>
            </div>
            {(autoUpdate.lastCheckedAt || autoUpdate.lastSummary) && (
              <div className="ov-hint tnum">
                {autoUpdate.lastCheckedAt
                  ? `上次检查 ${new Date(autoUpdate.lastCheckedAt).toLocaleString("zh-CN")}`
                  : ""}
                {autoUpdate.lastCheckedAt && autoUpdate.lastSummary ? " · " : ""}
                {autoUpdate.lastSummary ?? ""}
              </div>
            )}
          </div>
        )}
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
                  const updateInfo = item.group !== "mcp" ? updatesById[item.id] : undefined;
                  return (
                    <div key={item.id} className="plugin-entry">
                      <div className="ov-row-card">
                        <div className="ov-row-main">
                          <div className="ov-row-title">
                            <span>{item.name}</span>
                            {updateInfo?.status === "updateAvailable" && (
                              <span className="ov-badge warn tnum">
                                可更新 {updateInfo.currentVersion} → {updateInfo.latestVersion}
                              </span>
                            )}
                            {updateInfo?.status === "upToDate" && (
                              <span className="ov-badge ok">已是最新</span>
                            )}
                            {updateInfo?.status === "error" && (
                              <span className="ov-badge" title={updateInfo.message}>
                                检查失败
                              </span>
                            )}
                          </div>
                          <div className="ov-row-desc">{item.description}</div>
                          {item.source && item.source !== item.name && item.source !== item.description && (
                            <div className="ov-row-meta mono">{item.source}</div>
                          )}
                        </div>
                        <div className="ov-row-actions">
                          {updateInfo?.status === "updateAvailable" && (
                            <button
                              type="button"
                              className="text-btn primary"
                              disabled={!!busyId || trustBusy || applyingUpdates}
                              onClick={() => void handleApplyUpdates([item.id])}
                            >
                              更新
                            </button>
                          )}
                          <button
                            type="button"
                            className="text-btn"
                            disabled={!!busyId || trustBusy}
                            onClick={() => {
                              if (editing?.id === item.id || !discard()) return;
                              clearDraft();
                              setEditing(item);
                              setAddGroup(item.group);
                              setAddName(item.name);
                              requestAnimationFrame(() => {
                                const input = document.getElementById("plugin-add-name");
                                input?.focus({ preventScroll: true });
                                input?.closest(".plugin-entry")?.scrollIntoView({ block: "nearest" });
                              });
                            }}
                          >
                            编辑
                          </button>
                          <button
                            type="button"
                            className="text-btn"
                            disabled={!!busyId || trustBusy}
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
                            disabled={!!busyId || trustBusy}
                            onClick={() => void act(item.enabled ? "disable" : "enable", item)}
                          />
                        </div>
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
