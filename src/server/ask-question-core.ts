/**
 * 结构化问答（ask_question）核心协议：规范化、信封编解码、响应解析与摘要格式化。
 * 复用 `pi --mode rpc` 原生 `ctx.ui.input` 通道传递 JSON 信封，无需改动 `pi` 内核。
 */

import type {
  AskQuestionAnswer,
  AskQuestionItem,
  AskQuestionOption,
  AskQuestionPayload,
} from "../shared/index.js";

export const ASK_QUESTION_PROTOCOL_PREFIX = "__pi_webui_ask_question_v1__:";
const MAX_ENVELOPE_BYTES = 64 * 1024;
const MAX_QUESTIONS = 5;
const MIN_OPTIONS = 2;
const MAX_OPTIONS = 8;

const RECOMMENDED_PREFIX_RE = /^(?:\(\s*Recommended\s*\)|（\s*推荐\s*）|\[\s*推荐\s*\]|\[\s*Recommended\s*\])\s*/i;

function trimText(value: unknown, maxLen: number): string {
  if (typeof value !== "string") return "";
  return value.trim().slice(0, maxLen);
}

function normalizeOption(raw: unknown, index: number, recommendedIndex?: number): AskQuestionOption | null {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed) return null;
    const hasPrefix = RECOMMENDED_PREFIX_RE.test(trimmed);
    const label = hasPrefix ? trimmed.replace(RECOMMENDED_PREFIX_RE, "").trim() : trimmed;
    if (!label) return null;
    const recommended = hasPrefix || (recommendedIndex !== undefined && recommendedIndex === index);
    return {
      label: label.slice(0, 240),
      ...(recommended ? { recommended: true } : {}),
    };
  }

  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const rawLabel = trimText(rec.label, 240);
  if (!rawLabel) return null;
  const hasPrefix = RECOMMENDED_PREFIX_RE.test(rawLabel);
  const label = hasPrefix ? rawLabel.replace(RECOMMENDED_PREFIX_RE, "").trim() : rawLabel;
  if (!label) return null;
  const description = trimText(rec.description, 400);
  const recommended =
    rec.recommended === true ||
    hasPrefix ||
    (recommendedIndex !== undefined && recommendedIndex === index);

  return {
    label: label.slice(0, 240),
    ...(description ? { description } : {}),
    ...(recommended ? { recommended: true } : {}),
  };
}

function normalizeQuestionItem(raw: unknown, idx: number): AskQuestionItem {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`第 ${idx + 1} 题格式无效`);
  }
  const rec = raw as Record<string, unknown>;
  const question = trimText(rec.question, 600);
  if (!question) {
    throw new Error(`第 ${idx + 1} 题缺少问题内容`);
  }
  const description = trimText(rec.description, 600);
  const rawOptions = Array.isArray(rec.options) ? rec.options : [];
  if (rawOptions.length < MIN_OPTIONS || rawOptions.length > MAX_OPTIONS) {
    throw new Error(`第 ${idx + 1} 题选项数量需在 ${MIN_OPTIONS} 到 ${MAX_OPTIONS} 之间`);
  }

  const recommendedIndex =
    typeof rec.recommendedIndex === "number" &&
    Number.isInteger(rec.recommendedIndex) &&
    rec.recommendedIndex >= 0
      ? rec.recommendedIndex
      : undefined;

  const options: AskQuestionOption[] = [];
  for (let i = 0; i < rawOptions.length; i += 1) {
    const normalized = normalizeOption(rawOptions[i], i, recommendedIndex);
    if (!normalized) {
      throw new Error(`第 ${idx + 1} 题存在无效选项`);
    }
    options.push(normalized);
  }

  const rawId = trimText(rec.id, 48);
  const id = rawId && /^[A-Za-z0-9_-]+$/.test(rawId) ? rawId : `q${idx + 1}`;
  const multiSelect = Boolean(rec.multiSelect ?? rec.isMultiSelect);
  const allowCustom = rec.allowCustom === undefined ? true : Boolean(rec.allowCustom);

  return {
    id,
    question,
    ...(description ? { description } : {}),
    options,
    multiSelect,
    allowCustom,
  };
}

/**
 * 校验并规范化 `ask_question` 工具输入。
 */
export function normalizeAskQuestionInput(raw: unknown): AskQuestionPayload {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("ask_question 参数必须为对象");
  }
  const rec = raw as Record<string, unknown>;
  const rawQuestions = Array.isArray(rec.questions) ? rec.questions : [];
  if (rawQuestions.length < 1 || rawQuestions.length > MAX_QUESTIONS) {
    throw new Error(`问题数量需在 1 到 ${MAX_QUESTIONS} 之间`);
  }

  const seenIds = new Set<string>();
  const questions = rawQuestions.map((item, idx) => {
    const normalized = normalizeQuestionItem(item, idx);
    let candidate = normalized.id;
    let suffix = 2;
    while (seenIds.has(candidate)) {
      candidate = `${normalized.id}_${suffix}`;
      suffix += 1;
    }
    seenIds.add(candidate);
    return candidate === normalized.id ? normalized : { ...normalized, id: candidate };
  });

  const title = trimText(rec.title, 120) || (rec.mode === "grill" ? "方案访谈确认" : "需要你的确认");
  const mode = rec.mode === "grill" ? "grill" : rec.mode === "ask" ? "ask" : undefined;

  return {
    version: 1,
    title,
    ...(mode ? { mode } : {}),
    questions,
  };
}

