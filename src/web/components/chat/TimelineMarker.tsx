"use client";

import { memo } from "react";

import type { BranchSummaryMessage, CompactMessage } from "@shared/index";

import { IconFork } from "../ui/Icons";

export interface TimelineMarkerProps {
  message: CompactMessage | BranchSummaryMessage;
}

function formatTokenCount(count: number): string {
  if (count >= 1000) {
    return `${(count / 1000).toFixed(count >= 10_000 ? 0 : 1)}k`;
  }
  return String(count);
}

export const TimelineMarker = memo(function TimelineMarker({ message }: TimelineMarkerProps) {
  if (message.role === "compact") {
    const label = message.auto ? "自动 Compact 压缩" : "手动 Compact 压缩";
    const hasDelta = message.tokensBefore !== null && message.tokensAfter !== null;

    return (
      <div className="compact-divider" role="separator" aria-label={label}>
        <div className="compact-divider-line" aria-hidden="true" />
        <div className="compact-divider-card">
          <div className="compact-divider-head">
            <span className="compact-divider-badge">{label}</span>
            {hasDelta && (
              <span className="compact-divider-stat tnum">
                {formatTokenCount(message.tokensBefore!)} → {formatTokenCount(message.tokensAfter!)} Token
              </span>
            )}
          </div>
          {message.summary && <p className="compact-divider-summary">{message.summary}</p>}
        </div>
        <div className="compact-divider-line" aria-hidden="true" />
      </div>
    );
  }

  return (
    <div className="compact-divider" role="separator" aria-label="Fork 分支摘要">
      <div className="compact-divider-line" aria-hidden="true" />
      <div className="compact-divider-card is-branch">
        <div className="compact-divider-head">
          <span className="compact-divider-badge">
            <IconFork />
            <span>Fork 分支摘要</span>
          </span>
        </div>
        {message.summary && <p className="compact-divider-summary">{message.summary}</p>}
      </div>
      <div className="compact-divider-line" aria-hidden="true" />
    </div>
  );
});
