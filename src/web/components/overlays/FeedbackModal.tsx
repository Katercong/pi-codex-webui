"use client";

import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";

import type { FeedbackCategory, FeedbackDiagnostics, FeedbackEntry } from "@shared/index";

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

function formatIssueMarkdown(
  category: FeedbackCategory,
  title: string,
  description: string,
  steps: string,
  diagnostics: FeedbackDiagnostics | null,
): string {
  const lines: string[] = [
    `## 类型`,
    CATEGORY_LABEL[category],
    "",
    `## 描述`,
    description.trim() || title.trim(),
  ];
  if (steps.trim()) {
    lines.push("", `## 复现步骤`, steps.trim());
  }
  if (diagnostics) {
    lines.push("", `## 环境摘要（已脱敏）`);
    if (diagnostics.version) lines.push(`- 版本: \`${diagnostics.version}\``);
    if (diagnostics.modelId) lines.push(`- 模型: \`${diagnostics.modelId}\``);
    if (diagnostics.thinkingLevel) lines.push(`- 思考档位: \`${diagnostics.thinkingLevel}\``);
    lines.push(`- 连接状态: \`${diagnostics.connectionState}\``);
    if (diagnostics.workerStatus) lines.push(`- 进程状态: \`${diagnostics.workerStatus}\``);
    if (diagnostics.viewport) lines.push(`- 视口: \`${diagnostics.viewport}\``);
    if (diagnostics.recentError) lines.push(`- 最近错误: \`${diagnostics.recentError}\``);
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
  const [loadingList, setLoadingList] = useState(false);

  const diagnostics = useMemo<FeedbackDiagnostics>(() => {
    const viewport =
      typeof window !== "undefined" ? `${window.innerWidth}×${window.innerHeight}` : null;
    const userAgent =
      typeof navigator !== "undefined" ? navigator.userAgent.slice(0, 180) : null;
    return {
      version: health?.version ?? null,
      modelId: activeModelId ?? selectedModelId ?? null,
      thinkingLevel: activeThinkingLevel ?? null,
      connectionState,
      workerStatus: streamingStatus,
      viewport,
      userAgent,
      recentError,
    };
  }, [health?.version, activeModelId, selectedModelId, activeThinkingLevel, connectionState, streamingStatus, recentError]);

  const loadList = useCallback(async () => {
    if (!transport) return;
    setLoadingList(true);
    try {
      const res = await transport.listFeedback(50);
      setSavedItems(res.items);
      setSavedTotal(res.total);
    } catch {
      pushToast("读取已保存反馈失败", "err");
    } finally {
      setLoadingList(false);
    }
  }, [transport, pushToast]);

  useEffect(() => {
    if (!open) return;
    setError(null);
    void loadList();
  }, [open, loadList]);

  const handleSubmit = async (event: FormEvent) => {
    event.preventDefault();
    if (!transport || submitting) return;
    const trimmedTitle = title.trim();
    const trimmedDesc = description.trim();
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
      const created = await transport.createFeedback({
        category,
        title: trimmedTitle,
        description: trimmedDesc,
        steps: steps.trim() || undefined,
        includeDiagnostics,
        diagnostics: includeDiagnostics ? diagnostics : undefined,
      });
      setSavedItems((prev) => [created, ...prev]);
      setSavedTotal((prev) => prev + 1);
      setTitle("");
      setDescription("");
      setSteps("");
      setTab("saved");
      pushToast("反馈已保存");
    } catch (err) {
      setError(err instanceof Error ? err.message : "保存反馈失败");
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
    const md = `# ${t.trim() || "反馈"}\n\n${formatIssueMarkdown(cat, t, desc, st, diag)}`;
    const ok = await copyText(md).catch(() => false);
    pushToast(ok ? "已复制 Issue 文本" : "复制失败", ok ? "ok" : "err");
  };

  const handleOpenGithub = () => {
    const trimmedTitle = title.trim();
    const body = formatIssueMarkdown(
      category,
      trimmedTitle,
      description,
      steps,
      includeDiagnostics ? diagnostics : null,
    );
    const params = new URLSearchParams();
    if (trimmedTitle) params.set("title", trimmedTitle);
    params.set("body", body);
    const url = `${GITHUB_NEW_ISSUE_URL}?${params.toString()}`;
    window.open(url, "_blank", "noopener,noreferrer");
  };

  const handleDelete = async (id: string) => {
    if (!transport) return;
    try {
      await transport.deleteFeedback(id);
      setSavedItems((prev) => prev.filter((item) => item.id !== id));
      setSavedTotal((prev) => Math.max(0, prev - 1));
      pushToast("已删除反馈记录", "warn");
    } catch {
      pushToast("删除失败", "err");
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
                placeholder="例如：上传多张图片后切换会话再返回"
                value={steps}
                onChange={(e) => setSteps(e.target.value)}
              />
            </div>

            <label className="ov-check-row">
              <input
                type="checkbox"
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
              savedItems.map((entry) => (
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
                      onClick={() => void handleDelete(entry.id)}
                    >
                      删除
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>
        )}
      </div>
    </Modal>
  );
}

export default FeedbackModal;
