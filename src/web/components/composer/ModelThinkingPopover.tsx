"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";

import {
  ORCHESTRATOR_MODEL_ID,
  type MaskedProviderConfig,
  type OrchestratorConfig,
  type OrchestratorConfigUpdateRequest,
  type OrchestratorRole,
  type OrchestratorRoleModel,
  type ProviderModelConfig,
  type ThinkingLevel,
} from "@shared/index";

import { IconCheck, IconChevronLeft, IconChevronRight, IconSettings, IconSwarm } from "../ui/Icons";

export interface ModelThinkingPopoverProps {
  providers: MaskedProviderConfig[];
  activeModelId: string | null;
  activeThinkingLevel: ThinkingLevel;
  orchestratorConfig: OrchestratorConfig;
  onSelectModel: (providerId: string, modelId: string) => void;
  onSelectThinking: (level: ThinkingLevel) => void;
  onSaveOrchestrator: (patch: OrchestratorConfigUpdateRequest) => Promise<OrchestratorConfig>;
  onSelectOrchestrator: () => Promise<void>;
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

function findRoleModelName(
  providers: MaskedProviderConfig[],
  role: OrchestratorRoleModel | null,
): string | null {
  if (!role) return null;
  const prov = providers.find((p) => p.id === role.provider);
  const model = prov?.models.find((m) => m.id === role.modelId);
  return model?.name ?? role.modelId;
}

function firstPhysicalPair(providers: MaskedProviderConfig[]): {
  planner: OrchestratorRoleModel | null;
  executor: OrchestratorRoleModel | null;
} {
  const flat: Array<{ provider: string; modelId: string }> = [];
  for (const p of providers) {
    for (const m of p.models) {
      flat.push({ provider: p.id, modelId: m.id });
    }
  }
  if (flat.length === 0) return { planner: null, executor: null };
  const first = flat[0]!;
  const second = flat[1] ?? first;
  return {
    planner: { provider: first.provider, modelId: first.modelId, thinkingLevel: "high" },
    executor: { provider: second.provider, modelId: second.modelId, thinkingLevel: "medium" },
  };
}

export function ModelThinkingPopover({
  providers,
  activeModelId,
  activeThinkingLevel,
  orchestratorConfig,
  onSelectModel,
  onSelectThinking,
  onSaveOrchestrator,
  onSelectOrchestrator,
  onOpenModelManager,
  onClose,
}: ModelThinkingPopoverProps) {
  const isOrchestratorActive = activeModelId === ORCHESTRATOR_MODEL_ID;
  const [view, setView] = useState<"thinking" | "models" | "orchestrator" | "pickRoleModel">("thinking");
  const [pickingRole, setPickingRole] = useState<OrchestratorRole>("planner");
  const [draftPlanner, setDraftPlanner] = useState<OrchestratorRoleModel | null>(orchestratorConfig.planner);
  const [draftExecutor, setDraftExecutor] = useState<OrchestratorRoleModel | null>(orchestratorConfig.executor);
  const [savingOrch, setSavingOrch] = useState(false);
  const [orchError, setOrchError] = useState<string | null>(null);

  const railRef = useRef<HTMLDivElement | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [dragRatio, setDragRatio] = useState<number | null>(null);

  useEffect(() => {
    setDraftPlanner(orchestratorConfig.planner);
    setDraftExecutor(orchestratorConfig.executor);
  }, [orchestratorConfig]);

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

  const plannerName = findRoleModelName(providers, orchestratorConfig.planner);
  const executorName = findRoleModelName(providers, orchestratorConfig.executor);
  const draftPlannerName = findRoleModelName(providers, draftPlanner);
  const draftExecutorName = findRoleModelName(providers, draftExecutor);
  const orchConfigured = Boolean(orchestratorConfig.planner && orchestratorConfig.executor);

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

  const openOrchestratorEditor = () => {
    const defaults = firstPhysicalPair(providers);
    setDraftPlanner(orchestratorConfig.planner ?? defaults.planner);
    setDraftExecutor(orchestratorConfig.executor ?? defaults.executor);
    setOrchError(null);
    setView("orchestrator");
  };

  const handleSaveAndEnable = async (enableAfter: boolean) => {
    if (!draftPlanner || !draftExecutor) {
      setOrchError("请同时选择主模与底模");
      return;
    }
    setSavingOrch(true);
    setOrchError(null);
    try {
      await onSaveOrchestrator({ planner: draftPlanner, executor: draftExecutor });
      if (enableAfter) {
        await onSelectOrchestrator();
        onClose();
      } else {
        setView("models");
      }
    } catch (err) {
      setOrchError(err instanceof Error ? err.message : "保存编排配置失败");
    } finally {
      setSavingOrch(false);
    }
  };

  const thumbLeft = position(displayRatio);
  const fillWidth = thumbLeft;

  const isWide = view === "models" || view === "orchestrator" || view === "pickRoleModel";

  return (
    <div
      className={`composer-popover mt-popover${isWide ? " is-models" : ""}`}
      role="dialog"
      aria-label="模型与思考强度"
    >
      {view === "thinking" ? (
        isOrchestratorActive ? (
          <>
            <div className="mt-popover-head">
              <button
                type="button"
                className="mt-model-switch"
                onClick={() => setView("models")}
                title="切换为单模型或编排配置"
              >
                <span className="mt-model-switch-label">Orchestrator 编排</span>
                <IconChevronRight width={14} height={14} />
              </button>
            </div>

            <div className="mt-orch-summary">
              <div className="mt-orch-pair-row">
                <span className="mt-orch-role-tag">主模</span>
                <span className="mt-orch-pair-name">{plannerName ?? "未配置"}</span>
                {orchestratorConfig.planner && (
                  <span className="mt-orch-pair-level">
                    {THINKING_STEPS.find((s) => s.level === orchestratorConfig.planner?.thinkingLevel)?.label}
                  </span>
                )}
              </div>
              <div className="mt-orch-pair-row">
                <span className="mt-orch-role-tag is-exec">底模</span>
                <span className="mt-orch-pair-name">{executorName ?? "未配置"}</span>
                {orchestratorConfig.executor && (
                  <span className="mt-orch-pair-level">
                    {THINKING_STEPS.find((s) => s.level === orchestratorConfig.executor?.thinkingLevel)?.label}
                  </span>
                )}
              </div>
              <div className="mt-orch-summary-actions">
                <button
                  type="button"
                  className="text-btn bordered"
                  onClick={openOrchestratorEditor}
                >
                  调整主模与底模
                </button>
                <button
                  type="button"
                  className="text-btn bordered"
                  onClick={() => setView("models")}
                >
                  切换单模型
                </button>
              </div>
            </div>
          </>
        ) : (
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
        )
      ) : view === "models" ? (
        <>
          <div className="mt-popover-head is-back">
            <button
              type="button"
              className="mt-back-btn"
              onClick={() => setView("thinking")}
              aria-label="返回"
            >
              <IconChevronLeft width={14} height={14} />
              <span>返回</span>
            </button>
            <span className="mt-models-title">选择模型</span>
          </div>

          <div className="mt-orch-card-wrap">
            <div className={`mt-orch-card${isOrchestratorActive ? " is-active" : ""}`}>
              <button
                type="button"
                className="mt-orch-card-main"
                onClick={() => {
                  if (orchConfigured) {
                    void onSelectOrchestrator();
                    onClose();
                  } else {
                    openOrchestratorEditor();
                  }
                }}
              >
                <span className="mt-orch-card-title">
                  <IconSwarm width={14} height={14} />
                  <span>Orchestrator 编排</span>
                </span>
                <span className="mt-orch-card-sub">
                  {orchConfigured ? `${plannerName} → ${executorName}` : "主模规划指挥 · 底模具体实现"}
                </span>
              </button>
              <button
                type="button"
                className="mt-orch-config-btn"
                onClick={openOrchestratorEditor}
              >
                配置
              </button>
            </div>
          </div>

          <div className="mt-models-list scroll-thin" role="listbox" aria-label="可用模型列表">
            {providers.length === 0 ? (
              <div className="composer-popover-empty">暂无可用模型</div>
            ) : (
              providers.map((provider) => (
                <div key={provider.id} className="mt-provider-group">
                  <div className="mt-provider-label">{provider.name}</div>
                  {provider.models.map((model) => {
                    const isActive = !isOrchestratorActive && model.id === activeModelId;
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
      ) : view === "orchestrator" ? (
        <>
          <div className="mt-popover-head is-back">
            <button
              type="button"
              className="mt-back-btn"
              onClick={() => setView("models")}
              aria-label="返回模型列表"
            >
              <IconChevronLeft width={14} height={14} />
              <span>返回</span>
            </button>
            <span className="mt-models-title">配置 Orchestrator</span>
          </div>

          <div className="mt-orch-editor">
            <div className="mt-orch-field">
              <div className="mt-orch-field-label">主模（规划与指挥）</div>
              <button
                type="button"
                className="mt-orch-select-btn"
                onClick={() => {
                  setPickingRole("planner");
                  setView("pickRoleModel");
                }}
              >
                <span className="mt-orch-select-name">{draftPlannerName ?? "选择主模"}</span>
                <IconChevronRight width={14} height={14} />
              </button>
              <div className="mt-orch-level-row" role="group" aria-label="主模思考强度">
                {THINKING_STEPS.map((step) => (
                  <button
                    key={`p-${step.level}`}
                    type="button"
                    className={`mt-orch-level-chip${draftPlanner?.thinkingLevel === step.level ? " is-active" : ""}`}
                    disabled={!draftPlanner}
                    onClick={() =>
                      setDraftPlanner((prev) => (prev ? { ...prev, thinkingLevel: step.level } : prev))
                    }
                  >
                    {step.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="mt-orch-field">
              <div className="mt-orch-field-label">底模（具体实现）</div>
              <button
                type="button"
                className="mt-orch-select-btn"
                onClick={() => {
                  setPickingRole("executor");
                  setView("pickRoleModel");
                }}
              >
                <span className="mt-orch-select-name">{draftExecutorName ?? "选择底模"}</span>
                <IconChevronRight width={14} height={14} />
              </button>
              <div className="mt-orch-level-row" role="group" aria-label="底模思考强度">
                {THINKING_STEPS.map((step) => (
                  <button
                    key={`e-${step.level}`}
                    type="button"
                    className={`mt-orch-level-chip${draftExecutor?.thinkingLevel === step.level ? " is-active" : ""}`}
                    disabled={!draftExecutor}
                    onClick={() =>
                      setDraftExecutor((prev) => (prev ? { ...prev, thinkingLevel: step.level } : prev))
                    }
                  >
                    {step.label}
                  </button>
                ))}
              </div>
            </div>

            {orchError && <div className="mt-orch-error">{orchError}</div>}

            <div className="mt-orch-editor-actions">
              <button
                type="button"
                className="text-btn bordered"
                disabled={savingOrch || !draftPlanner || !draftExecutor}
                onClick={() => void handleSaveAndEnable(false)}
              >
                仅保存
              </button>
              <button
                type="button"
                className="text-btn primary"
                disabled={savingOrch || !draftPlanner || !draftExecutor}
                onClick={() => void handleSaveAndEnable(true)}
              >
                {savingOrch ? "保存中…" : "保存并启用"}
              </button>
            </div>
          </div>
        </>
      ) : (
        <>
          <div className="mt-popover-head is-back">
            <button
              type="button"
              className="mt-back-btn"
              onClick={() => setView("orchestrator")}
              aria-label="返回编排配置"
            >
              <IconChevronLeft width={14} height={14} />
              <span>返回</span>
            </button>
            <span className="mt-models-title">
              {pickingRole === "planner" ? "选择主模" : "选择底模"}
            </span>
          </div>

          <div className="mt-models-list scroll-thin" role="listbox" aria-label="编排候选模型">
            {providers.length === 0 ? (
              <div className="composer-popover-empty">暂无可用模型</div>
            ) : (
              providers.map((provider) => (
                <div key={provider.id} className="mt-provider-group">
                  <div className="mt-provider-label">{provider.name}</div>
                  {provider.models.map((model) => {
                    const current = pickingRole === "planner" ? draftPlanner : draftExecutor;
                    const isActive = current?.provider === provider.id && current?.modelId === model.id;
                    const ctxLabel = formatContextWindow(model.contextWindow);
                    return (
                      <button
                        key={`${provider.id}::${model.id}`}
                        type="button"
                        role="option"
                        aria-selected={isActive}
                        className={`mt-model-row${isActive ? " is-active" : ""}`}
                        onClick={() => {
                          const next: OrchestratorRoleModel = {
                            provider: provider.id,
                            modelId: model.id,
                            thinkingLevel:
                              current?.thinkingLevel ?? (pickingRole === "planner" ? "high" : "medium"),
                          };
                          if (pickingRole === "planner") setDraftPlanner(next);
                          else setDraftExecutor(next);
                          setView("orchestrator");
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
        </>
      )}
    </div>
  );
}

export default ModelThinkingPopover;
