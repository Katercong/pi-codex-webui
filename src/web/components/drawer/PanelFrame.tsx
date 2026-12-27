"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { PanelCapability, PanelCspPolicy, PanelDescriptor, PanelMcpResourceResponse } from "@shared/index";

import { useApp } from "../../state/AppProvider";
import { IconChevronDown, IconRefresh, IconShield } from "../ui/Icons";

const STORAGE_LIMIT_BYTES = 256 * 1024;
const NOTIFY_MIN_INTERVAL_MS = 400;
const CSS_THEME_VARS = [
  "--bg-main",
  "--bg-drawer",
  "--bg-surface",
  "--bg-subtle",
  "--ink-1",
  "--ink-2",
  "--ink-3",
  "--line",
  "--line-strong",
  "--status-running",
  "--status-ok",
  "--status-warn",
  "--status-err",
];

function sanitizeOriginList(list: string[] | undefined): string[] {
  if (!Array.isArray(list)) return [];
  const out: string[] = [];
  for (const item of list) {
    if (typeof item !== "string") continue;
    try {
      const url = new URL(item.trim());
      const loopbackHttp =
        url.protocol === "http:" && (url.hostname === "127.0.0.1" || url.hostname === "localhost");
      if (url.protocol !== "https:" && !loopbackHttp) continue;
      if (url.username || url.password || url.search || url.hash || url.pathname !== "/") continue;
      const origin = url.origin;
      if (!/[\s;"']/.test(origin) && !out.includes(origin)) out.push(origin);
    } catch {
      /* 忽略非法域名 */
    }
  }
  return out;
}

function buildMcpAppCsp(csp?: PanelCspPolicy): string {
  const connect = sanitizeOriginList(csp?.connectDomains);
  const resources = sanitizeOriginList(csp?.resourceDomains);
  const connectSrc = connect.length > 0 ? connect.join(" ") : "'none'";
  const resSrc = resources.length > 0 ? resources.join(" ") : "";
  return [
    "default-src 'none'",
    `script-src 'unsafe-inline'${resSrc ? " " + resSrc : ""}`,
    `style-src 'unsafe-inline'${resSrc ? " " + resSrc : ""}`,
    `img-src data: blob:${resSrc ? " " + resSrc : ""}`,
    `font-src data:${resSrc ? " " + resSrc : ""}`,
    `media-src data: blob:${resSrc ? " " + resSrc : ""}`,
    `connect-src ${connectSrc}`,
    "form-action 'none'",
    "base-uri 'none'",
  ].join("; ");
}

function injectCspMeta(html: string, csp?: PanelCspPolicy): string {
  const content = buildMcpAppCsp(csp).replace(/"/g, "&quot;");
  const metaTag = `<meta http-equiv="Content-Security-Policy" content="${content}">`;
  if (/<head[^>]*>/i.test(html)) {
    return html.replace(/<head([^>]*)>/i, `<head$1>${metaTag}`);
  }
  return `<!doctype html><html><head><meta charset="utf-8">${metaTag}</head><body>${html}</body></html>`;
}

function readThemeVars(): Record<string, string> {
  const appEl = document.getElementById("app") ?? document.documentElement;
  const computed = getComputedStyle(appEl);
  const vars: Record<string, string> = {};
  for (const name of CSS_THEME_VARS) {
    const val = computed.getPropertyValue(name).trim();
    if (val) vars[name] = val;
  }
  return vars;
}

function storageKeyFor(panelId: string): string {
  return `pi-codex-panel-storage:${panelId}`;
}

function readStorageMap(panelId: string): Record<string, string> {
  try {
    const raw = localStorage.getItem(storageKeyFor(panelId));
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, string>)
      : {};
  } catch {
    return {};
  }
}

function writeStorageValue(panelId: string, key: string, value: unknown): void {
  const map = readStorageMap(panelId);
  if (value === null || value === undefined) {
    delete map[key];
  } else {
    map[key] = typeof value === "string" ? value : JSON.stringify(value);
  }
  const encoded = JSON.stringify(map);
  if (new TextEncoder().encode(encoded).length > STORAGE_LIMIT_BYTES) {
    throw new Error("面板存储空间已满");
  }
  localStorage.setItem(storageKeyFor(panelId), encoded);
}

/**
 * 右侧抽屉沙箱面板宿主：统一承载静态独立前端 iframe 与 MCP App（ui://）面板。
 * 严格使用 sandbox="allow-scripts allow-forms"（不含 allow-same-origin），所有交互经 postMessage JSON-RPC 2.0 桥接。
 */
export function PanelFrame() {
  const {
    panels,
    activePanelId,
    setActivePanelId,
    adHocPanel,
    clearAdHocPanel,
    transport,
    theme,
    drawerWidth,
    activeSession,
    health,
    refreshPanels,
    selectFile,
    setDrawerTab,
    prefillComposer,
    sendPrompt,
    pushToast,
  } = useApp();

  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const readyRef = useRef(false);
  const lastNotifyRef = useRef(0);

  const [menuOpen, setMenuOpen] = useState(false);
  const [reloadNonce, setReloadNonce] = useState(0);
  const [trustBusy, setTrustBusy] = useState(false);
  const [mcpState, setMcpState] = useState<{
    loading: boolean;
    error: string | null;
    resource: PanelMcpResourceResponse | null;
  }>({ loading: false, error: null, resource: null });

  const activePanel: PanelDescriptor | null = useMemo(() => {
    if (adHocPanel) {
      const matched = panels.find((p) => p.id === adHocPanel.id);
      if (matched) return matched;
      return {
        id: adHocPanel.id,
        manifestId: adHocPanel.id,
        title: adHocPanel.title,
        icon: "puzzle",
        scope: "global",
        sourceName: adHocPanel.mcpServer,
        location: "drawer",
        entryKind: "mcpApp",
        assetUrl: null,
        mcpServer: adHocPanel.mcpServer,
        resourceUri: adHocPanel.resourceUri,
        capabilities: ["readContext", "callMcpTool", "notify", "openFilePreview", "sendPrompt"],
        keepAlive: false,
        trusted: true,
        cwd: adHocPanel.cwd,
      };
    }
    return panels.find((p) => p.id === activePanelId) ?? panels[0] ?? null;
  }, [adHocPanel, panels, activePanelId]);

  const panelCapabilities = useMemo(
    () => new Set<PanelCapability>(activePanel?.capabilities ?? []),
    [activePanel],
  );

  const buildHostContext = useCallback(() => {
    return {
      theme,
      styles: { variables: readThemeVars() },
      locale: "zh-CN",
      displayMode: "drawer",
      drawerWidth,
      workspacePath: activeSession?.cwd ?? null,
      activeSessionId: activeSession?.id ?? null,
      sessionTitle: activeSession?.title ?? null,
    };
  }, [theme, drawerWidth, activeSession?.cwd, activeSession?.id, activeSession?.title]);

  const postToFrame = useCallback((payload: Record<string, unknown>) => {
    const win = iframeRef.current?.contentWindow;
    if (!win) return;
    win.postMessage({ jsonrpc: "2.0", ...payload }, "*");
  }, []);

  /* 点击外部关闭自定义切换浮层（零原生 select）。 */
  useEffect(() => {
    if (!menuOpen) return;
    const onDown = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        setMenuOpen(false);
      }
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") setMenuOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [menuOpen]);

  /* 加载 MCP App ui:// 资源 */
  useEffect(() => {
    readyRef.current = false;
    if (!activePanel || !activePanel.trusted || activePanel.entryKind !== "mcpApp") {
      setMcpState({ loading: false, error: null, resource: null });
      return;
    }
    let cancelled = false;
    setMcpState({ loading: true, error: null, resource: null });
    const req =
      adHocPanel && !panels.some((p) => p.id === adHocPanel.id)
        ? transport.readAdHocMcpResource(adHocPanel.mcpServer, adHocPanel.resourceUri, adHocPanel.cwd)
        : transport.readPanelMcpResource(activePanel.id, activePanel.cwd ?? activeSession?.cwd);

    req
      .then((resource) => {
        if (!cancelled) setMcpState({ loading: false, error: null, resource });
      })
      .catch((err) => {
        if (!cancelled) {
          setMcpState({
            loading: false,
            error: err instanceof Error ? err.message : "加载面板资源失败",
            resource: null,
          });
        }
      });

    return () => {
      cancelled = true;
    };
  }, [activePanel?.id, activePanel?.trusted, activePanel?.entryKind, adHocPanel, panels, transport, activeSession?.cwd, reloadNonce]);

  /* 主题 / 会话 / 抽屉宽度变化时主动通知面板 */
  useEffect(() => {
    if (!readyRef.current || !panelCapabilities.has("readContext")) return;
    postToFrame({
      method: "ui/notifications/host-context-changed",
      params: buildHostContext(),
    });
  }, [buildHostContext, panelCapabilities, postToFrame]);

  /* JSON-RPC 2.0 postMessage 通信桥 */
  useEffect(() => {
    if (!activePanel || !activePanel.trusted) return;

    const handleMessage = (event: MessageEvent) => {
      const frameWin = iframeRef.current?.contentWindow;
      if (!frameWin || event.source !== frameWin) return;
      const msg = event.data as Record<string, unknown> | null;
      if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0") return;

      const id = msg.id;
      const method = typeof msg.method === "string" ? msg.method : "";
      const params =
        msg.params && typeof msg.params === "object" && !Array.isArray(msg.params)
          ? (msg.params as Record<string, unknown>)
          : {};

      const replyResult = (result: unknown) => {
        if (id === undefined) return;
        postToFrame({ id, result });
      };
      const replyError = (code: number, message: string) => {
        if (id === undefined) return;
        postToFrame({ id, error: { code, message } });
      };

      if (method === "ui/initialize") {
        readyRef.current = true;
        replyResult({
          protocolVersion: "2025-06-18",
          hostInfo: { name: "pi-codex-webui", version: health?.version ?? "0.4.0" },
          hostCapabilities: {
            openLinks: {},
            serverTools: panelCapabilities.has("callMcpTool") ? {} : undefined,
            message: panelCapabilities.has("sendPrompt") ? {} : undefined,
            pi: {
              openFilePreview: panelCapabilities.has("openFilePreview"),
              notify: panelCapabilities.has("notify"),
              storage: panelCapabilities.has("storage"),
            },
          },
          hostContext: panelCapabilities.has("readContext") ? buildHostContext() : { theme, locale: "zh-CN" },
        });
        if (adHocPanel && adHocPanel.id === activePanel.id) {
          if (adHocPanel.toolInput) {
            postToFrame({
              method: "ui/notifications/tool-input",
              params: { arguments: adHocPanel.toolInput },
            });
          }
          if (adHocPanel.toolResult !== undefined) {
            postToFrame({
              method: "ui/notifications/tool-result",
              params: { content: [{ type: "text", text: adHocPanel.toolResult ?? "" }] },
            });
          }
        }
        return;
      }

      if (method === "ui/notifications/initialized") {
        readyRef.current = true;
        return;
      }

      if (method === "ui/open-link") {
        const rawUrl = typeof params.url === "string" ? params.url.trim() : "";
        try {
          const parsed = new URL(rawUrl);
          if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
            replyError(-32602, "仅允许打开 HTTP 或 HTTPS 链接");
            return;
          }
          window.open(parsed.toString(), "_blank", "noopener,noreferrer");
          replyResult({ opened: true });
        } catch {
          replyError(-32602, "链接格式无效");
        }
        return;
      }

      if (method === "tools/call") {
        if (!panelCapabilities.has("callMcpTool") || activePanel.entryKind !== "mcpApp") {
          replyError(-32001, "未授权调用 MCP 工具");
          return;
        }
        const toolName = typeof params.name === "string" ? params.name.trim() : "";
        if (!toolName) {
          replyError(-32602, "缺少工具名称");
          return;
        }
        const args =
          params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
            ? (params.arguments as Record<string, unknown>)
            : undefined;
        const callPromise =
          adHocPanel && !panels.some((p) => p.id === adHocPanel.id)
            ? transport.callAdHocMcpTool(adHocPanel.mcpServer, {
                cwd: adHocPanel.cwd ?? activeSession?.cwd,
                name: toolName,
                arguments: args,
              })
            : transport.callPanelMcpTool(activePanel.id, {
                cwd: activePanel.cwd ?? activeSession?.cwd,
                name: toolName,
                arguments: args,
              });
        callPromise
          .then((res) => replyResult(res))
          .catch((err) => replyError(-32000, err instanceof Error ? err.message : "工具调用失败"));
        return;
      }

      if (method === "ui/message") {
        if (!panelCapabilities.has("sendPrompt")) {
          replyError(-32001, "未授权写入会话消息");
          return;
        }
        let text = "";
        if (typeof params.text === "string") {
          text = params.text;
        } else if (typeof params.content === "string") {
          text = params.content;
        } else if (Array.isArray(params.content)) {
          text = params.content
            .map((part) => {
              if (typeof part === "string") return part;
              if (part && typeof part === "object" && typeof (part as { text?: unknown }).text === "string") {
                return (part as { text: string }).text;
              }
              return "";
            })
            .filter(Boolean)
            .join("\n");
        }
        const trimmed = text.trim();
        if (!trimmed) {
          replyError(-32602, "消息内容不能为空");
          return;
        }
        if (params.mode === "send") {
          const confirmed = window.confirm(`面板「${activePanel.title}」请求发送以下消息：\n\n${trimmed}`);
          if (confirmed) {
            void sendPrompt(trimmed, []);
            replyResult({ status: "sent" });
            return;
          }
        }
        prefillComposer(trimmed);
        replyResult({ status: "prefilled" });
        return;
      }

      if (method === "pi/openFilePreview") {
        if (!panelCapabilities.has("openFilePreview")) {
          replyError(-32001, "未授权打开文件预览");
          return;
        }
        const rel = typeof params.rel === "string" ? params.rel.trim() : "";
        if (!rel) {
          replyError(-32602, "缺少文件路径");
          return;
        }
        setDrawerTab("files");
        void selectFile(rel)
          .then(() => replyResult({ opened: true }))
          .catch((err) => replyError(-32000, err instanceof Error ? err.message : "预览文件失败"));
        return;
      }

      if (method === "pi/notify") {
        if (!panelCapabilities.has("notify")) {
          replyError(-32001, "未授权发送通知");
          return;
        }
        const now = Date.now();
        if (now - lastNotifyRef.current < NOTIFY_MIN_INTERVAL_MS) {
          replyResult({ throttled: true });
          return;
        }
        lastNotifyRef.current = now;
        const messageText = typeof params.message === "string" ? params.message.trim().slice(0, 240) : "";
        if (!messageText) {
          replyError(-32602, "通知内容不能为空");
          return;
        }
        const rawKind = params.kind ?? params.level;
        const kind = rawKind === "err" || rawKind === "error"
          ? "err"
          : rawKind === "warn" || rawKind === "warning"
            ? "warn"
            : "ok";
        pushToast(messageText, kind);
        replyResult({ shown: true });
        return;
      }

      if (method === "pi/storage.get") {
        if (!panelCapabilities.has("storage")) {
          replyError(-32001, "未授权访问面板存储");
          return;
        }
        const key = typeof params.key === "string" ? params.key : "";
        if (!key) {
          replyError(-32602, "缺少存储键");
          return;
        }
        const map = readStorageMap(activePanel.id);
        replyResult({ value: Object.hasOwn(map, key) ? map[key] : null });
        return;
      }

      if (method === "pi/storage.set") {
        if (!panelCapabilities.has("storage")) {
          replyError(-32001, "未授权写入面板存储");
          return;
        }
        const key = typeof params.key === "string" ? params.key : "";
        if (!key) {
          replyError(-32602, "缺少存储键");
          return;
        }
        try {
          writeStorageValue(activePanel.id, key, params.value);
          replyResult({ saved: true });
        } catch (err) {
          replyError(-32000, err instanceof Error ? err.message : "保存失败");
        }
        return;
      }

      if (id !== undefined) {
        replyError(-32601, "不支持的请求方法");
      }
    };

    window.addEventListener("message", handleMessage);
    return () => window.removeEventListener("message", handleMessage);
  }, [
    activePanel,
    adHocPanel,
    buildHostContext,
    health?.version,
    panelCapabilities,
    panels,
    postToFrame,
    prefillComposer,
    pushToast,
    selectFile,
    sendPrompt,
    setDrawerTab,
    theme,
    transport,
    activeSession?.cwd,
  ]);

  const handleTrustProject = async () => {
    if (!activePanel?.cwd || trustBusy) return;
    setTrustBusy(true);
    try {
      await transport.setProjectTrust(activePanel.cwd, true);
      pushToast("已信任当前项目");
      await refreshPanels();
      setReloadNonce((n) => n + 1);
    } catch (err) {
      pushToast(err instanceof Error ? err.message : "更新信任状态失败", "err");
    } finally {
      setTrustBusy(false);
    }
  };

  if (!activePanel) {
    return (
      <div className="drawer-empty-state">
        <p className="drawer-empty-title">暂无扩展面板</p>
        <p className="drawer-empty-desc">已注册的侧栏插件或 MCP App 面板会在此处显示。</p>
      </div>
    );
  }

  const securedSrcDoc =
    activePanel.entryKind === "mcpApp" && mcpState.resource
      ? injectCspMeta(mcpState.resource.html, mcpState.resource.csp)
      : null;

  const showSwitcher = panels.length > 1 || Boolean(adHocPanel && panels.length > 0);

  return (
    <div className="panel-tab">
      <div className="panel-toolbar">
        <div className="panel-switcher" ref={menuRef}>
          {showSwitcher ? (
            <>
              <button
                type="button"
                className="panel-switcher-btn"
                aria-haspopup="listbox"
                aria-expanded={menuOpen}
                onClick={() => setMenuOpen((prev) => !prev)}
              >
                <span className="panel-switcher-title">{activePanel.title}</span>
                <IconChevronDown />
              </button>
              {menuOpen && (
                <div className="panel-switcher-menu" role="listbox" aria-label="切换扩展面板">
                  {panels.map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      role="option"
                      aria-selected={!adHocPanel && item.id === activePanel.id}
                      className={`panel-switcher-opt${!adHocPanel && item.id === activePanel.id ? " is-active" : ""}`}
                      onClick={() => {
                        clearAdHocPanel();
                        setActivePanelId(item.id);
                        setMenuOpen(false);
                      }}
                    >
                      <span>{item.title}</span>
                      {!item.trusted && <span className="panel-switcher-tag">待信任</span>}
                    </button>
                  ))}
                </div>
              )}
            </>
          ) : (
            <span className="panel-toolbar-title">{activePanel.title}</span>
          )}
        </div>
        <button
          type="button"
          className="icon-btn"
          title="重新加载面板"
          aria-label="重新加载面板"
          onClick={() => setReloadNonce((n) => n + 1)}
        >
          <IconRefresh />
        </button>
      </div>

      {!activePanel.trusted ? (
        <div className="drawer-empty-state">
          <IconShield className="panel-trust-icon" />
          <p className="drawer-empty-title">当前项目尚未信任</p>
          <p className="drawer-empty-desc">信任后才会加载「{activePanel.title}」及其相关资源。</p>
          <button
            type="button"
            className="text-btn primary"
            disabled={trustBusy}
            onClick={() => void handleTrustProject()}
          >
            {trustBusy ? "处理中…" : "信任当前项目"}
          </button>
        </div>
      ) : activePanel.entryKind === "static" ? (
        activePanel.assetUrl ? (
          <iframe
            key={`${activePanel.id}:${reloadNonce}`}
            ref={iframeRef}
            className="panel-iframe"
            title={activePanel.title}
            src={activePanel.assetUrl}
            sandbox="allow-scripts allow-forms"
            referrerPolicy="no-referrer"
          />
        ) : (
          <div className="drawer-empty-state">
            <p className="drawer-empty-title">面板入口不可用</p>
          </div>
        )
      ) : mcpState.loading ? (
        <div className="drawer-empty-state">
          <span className="proc-spin" aria-hidden="true" />
          <p className="drawer-empty-desc">正在加载面板…</p>
        </div>
      ) : mcpState.error ? (
        <div className="drawer-empty-state">
          <p className="drawer-empty-title">面板加载失败</p>
          <p className="drawer-empty-desc">{mcpState.error}</p>
          <button type="button" className="text-btn bordered" onClick={() => setReloadNonce((n) => n + 1)}>
            重试
          </button>
        </div>
      ) : securedSrcDoc ? (
        <iframe
          key={`${activePanel.id}:${reloadNonce}`}
          ref={iframeRef}
          className="panel-iframe"
          title={activePanel.title}
          srcDoc={securedSrcDoc}
          sandbox="allow-scripts allow-forms"
          referrerPolicy="no-referrer"
        />
      ) : null}
    </div>
  );
}

export default PanelFrame;
