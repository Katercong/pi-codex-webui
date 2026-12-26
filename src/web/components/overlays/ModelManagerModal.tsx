"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";

import type {
  DiscoverModelsResponse,
  MaskedProviderConfig,
  ProbeProviderResponse,
  ProviderModelConfig,
  ProviderProtocol,
} from "@shared/index";

import { useApp } from "../../state/AppProvider";
import { IconPencil, IconPlus, IconTrash } from "../ui/Icons";
import { Modal } from "../ui/Modal";

export interface ModelManagerModalProps {
  open: boolean;
  onClose: () => void;
}

const PROTOCOL_OPTIONS: Array<{ value: ProviderProtocol; label: string }> = [
  { value: "openai-compatible", label: "openai-completions" },
  { value: "anthropic", label: "anthropic-messages" },
  { value: "google", label: "google-generative-ai" },
  { value: "ollama", label: "ollama" },
  { value: "vllm", label: "vllm" },
];

const URL_RE = /^https?:\/\/\S+$/;
const ENV_ASSIGN_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;

function protocolLabel(protocol: ProviderProtocol): string {
  return PROTOCOL_OPTIONS.find((item) => item.value === protocol)?.label ?? protocol;
}

function validateApiKey(raw: string): string | null {
  if (!raw) return null;
  if (/\s/.test(raw) || /["']/.test(raw) || ENV_ASSIGN_RE.test(raw)) {
    return "密钥格式不合法，请勿包含空格、引号或环境变量赋值前缀";
  }
  return null;
}

function slugifyProviderId(name: string): string {
  const base = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return base || `provider-${Date.now().toString(36)}`;
}

interface ModelDraft {
  id: string;
  name: string;
  contextWindow: string;
  maxTokens: string;
  reasoning: boolean;
  textInput: boolean;
  imageInput: boolean;
}

const EMPTY_MODEL_DRAFT: ModelDraft = {
  id: "",
  name: "",
  contextWindow: "128000",
  maxTokens: "8192",
  reasoning: false,
  textInput: true,
  imageInput: false,
};

/**
 * 模型与 Provider 管理弹窗：列表展示、检测目录、模型拉取导入与增删改。
 */
export function ModelManagerModal({ open, onClose }: ModelManagerModalProps) {
  const { providers, refreshProviders, transport, pushToast } = useApp();

  const [probeMap, setProbeMap] = useState<Record<string, ProbeProviderResponse | "loading">>({});
  const [discoverState, setDiscoverState] = useState<{
    providerId: string;
    loading: boolean;
    response: DiscoverModelsResponse | null;
    selectedIds: Record<string, boolean>;
  } | null>(null);

  const [editorMode, setEditorMode] = useState<"create" | "edit" | null>(null);
  const [editingProvider, setEditingProvider] = useState<MaskedProviderConfig | null>(null);
  const [name, setName] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [protocol, setProtocol] = useState<ProviderProtocol>("openai-compatible");
  const [apiKey, setApiKey] = useState("");
  const [clearApiKey, setClearApiKey] = useState(false);
  const [formModels, setFormModels] = useState<ProviderModelConfig[]>([]);
  const [modelDraft, setModelDraft] = useState<ModelDraft>(EMPTY_MODEL_DRAFT);
  const [editingModelIndex, setEditingModelIndex] = useState<number | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [busyProviderId, setBusyProviderId] = useState<string | null>(null);

  useEffect(() => {
    if (open) {
      void refreshProviders();
    } else {
      setEditorMode(null);
      setEditingProvider(null);
      setDiscoverState(null);
      setFormError(null);
    }
  }, [open, refreshProviders]);

  const openCreateForm = useCallback(() => {
    setEditorMode("create");
    setEditingProvider(null);
    setName("");
    setBaseUrl("https://api.openai.com/v1");
    setProtocol("openai-compatible");
    setApiKey("");
    setClearApiKey(false);
    setFormModels([]);
    setModelDraft(EMPTY_MODEL_DRAFT);
    setEditingModelIndex(null);
    setFormError(null);
  }, []);

  const openEditForm = useCallback((provider: MaskedProviderConfig) => {
    setEditorMode("edit");
    setEditingProvider(provider);
    setName(provider.name);
    setBaseUrl(provider.baseUrl);
    setProtocol(provider.protocol);
    setApiKey("");
    setClearApiKey(false);
    setFormModels(provider.models.map((m) => ({ ...m, input: [...m.input] })));
    setModelDraft(EMPTY_MODEL_DRAFT);
    setEditingModelIndex(null);
    setFormError(null);
  }, []);

  const [checks, setChecks] = useState<Record<string, string>>({});
  const [testing, setTesting] = useState(false);
  async function infer(provider: MaskedProviderConfig, ids: string[]) {
    if (!window.confirm("将调用 " + ids.length + " 个模型进行短对话，可能产生费用。继续吗？")) return;
    setTesting(true);
    try {
      for (const id of ids) {
        const key = provider.id + "/" + id;
        setChecks((p) => ({ ...p, [key]: "测试中…" }));
        const result = await transport
          .probeProvider({
            providerId: provider.id,
            baseUrl: provider.baseUrl,
            protocol: provider.protocol,
            modelId: id,
          })
          .catch(() => null);
        setChecks((p) => ({
          ...p,
          [key]: result
            ? result.ok
              ? "✓ " + result.latencyMs + " ms"
              : (result.statusCode ?? "") + " " + result.message
            : "测试失败",
        }));
      }
    } finally {
      setTesting(false);
    }
  }
  const handleProbe = useCallback(
    async (provider: MaskedProviderConfig) => {
      setProbeMap((prev) => ({ ...prev, [provider.id]: "loading" }));
      try {
        const res = await transport.probeProvider({
          providerId: provider.id,
          protocol: provider.protocol,
          baseUrl: provider.baseUrl,
        });
        setProbeMap((prev) => ({ ...prev, [provider.id]: res }));
      } catch (error) {
        setProbeMap((prev) => ({
          ...prev,
          [provider.id]: {
            ok: false,
            statusCode: null,
            latencyMs: 0,
            message: error instanceof Error ? error.message : "探测失败",
          },
        }));
      }
    },
    [transport],
  );

  const handleDiscover = useCallback(
    async (provider: MaskedProviderConfig) => {
      setDiscoverState({
        providerId: provider.id,
        loading: true,
        response: null,
        selectedIds: {},
      });
      try {
        const response = await transport.discoverModels({
          providerId: provider.id,
          protocol: provider.protocol,
          baseUrl: provider.baseUrl,
        });
        const selectedIds: Record<string, boolean> = {};
        for (const item of response.models) {
          selectedIds[item.id] = true;
        }
        setDiscoverState({
          providerId: provider.id,
          loading: false,
          response,
          selectedIds,
        });
      } catch (error) {
        setDiscoverState({
          providerId: provider.id,
          loading: false,
          response: {
            ok: false,
            models: [],
            statusCode: null,
            message: error instanceof Error ? error.message : "拉取模型失败",
          },
          selectedIds: {},
        });
      }
    },
    [transport],
  );

  const handleImportDiscovered = useCallback(
    async (provider: MaskedProviderConfig) => {
      if (!discoverState || discoverState.providerId !== provider.id || !discoverState.response) return;
      const chosen = discoverState.response.models.filter((item) => discoverState.selectedIds[item.id]);
      if (chosen.length === 0) {
        pushToast("请至少选择一个待导入模型", "warn");
        return;
      }

      const existingIds = new Set(provider.models.map((m) => m.id));
      const additions: ProviderModelConfig[] = chosen
        .filter((item) => !existingIds.has(item.id))
        .map((item) => ({
          id: item.id,
          name: item.name,
          contextWindow: item.contextWindow,
          maxTokens: 8192,
          reasoning: false,
          input: ["text"],
        }));

      if (additions.length === 0) {
        pushToast("所选模型已存在", "warn");
        return;
      }

      setBusyProviderId(provider.id);
      try {
        await transport.upsertProvider(provider.id, {
          id: provider.id,
          name: provider.name,
          protocol: provider.protocol,
          baseUrl: provider.baseUrl,
          models: [...provider.models, ...additions],
        });
        await refreshProviders();
        setDiscoverState(null);
        pushToast(`已导入 ${additions.length} 个模型`);
      } catch (error) {
        pushToast(error instanceof Error ? error.message : "导入模型失败", "err");
      } finally {
        setBusyProviderId(null);
      }
    },
    [discoverState, transport, refreshProviders, pushToast],
  );

  const handleDeleteProvider = useCallback(
    async (provider: MaskedProviderConfig) => {
      if (busyProviderId || !confirm(`删除服务商「${provider.name}」及其 ${provider.models.length} 个模型？此操作无法撤销。`)) return;
      setBusyProviderId(provider.id);
      try {
        await transport.deleteProvider(provider.id);
        await refreshProviders();
        if (editingProvider?.id === provider.id) {
          setEditorMode(null);
          setEditingProvider(null);
        }
        pushToast(`已删除 Provider：${provider.name}`, "warn");
      } catch (error) {
        pushToast(error instanceof Error ? error.message : "删除失败", "err");
      } finally {
        setBusyProviderId(null);
      }
    },
    [busyProviderId, transport, refreshProviders, editingProvider, pushToast],
  );

  const handleSaveModelDraft = useCallback(() => {
    const id = modelDraft.id.trim();
    const displayName = modelDraft.name.trim() || id;
    if (!id) {
      setFormError("请填写模型 ID");
      return;
    }

    const inputTypes: ("text" | "image")[] = [];
    if (modelDraft.textInput) inputTypes.push("text");
    if (modelDraft.imageInput) inputTypes.push("image");
    if (inputTypes.length === 0) inputTypes.push("text");

    const parsedCtx = Number(modelDraft.contextWindow);
    const parsedMax = Number(modelDraft.maxTokens);
    const entry: ProviderModelConfig = {
      id,
      name: displayName,
      contextWindow: Number.isFinite(parsedCtx) && parsedCtx > 0 ? Math.round(parsedCtx) : null,
      maxTokens: Number.isFinite(parsedMax) && parsedMax > 0 ? Math.round(parsedMax) : null,
      reasoning: modelDraft.reasoning,
      input: inputTypes,
    };

    setFormModels((prev) => {
      if (editingModelIndex !== null && prev[editingModelIndex]) {
        return prev.map((item, idx) => (idx === editingModelIndex ? entry : item));
      }
      if (prev.some((item) => item.id === entry.id)) {
        return prev.map((item) => (item.id === entry.id ? entry : item));
      }
      return [...prev, entry];
    });
    setModelDraft(EMPTY_MODEL_DRAFT);
    setEditingModelIndex(null);
    setFormError(null);
  }, [modelDraft, editingModelIndex]);

  const handleEditModel = useCallback((model: ProviderModelConfig, index: number) => {
    setEditingModelIndex(index);
    setModelDraft({
      id: model.id,
      name: model.name,
      contextWindow: model.contextWindow != null ? String(model.contextWindow) : "",
      maxTokens: model.maxTokens != null ? String(model.maxTokens) : "",
      reasoning: model.reasoning,
      textInput: model.input.includes("text"),
      imageInput: model.input.includes("image"),
    });
  }, []);

  const handleSaveProvider = useCallback(
    async (event: FormEvent) => {
      event.preventDefault();
      if (saving) return;
      const trimmedName = name.trim();
      const trimmedUrl = baseUrl.trim();
      const trimmedKey = apiKey.trim();

      if (!trimmedName) {
        setFormError("请填写 Provider 名称");
        return;
      }
      if (!URL_RE.test(trimmedUrl)) {
        setFormError("服务地址需以 http:// 或 https:// 开头");
        return;
      }
      if (!clearApiKey) {
        const keyErr = validateApiKey(apiKey);
        if (keyErr) {
          setFormError(keyErr);
          return;
        }
      }

      const id = editingProvider ? editingProvider.id : slugifyProviderId(trimmedName);
      setFormError(null);
      setSaving(true);
      try {
        await transport.upsertProvider(id, {
          id,
          name: trimmedName,
          protocol,
          baseUrl: trimmedUrl,
          apiKey: !clearApiKey && trimmedKey ? trimmedKey : undefined,
          clearApiKey: clearApiKey ? true : undefined,
          models: formModels,
        });
        await refreshProviders();
        pushToast(editingProvider ? `已更新 ${trimmedName}` : `已添加 ${trimmedName}`);
        setEditorMode(null);
        setEditingProvider(null);
      } catch (error) {
        setFormError(error instanceof Error ? error.message : "保存 Provider 失败");
      } finally {
        setSaving(false);
      }
    },
    [
      saving,
      name,
      baseUrl,
      apiKey,
      clearApiKey,
      editingProvider,
      protocol,
      formModels,
      transport,
      refreshProviders,
      pushToast,
    ],
  );

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="模型管理"
      className="ov-modal-wide"
      footer={
        <div className="ov-foot-bar">
          <button className="text-btn bordered" type="button" onClick={onClose}>
            关闭
          </button>
        </div>
      }
    >
      <div className="ov-stack">
        <section className="ov-section">
          <div className="ov-section-head">
            <h3 className="ov-section-title">已配置服务商</h3>
            {editorMode === null && (
              <button className="text-btn primary" type="button" onClick={openCreateForm}>
                <IconPlus />
                <span>添加 Provider</span>
              </button>
            )}
          </div>

          {providers.length === 0 ? (
            <div className="ov-empty">暂无服务商配置，请点击右上角添加</div>
          ) : (
            <div className="ov-provider-list">
              {providers.map((provider) => {
                const probe = probeMap[provider.id];
                const isDiscoverOpen = discoverState?.providerId === provider.id;
                return (
                  <div className="ov-provider-card" key={provider.id}>
                    <div className="ov-provider-head">
                      <div className="ov-row-main">
                        <div className="ov-row-title">
                          <span>{provider.name}</span>
                          <span className="ov-badge">{protocolLabel(provider.protocol)}</span>
                          <span className="ov-badge tnum">{provider.models.length} 模型</span>
                        </div>
                        <div className="ov-row-desc mono">{provider.baseUrl}</div>
                        <div className="ov-row-meta tnum">
                          <span>密钥：{provider.maskedKey ?? "无需密钥"}</span>
                          {probe === "loading" && <span className="ov-badge running">探测中...</span>}
                          {probe && probe !== "loading" && (
                            <span className={`ov-badge tnum ${probe.ok ? "ok" : "err"}`}>
                              {probe.ok
                                ? `HTTP ${probe.statusCode ?? 200} · ${probe.latencyMs} ms`
                                : `${probe.statusCode ? `HTTP ${probe.statusCode} · ` : ""}${probe.message ?? "连接失败"}`}
                            </span>
                          )}
                        </div>
                      </div>

                      <div className="ov-provider-actions">
                        <button
                          className="text-btn bordered"
                          type="button"
                          disabled={probe === "loading"}
                          onClick={() => void handleProbe(provider)}
                        >
                          检测目录
                        </button>
                        <button
                          className="text-btn bordered"
                          type="button"
                          disabled={isDiscoverOpen && discoverState.loading}
                          onClick={() => void handleDiscover(provider)}
                        >
                          拉取模型
                        </button>
                        <button
                          className="icon-btn"
                          type="button"
                          aria-label={`编辑 ${provider.name}`}
                          title="编辑"
                          onClick={() => openEditForm(provider)}
                        >
                          <IconPencil />
                        </button>
                        <button
                          className="icon-btn"
                          type="button"
                          aria-label={`删除 ${provider.name}`}
                          title="删除"
                          disabled={busyProviderId === provider.id}
                          onClick={() => void handleDeleteProvider(provider)}
                        >
                          <IconTrash />
                        </button>
                      </div>
                    </div>

                    {provider.models.length > 0 && (
                      <div className="ov-chips">
                        <button
                          className="text-btn bordered"
                          disabled={testing}
                          onClick={() =>
                            void infer(
                              provider,
                              provider.models.map((m) => m.id),
                            )
                          }
                        >
                          测试全部模型
                        </button>
                        {provider.models.map((m) => (
                          <span className="ov-badge tnum" key={m.id}>
                            <span>{m.name}</span>
                            <button
                              className="text-btn"
                              disabled={testing}
                              onClick={() => void infer(provider, [m.id])}
                            >
                              {checks[provider.id + "/" + m.id] ?? "测试推理"}
                            </button>
                            {m.contextWindow ? <span>{Math.round(m.contextWindow / 1000)}K</span> : null}
                          </span>
                        ))}
                      </div>
                    )}

                    {isDiscoverOpen && discoverState && (
                      <div className="ov-discover-box">
                        {discoverState.loading ? (
                          <p className="ov-hint">正在拉取可用模型列表...</p>
                        ) : discoverState.response && discoverState.response.models.length > 0 ? (
                          <>
                            <div className="ov-section-head">
                              <span className="ov-label">
                                发现模型（<span className="tnum">{discoverState.response.models.length}</span>
                                ）
                              </span>
                              <button
                                className="text-btn primary"
                                type="button"
                                disabled={busyProviderId === provider.id}
                                onClick={() => void handleImportDiscovered(provider)}
                              >
                                导入所选模型
                              </button>
                            </div>
                            {discoverState.response.models.map((candidate) => (
                              <label className="ov-check-row" key={candidate.id}>
                                <span className="ov-check-left">
                                  <input
                                    type="checkbox"
                                    checked={Boolean(discoverState.selectedIds[candidate.id])}
                                    onChange={(event) =>
                                      setDiscoverState((prev) =>
                                        prev
                                          ? {
                                              ...prev,
                                              selectedIds: {
                                                ...prev.selectedIds,
                                                [candidate.id]: event.target.checked,
                                              },
                                            }
                                          : null,
                                      )
                                    }
                                  />
                                  <span>{candidate.name}</span>
                                  <span className="mono ov-hint">{candidate.id}</span>
                                </span>
                                {candidate.contextWindow ? (
                                  <span className="ov-hint tnum">
                                    {Math.round(candidate.contextWindow / 1000)}K
                                  </span>
                                ) : null}
                              </label>
                            ))}
                          </>
                        ) : (
                          <p className="ov-hint">{discoverState.response?.message ?? "暂无可导入的新模型"}</p>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </section>

        {editorMode !== null && (
          <section className="ov-section">
            <div className="ov-section-head">
              <h3 className="ov-section-title">
                {editorMode === "edit" ? `编辑 ${editingProvider?.name ?? ""}` : "添加 Provider"}
              </h3>
              <button
                className="text-btn"
                type="button"
                onClick={() => {
                  setEditorMode(null);
                  setEditingProvider(null);
                  setFormError(null);
                }}
              >
                收起表单
              </button>
            </div>

            <form className="ov-card" onSubmit={(event) => void handleSaveProvider(event)}>
              <div className="ov-grid-2">
                <div className="ov-field">
                  <label className="ov-label" htmlFor="prov-name">
                    名称
                  </label>
                  <input
                    id="prov-name"
                    className="ov-input"
                    type="text"
                    value={name}
                    placeholder="例如 OpenAI Compatible"
                    onChange={(event) => {
                      setName(event.target.value);
                      if (formError) setFormError(null);
                    }}
                  />
                </div>

                <div className="ov-field">
                  <label className="ov-label" htmlFor="prov-url">
                    服务地址
                  </label>
                  <input
                    id="prov-url"
                    className="ov-input mono"
                    type="text"
                    value={baseUrl}
                    placeholder="https://api.openai.com/v1"
                    spellCheck={false}
                    onChange={(event) => {
                      setBaseUrl(event.target.value);
                      if (formError) setFormError(null);
                    }}
                  />
                </div>
              </div>

              <div className="ov-field">
                <span className="ov-label">协议类型</span>
                <div className="ov-seg-wrap" role="tablist" aria-label="选择协议类型">
                  {PROTOCOL_OPTIONS.map((item) => (
                    <button
                      key={item.value}
                      type="button"
                      role="tab"
                      className="seg-tab"
                      aria-selected={protocol === item.value}
                      onClick={() => setProtocol(item.value)}
                    >
                      {item.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="ov-field">
                <label className="ov-label" htmlFor="prov-key">
                  访问密钥
                </label>
                <div className="ov-key-row">
                  <input
                    id="prov-key"
                    className="ov-input mono"
                    type="password"
                    value={clearApiKey ? "" : apiKey}
                    disabled={clearApiKey}
                    autoComplete="new-password"
                    placeholder={editorMode === "edit" ? "留空保留当前密钥" : "输入密钥（本地服务可留空）"}
                    onChange={(event) => {
                      setApiKey(event.target.value);
                      if (formError) setFormError(null);
                    }}
                  />
                  {editorMode === "edit" && editingProvider?.hasKey && (
                    <button
                      type="button"
                      className={`ov-chip${clearApiKey ? " is-active" : ""}`}
                      aria-pressed={clearApiKey}
                      onClick={() => {
                        setClearApiKey((prev) => !prev);
                        setApiKey("");
                        setFormError(null);
                      }}
                    >
                      清空密钥
                    </button>
                  )}
                </div>
              </div>

              <div className="ov-section">
                <div className="ov-section-head">
                  <span className="ov-label">
                    模型列表（<span className="tnum">{formModels.length}</span>）
                  </span>
                </div>

                {formModels.map((model, idx) => (
                  <div className="ov-model-crud-row" key={`${model.id}-${idx}`}>
                    <div className="ov-row-main">
                      <div className="ov-row-title">
                        <span>{model.name}</span>
                        <span className="ov-badge mono">{model.id}</span>
                        {model.reasoning && <span className="ov-badge running">推理</span>}
                      </div>
                      <div className="ov-row-meta tnum">
                        <span>上下文：{model.contextWindow ?? "默认"}</span>
                        <span>最大输出：{model.maxTokens ?? "默认"}</span>
                        <span>输入：{model.input.join(" / ")}</span>
                      </div>
                    </div>
                    <div className="ov-row-actions">
                      <button
                        type="button"
                        className="icon-btn"
                        aria-label={`编辑模型 ${model.name}`}
                        onClick={() => handleEditModel(model, idx)}
                      >
                        <IconPencil />
                      </button>
                      <button
                        type="button"
                        className="icon-btn"
                        aria-label={`移除模型 ${model.name}`}
                        onClick={() => {
                          setFormModels((prev) => prev.filter((_, i) => i !== idx));
                          if (editingModelIndex === idx) {
                            setEditingModelIndex(null);
                            setModelDraft(EMPTY_MODEL_DRAFT);
                          }
                        }}
                      >
                        <IconTrash />
                      </button>
                    </div>
                  </div>
                ))}

                <div className="ov-discover-box">
                  <div className="ov-grid-2">
                    <div className="ov-field">
                      <label className="ov-label" htmlFor="model-id-input">
                        模型 ID
                      </label>
                      <input
                        id="model-id-input"
                        className="ov-input mono"
                        type="text"
                        value={modelDraft.id}
                        placeholder="例如 gpt-5.4"
                        spellCheck={false}
                        onChange={(event) => setModelDraft((prev) => ({ ...prev, id: event.target.value }))}
                      />
                    </div>
                    <div className="ov-field">
                      <label className="ov-label" htmlFor="model-name-input">
                        显示名称
                      </label>
                      <input
                        id="model-name-input"
                        className="ov-input"
                        type="text"
                        value={modelDraft.name}
                        placeholder="例如 GPT-5.4"
                        onChange={(event) => setModelDraft((prev) => ({ ...prev, name: event.target.value }))}
                      />
                    </div>
                  </div>

                  <div className="ov-grid-2">
                    <div className="ov-field">
                      <label className="ov-label" htmlFor="model-ctx-input">
                        上下文窗口
                      </label>
                      <input
                        id="model-ctx-input"
                        className="ov-input tnum"
                        type="number"
                        min={1}
                        value={modelDraft.contextWindow}
                        onChange={(event) =>
                          setModelDraft((prev) => ({ ...prev, contextWindow: event.target.value }))
                        }
                      />
                    </div>
                    <div className="ov-field">
                      <label className="ov-label" htmlFor="model-max-input">
                        最大输出 Token
                      </label>
                      <input
                        id="model-max-input"
                        className="ov-input tnum"
                        type="number"
                        min={1}
                        value={modelDraft.maxTokens}
                        onChange={(event) =>
                          setModelDraft((prev) => ({ ...prev, maxTokens: event.target.value }))
                        }
                      />
                    </div>
                  </div>

                  <div className="ov-section-head" style={{ flexWrap: "wrap" }}>
                    <div className="ov-chips">
                      <button
                        type="button"
                        className={`ov-chip${modelDraft.reasoning ? " is-active" : ""}`}
                        onClick={() => setModelDraft((prev) => ({ ...prev, reasoning: !prev.reasoning }))}
                      >
                        支持推理
                      </button>
                      <button
                        type="button"
                        className={`ov-chip${modelDraft.textInput ? " is-active" : ""}`}
                        onClick={() => setModelDraft((prev) => ({ ...prev, textInput: !prev.textInput }))}
                      >
                        文本输入
                      </button>
                      <button
                        type="button"
                        className={`ov-chip${modelDraft.imageInput ? " is-active" : ""}`}
                        onClick={() => setModelDraft((prev) => ({ ...prev, imageInput: !prev.imageInput }))}
                      >
                        图像输入
                      </button>
                    </div>
                    <button type="button" className="text-btn bordered" onClick={handleSaveModelDraft}>
                      <IconPlus />
                      <span>{editingModelIndex !== null ? "更新模型" : "添加模型"}</span>
                    </button>
                  </div>
                </div>
              </div>

              {formError && <p className="ov-error">{formError}</p>}

              <div className="ov-foot-bar">
                <button
                  className="text-btn bordered"
                  type="button"
                  onClick={() => {
                    setEditorMode(null);
                    setEditingProvider(null);
                    setFormError(null);
                  }}
                >
                  取消
                </button>
                <button className="text-btn primary" type="submit" disabled={saving}>
                  <span>{saving ? "保存中..." : "保存配置"}</span>
                </button>
              </div>
            </form>
          </section>
        )}
      </div>
    </Modal>
  );
}

export default ModelManagerModal;
