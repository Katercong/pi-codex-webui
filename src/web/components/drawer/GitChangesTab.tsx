"use client";

import { useCallback, useEffect, useMemo, useState } from "react";

import { useApp } from "../../state/AppProvider";
import { IconCopy, IconTrash } from "../ui/Icons";
import { Modal } from "../ui/Modal";
import { DiffViewer, isImageFilePath } from "./DiffViewer";

function isGitNotRepoError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const record = error as { code?: unknown; message?: unknown };
  if (record.code === "GIT_NOT_REPO") return true;
  if (typeof record.message === "string") {
    return record.message.includes("GIT_NOT_REPO") || record.message.includes("不是 Git 仓库");
  }
  return false;
}

/**
 * Git 变更审查标签页：展示变更文件清单、Unified/Split Diff、复制路径与回滚确认弹窗。
 */
export function GitChangesTab() {
  const {
    activeSession,
    changes,
    selectedChangePath,
    setSelectedChangePath,
    diffMode,
    setDiffMode,
    discardChange,
    setDrawerTab,
    pushToast,
    transport,
    refreshGit,
  } = useApp();

  const cwd = activeSession?.cwd ?? "";
  const [isRepo, setIsRepo] = useState<boolean | null>(null);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [discarding, setDiscarding] = useState(false);

  useEffect(() => {
    if (!cwd) {
      setIsRepo(null);
      return;
    }
    let cancelled = false;
    void transport
      .getGitStatus(cwd)
      .then((status) => {
        if (!cancelled) setIsRepo(status.isRepo);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        if (isGitNotRepoError(error)) {
          setIsRepo(false);
        }
      });

    return () => {
      cancelled = true;
    };
  }, [transport, cwd, changes.length]);

  const selectedFile = useMemo(
    () => changes.find((item) => item.path === selectedChangePath) ?? changes[0] ?? null,
    [changes, selectedChangePath],
  );

  const handleCopyPath = useCallback(() => {
    if (!selectedFile) return;
    void navigator.clipboard?.writeText(selectedFile.path);
    pushToast("已复制路径");
  }, [selectedFile, pushToast]);

  const handleConfirmDiscard = useCallback(async () => {
    if (!selectedFile || discarding) return;
    setDiscarding(true);
    try {
      await discardChange(selectedFile.path);
      setConfirmOpen(false);
    } finally {
      setDiscarding(false);
    }
  }, [selectedFile, discarding, discardChange]);

  if (!cwd) {
    return (
      <div className="drawer-empty-state">
        <p className="drawer-empty-title">暂未选择工作区会话</p>
        <p className="drawer-empty-desc">选择左侧会话后可查看工作区 Git 变更。</p>
      </div>
    );
  }

  if (isRepo === false) {
    return (
      <div className="drawer-empty-state">
        <p className="drawer-empty-title">当前目录不是 Git 仓库</p>
        <p className="drawer-empty-desc">可直接浏览工作区文件与图片。</p>
        <button type="button" className="text-btn primary" onClick={() => setDrawerTab("files")}>
          切换到文件与图片
        </button>
      </div>
    );
  }

  if (changes.length === 0) {
    return (
      <div className="drawer-empty-state">
        <p className="drawer-empty-title">当前工作区暂无未提交变更</p>
        <p className="drawer-empty-desc">代码修改后会在此显示详细 Diff 对比。</p>
        <div className="diff-toolbar-actions">
          <button type="button" className="text-btn bordered" onClick={() => void refreshGit(cwd)}>
            刷新状态
          </button>
          <button type="button" className="text-btn bordered" onClick={() => setDrawerTab("files")}>
            浏览文件与图片
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="git-tab">
      <div className="change-list scroll-thin" role="listbox" aria-label="Git 变更文件列表">
        {changes.map((file) => {
          const active = selectedFile?.path === file.path;
          const isImage = isImageFilePath(file.path);
          return (
            <button
              key={file.path}
              type="button"
              role="option"
              aria-selected={active}
              className={`change-row${file.touchedByAgent ? " is-touched" : ""}`}
              onClick={() => setSelectedChangePath(file.path)}
              title={file.path}
            >
              <span className="change-status" data-status={file.status}>
                {file.status}
              </span>
              <span className="change-path mono">{file.path}</span>
              {file.touchedByAgent && <span className="change-touched-tag">本次修改</span>}
              <span className="change-stats tnum">
                {isImage ? (
                  <span className="change-img-tag">图片</span>
                ) : (
                  <>
                    <span className="diff-stat-add">+{file.additions}</span>
                    <span className="diff-stat-del">-{file.deletions}</span>
                  </>
                )}
              </span>
            </button>
          );
        })}
      </div>

      {selectedFile && (
        <>
          <div className="diff-toolbar">
            <div className="segmented" role="tablist" aria-label="Diff 展示模式">
              <button
                type="button"
                role="tab"
                className="seg-tab"
                aria-selected={diffMode === "unified"}
                onClick={() => setDiffMode("unified")}
              >
                Unified
              </button>
              <button
                type="button"
                role="tab"
                className="seg-tab"
                aria-selected={diffMode === "split"}
                onClick={() => setDiffMode("split")}
              >
                Split
              </button>
            </div>

            <div className="diff-toolbar-actions">
              <button type="button" className="text-btn bordered" onClick={handleCopyPath}>
                <IconCopy />
                <span>复制路径</span>
              </button>
              <button
                type="button"
                className="text-btn bordered danger"
                onClick={() => setConfirmOpen(true)}
              >
                <IconTrash />
                <span>回滚</span>
              </button>
            </div>
          </div>

          <DiffViewer cwd={cwd} path={selectedFile.path} diffMode={diffMode} />
        </>
      )}

      <Modal
        open={confirmOpen}
        onClose={() => !discarding && setConfirmOpen(false)}
        title="确认回滚"
        size="sm"
        footer={
          <>
            <button
              type="button"
              className="text-btn bordered"
              disabled={discarding}
              onClick={() => setConfirmOpen(false)}
            >
              取消
            </button>
            <button
              type="button"
              className="text-btn bordered danger"
              disabled={discarding}
              onClick={() => void handleConfirmDiscard()}
            >
              {discarding ? "回滚中…" : "确认回滚"}
            </button>
          </>
        }
      >
        <p style={{ margin: 0, color: "var(--ink-2)", lineHeight: 1.6 }}>
          确认丢弃文件{" "}
          <code className="mono" style={{ color: "var(--ink-1)" }}>
            {selectedFile?.path}
          </code>{" "}
          的未提交变更？回滚后可在顶部通知栏撤销。
        </p>
      </Modal>
    </div>
  );
}

export default GitChangesTab;
