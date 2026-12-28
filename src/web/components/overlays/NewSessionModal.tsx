"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";

import { useApp } from "../../state/AppProvider";
import { IconChevronDown, IconChevronRight, IconFolder, IconPlus } from "../ui/Icons";
import { Modal } from "../ui/Modal";

export interface NewSessionModalProps {
  open: boolean;
  onClose: () => void;
}

const VALID_PATH_RE = /^(\/|([A-Za-z]:\\))/;

/**
 * 新建会话弹窗：快速选择已有工作区，或直接通过类资源管理器面板浏览/新建文件夹并一步新建会话；
 * 手动路径输入收进次级折叠项。
 */
export function NewSessionModal({ open, onClose }: NewSessionModalProps) {
  const { transport, workspaces, createSession, addWorkspace, removeWorkspace, pushToast } = useApp();
  const [folders, setFolders] = useState<string[]>([]);
  const [root, setRoot] = useState("");
  const [loading, setLoading] = useState(false);
  const [mkdirOpen, setMkdirOpen] = useState(false);
  const [mkdirName, setMkdirName] = useState("");
  const [mkdirBusy, setMkdirBusy] = useState(false);
  const [manualOpen, setManualOpen] = useState(false);
  const [customPath, setCustomPath] = useState("");
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const request = useRef(0);
  const mkdirInputRef = useRef<HTMLInputElement | null>(null);

  const browse = useCallback(
    async (targetPath: string) => {
      if (!transport?.manage) return;
      const id = ++request.current;
      setLoading(true);
      setErrorMsg(null);
      try {
        const res = await transport.manage<{ root: string; dirs: string[] }>("workspaces/browse", {
          path: targetPath,
        });
        if (id !== request.current) return;
        setRoot(res.root);
        setFolders(res.dirs);
      } catch {
        if (id === request.current) setErrorMsg("无法读取目录，请检查路径");
      } finally {
        if (id === request.current) setLoading(false);
      }
    },
    [transport],
  );

  useEffect(() => {
    if (!open) {
      request.current += 1;
      setLoading(false);
      setRoot("");
      setFolders([]);
      setMkdirOpen(false);
      setMkdirName("");
      setMkdirBusy(false);
      setManualOpen(false);
      setCustomPath("");
      setErrorMsg(null);
      setBusy(false);
      return;
    }
    void browse("~");
  }, [open, browse]);

  useEffect(() => {
    if (mkdirOpen) {
      requestAnimationFrame(() => mkdirInputRef.current?.focus());
    }
  }, [mkdirOpen]);

  const sep = root.includes("\\") ? "\\" : "/";
  const pieces = root.split(sep).filter(Boolean);
  const prefix = sep === "/" ? "/" : (pieces.shift() ?? "") + sep;
  const crumbs = root
    ? [prefix, ...pieces.map((_, i) => prefix + pieces.slice(0, i + 1).join(sep))]
    : [];

  const handleSelectWorkspace = useCallback(
    async (path: string) => {
      if (busy) return;
      setBusy(true);
      try {
        if (await createSession(path)) onClose();
      } finally {
        setBusy(false);
      }
    },
    [busy, createSession, onClose],
  );

  const handleCreateInCurrentDir = useCallback(async () => {
    if (busy || !root) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      const wsPath = await addWorkspace(root);
      if (await createSession(wsPath)) onClose();
    } catch (error) {
      setErrorMsg(error instanceof Error ? error.message : "创建会话失败");
    } finally {
      setBusy(false);
    }
  }, [busy, root, addWorkspace, createSession, onClose]);

  const handleMkdirSubmit = useCallback(
    async (event?: FormEvent) => {
      event?.preventDefault();
      if (mkdirBusy || !root) return;
      const trimmed = mkdirName.trim();
      if (!trimmed) {
        setErrorMsg("请输入文件夹名称");
        return;
      }
      setMkdirBusy(true);
      setErrorMsg(null);
      try {
        const created = await transport.mkdirWorkspace(root, trimmed);
        setMkdirName("");
        setMkdirOpen(false);
        pushToast(`已创建文件夹 ${created.name}`);
        await browse(created.path);
      } catch (error) {
        setErrorMsg(error instanceof Error ? error.message : "创建文件夹失败");
      } finally {
        setMkdirBusy(false);
      }
    },
    [mkdirBusy, root, mkdirName, transport, pushToast, browse],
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
        if (await createSession(await addWorkspace(trimmed))) onClose();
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
            <div className="ov-empty">暂无工作区，请在下方浏览目录</div>
          ) : (
            <div className="ov-ws-list">
              {workspaces.map((ws) => (
                <div key={ws.path} className="ov-ws-row-wrap">
                  <button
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
                        await removeWorkspace(ws.path);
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
          <h3 className="ov-section-title">浏览并选择目录</h3>
          <div className="ov-card ov-explorer">
            <div className="ov-explorer-bar">
              <nav aria-label="当前目录" className="ov-explorer-crumbs scroll-thin">
                {crumbs.map((c, i) => (
                  <button
                    type="button"
                    key={c}
                    className="ov-crumb-btn mono"
                    disabled={loading}
                    onClick={() => {
                      setMkdirOpen(false);
                      void browse(c);
                    }}
                  >
                    {i === 0 ? prefix : pieces[i - 1] + sep}
                  </button>
                ))}
              </nav>
              <button
                type="button"
                className="text-btn bordered ov-mkdir-trigger"
                aria-label="新建文件夹"
                disabled={loading || !root || mkdirBusy}
                onClick={() => {
                  setErrorMsg(null);
                  setMkdirOpen((prev) => !prev);
                }}
              >
                <IconPlus />
                <span>新建文件夹</span>
              </button>
            </div>

            <div className="ov-explorer-list scroll-thin">
              {mkdirOpen && (
                <form
                  className="ov-mkdir-row"
                  onSubmit={(event) => void handleMkdirSubmit(event)}
                >
                  <IconFolder />
                  <input
                    ref={mkdirInputRef}
                    type="text"
                    className="ov-input"
                    aria-label="新文件夹名称"
                    placeholder="输入文件夹名称，回车创建"
                    value={mkdirName}
                    disabled={mkdirBusy}
                    autoComplete="off"
                    spellCheck={false}
                    onChange={(event) => {
                      setMkdirName(event.target.value);
                      if (errorMsg) setErrorMsg(null);
                    }}
                    onKeyDown={(event) => {
                      if (event.nativeEvent.isComposing) return;
                      if (event.key === "Escape") {
                        event.preventDefault();
                        event.stopPropagation();
                        setMkdirOpen(false);
                        setMkdirName("");
                      }
                    }}
                  />
                  <button
                    type="submit"
                    className="text-btn primary"
                    disabled={mkdirBusy || !mkdirName.trim()}
                  >
                    {mkdirBusy ? "创建中…" : "确认"}
                  </button>
                  <button
                    type="button"
                    className="text-btn"
                    disabled={mkdirBusy}
                    onClick={() => {
                      setMkdirOpen(false);
                      setMkdirName("");
                    }}
                  >
                    取消
                  </button>
                </form>
              )}

              {loading && folders.length === 0 && (
                <div className="ov-explorer-empty">正在读取目录…</div>
              )}

              {folders.map((folder, i) => {
                const isParent = i === 0;
                const label = isParent ? "上级目录" : folder.split(sep).at(-1) || folder;
                return (
                  <button
                    key={folder}
                    type="button"
                    disabled={loading || (isParent && root === folder)}
                    className="ov-explorer-item"
                    onClick={() => {
                      setMkdirOpen(false);
                      void browse(folder);
                    }}
                  >
                    <IconFolder />
                    <span className="ov-explorer-name">{label}</span>
                  </button>
                );
              })}

              {!loading && folders.length <= 1 && (
                <div className="ov-explorer-empty">此目录暂无子文件夹</div>
              )}
            </div>

            <div className="ov-explorer-foot">
              <span className="ov-explorer-path mono" title={root}>
                {root || "—"}
              </span>
              <button
                type="button"
                disabled={loading || busy || !root}
                className="text-btn primary"
                onClick={() => void handleCreateInCurrentDir()}
              >
                在此目录新建会话
              </button>
            </div>
          </div>

          {errorMsg && <p className="ov-error">{errorMsg}</p>}

          <div className="ov-manual-wrap">
            <button
              type="button"
              className="text-btn ov-manual-toggle"
              aria-expanded={manualOpen}
              onClick={() => setManualOpen((prev) => !prev)}
            >
              {manualOpen ? <IconChevronDown /> : <IconChevronRight />}
              <span>手动输入路径</span>
            </button>

            {manualOpen && (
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
              </form>
            )}
          </div>
        </section>
      </div>
    </Modal>
  );
}

export default NewSessionModal;
