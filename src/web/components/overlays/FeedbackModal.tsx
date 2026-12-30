"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from "react";

import {
  sanitizeSecretText,
  type FeedbackCategory,
  type FeedbackDiagnostics,
  type FeedbackEntry,
} from "@shared/index";

import { useApp } from "../../state/AppProvider";
import { copyText } from "../chat/MarkdownRenderer";
import { Modal } from "../ui/Modal";

export interface FeedbackModalProps {
  open: boolean;
  onClose: () => void;
}

const CATEGORIES: Array<{ key: FeedbackCategory; label: string }> = [
  { key: "bug", label: "问题缺陷" },
  { key: "ux", label: "体验建议" },
  { key: "feature", label: "功能需求" },
  { key: "other", label: "其他" },
];

const CATEGORY_LABEL: Record<FeedbackCategory, string> = {
  bug: "问题缺陷",
  ux: "体验建议",
  feature: "功能需求",
  other: "其他",
};

const GITHUB_NEW_ISSUE_URL = "https://github.com/Katercong/pi-codex-webui/issues/new";
const MAX_GITHUB_ISSUE_URL_LEN = 7500;
const PAGE_SIZE = 50;
const TRUNCATED_ISSUE_NOTICE = "\n\n> 正文较长已截断，请粘贴完整 Issue 文本。";

function redactNullable(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const cleaned = sanitizeSecretText(value);
  return cleaned ? cleaned : null;
}

function buildGithubIssueUrl(title: string, body: string): string {
  const params = new URLSearchParams();
  if (title) params.set("title", title);
  params.set("body", body);
  return `${GITHUB_NEW_ISSUE_URL}?${params.toString()}`;
}

function truncateGithubIssueUrl(title: string, fullBody: string): { url: string; truncated: boolean } {
  const direct = buildGithubIssueUrl(title, fullBody);
  if (direct.length <= MAX_GITHUB_ISSUE_URL_LEN) {
    return { url: direct, truncated: false };
  }
  const safeTitle =
    buildGithubIssueUrl(title, TRUNCATED_ISSUE_NOTICE).length <= MAX_GITHUB_ISSUE_URL_LEN
      ? title
      : "";
  let low = 0;
  let high = fullBody.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    const candidate = fullBody.slice(0, mid) + TRUNCATED_ISSUE_NOTICE;
    if (buildGithubIssueUrl(safeTitle, candidate).length <= MAX_GITHUB_ISSUE_URL_LEN) {
      low = mid;
    } else {
      high = mid - 1;
    }
  }
  // 避免在 UTF-16 代理对中间截断
  if (low > 0 && low < fullBody.length) {
    const prev = fullBody.charCodeAt(low - 1);
    if (prev >= 0xd800 && prev <= 0xdbff) low -= 1;
  }
  const body = low > 0 ? fullBody.slice(0, low) + TRUNCATED_ISSUE_NOTICE : TRUNCATED_ISSUE_NOTICE.trimStart();
  return { url: buildGithubIssueUrl(safeTitle, body), truncated: true };
}

function formatIssueMarkdown(
  category: FeedbackCategory,
  title: string,
  description: string,
  steps: string,
  diagnostics: FeedbackDiagnostics | null,
): string {
  const safeTitle = sanitizeSecretText(title.trim());
  const safeDescription = sanitizeSecretText(description.trim());
  const safeSteps = sanitizeSecretText(steps.trim());
  const lines: string[] = [
    `## 类型`,
    CATEGORY_LABEL[category],
    "",
    `## 描述`,
    safeDescription || safeTitle,
  ];
  if (safeSteps) {
    lines.push("", `## 复现步骤`, safeSteps);
  }
  if (diagnostics) {
    lines.push("", `## 环境摘要（已脱敏）`);
    if (diagnostics.version) lines.push(`- 版本: \`${sanitizeSecretText(diagnostics.version)}\``);
    if (diagnostics.modelId) lines.push(`- 模型: \`${sanitizeSecretText(diagnostics.modelId)}\``);
    if (diagnostics.thinkingLevel) {
      lines.push(`- 思考档位: \`${sanitizeSecretText(diagnostics.thinkingLevel)}\``);
    }
    lines.push(`- 连接状态: \`${diagnostics.connectionState}\``);
    if (diagnostics.workerStatus) lines.push(`- 进程状态: \`${diagnostics.workerStatus}\``);
    if (diagnostics.viewport) lines.push(`- 视口: \`${sanitizeSecretText(diagnostics.viewport)}\``);
    if (diagnostics.recentError) {
      lines.push(`- 最近错误: \`${sanitizeSecretText(diagnostics.recentError)}\``);
    }
  }
  return lines.join("\n");
}

