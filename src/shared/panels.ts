/**
 * 插件侧栏面板与 MCP App 共享契约。
 * 字段统一 camelCase，与 SPEC.md 契约保持一致。
 */

export type PanelEntryKind = "static" | "mcpApp";
export type PanelScope = "global" | "project";
export type PanelLocation = "sidebar" | "drawer";
export type PanelCapability =
  | "readContext"
  | "openFilePreview"
  | "sendPrompt"
  | "notify"
  | "storage"
  | "callMcpTool";

export type PanelIconName = "panel" | "puzzle" | "sparkles" | "database" | "list" | "shield" | "terminal";

export interface PanelCspPolicy {
  connectDomains?: string[];
  resourceDomains?: string[];
}

export interface PanelDescriptor {
  /** 稳定且 URL 安全的全局唯一 ID（如 `global:todo` / `project:todo` / `pkg:<hash>:<id>`） */
  id: string;
  /** 清单内声明的短 ID */
  manifestId: string;
  title: string;
  description?: string;
  icon: PanelIconName;
  scope: PanelScope;
  /** 面板来源显示名（如扩展包名或清单文件名） */
  sourceName: string;
  /** 默认 "sidebar"（在左侧栏展示快捷入口并打开右侧抽屉）；"drawer" 仅在右侧抽屉切换器显示 */
  location: PanelLocation;
  entryKind: PanelEntryKind;
  /** 仅 static 面板：只读能力 URL `/api/panels/:id/assets/:assetToken/<htmlPath>`；未信任项目为 null */
  assetUrl: string | null;
  /** 仅 mcpApp 面板 */
  mcpServer?: string;
  resourceUri?: string;
  capabilities: PanelCapability[];
  keepAlive: boolean;
  /** 项目级面板是否已通过 trust.json 信任校验；未信任时前端绝不加载页面或连接 MCP */
  trusted: boolean;
  /** 仅项目级面板：关联工作区路径 */
  cwd?: string;
}

export interface PanelMcpResourceResponse {
  panelId: string;
  uri: string;
  mimeType: string;
  html: string;
  csp?: PanelCspPolicy;
  prefersBorder?: boolean;
}

export interface PanelMcpToolCallRequest {
  cwd?: string;
  name: string;
  arguments?: Record<string, unknown>;
}

export interface PanelMcpToolCallResponse {
  content: unknown[];
  structuredContent?: unknown;
  isError?: boolean;
  _meta?: Record<string, unknown>;
}

/** 对话流中 MCP 工具结果附带的 _meta.ui.resourceUri（Phase 2 动态唤起） */
export interface ToolUiResourceRef {
  uri: string;
  serverName?: string;
  title?: string;
}
