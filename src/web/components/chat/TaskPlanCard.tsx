"use client";

import { memo, useMemo, useState } from "react";

import { summarizePlanProgress, type PlanPhase, type PlanStep, type TaskPlanSnapshot } from "@shared/index";

import { IconAborted, IconCheck, IconChevronRight, IconListChecks, IconMinus } from "../ui/Icons";
import { getDefaultPhaseOpenMap, getPhaseDoneCount, getPhaseStatus, getStepStatusLabel } from "./taskPlan";

export interface TaskPlanCardProps {
  plan: TaskPlanSnapshot;
  isStreaming?: boolean;
}

const PLAN_STATE_LABELS = {
  pending: "待开始",
  in_progress: "进行中",
  done: "已完成",
  failed: "含失败项",
} as const;

function PlanStepIcon({ status }: { status: PlanStep["status"] }) {
  switch (status) {
    case "in_progress":
      return <span className="proc-spin" aria-hidden="true" />;
    case "done":
      return <IconCheck className="plan-icon-done" />;
    case "failed":
      return <IconAborted className="plan-icon-failed" />;
    case "skipped":
      return <IconMinus className="plan-icon-skipped" />;
    default:
      return <span className="plan-dot-pending" aria-hidden="true" />;
  }
}

function PhaseStatusIcon({ status }: { status: ReturnType<typeof getPhaseStatus> }) {
  switch (status) {
    case "in_progress":
      return <span className="proc-spin" aria-hidden="true" />;
    case "done":
      return <IconCheck className="plan-icon-done" />;
    case "failed":
      return <IconAborted className="plan-icon-failed" />;
    default:
      return <span className="plan-dot-pending" aria-hidden="true" />;
  }
}

function PlanPhaseSection({
  phase,
  expanded,
  showHeader,
  onToggle,
}: {
  phase: PlanPhase;
  expanded: boolean;
  showHeader: boolean;
  onToggle: () => void;
}) {
  const status = getPhaseStatus(phase);
  const doneCount = getPhaseDoneCount(phase);

  return (
    <div className="plan-phase" data-status={status} data-open={String(expanded)}>
      {showHeader && (
        <button
          type="button"
          className="plan-phase-trigger"
          aria-expanded={expanded}
          onClick={onToggle}
        >
          <span className="plan-phase-icon">
            <PhaseStatusIcon status={status} />
          </span>
          <span className="plan-phase-title">{phase.title}</span>
          <span className="plan-phase-count tnum">
            {doneCount}/{phase.steps.length}
          </span>
          <IconChevronRight className="plan-phase-chev" />
        </button>
      )}

      {(!showHeader || expanded) && (
        <div className="plan-phase-body">
          {showHeader && phase.summary && <p className="plan-phase-summary">{phase.summary}</p>}
          <ul className="plan-steps" role="list">
            {phase.steps.map((step) => {
              const statusLabel = getStepStatusLabel(step.status);
              return (
                <li key={step.id} className="plan-step" data-status={step.status} role="listitem">
                  <span className="plan-step-icon">
                    <PlanStepIcon status={step.status} />
                  </span>
                  <div className="plan-step-content">
                    <div className="plan-step-line">
                      <span className="plan-step-title">{step.title}</span>
                      {statusLabel && (
                        <span className="plan-step-badge" data-status={step.status}>
                          {statusLabel}
                        </span>
                      )}
                    </div>
                    {step.note && <div className="plan-step-note">{step.note}</div>}
                  </div>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </div>
  );
}

const planExpansionCache = new Map<
  string,
  { cardOpen: boolean; manualPhaseOpen: Map<string, boolean> }
>();

function getPlanExpansionState(planId: string): {
  cardOpen: boolean;
  manualPhaseOpen: Map<string, boolean>;
} {
  let state = planExpansionCache.get(planId);
  if (!state) {
    if (planExpansionCache.size >= 100) {
      const oldestKey = planExpansionCache.keys().next().value;
      if (oldestKey !== undefined) planExpansionCache.delete(oldestKey);
    }
    state = { cardOpen: true, manualPhaseOpen: new Map() };
    planExpansionCache.set(planId, state);
  }
  return state;
}

/**
 * 对话流内联实时任务计划卡片（不吸顶、不包含任何 `[role="timer"]`，跨轮顺延时保留手动展开状态）。
 */
export const TaskPlanCard = memo(function TaskPlanCard({ plan }: TaskPlanCardProps) {
  const progress = useMemo(() => summarizePlanProgress(plan), [plan]);
  const defaultPhaseOpen = useMemo(() => getDefaultPhaseOpenMap(plan), [plan]);
  const [cardOpen, setCardOpen] = useState(() => getPlanExpansionState(plan.planId).cardOpen);
  const [manualPhaseOpen, setManualPhaseOpen] = useState<Map<string, boolean>>(
    () => new Map(getPlanExpansionState(plan.planId).manualPhaseOpen),
  );

  const showPhaseHeaders = plan.phases.length > 1;
  const finishedCount = progress.done + progress.skipped;

  const toggleCard = () => {
    setCardOpen((prev) => {
      const next = !prev;
      const cached = getPlanExpansionState(plan.planId);
      cached.cardOpen = next;
      return next;
    });
  };

  const togglePhase = (phaseId: string, currentOpen: boolean) => {
    setManualPhaseOpen((prev) => {
      const next = new Map(prev);
      next.set(phaseId, !currentOpen);
      const cached = getPlanExpansionState(plan.planId);
      cached.manualPhaseOpen = new Map(next);
      return next;
    });
  };

  return (
    <section
      className="plan-card"
      data-state={progress.state}
      data-open={String(cardOpen)}
      aria-label={`执行计划：${plan.title}`}
    >
      <button
        type="button"
        className="plan-card-head"
        aria-expanded={cardOpen}
        onClick={toggleCard}
      >
        <span className="plan-card-icon" aria-hidden="true">
          <IconListChecks />
        </span>
        <span className="plan-card-title">{plan.title}</span>
        <span className="plan-state-badge" data-state={progress.state}>
          {PLAN_STATE_LABELS[progress.state]}
        </span>
        <span className="plan-card-count tnum">
          {finishedCount}/{progress.total}
        </span>
        <IconChevronRight className="plan-card-chev" />
      </button>

      <div className="plan-progress-track" aria-hidden="true">
        <div
          className="plan-progress-fill"
          data-state={progress.state}
          style={{ width: `${Math.max(0, Math.min(100, progress.percent))}%` }}
        />
      </div>

      {cardOpen && (
        <div className="plan-card-body">
          {plan.summary && <p className="plan-card-summary">{plan.summary}</p>}
          <div className="plan-phases">
            {plan.phases.map((phase) => {
              const expanded = manualPhaseOpen.has(phase.id)
                ? manualPhaseOpen.get(phase.id)!
                : (defaultPhaseOpen.get(phase.id) ?? false);
              return (
                <PlanPhaseSection
                  key={phase.id}
                  phase={phase}
                  expanded={expanded}
                  showHeader={showPhaseHeaders}
                  onToggle={() => togglePhase(phase.id, expanded)}
                />
              );
            })}
          </div>
        </div>
      )}
    </section>
  );
});
