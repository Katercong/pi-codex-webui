"use client";

import { useCallback, useEffect, useState, useRef, useLayoutEffect } from "react";

import type {
  DiscoverModelsResponse,
  MaskedProviderConfig,
  ProbeProviderResponse,
  ProviderModelConfig,
  ProviderProtocol,
} from "@shared/index";

import { useApp } from "../../state/AppProvider";
import { IconPencil, IconPlus, IconTrash } from "../ui/Icons";
import { InlineEditor } from "../ui/InlineEditor";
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

const DEFAULT_MIN_CONTEXT_WINDOW = 262144;
const DEFAULT_MIN_MAX_TOKENS = 65536;

const EMPTY_MODEL_DRAFT: ModelDraft = {
  id: "",
  name: "",
  contextWindow: String(DEFAULT_MIN_CONTEXT_WINDOW),
  maxTokens: String(DEFAULT_MIN_MAX_TOKENS),
  reasoning: true,
  textInput: true,
  imageInput: true,
};

type Row = { key: string; value: ModelDraft; original?: ModelDraft; removed?: boolean };
function row(model: ProviderModelConfig, imported = false): Row {
  const value = {
    id: model.id,
    name: model.name,
    contextWindow: String(model.contextWindow ?? ""),
    maxTokens: String(model.maxTokens ?? ""),
    reasoning: model.reasoning,
    textInput: model.input.includes("text"),
    imageInput: model.input.includes("image"),
  };
  return { key: crypto.randomUUID(), value, original: imported ? undefined : value };
}
function changed(r: Row) {
  return r.removed || JSON.stringify(r.value) !== JSON.stringify(r.original);
}
function check(r: Row, rows: Row[]) {
  const m = r.value;
  if (!m.id.trim()) return { field: "model-id-input", text: "请填写模型 ID" };
  if (rows.some((other) => other.key !== r.key && !other.removed && other.value.id.trim() === m.id.trim()))
    return { field: "model-id-input", text: "模型 ID 重复" };
  for (const [field, v] of [
    ["model-ctx-input", m.contextWindow],
    ["model-max-input", m.maxTokens],
  ]) {
    if (v !== "" && (!/^[1-9]\d*$/.test(v) || !Number.isSafeInteger(Number(v))))
      return { field, text: "请填写正整数或留空" };
  }
  if (!m.textInput && !m.imageInput) return { field: "model-input-types", text: "至少选择一种输入类型" };
}
function serialize({ value: m }: Row): ProviderModelConfig {
  const input: ProviderModelConfig["input"] = [];
  if (m.textInput) input.push("text");
  if (m.imageInput) input.push("image");
  return {
    id: m.id.trim(),
    name: m.name.trim() || m.id.trim(),
    contextWindow: Number(m.contextWindow) || null,
    maxTokens: Number(m.maxTokens) || null,
    reasoning: m.reasoning,
    input,
  };
}

