"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";

import { useApp } from "../../state/AppProvider";
import { IconFolder, IconPlus } from "../ui/Icons";
import { Modal } from "../ui/Modal";

export interface NewSessionModalProps {
  open: boolean;
  onClose: () => void;
}

const VALID_PATH_RE = /^(\/|([A-Za-z]:\\))/;

/**
 * 新建会话弹窗：快速选择已有工作区，或校验并添加自定义绝对路径目录后创建会话。
 */
export function NewSessionModal({ open, onClose }: NewSessionModalProps) {
  const { workspaces, createSession, addWorkspace } = useApp();
  const [customPath, setCustomPath] = useState("");
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!open) {
      setCustomPath("");
      setErrorMsg(null);
      setBusy(false);
    }
  }, [open]);

  const handleSelectWorkspace = useCallback(
    async (path: string) => {
      if (busy) return;
      setBusy(true);
      try {
        await createSession(path);
        onClose();
      } finally {
        setBusy(false);
      }
    },
    [busy, createSession, onClose],
  );

  const handleSubmitCustom = useCallback(
    async (event: FormEvent) => {
      event.preventDefault();
      if (busy) return;
      const trimmed = customPath.trim();
      if (!trimmed) {
        setErrorMsg("请输入工作区目录路径");
        return;
      }
      if (!VALID_PATH_RE.test(trimmed)) {
        setErrorMsg("路径需以 / 或盘符（如 D:\\）开头");
        return;
      }

      setErrorMsg(null);
      setBusy(true);
      try {
        await addWorkspace(trimmed);
        await createSession(trimmed);
        onClose();
      } catch (error) {
        setErrorMsg(error instanceof Error ? error.message : "添加工作区失败");
      } finally {
        setBusy(false);
      }
    },
    [busy, customPath, addWorkspace, createSession, onClose],
  );

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="新建会话"
      size="sm"
      footer={
        <div className="ov-foot-bar">
          <button className="text-btn bordered" type="button" onClick={onClose} disabled={busy}>
            取消
          </button>
        </div>
      }
    >
      <div className="ov-stack">
        <section className="ov-section">
          <h3 className="ov-section-title">选择已有工作区</h3>
          {workspaces.length === 0 ? (
            <div className="ov-empty">暂无工作区，请在下方添加目录</div>
          ) : (
            <div className="ov-ws-list">
              {workspaces.map((ws) => (
                <button
                  key={ws.path}
                  className="ov-ws-item"
                  type="button"
                  disabled={busy}
                  onClick={() => void handleSelectWorkspace(ws.path)}
                >
                  <span className="ov-ws-left">
                    <IconFolder />
                    <span className="ov-ws-meta">
                      <span className="ov-ws-name">{ws.name}</span>
                      <span className="ov-ws-path">{ws.path}</span>
                    </span>
                  </span>
                  <span className="ov-badge tnum">{ws.sessionCount} 会话</span>
                </button>
              ))}
            </div>
          )}
        </section>

        <section className="ov-section">
          <h3 className="ov-section-title">或添加自定义目录</h3>
          <form className="ov-card" onSubmit={(event) => void handleSubmitCustom(event)}>
            <div className="ov-inline-form">
              <input
                className="ov-input mono"
                type="text"
                value={customPath}
                placeholder="例如 /srv/apps/demo 或 D:\workspace\demo"
                autoComplete="off"
                spellCheck={false}
                aria-label="自定义工作区目录"
                disabled={busy}
                onChange={(event) => {
                  setCustomPath(event.target.value);
                  if (errorMsg) setErrorMsg(null);
                }}
              />
              <button
                className="text-btn primary"
                type="submit"
                disabled={busy || !customPath.trim()}
              >
                <IconPlus />
                <span>创建</span>
              </button>
            </div>
            {errorMsg && <p className="ov-error">{errorMsg}</p>}
          </form>
        </section>
      </div>
    </Modal>
  );
}

export default NewSessionModal;
