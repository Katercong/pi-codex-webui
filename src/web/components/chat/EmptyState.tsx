"use client";

import { useApp } from "../../state/AppProvider";
import { IconSettings } from "../ui/Icons";

export interface EmptyStateProps {
  onOpenModelManager: () => void;
}

export function EmptyState({ onOpenModelManager }: EmptyStateProps) {
  const { providers, activeSession } = useApp();
  const hasProviders = providers.length > 0;

  return (
    <div className="chat-empty">
      <div className="chat-empty-card">
        <h2 className="chat-empty-title">
          {hasProviders ? activeSession?.title ?? "开始新对话" : "尚未配置可用模型"}
        </h2>
        <p className="chat-empty-desc">
          {hasProviders
            ? "输入任务描述，使用 @ 引用工作区文件，或输入 / 调用扩展命令。"
            : "请先添加模型与 Provider，配置完成后即可开始对话与代码协作。"}
        </p>

        {!hasProviders && (
          <button type="button" className="text-btn primary" onClick={onOpenModelManager}>
            <IconSettings />
            <span>配置模型与 Provider</span>
          </button>
        )}
      </div>
    </div>
  );
}
