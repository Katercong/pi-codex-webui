"use client";

import { useEffect, useState } from "react";

import type { HandoffLinkInfo, HandoffRuntimeState } from "@shared/index";

import { IconChevronRight } from "../ui/Icons";

export interface HandoffLinkBarProps {
  incoming: HandoffLinkInfo | null;
  outgoing: HandoffLinkInfo | null;
  onJump: (sessionId: string) => void;
}

/**
 * 对话区顶部轻量双向交接关联条：可一键跳转到上一会话或接力新会话。
 */
export function HandoffLinkBar({ incoming, outgoing, onJump }: HandoffLinkBarProps) {
  if (!incoming && !outgoing) return null;

  return (
    <div className="handoff-link-bar" role="region" aria-label="会话交接关联">
      {incoming && (
        <div className="handoff-link-row">
          <span className="handoff-link-badge">接力</span>
          <span className="handoff-link-text">
            承接自会话{" "}
            <button
              type="button"
              className="handoff-link-btn"
              onClick={() => onJump(incoming.sessionId)}
            >
              {incoming.title}
              <IconChevronRight width={12} height={12} />
            </button>
            {incoming.completedPhaseTitle && (
              <span className="handoff-link-meta">· 已完成「{incoming.completedPhaseTitle}」</span>
            )}
          </span>
        </div>
      )}
      {outgoing && (
        <div className="handoff-link-row">
          <span className="handoff-link-badge is-out">已交接</span>
          <span className="handoff-link-text">
            已移交至新会话{" "}
            <button
              type="button"
              className="handoff-link-btn"
              onClick={() => onJump(outgoing.sessionId)}
            >
              {outgoing.title}
              <IconChevronRight width={12} height={12} />
            </button>
          </span>
        </div>
      )}
    </div>
  );
}

export interface HandoffBannerProps {
  state: HandoffRuntimeState | null;
  busy?: boolean;
  onProceed: () => Promise<void>;
  onCancel: () => Promise<void>;
  onJump: (sessionId: string) => void;
}

/**
 * 输入框上方自动交接状态与倒计时条。
 * 注意：绝不使用 role="timer"，保证全局唯一 [role="timer"] 归属实时活动条/过程面板。
 */
export function HandoffBanner({ state, busy = false, onProceed, onCancel, onJump }: HandoffBannerProps) {
  const [remainingSec, setRemainingSec] = useState<number | null>(null);

  useEffect(() => {
    if (!state || state.status !== "countdown" || !state.executeAt) {
      setRemainingSec(null);
      return;
    }
    const targetMs = Date.parse(state.executeAt);
    if (!Number.isFinite(targetMs)) {
      setRemainingSec(state.countdownSec ?? 0);
      return;
    }
    const tick = () => {
      setRemainingSec(Math.max(0, Math.ceil((targetMs - Date.now()) / 1000)));
    };
    tick();
    const timer = window.setInterval(tick, 250);
    return () => window.clearInterval(timer);
  }, [state?.status, state?.executeAt, state?.countdownSec]);

  if (!state) return null;
  if (
    state.status === "idle" ||
    state.status === "cancelled" ||
    state.status === "completed"
  ) {
    return null;
  }

  const countLabel = `第 ${state.depth + 1}/${state.maxAutoHandoffs} 次接力`;
  const phaseLabel = state.completedPhaseTitle ? `「${state.completedPhaseTitle}」已完成` : "交接摘要已就绪";

  let message = "";
  let tone = "normal";
  if (state.status === "awaiting_commit") {
    message = `${phaseLabel}，正在整理交接文档…`;
  } else if (state.status === "committed") {
    message = `交接文档已保存，回合结束后准备切换新会话`;
  } else if (state.status === "countdown") {
    const secs = remainingSec ?? state.countdownSec ?? 0;
    message = `${phaseLabel}，将在 ${secs} 秒后自动开启新会话继续`;
    tone = "countdown";
  } else if (state.status === "rolling_over") {
    message = "正在创建新会话并回收旧进程…";
  } else if (state.status === "failed") {
    message = state.errorMessage || "自动交接切换失败";
    tone = "err";
  }

  return (
    <div
      className={`handoff-banner tone-${tone}`}
      role="status"
      aria-live="polite"
      aria-label="自动交接状态"
    >
      <div className="handoff-banner-main">
        <span className="handoff-banner-text tnum">{message}</span>
        {state.mode === "auto" && <span className="handoff-banner-count tnum">{countLabel}</span>}
      </div>
      <div className="handoff-banner-actions">
        {(state.status === "countdown" || state.status === "committed") && (
          <>
            <button
              type="button"
              className="text-btn primary"
              disabled={busy}
              onClick={() => void onProceed()}
            >
              立即接力
            </button>
            <button
              type="button"
              className="text-btn bordered"
              disabled={busy}
              onClick={() => void onCancel()}
            >
              取消接力
            </button>
          </>
        )}
        {state.status === "awaiting_commit" && (
          <button
            type="button"
            className="text-btn bordered"
            disabled={busy}
            onClick={() => void onCancel()}
          >
            取消交接
          </button>
        )}
        {state.status === "failed" && (
          <>
            {state.targetSessionId && (
              <button
                type="button"
                className="text-btn bordered"
                onClick={() => onJump(state.targetSessionId!)}
              >
                前往新会话
              </button>
            )}
            <button
              type="button"
              className="text-btn primary"
              disabled={busy}
              onClick={() => void onProceed()}
            >
              重试接力
            </button>
            <button
              type="button"
              className="text-btn"
              disabled={busy}
              onClick={() => void onCancel()}
            >
              关闭
            </button>
          </>
        )}
      </div>
    </div>
  );
}
