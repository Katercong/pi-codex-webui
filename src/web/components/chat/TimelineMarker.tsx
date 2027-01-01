"use client";

import { memo, useState } from "react";

import type { BranchSummaryMessage, CompactMessage } from "@shared/index";

import { IconFork } from "../ui/Icons";

export interface TimelineMarkerProps {
  message: CompactMessage | BranchSummaryMessage;
}

const SUMMARY_COLLAPSE_CHARS = 220;
const SUMMARY_COLLAPSE_LINES = 4;

function shouldCollapseSummary(summary: string): boolean {
  if (!summary) return false;
  if (summary.length > SUMMARY_COLLAPSE_CHARS) return true;
  return summary.split(/\r?\n/).length >= SUMMARY_COLLAPSE_LINES;
}

function formatTokenCount(count: number): string {
  if (count >= 1000) {
    return `${(count / 1000).toFixed(count >= 10_000 ? 0 : 1)}k`;
  }
  return String(count);
}

export const TimelineMarker = memo(function TimelineMarker({ message }: TimelineMarkerProps) {
  const [expanded, setExpanded] = useState(false);
  const summary = message.summary;
  const collapsible = shouldCollapseSummary(summary);
  const summaryNode = summary ? (
    <div className="compact-divider-summary-wrap">
      <p
        className={`compact-divider-summary${
          collapsible ? (expanded ? " is-expanded scroll-thin" : " is-clamped") : ""
        }`}
      >
        {summary}
      </p>
      {collapsible && (
        <button
          type="button"
          className="compact-divider-toggle"
          aria-expanded={expanded}
          onClick={() => setExpanded((prev) => !prev)}
        >
          {expanded ? "收起摘要" : "展开摘要"}
        </button>
      )}
    </div>
  ) : null;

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
          {summaryNode}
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
        {summaryNode}
      </div>
      <div className="compact-divider-line" aria-hidden="true" />
    </div>
  );
});