/**
 * 将结构化问答编码为可通过 `ctx.ui.input` `placeholder` 传输的信封字符串。
 */
export function encodeAskQuestionEnvelope(payload: AskQuestionPayload): string {
  const encoded = `${ASK_QUESTION_PROTOCOL_PREFIX}${JSON.stringify(payload)}`;
  if (Buffer.byteLength(encoded, "utf8") > MAX_ENVELOPE_BYTES) {
    throw new Error("问答内容过长，请精简题目或选项描述");
  }
  return encoded;
}

/**
 * 解码 `ctx.ui.input` `placeholder` 中的结构化问答信封；非信封或校验失败返回 `null`。
 */
export function decodeAskQuestionEnvelope(raw: unknown): AskQuestionPayload | null {
  if (typeof raw !== "string") return null;
  if (!raw.startsWith(ASK_QUESTION_PROTOCOL_PREFIX)) return null;
  if (Buffer.byteLength(raw, "utf8") > MAX_ENVELOPE_BYTES) return null;

  const jsonPart = raw.slice(ASK_QUESTION_PROTOCOL_PREFIX.length);
  if (!jsonPart) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonPart);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  if ((parsed as { version?: unknown }).version !== 1) return null;

  try {
    return normalizeAskQuestionInput(parsed);
  } catch {
    return null;
  }
}

/**
 * 解析前端回传的 `value`（JSON 或降级文本）为结构化答案。
 */
export function parseAskQuestionResponse(
  rawValue: string | undefined,
  payload: AskQuestionPayload,
): { cancelled: boolean; answers: AskQuestionAnswer[] } {
  if (rawValue === undefined) {
    return { cancelled: true, answers: [] };
  }

  let parsed: unknown = null;
  try {
    parsed = JSON.parse(rawValue);
  } catch {
    parsed = null;
  }

  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const rec = parsed as Record<string, unknown>;
    if (rec.cancelled === true) {
      return { cancelled: true, answers: [] };
    }
    const rawAnswers = Array.isArray(rec.answers) ? rec.answers : [];
    const byId = new Map<string, Record<string, unknown>>();
    for (const item of rawAnswers) {
      if (item && typeof item === "object" && !Array.isArray(item)) {
        const entry = item as Record<string, unknown>;
        if (typeof entry.id === "string") {
          byId.set(entry.id, entry);
        }
      }
    }

    const answers: AskQuestionAnswer[] = [];
    for (const question of payload.questions) {
      const entry = byId.get(question.id);
      if (!entry) continue;
      const validLabels = new Set(question.options.map((opt) => opt.label));
      const selected = Array.isArray(entry.selected)
        ? entry.selected
            .filter((v): v is string => typeof v === "string")
            .map((v) => v.trim())
            .filter((v) => v.length > 0 && validLabels.has(v))
        : [];
      const customText = question.allowCustom ? trimText(entry.customText, 2000) : "";
      if (selected.length === 0 && !customText) continue;
      answers.push({
        id: question.id,
        question: question.question,
        selected: question.multiSelect ? selected : selected.slice(0, 1),
        ...(customText ? { customText } : {}),
      });
    }

    if (answers.length > 0) {
      return { cancelled: false, answers };
    }
    if (rawAnswers.length > 0) {
      return { cancelled: true, answers: [] };
    }
  }

  // 降级：若收到纯文本，则作为第一题自定义答案处理
  const trimmed = rawValue.trim();
  if (!trimmed) {
    return { cancelled: true, answers: [] };
  }
  const first = payload.questions[0];
  return {
    cancelled: false,
    answers: [
      {
        id: first.id,
        question: first.question,
        selected: [],
        customText: trimmed.slice(0, 2000),
      },
    ],
  };
}

/**
 * 生成清晰简洁的问答摘要文本返回给模型。
 */
export function formatAskQuestionSummary(
  payload: AskQuestionPayload,
  answers: AskQuestionAnswer[],
  cancelled: boolean,
): string {
  if (cancelled || answers.length === 0) {
    return `用户取消了提问「${payload.title}」。`;
  }

  const lines: string[] = [`用户已回复「${payload.title}」：`];
  for (let i = 0; i < answers.length; i += 1) {
    const answer = answers[i]!;
    const parts: string[] = [...answer.selected];
    if (answer.customText) {
      parts.push(`补充说明：${answer.customText}`);
    }
    lines.push(`${i + 1}. ${answer.question}\n   回答：${parts.join("；")}`);
  }
  return lines.join("\n");
}
