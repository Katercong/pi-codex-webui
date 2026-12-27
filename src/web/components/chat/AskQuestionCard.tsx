"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { AskQuestionAnswer, AskQuestionItem, ExtensionUiRequest } from "@shared/index";

import { useApp } from "../../state/AppProvider";
import { IconCheck, IconChevronLeft, IconChevronRight, IconClose } from "../ui/Icons";

export interface AskQuestionCardProps {
  request: ExtensionUiRequest;
}

interface QuestionDraft {
  selected: string[];
  useCustom: boolean;
  customText: string;
}

const MAX_CUSTOM_TEXT_CHARS = 2000;

function emptyDraft(): QuestionDraft {
  return { selected: [], useCustom: false, customText: "" };
}

function isQuestionAnswered(question: AskQuestionItem, draft: QuestionDraft): boolean {
  if (draft.selected.length > 0) return true;
  if (question.allowCustom && draft.useCustom && draft.customText.trim().length > 0) return true;
  return false;
}

/**
 * 输入框上方的结构化问答内联卡片：不遮挡历史对话与代码，支持单/多选、推荐徽标、自定义输入与数字快捷键。
 */
export function AskQuestionCard({ request }: AskQuestionCardProps) {
  const { respondUi, pushToast } = useApp();
  const payload = request.askQuestion;
  const questions = useMemo(() => payload?.questions ?? [], [payload]);
  const [step, setStep] = useState(0);
  const [drafts, setDrafts] = useState<Map<string, QuestionDraft>>(() => new Map());
  const [submitting, setSubmitting] = useState(false);
  const customInputRef = useRef<HTMLTextAreaElement | null>(null);

  useEffect(() => {
    setStep(0);
    setDrafts(new Map());
    setSubmitting(false);
  }, [request.id]);

  const currentQuestion = questions[step] ?? questions[0] ?? null;
  const currentDraft = currentQuestion ? (drafts.get(currentQuestion.id) ?? emptyDraft()) : emptyDraft();

  const updateDraft = useCallback(
    (questionId: string, updater: (prev: QuestionDraft) => QuestionDraft) => {
      setDrafts((prev) => {
        const next = new Map(prev);
        next.set(questionId, updater(next.get(questionId) ?? emptyDraft()));
        return next;
      });
    },
    [],
  );

  const toggleOption = useCallback(
    (question: AskQuestionItem, label: string) => {
      if (submitting) return;
      updateDraft(question.id, (prev) => {
        if (question.multiSelect) {
          const exists = prev.selected.includes(label);
          const selected = exists
            ? prev.selected.filter((item) => item !== label)
            : [...prev.selected, label];
          return { ...prev, selected };
        }
        return { selected: [label], useCustom: false, customText: prev.customText };
      });
    },
    [submitting, updateDraft],
  );

  const toggleCustom = useCallback(
    (question: AskQuestionItem) => {
      if (submitting || !question.allowCustom) return;
      updateDraft(question.id, (prev) => {
        const nextUseCustom = question.multiSelect ? !prev.useCustom : true;
        return {
          selected: question.multiSelect ? prev.selected : [],
          useCustom: nextUseCustom,
          customText: prev.customText,
        };
      });
      requestAnimationFrame(() => {
        customInputRef.current?.focus({ preventScroll: true });
      });
    },
    [submitting, updateDraft],
  );

  const canSubmit = useMemo(() => {
    if (!questions.length || submitting) return false;
    return questions.every((q) => isQuestionAnswered(q, drafts.get(q.id) ?? emptyDraft()));
  }, [questions, drafts, submitting]);

  const isLastStep = step >= questions.length - 1;
  const currentAnswered = currentQuestion ? isQuestionAnswered(currentQuestion, currentDraft) : false;

  const handleSubmit = useCallback(async () => {
    if (!canSubmit) return;
    const answers: AskQuestionAnswer[] = questions.map((q) => {
      const draft = drafts.get(q.id) ?? emptyDraft();
      const customText = q.allowCustom && draft.useCustom ? draft.customText.trim() : "";
      return {
        id: q.id,
        question: q.question,
        selected: q.multiSelect ? draft.selected : draft.selected.slice(0, 1),
        ...(customText ? { customText } : {}),
      };
    });
    setSubmitting(true);
    try {
      await respondUi(request, { value: JSON.stringify({ answers }) });
    } catch (err) {
      pushToast(err instanceof Error ? err.message : "提交回答失败", "err");
      setSubmitting(false);
    }
  }, [canSubmit, drafts, pushToast, questions, request, respondUi]);

  const handleCancel = useCallback(async () => {
    if (submitting) return;
    setSubmitting(true);
    try {
      await respondUi(request, { cancelled: true });
    } catch (err) {
      pushToast(err instanceof Error ? err.message : "取消提问失败", "err");
      setSubmitting(false);
    }
  }, [pushToast, request, respondUi, submitting]);

  useEffect(() => {
    if (!currentQuestion) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (document.querySelector(".modal-backdrop.open, .action-list:popover-open")) return;
      const target = event.target;
      const inEditable =
        target instanceof HTMLElement &&
        (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable);
      if (inEditable) return;

      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        void handleCancel();
        return;
      }

      if (/^[1-9]$/.test(event.key)) {
        const idx = Number(event.key) - 1;
        if (idx < currentQuestion.options.length) {
          event.preventDefault();
          toggleOption(currentQuestion, currentQuestion.options[idx]!.label);
        } else if (idx === currentQuestion.options.length && currentQuestion.allowCustom) {
          event.preventDefault();
          toggleCustom(currentQuestion);
        }
        return;
      }

      const inInteractive =
        target instanceof HTMLElement &&
        Boolean(target.closest('button, a, [role="radio"], [role="checkbox"], [role="tab"]'));
      if (inInteractive) return;

      if (event.key === "Enter" && !event.shiftKey) {
        if (!isLastStep && currentAnswered) {
          event.preventDefault();
          setStep((prev) => Math.min(questions.length - 1, prev + 1));
        } else if (isLastStep && canSubmit) {
          event.preventDefault();
          void handleSubmit();
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [canSubmit, currentAnswered, currentQuestion, handleCancel, handleSubmit, isLastStep, questions.length, toggleCustom, toggleOption]);

  if (!payload || !currentQuestion) return null;

  return (
    <div className="ask-card-wrap">
      <section className="ask-card" role="region" aria-label={payload.title} data-mode={payload.mode ?? "ask"}>
        <header className="ask-card-head">
          <div className="ask-card-title-row">
            <span className="ask-card-badge">{payload.mode === "grill" ? "访谈" : "确认"}</span>
            <h3 className="ask-card-title">{payload.title}</h3>
          </div>
          <div className="ask-card-head-right">
            {questions.length > 1 && (
              <span className="ask-card-progress tnum">
                {step + 1} / {questions.length}
              </span>
            )}
            <button
              type="button"
              className="icon-btn"
              aria-label="取消提问"
              title="取消提问"
              disabled={submitting}
              onClick={() => void handleCancel()}
            >
              <IconClose />
            </button>
          </div>
        </header>

        {questions.length > 1 && (
          <div className="ask-card-dots" role="tablist" aria-label="问题进度">
            {questions.map((q, idx) => {
              const answered = isQuestionAnswered(q, drafts.get(q.id) ?? emptyDraft());
              return (
                <button
                  key={q.id}
                  type="button"
                  role="tab"
                  aria-selected={idx === step}
                  aria-label={`第 ${idx + 1} 题`}
                  className={`ask-dot${idx === step ? " is-active" : ""}${answered ? " is-done" : ""}`}
                  onClick={() => setStep(idx)}
                />
              );
            })}
          </div>
        )}

        <div className="ask-card-body">
          <div className="ask-question-text">{currentQuestion.question}</div>
          {currentQuestion.description && (
            <div className="ask-question-desc">{currentQuestion.description}</div>
          )}

          <div className="ask-options" role={currentQuestion.multiSelect ? "group" : "radiogroup"}>
            {currentQuestion.options.map((opt, idx) => {
              const selected = currentDraft.selected.includes(opt.label);
              return (
                <button
                  key={opt.label}
                  type="button"
                  role={currentQuestion.multiSelect ? "checkbox" : "radio"}
                  aria-checked={selected}
                  className={`ask-option${selected ? " is-selected" : ""}`}
                  disabled={submitting}
                  onClick={() => toggleOption(currentQuestion, opt.label)}
                >
                  <span className="ask-option-key tnum" aria-hidden="true">
                    {selected ? <IconCheck width={12} height={12} /> : idx + 1}
                  </span>
                  <span className="ask-option-main">
                    <span className="ask-option-label-row">
                      <span className="ask-option-label">{opt.label}</span>
                      {opt.recommended && <span className="ask-rec-badge">推荐</span>}
                    </span>
                    {opt.description && <span className="ask-option-desc">{opt.description}</span>}
                  </span>
                </button>
              );
            })}

            {currentQuestion.allowCustom && (
              <div className={`ask-custom-block${currentDraft.useCustom ? " is-selected" : ""}`}>
                <button
                  type="button"
                  role={currentQuestion.multiSelect ? "checkbox" : "radio"}
                  aria-checked={currentDraft.useCustom}
                  className={`ask-option ask-custom-trigger${currentDraft.useCustom ? " is-selected" : ""}`}
                  disabled={submitting}
                  onClick={() => toggleCustom(currentQuestion)}
                >
                  <span className="ask-option-key tnum" aria-hidden="true">
                    {currentDraft.useCustom ? (
                      <IconCheck width={12} height={12} />
                    ) : (
                      currentQuestion.options.length + 1
                    )}
                  </span>
                  <span className="ask-option-main">
                    <span className="ask-option-label">其他</span>
                  </span>
                </button>
                {currentDraft.useCustom && (
                  <div className="ask-custom-input-wrap">
                    <textarea
                      ref={customInputRef}
                      className="ov-textarea ask-custom-textarea"
                      rows={2}
                      maxLength={MAX_CUSTOM_TEXT_CHARS}
                      placeholder="输入你的想法或补充要求…"
                      value={currentDraft.customText}
                      disabled={submitting}
                      onChange={(event) => {
                        const value = event.target.value;
                        updateDraft(currentQuestion.id, (prev) => ({
                          ...prev,
                          useCustom: true,
                          customText: value,
                        }));
                      }}
                    />
                    {currentDraft.customText.length >= 1600 && (
                      <div className="ask-custom-count tnum">
                        {currentDraft.customText.length} / {MAX_CUSTOM_TEXT_CHARS}
                      </div>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        </div>

        <footer className="ask-card-foot">
          <div className="ask-foot-left">
            {currentQuestion.multiSelect && <span className="ask-multi-hint">可多选</span>}
          </div>
          <div className="ask-foot-actions">
            {questions.length > 1 && step > 0 && (
              <button
                type="button"
                className="text-btn bordered"
                disabled={submitting}
                onClick={() => setStep((prev) => Math.max(0, prev - 1))}
              >
                <IconChevronLeft width={14} height={14} />
                <span>上一题</span>
              </button>
            )}
            <button
              type="button"
              className="text-btn bordered"
              disabled={submitting}
              onClick={() => void handleCancel()}
            >
              跳过
            </button>
            {!isLastStep ? (
              <button
                type="button"
                className="text-btn primary"
                disabled={submitting || !currentAnswered}
                onClick={() => setStep((prev) => Math.min(questions.length - 1, prev + 1))}
              >
                <span>下一题</span>
                <IconChevronRight width={14} height={14} />
              </button>
            ) : (
              <button
                type="button"
                className="text-btn primary"
                disabled={!canSubmit}
                onClick={() => void handleSubmit()}
              >
                {submitting ? "提交中…" : "提交回答"}
              </button>
            )}
          </div>
        </footer>
      </section>
    </div>
  );
}

export default AskQuestionCard;