export function ModelManagerModal({ open, onClose }: ModelManagerModalProps) {
  const { providers, transport, refreshProviders, pushToast } = useApp();
  const [probeMap, setProbeMap] = useState<Record<string, ProbeProviderResponse | "loading">>({});
  const [busyProviderId, setBusyProviderId] = useState("");
  const [editingProvider, setProvider] = useState<MaskedProviderConfig | null>(null);
  const [detail, setDetail] = useState(false);
  const [name, setName] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [protocol, setProtocol] = useState<ProviderProtocol>("openai-compatible");
  const [apiKey, setApiKey] = useState("");
  const [clearApiKey, setClearApiKey] = useState(false);
  const [rows, setRows] = useState<Row[]>([]);
  const [active, setActive] = useState("");
  const [query, setQuery] = useState("");
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);
  const [leave, setLeave] = useState<"back" | "close" | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [discovery, setDiscovery] = useState<DiscoverModelsResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [filter, setFilter] = useState("");
  const [page, setPage] = useState(0);
  const [chosen, setChosen] = useState<string[]>([]);
  const [hide, setHide] = useState(true);
  const generation = useRef(0);
  const list = useRef<HTMLDivElement>(null);
  const scroll = useRef(0);
  const focusTarget = useRef("");
  const count =
    rows.filter(changed).length +
    Number(
      !!apiKey ||
        clearApiKey ||
        name !== (editingProvider?.name ?? "") ||
        baseUrl !== (editingProvider?.baseUrl ?? "https://api.openai.com/v1") ||
        protocol !== (editingProvider?.protocol ?? "openai-compatible"),
    );
  useEffect(() => {
    if (open) void refreshProviders().catch(() => pushToast("服务商加载失败", "err"));
  }, [open, refreshProviders, pushToast]);
  useLayoutEffect(() => {
    const body = list.current?.closest(".modal-body");
    if (body) body.scrollTop = detail ? 0 : scroll.current;
  }, [detail]);
  useLayoutEffect(() => {
    const target = focusTarget.current;
    if (!target) return;
    focusTarget.current = "";
    const el = document.getElementById(target);
    el?.focus({ preventScroll: true });
    const panel = el?.closest(".model-entry");
    const body = el?.closest(".modal-body");
    if (panel && body) {
      const rect = panel.getBoundingClientRect(),
        bounds = body.getBoundingClientRect();
      if (rect.top < bounds.top || rect.bottom > bounds.bottom) body.scrollTop += rect.top - bounds.top - 8;
    } else el?.scrollIntoView({ block: "nearest" });
  });
  function select(key: string, field = "model-id-input") {
    focusTarget.current = field;
    setActive(key);
  }
  function collapse() {
    list.current
      ?.querySelector<HTMLButtonElement>('.model-entry [aria-expanded="true"]')
      ?.focus({ preventScroll: true });
    setActive("");
  }
  function start(provider: MaskedProviderConfig | null, load = false) {
    scroll.current = list.current?.closest(".modal-body")?.scrollTop ?? 0;
    setDetail(true);
    setProvider(provider);
    setExpanded(!provider);
    setName(provider?.name ?? "");
    setBaseUrl(provider?.baseUrl ?? "https://api.openai.com/v1");
    setProtocol(provider?.protocol ?? "openai-compatible");
    setApiKey("");
    setClearApiKey(false);
    setRows(provider?.models.map((m) => row(m)) ?? []);
    setQuery("");
    setActive("");
    setFormError(null);
    setDiscovery(null);
    setLoading(false);
    setHide(true);
    if (load && provider) void discover(provider);
  }
  function finish(close: boolean) {
    generation.current++;
    setDetail(false);
    setApiKey("");
    setLeave(null);
    setRows([]);
    setProvider(null);
    setFormError(null);
    if (close) onClose();
  }
  function exit(close: boolean) {
    if (saving) return;
    if (leave) {
      setLeave(null);
      return;
    }
    if (detail && count) setLeave(close ? "close" : "back");
    else finish(close);
  }
  async function handleDeleteProvider(provider: MaskedProviderConfig) {
    if (
      busyProviderId ||
      !confirm(`删除服务商「${provider.name}」及其 ${provider.models.length} 个模型？此操作无法撤销。`)
    )
      return;
    setBusyProviderId(provider.id);
    try {
      await transport.deleteProvider(provider.id);
      await refreshProviders();
      pushToast("已删除服务商");
    } catch {
      pushToast("删除失败，请重试", "err");
    } finally {
      setBusyProviderId("");
    }
  }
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

  async function discover(provider: MaskedProviderConfig) {
    const id = ++generation.current;
    setLoading(true);
    setDiscovery(null);
    setChosen([]);
    setFilter("");
    setPage(0);
    try {
      const res = await transport.discoverModels({
        providerId: provider.id,
        protocol: provider.protocol,
        baseUrl: provider.baseUrl,
      });
      if (generation.current === id) setDiscovery(res);
    } catch {
      if (generation.current === id) setFormError("拉取失败，请重试");
    } finally {
      if (generation.current === id) setLoading(false);
    }
  }
  const existing = new Set(rows.filter((r) => !r.removed).map((r) => r.value.id.trim()));
  const candidates = (discovery?.models ?? []).filter(
    (m) =>
      (!hide || !existing.has(m.id)) && (m.name + " " + m.id).toLowerCase().includes(filter.toLowerCase()),
  );
  const visible = candidates.slice(page * 10, page * 10 + 10);
  const additions = discovery?.models.filter((m) => chosen.includes(m.id) && !existing.has(m.id)) ?? [];
  function toggle(ids: string[], yes: boolean) {
    setChosen((prev) => (yes ? [...new Set([...prev, ...ids])] : prev.filter((id) => !ids.includes(id))));
  }
  function upload() {
    setRows([
      ...additions.map((m) =>
        row(
          {
            ...m,
            contextWindow: Math.max(m.contextWindow ?? 0, DEFAULT_MIN_CONTEXT_WINDOW),
            maxTokens: Math.max(m.maxTokens ?? 0, DEFAULT_MIN_MAX_TOKENS),
            input: ["text", "image"],
            reasoning: true,
          },
          true,
        ),
      ),
      ...rows,
    ]);
    setQuery("");
    setDiscovery(null);
    setActive("");
    pushToast(`已加入 ${additions.length} 个模型，请保存配置`);
  }
  function update(key: string, fn: (r: Row) => Row) {
    setRows((prev) => prev.map((r) => (r.key === key ? fn(r) : r)));
    setFormError(null);
  }
  function undo(r: Row) {
    const original = r.original;
    if (original) update(r.key, (x) => ({ ...x, value: original, removed: false }));
    else setRows((prev) => prev.filter((x) => x.key !== r.key));
    if (active === r.key) setActive("");
  }
  async function save() {
    if (saving) return;
    const close = leave === "close";
    setLeave(null);
    const id = editingProvider?.id ?? slugifyProviderId(name);
    function invalid(field: string, msg: string) {
      setExpanded(true);
      setFormError(msg);
      focusTarget.current = field;
      requestAnimationFrame(() => document.getElementById(field)?.focus());
    }
    if (!name.trim()) return invalid("prov-name", "请填写服务商名称");
    if (!editingProvider && providers.some((p) => p.id === id))
      return invalid("prov-name", "名称与已有服务商冲突");
    if (!URL_RE.test(baseUrl.trim())) return invalid("prov-url", "请填写完整服务地址");
    const keyError = validateApiKey(apiKey);
    if (keyError) return invalid("prov-key", keyError);
    for (const r of rows) {
      if (r.removed) continue;
      const issue = check(r, rows);
      if (issue) {
        setQuery("");
        select(r.key, issue.field);
        setFormError(issue.text);
        requestAnimationFrame(() => document.getElementById(issue.field)?.focus());
        return;
      }
    }
    setSaving(true);
    setFormError(null);
    try {
      await transport.upsertProvider(id, {
        id,
        name: name.trim(),
        protocol,
        baseUrl: baseUrl.trim(),
        apiKey: !clearApiKey && apiKey ? apiKey : undefined,
        clearApiKey: clearApiKey || undefined,
        models: rows.filter((r) => !r.removed).map(serialize),
      });
      await refreshProviders();
      setChecks({});
      setProbeMap({});
      finish(close);
      pushToast("配置已保存");
    } catch (e) {
      setFormError(e instanceof Error ? e.message : "保存失败，请重试");
    } finally {
      setSaving(false);
    }
  }
  const saved = editingProvider;
  const entries = rows.filter(
    (r) =>
      [r.original?.name, r.original?.id, r.value.name, r.value.id]
        .join(" ")
        .toLowerCase()
        .includes(query.trim().toLowerCase()) || active === r.key,
  );
  return (
    <Modal
      open={open}
      title={detail ? (editingProvider?.name ?? "添加服务商") : "模型管理"}
      className="ov-modal-wide model-manager"
      onClose={() => exit(true)}
      footer={
        detail ? (
          <div className="ov-section" style={{ width: "100%" }}>
            {formError && (
              <span role="alert" className="ov-error">
                {formError}
              </span>
            )}
            <div className="ov-foot-bar">
              <span style={{ marginRight: "auto" }} role="status">
                {leave ? "有未保存修改" : count + " 项修改"}
              </span>
              {leave ? (
                <>
                  <button className="text-btn" onClick={() => setLeave(null)}>
                    继续编辑
                  </button>
                  <button className="text-btn" onClick={() => finish(leave === "close")}>
                    放弃修改
                  </button>
                </>
              ) : (
                <button disabled={saving} className="text-btn" onClick={() => exit(false)}>
                  取消
                </button>
              )}
              <button className="text-btn primary" disabled={saving || !count} onClick={() => void save()}>
                {saving ? "保存中…" : "保存配置"}
              </button>
            </div>
          </div>
        ) : undefined
      }
    >
      <div className="ov-stack" ref={list} inert={saving || !!leave}>
        {!detail ? (
          <>
            <div className="ov-section-head">
              <h3 className="ov-section-title">已配置服务商</h3>
              <button className="text-btn primary" onClick={() => start(null)}>
                <IconPlus />
                添加服务商
              </button>
            </div>
            <div className="ov-provider-list">
              {providers.map((provider) => {
                const probe = probeMap[provider.id];

                return (
                  <div className="ov-provider-card" key={provider.id}>
                    <div className="ov-provider-head">
                      <div className="ov-row-main">
                        <div className="ov-row-title">
                          <button className="text-btn" onClick={() => start(provider)}>
                            {provider.name}
                          </button>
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
                          disabled={!!busyProviderId}
                          onClick={() => start(provider, true)}
                        >
                          拉取模型
                        </button>
                        <button
                          className="icon-btn"
                          type="button"
                          aria-label={`编辑 ${provider.name}`}
                          title="编辑"
                          onClick={() => start(provider)}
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
                  </div>
                );
              })}
            </div>
          </>
        ) : (
          <>
            <div className="ov-section-head">
              <button className="text-btn" onClick={() => exit(false)}>
                ‹ 返回服务商
              </button>
              <button
                className="text-btn bordered"
                aria-expanded={expanded}
                onClick={() => setExpanded(!expanded)}
              >
                基础资料 {expanded ? "▴" : "▾"}
              </button>
            </div>
            {expanded && (
              <section className="ov-card inline-edit">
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
                      placeholder={editingProvider ? "留空保留当前密钥" : "输入密钥（本地服务可留空）"}
                      onChange={(event) => {
                        setApiKey(event.target.value);
                        if (formError) setFormError(null);
                      }}
                    />
                    {editingProvider && editingProvider?.hasKey && (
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
              </section>
            )}
            <div className="ov-section-head">
              <strong>模型列表（{rows.filter((r) => !r.removed).length}）</strong>
              {saved && (
                <button
                  className="text-btn"
                  disabled={loading || !!count}
                  title="使用已保存配置"
                  onClick={() => void discover(saved)}
                >
                  拉取模型
                </button>
              )}
              <button
                className="text-btn primary"
                onClick={() => {
                  const key = crypto.randomUUID();
                  setRows([{ key, value: { ...EMPTY_MODEL_DRAFT } }, ...rows]);
                  setQuery("");
                  select(key);
                }}
              >
                新增模型
              </button>
            </div>
            {loading && <span>正在拉取模型…</span>}
            {discovery && (
              <div className="ov-card">
                <div className="ov-section-head">
                  <strong>发现模型</strong>
                  <button className="text-btn" onClick={() => setDiscovery(null)}>
                    收起
                  </button>
                </div>
                <input
                  className="ov-input"
                  placeholder="搜索可导入模型"
                  value={filter}
                  onChange={(e) => {
                    setFilter(e.target.value);
                    setPage(0);
                  }}
                />
                <label>
                  <input
                    type="checkbox"
                    checked={hide}
                    onChange={() => {
                      setHide(!hide);
                      setPage(0);
                    }}
                  />{" "}
                  隐藏已有模型
                </label>
                {visible.map((m) => (
                  <label key={m.id}>
                    <input
                      type="checkbox"
                      disabled={existing.has(m.id)}
                      checked={chosen.includes(m.id)}
                      onChange={(e) => toggle([m.id], e.target.checked)}
                    />{" "}
                    {m.name} · {m.id}
                  </label>
                ))}
                {!visible.length && <span>{discovery.message || "暂无可导入模型"}</span>}
                <div className="ov-chips">
                  <button className="text-btn" disabled={!page} onClick={() => setPage(page - 1)}>
                    上一页
                  </button>
                  <button
                    className="text-btn"
                    disabled={(page + 1) * 10 >= candidates.length}
                    onClick={() => setPage(page + 1)}
                  >
                    下一页
                  </button>
                  <button
                    className="text-btn"
                    onClick={() =>
                      toggle(
                        visible.filter((m) => !existing.has(m.id)).map((m) => m.id),
                        true,
                      )
                    }
                  >
                    选择本页
                  </button>
                  <button className="text-btn" onClick={() => setChosen([])}>
                    清空选择
                  </button>
                  <button className="text-btn primary" disabled={!additions.length} onClick={upload}>
                    导入所选（{additions.length}）
                  </button>
                </div>
              </div>
            )}
            <div className="ov-section-head">
              <input
                className="ov-input"
                type="search"
                placeholder="搜索名称或模型 ID"
                value={query}
                onChange={(e) => {
                  setActive("");
                  setQuery(e.target.value);
                }}
              />
              {saved && saved.models.length > 0 && (
                <button
                  className="text-btn bordered"
                  disabled={testing || !!count}
                  onClick={() =>
                    void infer(
                      saved,
                      saved.models.map((m) => m.id),
                    )
                  }
                >
                  测试全部模型
                </button>
              )}
            </div>
            {!entries.length && <span className="ov-hint">{query ? "未找到模型" : "请新增模型"}</span>}
            <div className="ov-section">
              {entries.map((r) => {
                const modelDraft = r.value;
                const label = modelDraft.name || modelDraft.id || "新模型";
                const issue = check(r, rows);
                function setModelDraft(fn: (prev: ModelDraft) => ModelDraft) {
                  update(r.key, (x) => ({ ...x, value: fn(x.value) }));
                }
                const show = active === r.key && !r.removed;
                return (
                  <section className="model-entry" key={r.key}>
                    <div className="ov-model-crud-row">
                      <div className="ov-row-main">
                        <div className="ov-row-title">
                          <span>{label}</span>
                          {changed(r) && (
                            <span className="ov-badge">
                              {r.removed ? "待移除" : r.original ? "已修改" : "新增"}
                            </span>
                          )}
                        </div>
                        <span className="ov-row-desc mono">{modelDraft.id}</span>
                        {!r.removed && (
                          <span className="ov-row-meta">
                            上下文 {modelDraft.contextWindow || "默认"} · 输出{" "}
                            {modelDraft.maxTokens || "默认"} {modelDraft.reasoning ? " · 推理" : ""}
                          </span>
                        )}
                      </div>
                      <div className="ov-row-actions">
                        {changed(r) && (
                          <button className="text-btn" onClick={() => undo(r)}>
                            {r.removed ? "恢复" : "撤销本行"}
                          </button>
                        )}
                        {!r.removed && (
                          <>
                            {saved && r.original && !changed(r) && (
                              <button
                                className="text-btn"
                                disabled={testing || !!count}
                                onClick={() => void infer(saved, [modelDraft.id])}
                              >
                                测试推理
                              </button>
                            )}
                            <button
                              className="icon-btn"
                              aria-expanded={show}
                              aria-label={`编辑模型 ${label}`}
                              onClick={() => (show ? collapse() : select(r.key))}
                            >
                              <IconPencil />
                            </button>
                            <button
                              className="icon-btn"
                              aria-label={`移除模型 ${label}`}
                              onClick={() => {
                                if (active === r.key) setActive("");
                                update(r.key, (x) => ({ ...x, removed: true }));
                              }}
                            >
                              <IconTrash />
                            </button>
                          </>
                        )}
                      </div>
                    </div>
                    {saved && checks[saved.id + "/" + modelDraft.id] && (
                      <p role="status">{checks[saved.id + "/" + modelDraft.id]}</p>
                    )}
                    <InlineEditor>
                      {show && (
                        <div className="ov-card inline-edit">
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
                                onChange={(event) =>
                                  setModelDraft((prev) => ({ ...prev, id: event.target.value }))
                                }
                              />
                              {issue?.field === "model-id-input" && (
                                <span className="ov-error">{issue.text}</span>
                              )}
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
                                onChange={(event) =>
                                  setModelDraft((prev) => ({ ...prev, name: event.target.value }))
                                }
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
                                type="text"
                                inputMode="numeric"
                                min={1}
                                value={modelDraft.contextWindow}
                                onChange={(event) =>
                                  setModelDraft((prev) => ({ ...prev, contextWindow: event.target.value }))
                                }
                              />
                              {issue?.field === "model-ctx-input" && (
                                <span className="ov-error">{issue.text}</span>
                              )}
                            </div>
                            <div className="ov-field">
                              <label className="ov-label" htmlFor="model-max-input">
                                最大输出 Token
                              </label>
                              <input
                                id="model-max-input"
                                className="ov-input tnum"
                                type="text"
                                inputMode="numeric"
                                min={1}
                                value={modelDraft.maxTokens}
                                onChange={(event) =>
                                  setModelDraft((prev) => ({ ...prev, maxTokens: event.target.value }))
                                }
                              />
                              {issue?.field === "model-max-input" && (
                                <span className="ov-error">{issue.text}</span>
                              )}
                            </div>
                          </div>

                          <div className="ov-section-head" style={{ flexWrap: "wrap" }}>
                            <div className="ov-chips">
                              <button
                                type="button"
                                className={`ov-chip${modelDraft.reasoning ? " is-active" : ""}`}
                                onClick={() =>
                                  setModelDraft((prev) => ({ ...prev, reasoning: !prev.reasoning }))
                                }
                              >
                                支持推理
                              </button>
                              <button
                                type="button"
                                className={`ov-chip${modelDraft.textInput ? " is-active" : ""}`}
                                onClick={() =>
                                  setModelDraft((prev) => ({ ...prev, textInput: !prev.textInput }))
                                }
                              >
                                文本输入
                              </button>
                              <button
                                type="button"
                                className={`ov-chip${modelDraft.imageInput ? " is-active" : ""}`}
                                onClick={() =>
                                  setModelDraft((prev) => ({ ...prev, imageInput: !prev.imageInput }))
                                }
                              >
                                图像输入
                              </button>
                            </div>

                            <button type="button" className="text-btn bordered" onClick={collapse}>
                              收起
                            </button>
                          </div>
                          {issue?.field === "model-input-types" && (
                            <span tabIndex={-1} id="model-input-types" className="ov-error">
                              {issue.text}
                            </span>
                          )}
                        </div>
                      )}
                    </InlineEditor>
                  </section>
                );
              })}
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}
export default ModelManagerModal;
