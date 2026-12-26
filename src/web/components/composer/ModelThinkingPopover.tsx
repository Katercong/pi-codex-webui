"use client";

import { useCallback, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";

import type { MaskedProviderConfig, ProviderModelConfig, ThinkingLevel } from "@shared/index";

import { IconCheck, IconChevronLeft, IconChevronRight, IconSettings } from "../ui/Icons";

export interface ModelThinkingPopoverProps {
  providers: MaskedProviderConfig[];
  activeModelId: string | null;
  activeThinkingLevel: ThinkingLevel;
  onSelectModel: (providerId: string, modelId: string) => void;
  onSelectThinking: (level: ThinkingLevel) => void;
  onOpenModelManager: () => void;
  onClose: () => void;
}

const THINKING_STEPS: { level: ThinkingLevel; label: string }[] = [
  { level: "off", label: "关闭" },
  { level: "low", label: "轻度" },
  { level: "medium", label: "均衡" },
  { level: "high", label: "深度" },
];

const TICK_RATIOS = THINKING_STEPS.map((_, i) => i / (THINKING_STEPS.length - 1));
const position = (ratio: number) => `calc(16px + (100% - 32px) * ${ratio})`;

function formatContextWindow(tokens: number | null): string | null {
  if (!tokens || tokens <= 0) return null;
  if (tokens >= 1_000_000) {
    const m = tokens / 1_000_000;
    return `${Number.isInteger(m) ? m : m.toFixed(1)}M`;
  }
  return `${Math.round(tokens / 1000)}K`;
}

function findActiveModel(
  providers: MaskedProviderConfig[],
  activeModelId: string | null,
): { provider: MaskedProviderConfig | null; model: ProviderModelConfig | null } {
  for (const provider of providers) {
    const found = provider.models.find((m) => m.id === activeModelId);
    if (found) return { provider, model: found };
  }
  const firstProvider = providers[0] ?? null;
  const firstModel = firstProvider?.models[0] ?? null;
  return { provider: firstProvider, model: firstModel };
}

export function ModelThinkingPopover({
  providers,
  activeModelId,
  activeThinkingLevel,
  onSelectModel,
  onSelectThinking,
  onOpenModelManager,
  onClose,
}: ModelThinkingPopoverProps) {
  const [view, setView] = useState<"thinking" | "models">("thinking");
  const railRef = useRef<HTMLDivElement | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [dragRatio, setDragRatio] = useState<number | null>(null);

  const { model: activeModel } = useMemo(
    () => findActiveModel(providers, activeModelId),
    [providers, activeModelId],
  );

  const reasoningSupported = activeModel ? activeModel.reasoning : true;
  const committedIndex = Math.max(
    0,
    THINKING_STEPS.findIndex((item) => item.level === activeThinkingLevel),
  );

  const displayRatio = dragRatio !== null ? dragRatio : committedIndex / 3;
  const previewIndex = Math.round(displayRatio * 3);
  const displayStep = THINKING_STEPS[previewIndex] ?? THINKING_STEPS[committedIndex];

  const computeRatioFromClientX = useCallback((clientX: number): number => {
    const rail = railRef.current;
    if (!rail) return 0;
    const rect = rail.getBoundingClientRect();
    const usable = Math.max(1, rect.width - 32);
    const raw = (clientX - (rect.left + 16)) / usable;
    return Math.max(0, Math.min(1, raw));
  }, []);

  const commitRatio = useCallback(
    (ratio: number) => {
      const nextIndex = Math.round(ratio * 3);
      const next = THINKING_STEPS[nextIndex];
      if (next && next.level !== activeThinkingLevel) {
        onSelectThinking(next.level);
      }
    },
    [activeThinkingLevel, onSelectThinking],
  );

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (!reasoningSupported) return;
    event.preventDefault();
    if (!event.isPrimary || event.button !== 0) return;
    event.currentTarget.focus({ preventScroll: true });
    event.currentTarget.setPointerCapture(event.pointerId);
    setIsDragging(true);
    setDragRatio(computeRatioFromClientX(event.clientX));
  };

  const handlePointerMove = (event: PointerEvent<HTMLDivElement>) => {
    if (!event.isPrimary || !isDragging || !reasoningSupported) return;
    setDragRatio(computeRatioFromClientX(event.clientX));
  };

  const handlePointerUp = (event: PointerEvent<HTMLDivElement>) => {
    if (!event.isPrimary || !isDragging) return;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    const finalRatio = computeRatioFromClientX(event.clientX);
    setIsDragging(false);
    setDragRatio(null);
    commitRatio(finalRatio);
  };

  const handlePointerCancel = (event: PointerEvent<HTMLDivElement>) => {
    if (!event.isPrimary || !isDragging) return;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
    setIsDragging(false);
    setDragRatio(null);
  };

  const handleSliderKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!reasoningSupported) return;
    let nextIndex: number | null = null;
    if (event.key === "ArrowLeft" || event.key === "ArrowDown") {
      nextIndex = Math.max(0, committedIndex - 1);
    } else if (event.key === "ArrowRight" || event.key === "ArrowUp") {
      nextIndex = Math.min(3, committedIndex + 1);
    } else if (event.key === "Home") {
      nextIndex = 0;
    } else if (event.key === "End") {
      nextIndex = 3;
    }
    if (nextIndex !== null) {
      event.preventDefault();
      const target = THINKING_STEPS[nextIndex];
      if (target) onSelectThinking(target.level);
    }
  };

  const thumbLeft = position(displayRatio);
  const fillWidth = thumbLeft;

  return (
    <div
      className={`composer-popover mt-popover${view === "models" ? " is-models" : ""}`}
      role="dialog"
      aria-label="模型与思考强度"
    >
      {view === "thinking" ? (
        <>
          <div className="mt-popover-head">
            <button
              type="button"
              className="mt-model-switch"
              onClick={() => setView("models")}
              title="切换模型"
            >
              <span className="mt-model-switch-label">
                {activeModel?.name ?? activeModelId ?? "选择模型"}
              </span>
              <IconChevronRight width={14} height={14} />
            </button>
          </div>

          <div className={`thinking-panel${!reasoningSupported ? " is-disabled" : ""}`}>
            <div className="thinking-panel-head">
              <span className="thinking-panel-title">思考强度</span>
              <span className="thinking-panel-value tnum">
                {reasoningSupported ? displayStep.label : "不支持"}
              </span>
            </div>

            <div
              ref={railRef}
              className="effort-slider"
              role="slider"
              tabIndex={reasoningSupported ? 0 : -1}
              aria-label="思考强度"
              aria-valuemin={0}
              aria-valuemax={3}
              aria-valuenow={reasoningSupported ? previewIndex : 0}
              aria-valuetext={reasoningSupported ? displayStep.label : "不支持"}
              aria-disabled={!reasoningSupported}
              data-dragging={isDragging ? "true" : "false"}
              data-disabled={!reasoningSupported ? "true" : "false"}
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
              onPointerCancel={handlePointerCancel}
              onLostPointerCapture={handlePointerCancel}
              onKeyDown={handleSliderKeyDown}
            >
              <div className="effort-track">
                <div className="effort-fill" style={{ width: fillWidth }} />
                {TICK_RATIOS.map((ratio) => (
                  <span
                    key={ratio}
                    className={ratio <= displayRatio ? "effort-tick passed" : "effort-tick"}
                    style={{ left: position(ratio) }}
                    aria-hidden="true"
                  />
                ))}
              </div>
              <div className="effort-thumb" style={{ left: thumbLeft }} aria-hidden="true" />
            </div>

            <div className="effort-labels">
              {THINKING_STEPS.map((step, index) => {
                const isSelected = reasoningSupported && index === previewIndex;
                return (
                  <button
                    key={step.level}
                    type="button"
                    style={{ left: position(TICK_RATIOS[index]) }}
                    className={`effort-step-btn${isSelected ? " is-active" : ""}`}
                    disabled={!reasoningSupported}
                    onClick={() => onSelectThinking(step.level)}
                  >
                    {step.label}
                  </button>
                );
              })}
            </div>
          </div>
        </>
      ) : (
        <>
          <div className="mt-popover-head is-back">
            <button
              type="button"
              className="mt-back-btn"
              onClick={() => setView("thinking")}
              aria-label="返回思考强度调节"
            >
              <IconChevronLeft width={14} height={14} />
              <span>返回</span>
            </button>
            <span className="mt-models-title">选择模型</span>
          </div>

          <div className="mt-models-list scroll-thin" role="listbox" aria-label="可用模型列表">
            {providers.length === 0 ? (
              <div className="composer-popover-empty">暂无可用模型</div>
            ) : (
              providers.map((provider) => (
                <div key={provider.id} className="mt-provider-group">
                  <div className="mt-provider-label">{provider.name}</div>
                  {provider.models.map((model) => {
                    const isActive = model.id === activeModelId;
                    const ctxLabel = formatContextWindow(model.contextWindow);
                    return (
                      <button
                        key={`${provider.id}::${model.id}`}
                        type="button"
                        role="option"
                        aria-selected={isActive}
                        className={`mt-model-row${isActive ? " is-active" : ""}`}
                        onClick={() => {
                          onSelectModel(provider.id, model.id);
                          onClose();
                        }}
                      >
                        <span className="mt-model-row-main">
                          <span className="mt-model-row-name">{model.name}</span>
                          <span className="mt-model-row-meta">
                            {ctxLabel && <span className="tnum mt-meta-tag">{ctxLabel}</span>}
                            {model.reasoning && <span className="mt-meta-tag">推理</span>}
                          </span>
                        </span>
                        <span className="mt-model-row-check">
                          {isActive && <IconCheck width={14} height={14} />}
                        </span>
                      </button>
                    );
                  })}
                </div>
              ))
            )}
          </div>

          <div className="mt-models-footer">
            <button
              type="button"
              className="mt-manage-btn"
              onClick={() => {
                onClose();
                onOpenModelManager();
              }}
            >
              <IconSettings width={14} height={14} />
              <span>管理模型与 Provider…</span>
            </button>
          </div>
        </>
      )}
    </div>
  );
}

export default ModelThinkingPopover;
