"use client";

import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";

import type { SwarmDiscoveredExtension, SwarmGuardrailConfig } from "@shared/index";

import { useApp } from "../../state/AppProvider";
import { IconClose } from "../ui/Icons";
import { Modal } from "../ui/Modal";

export interface SwarmSettingsModalProps {
  open: boolean;
  onClose: () => void;
}

const DEFAULT_CONFIG: SwarmGuardrailConfig = {
  blockedModels: [],
  allowedExtensions: [],
  roleModelPreferences: {},
  maxConcurrencyByTier: { low: 2, standard: 3, high: 4 },
  idleReapSec: 30,
  allowWorktree: true,
};

function stripRefForMatch(raw: string): string {
  const s = raw.trim().toLowerCase();
  if (s.startsWith("git:")) {
    const idx = s.lastIndexOf("@");
    const slash = s.lastIndexOf("/");
    return idx > slash ? s.slice(0, idx) : s;
  }
  if (s.startsWith("npm:")) {
    const m = /^npm:((?:@[\w.-]+\/)?[\w.-]+)(?:@[^/\\]+)?$/.exec(s);
    return m ? `npm:${m[1]}` : s;
  }
  return s;
}

function buildExtensionMatchSet(ext: SwarmDiscoveredExtension): Set<string> {
  const out = new Set<string>();
  for (const v of [ext.matchKey, ext.packageName, ext.name, ext.source, ext.entryPath]) {
    if (typeof v !== "string" || !v.trim()) continue;
    const norm = v.trim().toLowerCase();
    out.add(norm);
    out.add(stripRefForMatch(norm));
  }
  return out;
}

