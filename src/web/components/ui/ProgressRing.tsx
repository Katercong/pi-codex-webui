"use client";

/**
 * 上下文占比环形进度条。
 * SVG 尺寸 18×18，百分比统一 tabular-nums，>= 80% 切换琥珀警告色。
 */

export interface ProgressRingProps {
  /** 0..100 的占比。 */
  percent: number;
  /** 环形直径，默认 18。 */
  size?: number;
  /** 是否展示百分比文本。 */
  showLabel?: boolean;
  /** 无障碍标签。 */
  ariaLabel?: string;
  className?: string;
}

const RADIUS = 9;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;
const WARN_THRESHOLD = 80;

export function ProgressRing({
  percent,
  size = 18,
  showLabel = true,
  ariaLabel,
  className,
}: ProgressRingProps) {
  const clamped = Math.max(0, Math.min(100, Number.isFinite(percent) ? percent : 0));
  const warn = clamped >= WARN_THRESHOLD;
  const dashOffset = CIRCUMFERENCE * (1 - clamped / 100);

  return (
    <span
      className={`ctx-ring-btn${className ? ` ${className}` : ""}`}
      role="img"
      aria-label={ariaLabel ?? `上下文占用 ${Math.round(clamped)}%`}
    >
      <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
        <circle className="ctx-ring-track" cx="12" cy="12" r={RADIUS} />
        <circle
          className={`ctx-ring-bar${warn ? " warn" : ""}`}
          cx="12"
          cy="12"
          r={RADIUS}
          strokeDasharray={CIRCUMFERENCE.toFixed(2)}
          strokeDashoffset={dashOffset.toFixed(2)}
        />
      </svg>
      {showLabel && <span className="tnum ctx-pct">{Math.round(clamped)}%</span>}
    </span>
  );
}

export default ProgressRing;
