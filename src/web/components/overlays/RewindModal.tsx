"use client";

import { useEffect, useMemo, useState } from "react";

import type { RewindMode, RewindPreviewResponse, UserMessage } from "@shared/index";

import { useApp } from "../../state/AppProvider";
import { parseUploadedFilesFromMessage } from "../composer/uploadedFiles";
import { IconChevronLeft, IconRotateCcw } from "../ui/Icons";
import { Modal } from "../ui/Modal";

const DIFF_LABEL: Record<"M" | "A" | "D", string> = {
  M: "还原",
  A: "恢复",
  D: "删除",
};

function formatShortTime(iso: string): string {
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return "";
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

function summarizePrompt(text: string): string {
  const { bodyText, files } = parseUploadedFilesFromMessage(text);
  const clean = bodyText.replace(/\s+/g, " ").trim();
  if (clean) return clean.length > 72 ? `${clean.slice(0, 70)}…` : clean;
  if (files.length > 0) return `${files.length} 个上传文件`;
  return "图片消息";
}

export function RewindModal() {
  const {
    activeSessionId,
    messages,
    checkpointEntryIds,
    streamingStatus,
    rewindModalState,
    closeRewindModal,
    previewRewind,
    executeRewind,
  } = useApp();

  const { open, entryId: initialEntryId } = rewindModalState;
  const [selectedEntryId, setSelectedEntryId] = useState<string | null>(initialEntryId);
  const [preview, setPreview] = useState<RewindPreviewResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [mode, setMode] = useState<RewindMode>("conversation_only");

  const isBusy = streamingStatus === "running" || streamingStatus === "compacting";
  const checkpointSet = useMemo(() => new Set(checkpointEntryIds), [checkpointEntryIds]);

  const userMessages = useMemo<UserMessage[]>(() => {
    const out: UserMessage[] = [];
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const m = messages[i];
      if (m && m.role === "user" && m.entryId) out.push(m);
    }
    return out;
  }, [messages]);

  useEffect(() => {
    if (!open) return;
    setSelectedEntryId(initialEntryId);
    setPreview(null);
    setError(null);
    setSubmitting(false);
    setMode("conversation_only");
  }, [open, initialEntryId, activeSessionId]);

  useEffect(() => {
    if (!open || !activeSessionId || !selectedEntryId) {
      setPreview(null);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    void previewRewind(activeSessionId, selectedEntryId)
      .then((res) => {
        if (cancelled) return;
        setPreview(res);
        setMode(res.hasCodeCheckpoint && res.codeFiles.length > 0 ? "conversation_and_code" : "conversation_only");
      })
      .catch((err) => {
        if (cancelled) return;
        setError(err instanceof Error ? err.message : "无法读取回滚预览");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [open, activeSessionId, selectedEntryId, previewRewind]);

  const handleConfirm = async () => {
    if (!activeSessionId || !selectedEntryId || submitting) return;
    setSubmitting(true);
    setError(null);
    try {
      await executeRewind(activeSessionId, selectedEntryId, mode);
      closeRewindModal();
    } catch (err) {
      setError(err instanceof Error ? err.message : "回滚失败");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={() => {
        if (!submitting) closeRewindModal();
      }}
      title={selectedEntryId ? "回滚到此处" : "选择回滚节点"}
      size="md"
      footer={
        selectedEntryId ? (
          <div className="rewind-footer">
            {!initialEntryId ? (
              <button
                type="button"
                className="text-btn bordered"
                disabled={submitting}
                onClick={() => setSelectedEntryId(null)}
              >
                <IconChevronLeft width={14} height={14} />
                返回选择
              </button>
            ) : (
              <span />
            )}
            <div className="rewind-footer-actions">
              <button
                type="button"
                className="text-btn bordered"
                disabled={submitting}
                onClick={closeRewindModal}
              >
                取消
              </button>
              <button
                type="button"
                className="text-btn primary"
                disabled={submitting || loading || !preview}
                onClick={() => void handleConfirm()}
              >
                <IconRotateCcw width={14} height={14} />
                {submitting ? "回滚中…" : "确认回滚"}
              </button>
            </div>
          </div>
        ) : (
          <div className="rewind-footer-actions">
            <button type="button" className="text-btn bordered" onClick={closeRewindModal}>
              关闭
            </button>
          </div>
        )
      }
    >
      {!selectedEntryId ? (
        <div className="rewind-picker-list scroll-thin" role="list" aria-label="可回滚的用户消息">
          {userMessages.length === 0 ? (
            <div className="ov-empty">当前会话暂无可回滚的用户消息</div>
          ) : (
            userMessages.map((msg) => {
              const hasSnap = msg.entryId ? checkpointSet.has(msg.entryId) : false;
              return (
                <button
                  key={msg.entryId}
                  type="button"
                  role="listitem"
                  className="rewind-picker-row"
                  onClick={() => setSelectedEntryId(msg.entryId)}
                >
                  <span className="rewind-picker-main">
                    <span className="rewind-picker-text">{summarizePrompt(msg.text)}</span>
                    <span className="rewind-picker-meta tnum">
                      <span>{formatShortTime(msg.timestamp)}</span>
                      {hasSnap && <span className="rewind-snap-badge">含代码快照</span>}
                    </span>
                  </span>
                  <IconRotateCcw width={14} height={14} className="rewind-picker-icon" />
                </button>
              );
            })
          )}
        </div>
      ) : (
        <div className="rewind-preview-body">
          {isBusy && (
            <div className="rewind-warn-banner">
              当前有正在运行的回复，确认回滚将先中止生成再执行回退。
            </div>
          )}

          {loading ? (
            <div className="ov-empty">正在计算回滚影响范围…</div>
          ) : error ? (
            <div className="rewind-error-banner">{error}</div>
          ) : preview ? (
            <>
              <div className="rewind-target-card">
                <div className="rewind-target-label">将移出 {preview.removedMessageCount} 条消息并回填</div>
                <div className="rewind-target-text">{summarizePrompt(preview.previewText)}</div>
              </div>

              <div className="rewind-mode-grid" role="radiogroup" aria-label="回滚范围">
                <button
                  type="button"
                  role="radio"
                  aria-checked={mode === "conversation_and_code"}
                  className={`rewind-mode-card${mode === "conversation_and_code" ? " is-active" : ""}`}
                  disabled={!preview.hasCodeCheckpoint}
                  onClick={() => setMode("conversation_and_code")}
                >
                  <span className="rewind-mode-title">回滚对话并还原代码</span>
                  <span className="rewind-mode-desc">
                    {!preview.isGitRepo
                      ? "当前目录不是 Git 仓库，暂不支持代码还原"
                      : !preview.hasCodeCheckpoint
                        ? "该消息未记录代码快照，仅支持回滚对话"
                        : preview.codeFiles.length > 0
                          ? `将同步还原 ${preview.codeFiles.length}${preview.truncated ? "+" : ""} 个文件变更`
                          : "代码与快照一致，无需改动文件"}
                  </span>
                </button>

                <button
                  type="button"
                  role="radio"
                  aria-checked={mode === "conversation_only"}
                  className={`rewind-mode-card${mode === "conversation_only" ? " is-active" : ""}`}
                  onClick={() => setMode("conversation_only")}
                >
                  <span className="rewind-mode-title">仅回滚对话</span>
                  <span className="rewind-mode-desc">保留当前磁盘中的全部代码修改</span>
                </button>
              </div>

              {mode === "conversation_and_code" && preview.codeFiles.length > 0 && (
                <div className="rewind-files-wrap">
                  <div className="rewind-files-head tnum">
                    受影响文件（{preview.codeFiles.length}
                    {preview.truncated ? "+" : ""}）
                  </div>
                  <div className="rewind-files-list scroll-thin">
                    {preview.codeFiles.map((file) => (
                      <div key={`${file.status}:${file.path}`} className="rewind-file-row">
                        <span className={`rewind-file-status is-${file.status}`}>{DIFF_LABEL[file.status]}</span>
                        <span className="rewind-file-path mono" title={file.path}>
                          {file.path}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              )}

              <div className="rewind-hint">历史记录不会删除，回滚后可在提示条点击撤销恢复。</div>
            </>
          ) : null}
        </div>
      )}
    </Modal>
  );
}

export default RewindModal;
