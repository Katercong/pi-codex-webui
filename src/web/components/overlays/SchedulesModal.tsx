"use client";

import { useCallback, useEffect, useMemo, useState, type FormEvent } from "react";

import type { ScheduleFrequency, ScheduledTask } from "@shared/index";

import { useApp } from "../../state/AppProvider";
import { IconClock, IconPlus, IconTrash } from "../ui/Icons";
import { InlineEditor } from "../ui/InlineEditor";
import { Modal } from "../ui/Modal";

export interface SchedulesModalProps {
  open: boolean;
  onClose: () => void;
}

const FREQUENCIES: Array<{ value: ScheduleFrequency; label: string }> = [
  { value: "daily", label: "每天" },
  { value: "weekly", label: "每周" },
  { value: "interval", label: "每隔" },
  { value: "once", label: "仅一次" },
];

const WEEKDAYS: Array<{ value: number; label: string }> = [
  { value: 1, label: "周一" },
  { value: 2, label: "周二" },
  { value: 3, label: "周三" },
  { value: 4, label: "周四" },
  { value: 5, label: "周五" },
  { value: 6, label: "周六" },
  { value: 0, label: "周日" },
];

const INTERVAL_PRESETS = [15, 30, 60, 120, 240];

function workspaceLabel(path: string): string {
  const normalized = path.replace(/\\/g, "/").replace(/\/+$/, "");
  const idx = normalized.lastIndexOf("/");
  return idx >= 0 ? normalized.slice(idx + 1) || normalized : normalized;
}

function formatFrequencySummary(
  task: Pick<ScheduledTask, "frequency" | "timeOfDay" | "weekday" | "intervalMinutes" | "runAt">,
): string {
  if (task.frequency === "daily") {
    return `每天 ${task.timeOfDay ?? "09:00"}`;
  }
  if (task.frequency === "weekly") {
    const day = WEEKDAYS.find((item) => item.value === task.weekday)?.label ?? "周一";
    return `每${day} ${task.timeOfDay ?? "09:00"}`;
  }
  if (task.frequency === "interval") {
    const mins = task.intervalMinutes ?? 30;
    return mins >= 60 && mins % 60 === 0 ? `每隔 ${mins / 60} 小时` : `每隔 ${mins} 分钟`;
  }
  if (task.runAt) {
    return `仅一次 ${formatTimestamp(task.runAt)}`;
  }
  return "仅一次";
}

function formatTimestamp(iso: string | null): string {
  if (!iso) return "暂无记录";
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) return iso;
  return parsed.toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false });
}

function defaultOnceDate() {
  return new Date(Date.now() + 32 * 3600_000).toISOString().slice(0, 10);
}

/**
 * 定时任务弹窗：白话调度界面，支持即时试跑、启停、删除与新建。
 */
