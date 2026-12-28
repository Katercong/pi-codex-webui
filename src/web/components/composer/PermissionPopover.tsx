"use client";

import type { AgentPermissionMode } from "@shared/index";

import { IconCheck, IconClose } from "../ui/Icons";

export interface PermissionOption {
  mode: AgentPermissionMode;
  label: string;
  shortLabel: string;
  desc: string;
}

export const PERMISSION_OPTIONS: PermissionOption[] = [
  {
    mode: "unrestricted",
    label: "完全自由",
    shortLabel: "自由",
    desc: "不限制工具与路径，保持原有默认体验",
  },
  {
    mode: "guardrail",
    label: "护栏审批",
    shortLabel: "护栏",
    desc: "常规开发免打扰；敏感路径、越界写入与高危命令弹窗确认",
  },
  {
    mode: "workspace_only",
    label: "仅工作区",
    shortLabel: "工作区",
    desc: "仅允许在当前工作区内写入，直接拦截越界、敏感与高危操作",
  },
  {
    mode: "read_only",
    label: "只读模式",
    shortLabel: "只读",
    desc: "禁止文件修改、写命令及派发可写多代理",
  },
];

export function getPermissionOption(mode: AgentPermissionMode): PermissionOption {
  return PERMISSION_OPTIONS.find((item) => item.mode === mode) ?? PERMISSION_OPTIONS[0]!;
}

export interface PermissionPopoverProps {
  mode: AgentPermissionMode;
  saving?: boolean;
  onSelect: (mode: AgentPermissionMode) => Promise<void>;
  onClose: () => void;
}

export function PermissionPopover({ mode, saving = false, onSelect, onClose }: PermissionPopoverProps) {
  return (
    <div className="composer-popover perm-popover" role="dialog" aria-label="权限模式">
      <div className="compact-pop-head">
        <span className="compact-pop-title">权限模式</span>
        <button type="button" className="icon-btn compact-pop-close" aria-label="关闭" onClick={onClose}>
          <IconClose width={14} height={14} />
        </button>
      </div>

      <div className="perm-option-list" role="radiogroup" aria-label="全局权限档位">
        {PERMISSION_OPTIONS.map((opt) => {
          const active = opt.mode === mode;
          return (
            <button
              key={opt.mode}
              type="button"
              role="radio"
              aria-checked={active}
              className="perm-option-item"
              data-mode={opt.mode}
              data-active={active ? "true" : "false"}
              disabled={saving}
              onClick={() => {
                if (active) {
                  onClose();
                  return;
                }
                void onSelect(opt.mode).then(onClose);
              }}
            >
              <span className="perm-option-copy">
                <span className="perm-option-label">{opt.label}</span>
                <span className="perm-option-desc">{opt.desc}</span>
              </span>
              {active && (
                <span className="perm-option-check" aria-hidden="true">
                  <IconCheck width={14} height={14} />
                </span>
              )}
            </button>
          );
        })}
      </div>

      <div className="perm-pop-foot">全局生效，并同步约束多代理协同子代理。</div>
    </div>
  );
}
