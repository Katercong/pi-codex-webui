"use client";

import { useApp } from "../../state/AppProvider";
import { MarkdownRenderer } from "../chat/MarkdownRenderer";
import { Modal } from "../ui/Modal";

const SOURCE_LABEL = {
  github: "发布说明",
  local: "本地摘要",
  fallback: "版本提示",
} as const;

function formatPublishedAt(iso: string | null): string | null {
  if (!iso) return null;
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleString("zh-CN", { hour12: false });
}

function isSafeGithubReleaseUrl(url: string | null): url is string {
  return typeof url === "string" && /^https:\/\/github\.com\//i.test(url);
}

/**
 * 热更新/升级后更新内容弹窗：优先展示 GitHub Release Markdown 说明，离线回退本地版本摘要。
 */
export function ReleaseNotesModal() {
  const { releaseNoteModal, dismissReleaseNotesModal } = useApp();
  const { open, note, needsReload } = releaseNoteModal;

  if (!open || !note) return null;

  const publishedLabel = formatPublishedAt(note.publishedAt);
  const titleText = note.previousVersion
    ? `已更新至 v${note.version}`
    : `版本说明 v${note.version}`;

  const handleReload = () => {
    dismissReleaseNotesModal();
    window.location.reload();
  };

  return (
    <Modal
      open={open}
      onClose={dismissReleaseNotesModal}
      title={titleText}
      size="md"
      footer={
        <div className="ov-foot-bar rn-foot-bar">
          {isSafeGithubReleaseUrl(note.releaseUrl) ? (
            <a
              className="text-btn bordered"
              href={note.releaseUrl}
              target="_blank"
              rel="noopener noreferrer"
            >
              查看发布页
            </a>
          ) : (
            <span />
          )}
          <div className="rn-foot-actions">
            {needsReload ? (
              <>
                <button
                  type="button"
                  className="text-btn bordered"
                  onClick={dismissReleaseNotesModal}
                >
                  稍后刷新
                </button>
                <button type="button" className="text-btn primary" onClick={handleReload}>
                  刷新页面应用新界面
                </button>
              </>
            ) : (
              <button
                type="button"
                className="text-btn primary"
                onClick={dismissReleaseNotesModal}
              >
                我知道了
              </button>
            )}
          </div>
        </div>
      }
    >
      <div className="rn-body">
        <div className="rn-meta">
          <span className="ov-badge mono tnum">
            {note.previousVersion ? `v${note.previousVersion} → v${note.version}` : `v${note.version}`}
          </span>
          <span className="ov-badge">{SOURCE_LABEL[note.source]}</span>
          {publishedLabel && <span className="rn-time tnum">{publishedLabel}</span>}
        </div>
        {needsReload && (
          <p className="rn-reload-hint">检测到服务端已升级，刷新页面即可启用最新界面。</p>
        )}
        <div className="rn-notes-card">
          <MarkdownRenderer text={note.notes || `当前已运行 v${note.version}。`} />
        </div>
      </div>
    </Modal>
  );
}

export default ReleaseNotesModal;