function formatTime(iso: string): string {
  try {
    return new Date(iso).toLocaleString("zh-CN", {
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
  } catch {
    return iso;
  }
}

export function FeedbackModal({ open, onClose }: FeedbackModalProps) {
  const {
    transport,
    health,
    activeModelId,
    selectedModelId,
    activeThinkingLevel,
    connectionState,
    streamingStatus,
    recentError,
    pushToast,
  } = useApp();

  const [tab, setTab] = useState<"compose" | "saved">("compose");
  const [category, setCategory] = useState<FeedbackCategory>("bug");
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [steps, setSteps] = useState("");
  const [includeDiagnostics, setIncludeDiagnostics] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [savedItems, setSavedItems] = useState<FeedbackEntry[]>([]);
  const [savedTotal, setSavedTotal] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [loadingList, setLoadingList] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [deletingIds, setDeletingIds] = useState<Set<string>>(() => new Set());
  const loadSeqRef = useRef(0);
  const openRef = useRef(open);
  openRef.current = open;
  const savedCountRef = useRef(0);
  savedCountRef.current = savedItems.length;

  const diagnostics = useMemo<FeedbackDiagnostics>(() => {
    const viewport =
      typeof window !== "undefined" ? `${window.innerWidth}×${window.innerHeight}` : null;
    const userAgent =
      typeof navigator !== "undefined" ? navigator.userAgent.slice(0, 180) : null;
    return {
      version: redactNullable(health?.version),
      modelId: redactNullable(activeModelId ?? selectedModelId),
      thinkingLevel: redactNullable(activeThinkingLevel),
      connectionState,
      workerStatus: streamingStatus,
      viewport: redactNullable(viewport),
      userAgent: redactNullable(userAgent),
      recentError: redactNullable(recentError),
    };
  }, [health?.version, activeModelId, selectedModelId, activeThinkingLevel, connectionState, streamingStatus, recentError]);

  const loadList = useCallback(
    async (limit = PAGE_SIZE, isMore = false) => {
      if (!transport) return;
      const seq = ++loadSeqRef.current;
      if (isMore) {
        setLoadingMore(true);
      } else {
        setLoadingList(true);
      }
      try {
        const safeLimit = Math.max(PAGE_SIZE, Math.min(200, limit));
        const res = await transport.listFeedback(safeLimit, 0);
        if (seq !== loadSeqRef.current || !openRef.current) return;
        setSavedItems(res.items);
        setSavedTotal(res.total);
        setHasMore(res.hasMore);
      } catch {
        if (seq === loadSeqRef.current && openRef.current) {
          pushToast("读取已保存反馈失败", "err");
        }
      } finally {
        if (seq === loadSeqRef.current) {
          setLoadingList(false);
          setLoadingMore(false);
        }
      }
    },
    [transport, pushToast],
  );

  useEffect(() => {
    openRef.current = open;
    if (!open) {
      loadSeqRef.current += 1;
      setLoadingList(false);
      setLoadingMore(false);
      return;
    }
    setError(null);
    void loadList(PAGE_SIZE, false);
  }, [open, loadList]);

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!transport || submitting) return;
    const submittedTitle = title;
    const submittedDesc = description;
    const submittedSteps = steps;
    const trimmedTitle = submittedTitle.trim();
    const trimmedDesc = submittedDesc.trim();
    if (!trimmedTitle) {
      setError("请填写反馈标题");
      return;
    }
    if (!trimmedDesc) {
      setError("请填写问题描述或建议内容");
      return;
    }
    setSubmitting(true);
    setError(null);
    try {
      await transport.createFeedback({
        category,
        title: trimmedTitle,
        description: trimmedDesc,
        steps: submittedSteps.trim() || undefined,
        includeDiagnostics,
        diagnostics: includeDiagnostics ? diagnostics : undefined,
      });
      const refreshLimit = Math.max(PAGE_SIZE, Math.min(200, savedCountRef.current + 1));
      await loadList(refreshLimit, false);
      setTitle((prev) => (prev === submittedTitle ? "" : prev));
      setDescription((prev) => (prev === submittedDesc ? "" : prev));
      setSteps((prev) => (prev === submittedSteps ? "" : prev));
      if (openRef.current) {
        setTab("saved");
        pushToast("反馈已保存");
      }
    } catch (err) {
      if (openRef.current) {
        setError(err instanceof Error ? err.message : "保存反馈失败");
      }
    } finally {
      setSubmitting(false);
    }
  };

  const handleCopyMarkdown = async (
    cat: FeedbackCategory,
    t: string,
    desc: string,
    st: string,
    diag: FeedbackDiagnostics | null,
  ) => {
    const safeTitle = sanitizeSecretText(t.trim()) || "反馈";
    const md = `# ${safeTitle}\n\n${formatIssueMarkdown(cat, t, desc, st, diag)}`;
    const ok = await copyText(md).catch(() => false);
    pushToast(ok ? "已复制 Issue 文本" : "复制失败", ok ? "ok" : "err");
  };

  const handleOpenGithub = () => {
    const safeTitle = sanitizeSecretText(title.trim());
    const fullBody = formatIssueMarkdown(
      category,
      safeTitle,
      description,
      steps,
      includeDiagnostics ? diagnostics : null,
    );
    const { url, truncated } = truncateGithubIssueUrl(safeTitle, fullBody);
    window.open(url, "_blank", "noopener,noreferrer");
    if (truncated) {
      void copyText(fullBody)
        .catch(() => false)
        .then((copied) => {
          pushToast(
            copied
              ? "内容较长，完整正文已复制到剪贴板，打开 GitHub 后可直接粘贴"
              : "内容较长已截断，请先点击「复制为 Issue 文本」后粘贴",
            copied ? "ok" : "warn",
          );
        });
    }
  };

  const handleDelete = async (id: string) => {
    if (!transport || deletingIds.has(id)) return;
    setDeletingIds((prev) => {
      const next = new Set(prev);
      next.add(id);
      return next;
    });
    try {
      await transport.deleteFeedback(id);
      if (!openRef.current) return;
      const refreshLimit = Math.max(PAGE_SIZE, Math.min(200, savedCountRef.current));
      await loadList(refreshLimit, false);
      if (openRef.current) {
        pushToast("已删除反馈记录", "warn");
      }
    } catch {
      if (openRef.current) {
        pushToast("删除失败", "err");
      }
    } finally {
      setDeletingIds((prev) => {
        if (!prev.has(id)) return prev;
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
    }
  };

  return (
    <Modal
      open={open}
      onClose={() => {
        if (!submitting) onClose();
      }}
      title="反馈与问题上报"
      className="ov-modal-wide"
      footer={
        <div className="ov-foot-bar">
          <button className="text-btn bordered" type="button" onClick={() => !submitting && onClose()}>
            关闭
          </button>
        </div>
      }
    >
      <div className="ov-stack">
        <div className="ov-seg-wrap" role="tablist" aria-label="反馈页面切换">
          <button
            type="button"
            className="seg-tab"
            role="tab"
            aria-selected={tab === "compose"}
            onClick={() => setTab("compose")}
          >
            提交反馈
          </button>
          <button
            type="button"
            className="seg-tab tnum"
            role="tab"
            aria-selected={tab === "saved"}
            onClick={() => setTab("saved")}
          >
            已保存反馈 ({savedTotal})
          </button>
        </div>

        {tab === "compose" ? (
          <form className="ov-stack" onSubmit={(e) => void handleSubmit(e)}>
            <div className="ov-field">
              <span className="ov-label">反馈类型</span>
              <div className="ov-seg-wrap" role="tablist" aria-label="反馈类型">
                {CATEGORIES.map((item) => (
                  <button
                    key={item.key}
                    type="button"
                    className="seg-tab"
                    role="tab"
                    aria-selected={category === item.key}
                    disabled={submitting}
                    onClick={() => setCategory(item.key)}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="ov-field">
              <label className="ov-label" htmlFor="feedback-title">
                标题
              </label>
              <input
                id="feedback-title"
                className="ov-input"
                type="text"
                maxLength={120}
                disabled={submitting}
                placeholder="简要概括问题或建议"
                value={title}
                onChange={(e) => {
                  setTitle(e.target.value);
                  if (error) setError(null);
                }}
              />
            </div>

            <div className="ov-field">
              <label className="ov-label" htmlFor="feedback-desc">
                详细描述
              </label>
              <textarea
                id="feedback-desc"
                className="ov-input"
                rows={4}
                maxLength={4000}
                disabled={submitting}
                placeholder="描述遇到了什么情况，或期望的改进效果"
                value={description}
                onChange={(e) => {
                  setDescription(e.target.value);
                  if (error) setError(null);
                }}
              />
            </div>

            <div className="ov-field">
              <label className="ov-label" htmlFor="feedback-steps">
                复现步骤（可选）
              </label>
              <textarea
                id="feedback-steps"
                className="ov-input"
                rows={2}
                maxLength={2000}
                disabled={submitting}
                placeholder="例如：上传多张图片后切换会话再返回"
                value={steps}
                onChange={(e) => setSteps(e.target.value)}
              />
            </div>

            <label className="ov-check-row">
              <input
                type="checkbox"
                disabled={submitting}
                checked={includeDiagnostics}
                onChange={(e) => setIncludeDiagnostics(e.target.checked)}
              />
              <span>附带脱敏运行摘要（版本、模型、连接状态、视口、最近错误，不含密钥与对话内容）</span>
            </label>

            {includeDiagnostics && (
              <div className="ov-card ov-hint mono" style={{ fontSize: "12px", lineHeight: 1.55 }}>
                版本 {diagnostics.version ?? "未知"} · 模型 {diagnostics.modelId ?? "未选"} · 连接{" "}
                {diagnostics.connectionState} · 视口 {diagnostics.viewport ?? "未知"}
                {diagnostics.recentError ? `\n最近错误：${diagnostics.recentError}` : ""}
              </div>
            )}

            {error && <p className="ov-error">{error}</p>}

            <div className="ov-foot-bar">
              <button
                type="button"
                className="text-btn bordered"
                onClick={() =>
                  void handleCopyMarkdown(
                    category,
                    title,
                    description,
                    steps,
                    includeDiagnostics ? diagnostics : null,
                  )
                }
              >
                复制为 Issue 文本
              </button>
              <button type="button" className="text-btn bordered" onClick={handleOpenGithub}>
                前往 GitHub 提交
              </button>
              <button type="submit" className="text-btn primary" disabled={submitting}>
                {submitting ? "保存中…" : "保存反馈"}
              </button>
            </div>
          </form>
        ) : (
          <div className="ov-stack">
            {loadingList ? (
              <div className="ov-empty">正在加载…</div>
            ) : savedItems.length === 0 ? (
              <div className="ov-empty">暂无已保存反馈</div>
            ) : (
              <>
                {savedItems.map((entry) => (
                  <div key={entry.id} className="ov-row-card">
                    <div className="ov-row-main">
                      <div className="ov-row-title">
                        <span className="ov-badge">{CATEGORY_LABEL[entry.category]}</span>
                        <span>{entry.title}</span>
                      </div>
                      <div className="ov-row-desc" style={{ whiteSpace: "pre-wrap" }}>
                        {entry.description}
                      </div>
                      <div className="ov-row-meta tnum">{formatTime(entry.createdAt)}</div>
                    </div>
                    <div className="ov-row-actions">
                      <button
                        type="button"
                        className="text-btn"
                        onClick={() =>
                          void handleCopyMarkdown(
                            entry.category,
                            entry.title,
                            entry.description,
                            entry.steps,
                            entry.diagnostics,
                          )
                        }
                      >
                        复制
                      </button>
                      <button
                        type="button"
                        className="text-btn danger"
                        disabled={deletingIds.has(entry.id)}
                        onClick={() => void handleDelete(entry.id)}
                      >
                        删除
                      </button>
                    </div>
                  </div>
                ))}
                {hasMore && (
                  <div className="ov-foot-bar">
                    <button
                      type="button"
                      className="text-btn bordered"
                      disabled={loadingMore}
                      onClick={() => void loadList(Math.min(200, savedItems.length + PAGE_SIZE), true)}
                    >
                      {loadingMore
                        ? "加载中…"
                        : `加载更多（剩余 ${Math.max(0, savedTotal - savedItems.length)} 条）`}
                    </button>
                  </div>
                )}
              </>
            )}
          </div>
        )}
      </div>
    </Modal>
  );
}

export default FeedbackModal;
