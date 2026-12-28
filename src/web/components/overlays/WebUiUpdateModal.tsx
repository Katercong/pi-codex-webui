"use client";

import { useCallback, useEffect, useState } from "react";

import type { WebUiUpdateIntervalHours, WebUiUpdateStatus } from "@shared/index";

import { useApp } from "../../state/AppProvider";
import { Modal } from "../ui/Modal";

export interface WebUiUpdateModalProps {
  open: boolean;
  onClose: () => void;
}

const INTERVAL_OPTIONS: Array<{ value: WebUiUpdateIntervalHours; label: string }> = [
  { value: 6, label: "6 小时" },
  { value: 12, label: "12 小时" },
  { value: 24, label: "24 小时" },
];

function statusBadge(status: WebUiUpdateStatus): { label: string; tone: string } {
  switch (status.state) {
    case "checking":
      return { label: "检查中", tone: "" };
    case "updating":
      return { label: "更新中", tone: "" };
    case "restartRequired":
      return { label: "待重启", tone: "warn" };
    case "updateAvailable":
      return { label: "发现新版本", tone: "warn" };
    case "error":
      return { label: "检查失败", tone: "warn" };
    case "upToDate":
      return { label: "已是最新", tone: "ok" };
    default:
      return status.updateAvailable
        ? { label: "发现新版本", tone: "warn" }
        : { label: "待检查", tone: "" };
  }
}

function formatCheckedAt(iso: string | null): string {
  if (!iso) return "尚未检查";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString("zh-CN", { hour12: false });
}

/**
 * WebUI 本体检查更新与自动更新设置弹窗。
 */