export function SwarmSettingsModal({ open, onClose }: SwarmSettingsModalProps) {
  const { transport, activeSession, providers, pushToast } = useApp();
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [config, setConfig] = useState<SwarmGuardrailConfig>(DEFAULT_CONFIG);
  const [discoveredExts, setDiscoveredExts] = useState<SwarmDiscoveredExtension[]>([]);
  const [extInput, setExtInput] = useState("");
  const [patternInput, setPatternInput] = useState("");
  const [roleName, setRoleName] = useState("");
  const [roleModel, setRoleModel] = useState("");
  const [roleMenuOpen, setRoleMenuOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const allModels = useMemo(() => {
    const out: Array<{ ref: string; label: string }> = [];
    for (const provider of providers) {
      for (const model of provider.models) {
        out.push({ ref: `${provider.id}/${model.id}`, label: `${provider.id}/${model.id}` });
      }
    }
    return out;
  }, [providers]);

  useEffect(() => {
    if (!open || !transport) return;
    let active = true;
    setLoading(true);
    setError(null);
    setRoleMenuOpen(false);
    const cwd = activeSession?.cwd;
    void Promise.all([
      transport.getSwarmConfig(),
      transport.listSwarmExtensions ? transport.listSwarmExtensions(cwd).catch(() => []) : Promise.resolve([]),
    ])
      .then(([loaded, exts]) => {
        if (!active) return;
        setConfig({
          ...DEFAULT_CONFIG,
          ...loaded,
          allowedExtensions: Array.isArray(loaded.allowedExtensions) ? loaded.allowedExtensions : [],
        });
        setDiscoveredExts(exts);
      })
      .catch((err) => {
        if (active) setError(err instanceof Error ? err.message : "加载护栏配置失败");
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [activeSession?.cwd, open, transport]);

  const toggleAllowedExtension = useCallback((ext: SwarmDiscoveredExtension) => {
    const candidates = buildExtensionMatchSet(ext);
    setConfig((prev) => {
      const hasAny = prev.allowedExtensions.some((item) => {
        const norm = item.trim().toLowerCase();
        return candidates.has(norm) || candidates.has(stripRefForMatch(norm));
      });
      return {
        ...prev,
        allowedExtensions: hasAny
          ? prev.allowedExtensions.filter((item) => {
              const norm = item.trim().toLowerCase();
              return !candidates.has(norm) && !candidates.has(stripRefForMatch(norm));
            })
          : [...prev.allowedExtensions, ext.matchKey],
      };
    });
  }, []);

  const addCustomExtension = useCallback(() => {
    const trimmed = extInput.trim();
    if (!trimmed) return;
    setConfig((prev) =>
      prev.allowedExtensions.includes(trimmed)
        ? prev
        : { ...prev, allowedExtensions: [...prev.allowedExtensions, trimmed] },
    );
    setExtInput("");
  }, [extInput]);

  const removeAllowedExtension = useCallback((value: string) => {
    setConfig((prev) => ({
      ...prev,
      allowedExtensions: prev.allowedExtensions.filter((item) => item !== value),
    }));
  }, []);

  const toggleBlockedModel = useCallback((ref: string) => {
    setConfig((prev) => {
      const exists = prev.blockedModels.includes(ref);
      return {
        ...prev,
        blockedModels: exists
          ? prev.blockedModels.filter((item) => item !== ref)
          : [...prev.blockedModels, ref],
      };
    });
  }, []);

  const addCustomPattern = useCallback(() => {
    const trimmed = patternInput.trim();
    if (!trimmed) return;
    setConfig((prev) =>
      prev.blockedModels.includes(trimmed)
        ? prev
        : { ...prev, blockedModels: [...prev.blockedModels, trimmed] },
    );
    setPatternInput("");
  }, [patternInput]);

  const addRolePreference = useCallback(() => {
    const role = roleName.trim();
    const model = roleModel.trim();
    if (!role || !model) return;
    setConfig((prev) => ({
      ...prev,
      roleModelPreferences: { ...prev.roleModelPreferences, [role]: model },
    }));
    setRoleName("");
    setRoleModel("");
    setRoleMenuOpen(false);
  }, [roleModel, roleName]);

  const removeRolePreference = useCallback((role: string) => {
    setConfig((prev) => {
      const next = { ...prev.roleModelPreferences };
      delete next[role];
      return { ...prev, roleModelPreferences: next };
    });
  }, []);

  const handleSave = useCallback(
    async (event?: FormEvent) => {
      event?.preventDefault();
      if (!transport || saving) return;
      setSaving(true);
      setError(null);
      try {
        const saved = await transport.setSwarmConfig(config);
        setConfig(saved);
        pushToast("已保存协同护栏配置");
        onClose();
      } catch (err) {
        setError(err instanceof Error ? err.message : "保存失败");
      } finally {
        setSaving(false);
      }
    },
    [config, onClose, pushToast, saving, transport],
  );

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="多代理协同护栏"
      size="md"
      footer={
        <>
          <button type="button" className="text-btn bordered" onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            className="text-btn primary"
            disabled={saving || loading}
            onClick={() => void handleSave()}
          >
            {saving ? "保存中…" : "保存"}
          </button>
        </>
      }
    >
      <form className="ov-stack" onSubmit={(e) => void handleSave(e)}>
        {loading && <div className="ov-hint">正在加载配置…</div>}
        {error && (
          <div className="ws-status-banner is-err" role="alert">
            {error}
          </div>
        )}

        <div className="ov-field">
          <span className="ov-label">禁止自动选用的模型</span>
          {allModels.length > 0 && (
            <div className="swarm-model-chips">
              {allModels.map((item) => {
                const blocked = config.blockedModels.includes(item.ref);
                return (
                  <button
                    key={item.ref}
                    type="button"
                    aria-pressed={blocked}
                    className={`swarm-chip mono${blocked ? " is-blocked" : ""}`}
                    onClick={() => toggleBlockedModel(item.ref)}
                  >
                    {blocked ? "已禁用 " : ""}
                    {item.label}
                  </button>
                );
              })}
            </div>
          )}
          <div className="swarm-inline-add">
            <input
              type="text"
              className="ov-input mono"
              placeholder="输入模型或通配符，如 *expensive*"
              value={patternInput}
              onChange={(e) => setPatternInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  addCustomPattern();
                }
              }}
            />
            <button type="button" className="text-btn bordered" onClick={addCustomPattern}>
              添加
            </button>
          </div>
          {config.blockedModels.length > 0 && (
            <div className="swarm-tag-list">
              {config.blockedModels.map((pattern) => (
                <span key={pattern} className="swarm-removable-tag mono">
                  <span>{pattern}</span>
                  <button
                    type="button"
                    className="swarm-tag-remove"
                    aria-label={`移除禁用规则 ${pattern}`}
                    onClick={() => toggleBlockedModel(pattern)}
                  >
                    <IconClose />
                  </button>
                </span>
              ))}
            </div>
          )}
        </div>

        <div className="ov-field">
          <span className="ov-label">允许透传给子代理的扩展白名单</span>
          <span className="ov-hint">
            子代理默认不加载第三方扩展；仅勾选或加入白名单的已启用扩展会透传给子代理。
          </span>
          {discoveredExts.length > 0 && (
            <div className="swarm-ext-list">
              {discoveredExts.map((ext) => {
                const candidates = buildExtensionMatchSet(ext);
                const checked = config.allowedExtensions.some((item) => {
                  const norm = item.trim().toLowerCase();
                  return candidates.has(norm) || candidates.has(stripRefForMatch(norm));
                });
                const unavailable = !ext.enabled || (ext.scope === "project" && !ext.trusted);
                return (
                  <label
                    key={ext.id}
                    className={`swarm-ext-row${unavailable ? " is-muted" : ""}`}
                    title={ext.entryPath}
                  >
                    <input
                      type="checkbox"
                      checked={checked}
                      onChange={() => toggleAllowedExtension(ext)}
                    />
                    <span className="swarm-ext-copy">
                      <span className="swarm-ext-name">{ext.name}</span>
                      <span className="swarm-ext-meta mono">{ext.matchKey}</span>
                    </span>
                    <span className="swarm-ext-badges">
                      <span className="swarm-tag">{ext.scope === "global" ? "全局" : "项目"}</span>
                      {!ext.enabled && <span className="swarm-tag is-warn">已停用</span>}
                      {ext.scope === "project" && !ext.trusted && (
                        <span className="swarm-tag is-warn">未信任</span>
                      )}
                    </span>
                  </label>
                );
              })}
            </div>
          )}
          <div className="swarm-inline-add">
            <input
              type="text"
              className="ov-input mono"
              placeholder="手动添加扩展包名 / git: 源 / 入口绝对路径，如 pi-gemini-purge"
              value={extInput}
              onChange={(e) => setExtInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  addCustomExtension();
                }
              }}
            />
            <button type="button" className="text-btn bordered" onClick={addCustomExtension}>
              添加
            </button>
          </div>
          {config.allowedExtensions.length > 0 && (
            <div className="swarm-tag-list">
              {config.allowedExtensions.map((entry) => (
                <span key={entry} className="swarm-removable-tag mono">
                  <span>{entry}</span>
                  <button
                    type="button"
                    className="swarm-tag-remove"
                    aria-label={`移除扩展白名单 ${entry}`}
                    onClick={() => removeAllowedExtension(entry)}
                  >
                    <IconClose />
                  </button>
                </span>
              ))}
            </div>
          )}
        </div>

        <div className="ov-field">
          <span className="ov-label">并发上限（按内存档位）</span>
          <div className="swarm-concurrency-grid">
            {(
              [
                ["low", "低配"],
                ["standard", "标准"],
                ["high", "高配"],
              ] as const
            ).map(([tier, label]) => (
              <label key={tier} className="swarm-num-field">
                <span>{label}</span>
                <input
                  type="number"
                  min={1}
                  max={8}
                  className="ov-input tnum"
                  aria-label={`${label}并发上限`}
                  value={config.maxConcurrencyByTier[tier]}
                  onChange={(e) => {
                    const num = Math.max(1, Math.min(8, Number(e.target.value) || 1));
                    setConfig((prev) => ({
                      ...prev,
                      maxConcurrencyByTier: { ...prev.maxConcurrencyByTier, [tier]: num },
                    }));
                  }}
                />
              </label>
            ))}
          </div>
        </div>

        <div className="ov-field">
          <div className="swarm-row-split">
            <label className="swarm-num-field">
              <span>空闲回收秒数</span>
              <input
                type="number"
                min={5}
                max={300}
                className="ov-input tnum"
                aria-label="空闲回收秒数"
                value={config.idleReapSec}
                onChange={(e) => {
                  const num = Math.max(5, Math.min(300, Number(e.target.value) || 30));
                  setConfig((prev) => ({ ...prev, idleReapSec: num }));
                }}
              />
            </label>
            <label className="swarm-switch-field">
              <input
                type="checkbox"
                checked={config.allowWorktree}
                onChange={(e) => setConfig((prev) => ({ ...prev, allowWorktree: e.target.checked }))}
              />
              <span>允许 Git 隔离工作区</span>
            </label>
          </div>
        </div>

        <div className="ov-field">
          <span className="ov-label">角色模型偏好</span>
          <div className="swarm-inline-add swarm-role-add">
            <input
              type="text"
              className="ov-input"
              placeholder="角色名，如 代码审查"
              value={roleName}
              onChange={(e) => setRoleName(e.target.value)}
            />
            <div className="swarm-role-picker">
              <button
                type="button"
                className="ov-input swarm-picker-btn mono"
                aria-expanded={roleMenuOpen}
                onClick={() => setRoleMenuOpen((prev) => !prev)}
              >
                {roleModel || "选择模型"}
              </button>
              {roleMenuOpen && (
                <div className="panel-switcher-menu swarm-picker-menu" role="listbox" aria-label="选择偏好模型">
                  {allModels.length === 0 ? (
                    <div className="ov-hint" style={{ padding: "6px 8px" }}>
                      暂无可选模型
                    </div>
                  ) : (
                    allModels.map((item) => (
                      <button
                        key={item.ref}
                        type="button"
                        role="option"
                        aria-selected={roleModel === item.ref}
                        className={`panel-switcher-opt mono${roleModel === item.ref ? " is-active" : ""}`}
                        onClick={() => {
                          setRoleModel(item.ref);
                          setRoleMenuOpen(false);
                        }}
                      >
                        {item.label}
                      </button>
                    ))
                  )}
                </div>
              )}
            </div>
            <button type="button" className="text-btn bordered" onClick={addRolePreference}>
              添加
            </button>
          </div>
          {Object.keys(config.roleModelPreferences).length > 0 && (
            <div className="swarm-tag-list">
              {Object.entries(config.roleModelPreferences).map(([role, model]) => (
                <span key={role} className="swarm-removable-tag">
                  <span>
                    {role}：<span className="mono">{model}</span>
                  </span>
                  <button
                    type="button"
                    className="swarm-tag-remove"
                    aria-label={`移除角色偏好 ${role}`}
                    onClick={() => removeRolePreference(role)}
                  >
                    <IconClose />
                  </button>
                </span>
              ))}
            </div>
          )}
        </div>
      </form>
    </Modal>
  );
}

export default SwarmSettingsModal;