export function SchedulesModal({ open, onClose }: SchedulesModalProps) {
  const { scheduleItems, workspaces, activeSession, refreshSchedules, selectSession, transport, pushToast } =
    useApp();

  const [editing, setEditing] = useState<string>();
  const [writable, setWritable] = useState(false);
  useEffect(() => {
    if (!open) return;
    const timer = setInterval(() => void refreshSchedules().catch(() => {}), 4000);
    return () => clearInterval(timer);
  }, [open, refreshSchedules]);
  const [name, setName] = useState("");
  const [workspacePath, setWorkspacePath] = useState("");
  const [frequency, setFrequency] = useState<ScheduleFrequency>("daily");
  const [timeOfDay, setTimeOfDay] = useState("09:00");
  const [weekday, setWeekday] = useState<number>(1);
  const [intervalMinutes, setIntervalMinutes] = useState<number>(30);
  const [onceDate, setOnceDate] = useState<string>(() => defaultOnceDate());
  const [prompt, setPrompt] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  const original = scheduleItems.find((t) => t.id === editing);
  const modified =
    name !== (original?.name ?? "") ||
    prompt !== (original?.prompt ?? "") ||
    writable !== !!original?.writable ||
    frequency !== (original?.frequency ?? "daily") ||
    timeOfDay !== (original?.timeOfDay ?? "09:00") ||
    weekday !== (original?.weekday ?? 1) ||
    intervalMinutes !== (original?.intervalMinutes ?? 30) ||
    workspacePath !== (original?.workspacePath ?? activeSession?.cwd ?? workspaces[0]?.path ?? "") ||
    onceDate !==
      (original?.runAt
        ? new Date(Date.parse(original.runAt) + 8 * 3600000).toISOString().slice(0, 10)
        : defaultOnceDate());
  function discard() {
    return !modified || confirm("放弃未保存的任务修改？");
  }
  function close() {
    if (!submitting && discard()) onClose();
  }
  const reset = useCallback(() => {
    setEditing(undefined);
    setFormError(null);
    setWritable(false);
    setName("");
    setPrompt("");
    setWorkspacePath(activeSession?.cwd || workspaces[0]?.path || "");
    setFrequency("daily");
    setTimeOfDay("09:00");
    setWeekday(1);
    setIntervalMinutes(30);
    setOnceDate(defaultOnceDate());
  }, [activeSession?.cwd, workspaces]);
  useEffect(() => {
    if (!open) reset();
  }, [open, reset]);
  useEffect(() => {
    if (!open) {
      setFormError(null);
      return;
    }
    void refreshSchedules();
    setWorkspacePath((prev) => prev || activeSession?.cwd || workspaces[0]?.path || "");
  }, [open, refreshSchedules, activeSession, workspaces]);

  const previewText = useMemo(() => {
    const wsName = workspacePath ? workspaceLabel(workspacePath) : "未选工作区";
    const when = formatFrequencySummary({
      frequency,
      timeOfDay,
      weekday,
      intervalMinutes,
      runAt: frequency === "once" ? `${onceDate}T${timeOfDay}:00+08:00` : null,
    });
    return `将在 ${when} · ${wsName} 运行`;
  }, [workspacePath, frequency, timeOfDay, weekday, intervalMinutes, onceDate]);

  const handleToggle = useCallback(
    async (task: ScheduledTask) => {
      if (busyId) return;
      setBusyId(task.id);
      try {
        await transport.setScheduleEnabled(task.id, !task.enabled);
        await refreshSchedules();
        pushToast(`${!task.enabled ? "已启用" : "已暂停"}：${task.name}`);
      } catch (error) {
        pushToast(error instanceof Error ? error.message : "更新状态失败", "err");
      } finally {
        setBusyId(null);
      }
    },
    [busyId, transport, refreshSchedules, pushToast],
  );

  const handleDelete = useCallback(
    async (task: ScheduledTask) => {
      if (busyId || !confirm(`永久删除任务「${task.name}」？`)) return;
      setBusyId(task.id);
      try {
        await transport.deleteSchedule(task.id);
        if (editing === task.id) reset();
        await refreshSchedules();
        pushToast(`已删除任务：${task.name}`, "warn");
      } catch (error) {
        pushToast(error instanceof Error ? error.message : "删除任务失败", "err");
      } finally {
        setBusyId(null);
      }
    },
    [busyId, transport, refreshSchedules, pushToast, editing, reset],
  );

  const handleRunNow = useCallback(
    async (task: ScheduledTask) => {
      if (busyId) return;
      setBusyId(task.id);
      try {
        const result = (await transport.runScheduleNow(task.id)) as { sessionId?: string };
        if (result.sessionId) selectSession(result.sessionId);
        await refreshSchedules();
        pushToast("任务已启动");
        onClose();
      } catch (error) {
        pushToast(error instanceof Error ? error.message : "试跑失败", "err");
      } finally {
        setBusyId(null);
      }
    },
    [busyId, transport, selectSession, refreshSchedules, pushToast, onClose],
  );

  const handleCreate = useCallback(
    async (event: FormEvent) => {
      event.preventDefault();
      if (submitting) return;
      const trimmedName = name.trim();
      const trimmedPrompt = prompt.trim();
      if (!trimmedName) {
        setFormError("请填写任务名称");
        return;
      }
      if (!workspacePath) {
        setFormError("请选择目标工作区");
        return;
      }
      if (!trimmedPrompt) {
        setFormError("请填写任务执行指令");
        return;
      }
      if (frequency === "interval" && (!Number.isFinite(intervalMinutes) || intervalMinutes < 1)) {
        setFormError("间隔分钟数需大于 0");
        return;
      }

      setFormError(null);
      setSubmitting(true);
      try {
        const runAt =
          frequency === "once" ? new Date(`${onceDate}T${timeOfDay}:00+08:00`).toISOString() : null;
        if (
          writable &&
          !confirm(
            ["允许此任务以当前用户权限修改文件和运行命令？", workspacePath, trimmedName, trimmedPrompt].join(
              "\n",
            ),
          )
        )
          return;
        if (!transport.manage) throw Error("当前环境不支持保存");
        await transport.manage("schedules", {
          id: editing,
          writable,
          name: trimmedName,
          prompt: trimmedPrompt,
          workspacePath,
          frequency,
          timeOfDay: frequency === "interval" ? null : timeOfDay,
          weekday: frequency === "weekly" ? weekday : null,
          intervalMinutes: frequency === "interval" ? Math.round(intervalMinutes) : null,
          runAt,
          enabled: scheduleItems.find((t) => t.id === editing)?.enabled ?? true,
        });
        await refreshSchedules();
        reset();
        pushToast("任务已保存");
      } catch (error) {
        setFormError(error instanceof Error ? error.message : "保存任务失败");
      } finally {
        setSubmitting(false);
      }
    },
    [
      submitting,
      reset,
      scheduleItems,
      editing,
      writable,
      name,
      prompt,
      workspacePath,
      frequency,
      intervalMinutes,
      onceDate,
      timeOfDay,
      weekday,
      transport,
      refreshSchedules,
      pushToast,
    ],
  );

  const form = (
    <section className="ov-section inline-edit">
      <h3 className="ov-section-title">{editing ? "编辑任务" : "新建定时任务"}</h3>
      {editing && (
        <button className="text-btn" onClick={reset}>
          取消编辑
        </button>
      )}
      <label className="ov-label">
        <input type="checkbox" checked={writable} onChange={(e) => setWritable(e.target.checked)} />{" "}
        允许修改文件和运行命令
      </label>
      <form className="ov-card" onSubmit={(event) => void handleCreate(event)}>
        <div className="ov-field">
          <label className="ov-label" htmlFor="sched-name">
            任务名称
          </label>
          <input
            id="sched-name"
            className="ov-input"
            type="text"
            value={name}
            placeholder="例如 每日依赖安全巡检"
            autoComplete="off"
            onChange={(event) => {
              setName(event.target.value);
              if (formError) setFormError(null);
            }}
          />
        </div>

        <div className="ov-field">
          <span className="ov-label">目标工作区</span>
          {workspaces.length === 0 ? (
            <p className="ov-hint">暂无可选工作区</p>
          ) : (
            <div className="ov-chips" role="radiogroup" aria-label="选择工作区">
              {workspaces.map((ws) => (
                <button
                  key={ws.path}
                  type="button"
                  className={`ov-chip${workspacePath === ws.path ? " is-active" : ""}`}
                  aria-pressed={workspacePath === ws.path}
                  onClick={() => setWorkspacePath(ws.path)}
                >
                  {ws.name}
                </button>
              ))}
            </div>
          )}
        </div>

        <div className="ov-field">
          <span className="ov-label">执行频率</span>
          <div className="ov-seg-wrap" role="tablist" aria-label="选择执行频率">
            {FREQUENCIES.map((item) => (
              <button
                key={item.value}
                type="button"
                role="tab"
                className="seg-tab"
                aria-selected={frequency === item.value}
                onClick={() => setFrequency(item.value)}
              >
                {item.label}
              </button>
            ))}
          </div>
        </div>

        {frequency === "daily" && (
          <div className="ov-field">
            <label className="ov-label" htmlFor="sched-time-daily">
              执行时间
            </label>
            <div className="ov-chips">
              <input
                id="sched-time-daily"
                className="ov-input tnum"
                style={{ width: 132 }}
                type="time"
                value={timeOfDay}
                onChange={(event) => setTimeOfDay(event.target.value || "09:00")}
              />
              {["09:00", "12:00", "18:00", "22:00"].map((preset) => (
                <button
                  key={preset}
                  type="button"
                  className={`ov-chip tnum${timeOfDay === preset ? " is-active" : ""}`}
                  onClick={() => setTimeOfDay(preset)}
                >
                  {preset}
                </button>
              ))}
            </div>
          </div>
        )}

        {frequency === "weekly" && (
          <div className="ov-stack" inert={submitting}>
            <div className="ov-field">
              <span className="ov-label">星期</span>
              <div className="ov-chips">
                {WEEKDAYS.map((item) => (
                  <button
                    key={item.value}
                    type="button"
                    className={`ov-chip${weekday === item.value ? " is-active" : ""}`}
                    onClick={() => setWeekday(item.value)}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            </div>
            <div className="ov-field">
              <label className="ov-label" htmlFor="sched-time-weekly">
                执行时间
              </label>
              <input
                id="sched-time-weekly"
                className="ov-input tnum"
                style={{ width: 132 }}
                type="time"
                value={timeOfDay}
                onChange={(event) => setTimeOfDay(event.target.value || "09:00")}
              />
            </div>
          </div>
        )}

        {frequency === "interval" && (
          <div className="ov-field">
            <label className="ov-label" htmlFor="sched-interval-min">
              间隔时长（分钟）
            </label>
            <div className="ov-chips">
              <input
                id="sched-interval-min"
                className="ov-input tnum"
                style={{ width: 108 }}
                type="number"
                min={1}
                max={1440}
                value={intervalMinutes}
                onChange={(event) => setIntervalMinutes(Number(event.target.value) || 1)}
              />
              {INTERVAL_PRESETS.map((mins) => (
                <button
                  key={mins}
                  type="button"
                  className={`ov-chip tnum${intervalMinutes === mins ? " is-active" : ""}`}
                  onClick={() => setIntervalMinutes(mins)}
                >
                  {mins >= 60 ? `${mins / 60} 小时` : `${mins} 分钟`}
                </button>
              ))}
            </div>
          </div>
        )}

        {frequency === "once" && (
          <div className="ov-grid-2">
            <div className="ov-field">
              <label className="ov-label" htmlFor="sched-once-date">
                日期
              </label>
              <input
                id="sched-once-date"
                className="ov-input tnum"
                type="date"
                value={onceDate}
                onChange={(event) => setOnceDate(event.target.value || defaultOnceDate())}
              />
            </div>
            <div className="ov-field">
              <label className="ov-label" htmlFor="sched-once-time">
                时间
              </label>
              <input
                id="sched-once-time"
                className="ov-input tnum"
                type="time"
                value={timeOfDay}
                onChange={(event) => setTimeOfDay(event.target.value || "09:00")}
              />
            </div>
          </div>
        )}

        <div className="ov-preview-pill tnum">
          <IconClock style={{ width: 14, height: 14 }} />
          <span>{previewText}</span>
        </div>

        <div className="ov-field">
          <label className="ov-label" htmlFor="sched-prompt">
            执行指令
          </label>
          <textarea
            id="sched-prompt"
            className="ov-textarea"
            value={prompt}
            placeholder="输入到点时要自动发送给会话的指令内容"
            onChange={(event) => {
              setPrompt(event.target.value);
              if (formError) setFormError(null);
            }}
          />
        </div>

        {formError && <p className="ov-error">{formError}</p>}

        <div className="ov-foot-bar">
          <button className="text-btn primary" type="submit" disabled={submitting}>
            <IconPlus />
            <span>{submitting ? "保存中..." : editing ? "保存任务" : "保存并启用"}</span>
          </button>
        </div>
      </form>
    </section>
  );

  return (
    <Modal
      open={open}
      onClose={close}
      title="定时任务"
      className="ov-modal-wide"
      footer={
        <div className="ov-foot-bar">
          <button className="text-btn bordered" type="button" onClick={close}>
            关闭
          </button>
        </div>
      }
    >
      <div className="ov-stack" inert={submitting}>
        <section className="ov-section">
          <div className="ov-section-head">
            <h3 className="ov-section-title">已配置任务 · 北京时间</h3>
            <span className="ov-hint tnum">{scheduleItems.length} 项</span>
          </div>

          {scheduleItems.length === 0 ? (
            <div className="ov-empty">暂无定时任务，请在下方创建</div>
          ) : (
            <div className="ov-schedule-list">
              {scheduleItems.map((task) => (
                <div key={task.id} className="task-entry">
                  <div className="ov-row-card">
                    <div className="ov-row-main">
                      <div className="ov-row-title">
                        <span>{task.name}</span>
                        <small>{task.writable ? "可写及命令" : "只读"}</small>
                        <span className="ov-badge tnum">{formatFrequencySummary(task)}</span>
                        <span className="ov-badge mono">{workspaceLabel(task.workspacePath)}</span>
                      </div>
                      <div
                        className="ov-prompt-quote"
                        style={{ maxHeight: editing === task.id ? 64 : undefined, overflow: "auto" }}
                      >
                        {task.prompt}
                      </div>
                      {!!task.runs?.length && (
                        <details>
                          <summary>执行记录 · {task.runs[0].status}</summary>
                          {task.runs.map((r) => (
                            <div key={r.started}>
                              {formatTimestamp(r.started)} · {r.status}
                              {r.sessionId && (
                                <button
                                  className="text-btn"
                                  onClick={() => {
                                    if (!discard()) return;
                                    selectSession(r.sessionId!);
                                    onClose();
                                  }}
                                >
                                  查看会话
                                </button>
                              )}
                            </div>
                          ))}
                        </details>
                      )}
                      <div className="ov-row-meta tnum">
                        <span>
                          北京时间 · 下次：{task.enabled ? formatTimestamp(task.nextRunAt) : "已暂停"}
                        </span>
                        <span>上次：{formatTimestamp(task.lastRunAt)}</span>
                      </div>
                    </div>
                    <div className="ov-row-actions">
                      <button
                        className="text-btn"
                        onClick={() => {
                          if (editing === task.id) {
                            document.getElementById("sched-name")?.focus();
                            return;
                          }
                          if (!discard()) return;
                          setFormError(null);
                          setEditing(task.id);
                          setName(task.name);
                          setPrompt(task.prompt);
                          setFrequency(task.frequency);
                          setWorkspacePath(task.workspacePath);
                          setWritable(!!task.writable);
                          setTimeOfDay(task.timeOfDay ?? "09:00");
                          setWeekday(task.weekday ?? 1);
                          setIntervalMinutes(task.intervalMinutes ?? 30);
                          setOnceDate(defaultOnceDate());
                          if (task.runAt)
                            setOnceDate(
                              new Date(Date.parse(task.runAt) + 8 * 3600000).toISOString().slice(0, 10),
                            );
                          requestAnimationFrame(() => {
                            const input = document.getElementById("sched-name");
                            input?.focus({ preventScroll: true });
                            input?.closest(".task-entry")?.scrollIntoView({ block: "start" });
                          });
                        }}
                      >
                        编辑
                      </button>
                      <button
                        className="text-btn bordered"
                        type="button"
                        disabled={busyId === task.id}
                        onClick={() => {
                          if (discard()) void handleRunNow(task);
                        }}
                      >
                        立即试跑
                      </button>
                      <button
                        type="button"
                        role="switch"
                        className="switch"
                        aria-checked={task.enabled}
                        aria-label={`切换任务 ${task.name}`}
                        disabled={busyId === task.id}
                        onClick={() => void handleToggle(task)}
                      />
                      <button
                        className="icon-btn"
                        type="button"
                        aria-label={`删除任务 ${task.name}`}
                        title="删除任务"
                        disabled={busyId === task.id}
                        onClick={() => void handleDelete(task)}
                      >
                        <IconTrash />
                      </button>
                    </div>
                  </div>
                  <InlineEditor>{editing === task.id && form}</InlineEditor>
                </div>
              ))}
            </div>
          )}
        </section>

        {!editing && form}
      </div>
    </Modal>
  );
}

export default SchedulesModal;