export function WebUiUpdateModal({ open, onClose }: WebUiUpdateModalProps) {
  const { transport, pushToast } = useApp();
  const [status, setStatus] = useState<WebUiUpdateStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const [checking, setChecking] = useState(false);
  const [applying, setApplying] = useState(false);
  const [saving, setSaving] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const loadStatus = useCallback(async () => {
    if (!transport) return;
    setLoading(true);
    setErrorMsg(null);
    try {
      const next = await transport.getWebUiUpdateStatus();
      setStatus(next);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "读取更新状态失败");
    } finally {
      setLoading(false);
    }
  }, [transport]);

  useEffect(() => {
    if (!open) return;
    void loadStatus();
  }, [open, loadStatus]);

  const handleCheck = useCallback(async () => {
    if (!transport || checking || applying) return;
    setChecking(true);
    setErrorMsg(null);
    try {
      const next = await transport.checkWebUiUpdate();
      setStatus(next);
      if (next.lastError) {
        setErrorMsg(next.lastError);
      } else if (next.updateAvailable && next.latestVersion) {
        pushToast(`发现新版本 v${next.latestVersion}`, "warn");
      } else {
        pushToast("当前 WebUI 已是最新版本");
      }
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "检查更新失败");
    } finally {
      setChecking(false);
    }
  }, [transport, checking, applying, pushToast]);

  const handleApply = useCallback(async () => {
    if (!transport || !status || applying || checking) return;
    if (!status.canSelfUpdate) return;
    const versionLabel = status.latestVersion ? `v${status.latestVersion}` : "最新版本";
    if (!window.confirm(`确定立即更新 WebUI 至 ${versionLabel} 并重启服务？`)) return;
    setApplying(true);
    setErrorMsg(null);
    try {
      const res = await transport.applyWebUiUpdate(status.latestVersion ?? undefined);
      setStatus(res.status);
      pushToast(res.message || "更新已启动，服务即将重启", "ok");
    } catch (err) {
      const msg = err instanceof Error ? err.message : "更新失败";
      setErrorMsg(msg);
      pushToast(msg, "err");
    } finally {
      setApplying(false);
    }
  }, [transport, status, applying, checking, pushToast]);

  const handleConfigPatch = useCallback(
    async (patch: Partial<Pick<WebUiUpdateStatus, "checkEnabled" | "autoApply" | "intervalHours">>) => {
      if (!transport || saving || !status) return;
      if (
        patch.autoApply === true &&
        !window.confirm("开启后将在无活跃任务时自动下载、校验并升级 WebUI。确定启用？")
      ) {
        return;
      }
      setSaving(true);
      setErrorMsg(null);
      try {
        const next = await transport.setWebUiUpdateConfig(patch);
        setStatus(next);
        pushToast("已保存 WebUI 更新设置");
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : "保存设置失败");
      } finally {
        setSaving(false);
      }
    },
    [transport, saving, status, pushToast],
  );

  const badge = status ? statusBadge(status) : null;

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="WebUI 更新"
      size="sm"
      footer={
        <div className="ov-foot-bar">
          <button className="text-btn bordered" type="button" onClick={onClose}>
            关闭
          </button>
        </div>
      }
    >
      <div className="ov-stack">
        {loading && !status && <p className="ov-hint">正在读取版本信息…</p>}

        {status && (
          <>
            <section className="ov-card ov-stack">
              <div className="ov-section-head">
                <div className="ov-row-title">
                  <span className="mono tnum">v{status.currentVersion}</span>
                  {badge && (
                    <span className={`ov-badge${badge.tone ? ` ${badge.tone}` : ""}`}>
                      {badge.label}
                    </span>
                  )}
                </div>
                <button
                  type="button"
                  className="text-btn bordered"
                  disabled={checking || applying}
                  onClick={() => void handleCheck()}
                >
                  {checking ? "检查中…" : "检查更新"}
                </button>
              </div>

              <div className="ov-kv-grid">
                <div className="kv-row">
                  <span>最新版本</span>
                  <strong className="mono tnum">
                    {status.latestVersion ? `v${status.latestVersion}` : "暂未获取"}
                  </strong>
                </div>
                <div className="kv-row">
                  <span>上次检查</span>
                  <strong className="tnum">{formatCheckedAt(status.lastCheckedAt)}</strong>
                </div>
              </div>

              {(status.updateAvailable || status.releaseUrl) && (
                <div className="ov-foot-bar" style={{ justifyContent: "flex-start" }}>
                  {status.updateAvailable && status.canSelfUpdate && (
                    <button
                      type="button"
                      className="text-btn primary"
                      disabled={applying || checking}
                      onClick={() => void handleApply()}
                    >
                      {applying ? "更新中…" : "立即更新"}
                    </button>
                  )}
                  {status.releaseUrl && (
                    <a
                      className="text-btn bordered"
                      href={status.releaseUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      查看发布页
                    </a>
                  )}
                </div>
              )}
            </section>

            <section className="ov-card ov-stack">
              <h3 className="ov-section-title">自动更新设置</h3>
              <label className="ov-check-row">
                <input
                  type="checkbox"
                  checked={status.checkEnabled}
                  disabled={saving}
                  onChange={(e) => void handleConfigPatch({ checkEnabled: e.target.checked })}
                />
                <span>定期检查 WebUI 更新</span>
              </label>

              <label className="ov-check-row">
                <input
                  type="checkbox"
                  checked={status.autoApply}
                  disabled={saving || !status.canSelfUpdate}
                  onChange={(e) => void handleConfigPatch({ autoApply: e.target.checked })}
                />
                <span>空闲时自动更新 WebUI</span>
              </label>
              {!status.canSelfUpdate && (
                <p className="ov-hint">当前运行方式暂不支持自动升级</p>
              )}

              <div className="kv-row">
                <span>检查频率</span>
                <div className="segmented" role="tablist" aria-label="WebUI 检查更新频率">
                  {INTERVAL_OPTIONS.map((opt) => (
                    <button
                      key={opt.value}
                      type="button"
                      role="tab"
                      className="seg-tab tnum"
                      aria-selected={status.intervalHours === opt.value}
                      disabled={saving}
                      onClick={() => void handleConfigPatch({ intervalHours: opt.value })}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              </div>
            </section>
          </>
        )}

        {(errorMsg || status?.lastError) && (
          <p className="ov-error">{errorMsg ?? status?.lastError}</p>
        )}
      </div>
    </Modal>
  );
}

export default WebUiUpdateModal;
