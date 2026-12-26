"use client";

import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";

import type { ExtensionUiRequest } from "@shared/index";

import { useApp } from "../../state/AppProvider";
import { IconChevronRight } from "../ui/Icons";
import { Modal } from "../ui/Modal";

export interface ExtensionUiModalProps {
  open: boolean;
  request: ExtensionUiRequest | null;
  onClose: () => void;
}

/**
 * 扩展阻塞式交互弹窗：支持 select / confirm / input / editor 四类方法及可选超时倒计时。
 */
export function ExtensionUiModal({ open, request, onClose }: ExtensionUiModalProps) {
  const { respondUi, pushToast } = useApp();
  const [textValue, setTextValue] = useState("");
  const [remainingMs, setRemainingMs] = useState<number | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const handledIdRef = useRef<string | null>(null);

  useEffect(() => {
    if (!open || !request) {
      setTextValue("");
      setRemainingMs(null);
      setSubmitting(false);
      handledIdRef.current = null;
      return;
    }

    handledIdRef.current = null;
    setSubmitting(false);
    setTextValue(request.prefill ?? "");

    if (request.timeoutMs && request.timeoutMs > 0) {
      const startAt = Date.now();
      const total = request.timeoutMs;
      setRemainingMs(total);
      const timer = setInterval(() => {
        const left = Math.max(0, total - (Date.now() - startAt));
        setRemainingMs(left);
      }, 200);
      return () => clearInterval(timer);
    }

    setRemainingMs(null);
    return undefined;
  }, [open, request]);

  const submitResponse = useCallback(
    async (payload: { value?: string; confirmed?: boolean; cancelled?: boolean }) => {
      if (!request || submitting || handledIdRef.current === request.id) return;
      handledIdRef.current = request.id;
      setSubmitting(true);
      try {
        await respondUi(request, payload);
        onClose();
      } catch (error) {
        handledIdRef.current = null;
        pushToast(error instanceof Error ? error.message : "提交交互响应失败", "err");
      } finally {
        setSubmitting(false);
      }
    },
    [request, submitting, respondUi, onClose, pushToast],
  );

  const handleCancel = useCallback(() => {
    void submitResponse({ cancelled: true });
  }, [submitResponse]);

  useEffect(() => {
    if (open && request && remainingMs === 0) {
      void submitResponse({ cancelled: true });
    }
  }, [open, request, remainingMs, submitResponse]);

  const handleFormSubmit = useCallback(
    (event: FormEvent) => {
      event.preventDefault();
      void submitResponse({ value: textValue });
    },
    [submitResponse, textValue],
  );

  const totalMs = request?.timeoutMs && request.timeoutMs > 0 ? request.timeoutMs : null;
  const pct =
    totalMs && remainingMs !== null
      ? Math.max(0, Math.min(100, Math.round((remainingMs / totalMs) * 100)))
      : 0;
  const remainingSec = remainingMs !== null ? Math.ceil(remainingMs / 1000) : null;

  const footer =
    !request ? null : request.method === "confirm" ? (
      <div className="ov-foot-bar">
        <button
          className="text-btn bordered"
          type="button"
          disabled={submitting}
          onClick={() => void submitResponse({ confirmed: false })}
        >
          取消
        </button>
        <button
          className="text-btn primary"
          type="button"
          disabled={submitting}
          onClick={() => void submitResponse({ confirmed: true })}
        >
          确认
        </button>
      </div>
    ) : request.method === "input" || request.method === "editor" ? (
      <div className="ov-foot-bar">
        <button
          className="text-btn bordered"
          type="button"
          disabled={submitting}
          onClick={handleCancel}
        >
          取消
        </button>
        <button
          className="text-btn primary"
          type="button"
          disabled={submitting}
          onClick={() => void submitResponse({ value: textValue })}
        >
          提交
        </button>
      </div>
    ) : (
      <div className="ov-foot-bar">
        <button
          className="text-btn bordered"
          type="button"
          disabled={submitting}
          onClick={handleCancel}
        >
          取消
        </button>
      </div>
    );

  return (
    <Modal
      open={open && Boolean(request)}
      onClose={handleCancel}
      title={request?.title ?? "扩展确认"}
      size="sm"
      closeOnBackdrop={false}
      footer={footer}
    >
      {request && (
        <div className="ov-stack">
          {request.message && <p className="ov-row-desc">{request.message}</p>}

          {totalMs !== null && remainingSec !== null && (
            <div className="ov-timeout-wrap">
              <div className="ov-timeout-head tnum">
                <span>等待响应</span>
                <span>剩余 {remainingSec} 秒</span>
              </div>
              <div className="ov-timeout-track">
                <div className="ov-timeout-fill" style={{ width: `${pct}%` }} />
              </div>
            </div>
          )}

          {request.method === "select" && (
            <div className="ov-select-options">
              {(request.options ?? []).length === 0 ? (
                <div className="ov-empty">暂无可选项</div>
              ) : (
                (request.options ?? []).map((option) => (
                  <button
                    key={option}
                    type="button"
                    className="ov-option-btn"
                    disabled={submitting}
                    onClick={() => void submitResponse({ value: option })}
                  >
                    <span>{option}</span>
                    <IconChevronRight style={{ width: 14, height: 14, color: "var(--ink-3)" }} />
                  </button>
                ))
              )}
            </div>
          )}

          {request.method === "input" && (
            <form onSubmit={handleFormSubmit}>
              <input
                className="ov-input"
                type="text"
                value={textValue}
                placeholder={request.placeholder ?? "请输入内容"}
                autoFocus
                disabled={submitting}
                onChange={(event) => setTextValue(event.target.value)}
              />
            </form>
          )}

          {request.method === "editor" && (
            <textarea
              className="ov-textarea mono"
              style={{ minHeight: 140 }}
              value={textValue}
              placeholder={request.placeholder ?? "请输入文本内容"}
              autoFocus
              disabled={submitting}
              onChange={(event) => setTextValue(event.target.value)}
            />
          )}
        </div>
      )}
    </Modal>
  );
}

export default ExtensionUiModal;
