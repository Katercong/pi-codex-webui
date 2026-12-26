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
  const [folders, setFolders] = useState<string[]>([]);
  const { transport, workspaces, createSession, addWorkspace } = useApp();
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
      if (!VALID_PATH_RE.test(trimmed) && trimmed !== "~" && !trimmed.startsWith("~/")) {
        setErrorMsg("路径需以 / 或盘符（如 D:\\）开头");
        return;
      }

      setErrorMsg(null);
      setBusy(true);
      try {
        await createSession(await addWorkspace(trimmed));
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
                <div key={ws.path} style={{ display: "flex", alignItems: "center" }}>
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
                  <button
                    className="text-btn"
                    type="button"
                    onClick={async () => {
                      if (!confirm("从列表移除 " + ws.name + "？磁盘文件和聊天记录将保留。")) return;
                      try {
                        await transport.manage!("workspaces/remove", { path: ws.path });
                        location.reload();
                      } catch (e) {
                        setErrorMsg((e as Error).message);
                      }
                    }}
                  >
                    移除
                  </button>
                </div>
              ))}
            </div>
          )}
        </section>

        <section className="ov-section">
          <h3 className="ov-section-title">或添加自定义目录</h3>
          <button
            type="button"
            className="text-btn bordered"
            onClick={async () => {
              try {
                const x = await transport.manage!<{ root: string; dirs: string[] }>("workspaces/browse", {
                  path: customPath.trim() || "~",
                });
                setCustomPath(x.root);
                setFolders(x.dirs);
                setErrorMsg(null);
              } catch {
                setErrorMsg("无法读取目录，请检查路径");
              }
            }}
          >
            浏览目录
          </button>
          {!!folders.length && (
            <div className="ov-ws-list scroll-thin" style={{ maxHeight: 160, overflow: "auto" }}>
              {folders.map((f, i) => (
                <button
                  key={f}
                  className="ov-ws-item"
                  onClick={() => {
                    setCustomPath(f);
                    setFolders([]);
                  }}
                >
                  {i === 0 ? "上级目录" : f}
                </button>
              ))}
            </div>
          )}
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
              <button className="text-btn primary" type="submit" disabled={busy || !customPath.trim()}>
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
