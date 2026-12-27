"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";

import type {
  MaskedWebSearchConfig,
  WebSearchConfigUpdateRequest,
  WebSearchProvider,
  WebSearchTestResponse,
} from "@shared/index";

import { useApp } from "../../state/AppProvider";
import { Modal } from "../ui/Modal";

export interface WebSearchSettingsModalProps {
  open: boolean;
  onClose: () => void;
}

const PROVIDERS: Array<{ key: WebSearchProvider; label: string }> = [
  { key: "auto", label: "自动" },
  { key: "duckduckgo", label: "DuckDuckGo" },
  { key: "tavily", label: "Tavily" },
  { key: "brave", label: "Brave" },
  { key: "searxng", label: "SearXNG" },
];

const PROVIDER_DISPLAY: Record<Exclude<WebSearchProvider, "auto">, string> = {
  duckduckgo: "DuckDuckGo",
  tavily: "Tavily",
  brave: "Brave",
  searxng: "SearXNG",
};

export function WebSearchSettingsModal({ open, onClose }: WebSearchSettingsModalProps) {
  const { transport, pushToast } = useApp();
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [config, setConfig] = useState<MaskedWebSearchConfig | null>(null);
  const [provider, setProvider] = useState<WebSearchProvider>("auto");
  const [tavilyKey, setTavilyKey] = useState("");
  const [clearTavily, setClearTavily] = useState(false);
  const [braveKey, setBraveKey] = useState("");
  const [clearBrave, setClearBrave] = useState(false);
  const [searxngUrl, setSearxngUrl] = useState("");
  const [testResult, setTestResult] = useState<WebSearchTestResponse | null>(null);
  const [error, setError] = useState<string | null>(null);

  const loadConfig = useCallback(async () => {
    if (!transport) return;
    setLoading(true);
    setError(null);
    setTestResult(null);
    try {
      const loaded = await transport.getWebSearchConfig();
      setConfig(loaded);
      setProvider(loaded.provider);
      setTavilyKey("");
      setClearTavily(false);
      setBraveKey("");
      setClearBrave(false);
      setSearxngUrl(loaded.searxngUrl ?? "");
    } catch (err) {
      setError(err instanceof Error ? err.message : "加载配置失败");
    } finally {
      setLoading(false);
    }
  }, [transport]);

  useEffect(() => {
    if (open) {
      void loadConfig();
    }
  }, [open, loadConfig]);

  const buildPatch = useCallback((): WebSearchConfigUpdateRequest => {
    const patch: WebSearchConfigUpdateRequest = {
      provider,
      searxngUrl: searxngUrl.trim() || null,
    };
    if (clearTavily) {
      patch.clearTavilyKey = true;
    } else if (tavilyKey.trim()) {
      patch.tavilyApiKey = tavilyKey.trim();
    }
    if (clearBrave) {
      patch.clearBraveKey = true;
    } else if (braveKey.trim()) {
      patch.braveApiKey = braveKey.trim();
    }
    return patch;
  }, [braveKey, clearBrave, clearTavily, provider, searxngUrl, tavilyKey]);

  const handleSave = useCallback(
    async (event?: FormEvent) => {
      event?.preventDefault();
      if (!transport || saving) return;
      setSaving(true);
      setError(null);
      try {
        const saved = await transport.setWebSearchConfig(buildPatch());
        setConfig(saved);
        setTavilyKey("");
        setClearTavily(false);
        setBraveKey("");
        setClearBrave(false);
        setSearxngUrl(saved.searxngUrl ?? "");
        pushToast("已保存联网搜索设置");
      } catch (err) {
        setError(err instanceof Error ? err.message : "保存失败");
      } finally {
        setSaving(false);
      }
    },
    [buildPatch, pushToast, saving, transport],
  );

  const handleTest = useCallback(async () => {
    if (!transport || testing) return;
    setTesting(true);
    setError(null);
    setTestResult(null);
    try {
      const result = await transport.testWebSearchConfig(buildPatch());
      setTestResult(result);
    } catch (err) {
      setError(err instanceof Error ? err.message : "测试请求失败");
    } finally {
      setTesting(false);
    }
  }, [buildPatch, testing, transport]);

  const showTavily = provider === "auto" || provider === "tavily";
  const showBrave = provider === "auto" || provider === "brave";
  const showSearxng = provider === "auto" || provider === "searxng";

  const footer = (
    <div className="ov-foot-bar">
      <button
        type="button"
        className="text-btn bordered"
        disabled={loading || testing || saving}
        onClick={() => void handleTest()}
      >
        {testing ? "测试中…" : "测试连通"}
      </button>
      <div style={{ flex: 1 }} />
      <button type="button" className="text-btn bordered" disabled={saving} onClick={onClose}>
        关闭
      </button>
      <button
        type="button"
        className="text-btn primary"
        disabled={loading || saving}
        onClick={() => void handleSave()}
      >
        {saving ? "保存中…" : "保存"}
      </button>
    </div>
  );

  return (
    <Modal open={open} onClose={onClose} title="联网搜索设置" size="md" footer={footer}>
      <form className="ov-stack" onSubmit={(e) => void handleSave(e)}>
        <div className="ov-field">
          <span className="ov-label">搜索引擎</span>
          <div className="segmented" role="tablist" aria-label="搜索引擎">
            {PROVIDERS.map((item) => (
              <button
                key={item.key}
                type="button"
                role="tab"
                className="seg-tab"
                aria-selected={provider === item.key}
                onClick={() => setProvider(item.key)}
              >
                {item.label}
              </button>
            ))}
          </div>
        </div>

        {showTavily && (
          <div className="ov-field">
            <div className="ov-label-row">
              <label className="ov-label" htmlFor="ws-tavily-key">
                Tavily API Key
              </label>
              {config?.hasTavilyKey && !clearTavily && (
                <button
                  type="button"
                  className="text-btn danger"
                  onClick={() => {
                    setClearTavily(true);
                    setTavilyKey("");
                  }}
                >
                  清除
                </button>
              )}
              {clearTavily && (
                <button type="button" className="text-btn" onClick={() => setClearTavily(false)}>
                  撤销清除
                </button>
              )}
            </div>
            <input
              id="ws-tavily-key"
              type="password"
              className="ov-input mono"
              autoComplete="off"
              placeholder={
                clearTavily
                  ? "保存后清除当前密钥"
                  : config?.maskedTavilyKey
                    ? `已配置（${config.maskedTavilyKey}），留空保持不变`
                    : "可选，填写后自动优先使用"
              }
              value={tavilyKey}
              disabled={clearTavily || loading || saving}
              onChange={(event) => setTavilyKey(event.target.value)}
            />
          </div>
        )}

        {showBrave && (
          <div className="ov-field">
            <div className="ov-label-row">
              <label className="ov-label" htmlFor="ws-brave-key">
                Brave API Key
              </label>
              {config?.hasBraveKey && !clearBrave && (
                <button
                  type="button"
                  className="text-btn danger"
                  onClick={() => {
                    setClearBrave(true);
                    setBraveKey("");
                  }}
                >
                  清除
                </button>
              )}
              {clearBrave && (
                <button type="button" className="text-btn" onClick={() => setClearBrave(false)}>
                  撤销清除
                </button>
              )}
            </div>
            <input
              id="ws-brave-key"
              type="password"
              className="ov-input mono"
              autoComplete="off"
              placeholder={
                clearBrave
                  ? "保存后清除当前密钥"
                  : config?.maskedBraveKey
                    ? `已配置（${config.maskedBraveKey}），留空保持不变`
                    : "可选，填写后优先于默认引擎"
              }
              value={braveKey}
              disabled={clearBrave || loading || saving}
              onChange={(event) => setBraveKey(event.target.value)}
            />
          </div>
        )}

        {showSearxng && (
          <div className="ov-field">
            <label className="ov-label" htmlFor="ws-searxng-url">
              SearXNG 服务地址
            </label>
            <input
              id="ws-searxng-url"
              type="url"
              className="ov-input mono"
              placeholder="例如 https://search.example.com"
              value={searxngUrl}
              disabled={loading || saving}
              onChange={(event) => setSearxngUrl(event.target.value)}
            />
          </div>
        )}

        {error && (
          <div className="ws-status-banner is-err" role="alert">
            {error}
          </div>
        )}

        {testResult && (
          <div className={`ws-status-banner${testResult.ok ? " is-ok" : " is-err"}`} role="status">
            <span>
              {PROVIDER_DISPLAY[testResult.provider]}：{testResult.ok ? `连通正常（${testResult.resultCount} 条结果）` : testResult.error ?? "未返回结果"}
            </span>
            <span className="tnum">{testResult.latencyMs}ms</span>
          </div>
        )}
      </form>
    </Modal>
  );
}

export default WebSearchSettingsModal;
