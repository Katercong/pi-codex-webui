/**
 * pi-codex-webui 内置交互扩展：
 * - `ask_question`：结构化问答工具（WebUI 内联问答卡 / CLI 终端回退 select+input）
 * - `web_fetch`：防 SSRF 网页抓取与 HTML 转 Markdown 工具
 * - `web_search`：DuckDuckGo 免 Key + Tavily/Brave/SearXNG 联网搜索工具
 * - `/grill-me`：深度访谈斜杠命令
 */

import {
  encodeAskQuestionEnvelope,
  formatAskQuestionSummary,
  normalizeAskQuestionInput,
  parseAskQuestionResponse,
} from "./ask-question-core.js";
import { readWebSearchConfigCached } from "./web-search-config.js";
import { webFetch, webSearch } from "./web-tools-core.js";
import type { AskQuestionAnswer } from "../shared/index.js";

interface PiUiContext {
  input?: (title: string, placeholder?: string, opts?: { signal?: AbortSignal }) => Promise<string | undefined>;
  select?: (title: string, options: string[], opts?: { signal?: AbortSignal }) => Promise<string | undefined>;
  notify?: (message: string, type?: "info" | "warning" | "error") => void;
}

interface PiToolContext {
  ui?: PiUiContext;
  isIdle?: () => boolean;
}

interface PiToolResult {
  content: Array<{ type: "text"; text: string }>;
  details?: Record<string, unknown>;
  isError?: boolean;
}

interface PiExtensionApi {
  registerTool(tool: {
    name: string;
    label: string;
    description: string;
    promptSnippet?: string;
    promptGuidelines?: string[];
    parameters: Record<string, unknown>;
    execute(
      toolCallId: string,
      params: Record<string, unknown>,
      signal: AbortSignal | undefined,
      onUpdate: unknown,
      ctx: PiToolContext,
    ): Promise<PiToolResult>;
  }): void;
  registerCommand(
    name: string,
    options: {
      description: string;
      handler(args: string, ctx: PiToolContext): Promise<void>;
    },
  ): void;
  on(
    name: "context",
    handler: (event: { messages: Array<{ role?: string; content?: unknown }> }) =>
      { messages: Array<{ role?: string; content?: unknown }> } | undefined,
  ): void;
  sendUserMessage(
    content: string,
    options?: { deliverAs?: "steer" | "followUp"; expandPromptTemplates?: boolean },
  ): void;
}

const CUSTOM_OPTION_LABEL = "其他（自定义输入）";

const GRILL_ME_PROMPT_TEMPLATE = (topic: string) =>
  [
    "请进入 /grill-me 深度访谈模式，逐分支与我对齐方案设计，不要直接修改代码或执行写操作。",
    topic ? `本次讨论主题：${topic}` : "本次讨论主题：请先结合当前上下文与仓库了解我的目标。",
    "",
    "执行原则：",
    "1. 如果问题可以通过只读查阅代码、配置或文档自行确定，先用 read/grep/find/ls 查清楚，不要拿已知事实来问我。",
    "2. 每次只沿一个核心设计分支调用 `ask_question` 工具提问（1 到 2 题为宜），为每题提供清晰选项，并把你最推荐的选项标为 `recommended: true`。",
    "3. 根据我的回答继续推进下一个存在依赖关系的决策分支，直到所有关键需求、架构边界与验收标准都达成共识。",
    "4. 全部对齐后，输出一份简洁清晰的设计方案汇总，并询问我是否开始实施。",
  ].join("\n");

export function expandGrillMeUserMessages<T extends { role?: string; content?: unknown }>(
  messages: T[],
): { changed: boolean; messages: T[] } {
  let changed = false;
  const expanded = messages.map((message) => {
    if (message.role !== "user") return message;
    const { content } = message;
    const blocks = Array.isArray(content) ? content : undefined;
    const index = blocks?.findIndex((block) => block?.type === "text") ?? -1;
    const text = blocks ? blocks[index]?.text : content;
    if (
      typeof text !== "string" ||
      !(text === "/grill-me" || text.startsWith("/grill-me ") || text.startsWith("/grill-me\n")) ||
      text.includes("请进入 /grill-me 深度访谈模式")
    ) return message;

    const prompt = GRILL_ME_PROMPT_TEMPLATE(text.slice("/grill-me".length).trim());
    changed = true;
    if (!blocks) return { ...message, content: prompt };
    const copy = blocks.slice();
    copy[index] = { ...blocks[index], text: prompt };
    return { ...message, content: copy };
  });
  return { changed, messages: changed ? expanded : messages };
}

async function runAskQuestionCliFallback(
  payload: ReturnType<typeof normalizeAskQuestionInput>,
  ctx: PiToolContext,
  signal: AbortSignal | undefined,
): Promise<{ cancelled: boolean; answers: AskQuestionAnswer[] }> {
  const ui = ctx.ui;
  if (!ui?.select && !ui?.input) {
    throw new Error("当前运行环境不支持交互式提问");
  }

  const answers: AskQuestionAnswer[] = [];
  for (const question of payload.questions) {
    if (signal?.aborted) return { cancelled: true, answers: [] };
    if (ui.select) {
      const choices = question.options.map((opt) => (opt.recommended ? `（推荐）${opt.label}` : opt.label));
      if (question.multiSelect) {
        const selected = new Set<number>();
        let customText = "";
        while (true) {
          if (signal?.aborted) return { cancelled: true, answers: [] };
          const menu = choices.map((label, index) => `[${selected.has(index) ? "x" : " "}] ${label}`);
          if (question.allowCustom && ui.input) menu.push(CUSTOM_OPTION_LABEL);
          menu.push("完成本题");
          const picked = await ui.select(question.question, menu, { signal });
          if (picked === undefined || signal?.aborted) return { cancelled: true, answers: [] };
          if (picked === "完成本题") {
            if (!selected.size && !customText) continue;
            answers.push({
              id: question.id,
              question: question.question,
              selected: question.options.filter((_, index) => selected.has(index)).map((opt) => opt.label),
              ...(customText ? { customText } : {}),
            });
            break;
          }
          if (picked === CUSTOM_OPTION_LABEL && ui.input) {
            const custom = await ui.input(question.question, "请输入自定义回答", { signal });
            if (custom !== undefined) customText = custom.trim();
            continue;
          }
          const index = menu.indexOf(picked);
          if (index < 0) return { cancelled: true, answers: [] };
          if (selected.has(index)) selected.delete(index);
          else selected.add(index);
        }
        continue;
      }
      if (question.allowCustom) choices.push(CUSTOM_OPTION_LABEL);
      const picked = await ui.select(question.question, choices, { signal });
      if (picked === undefined) {
        return { cancelled: true, answers: [] };
      }
      if (picked === CUSTOM_OPTION_LABEL && ui.input) {
        const custom = await ui.input(question.question, "请输入自定义回答", { signal });
        if (custom === undefined || !custom.trim()) {
          return { cancelled: true, answers: [] };
        }
        answers.push({
          id: question.id,
          question: question.question,
          selected: [],
          customText: custom.trim(),
        });
      } else {
        const matchedIdx = choices.indexOf(picked);
        const label = matchedIdx >= 0 && matchedIdx < question.options.length ? question.options[matchedIdx]!.label : picked;
        answers.push({
          id: question.id,
          question: question.question,
          selected: [label],
        });
      }
    } else if (ui.input) {
      const typed = await ui.input(question.question, question.options.map((o) => o.label).join(" / "), { signal });
      if (typed === undefined || !typed.trim()) {
        return { cancelled: true, answers: [] };
      }
      answers.push({
        id: question.id,
        question: question.question,
        selected: [],
        customText: typed.trim(),
      });
    }
  }
  return { cancelled: false, answers };
}

export default function registerWebUiTools(pi: PiExtensionApi): void {
  pi.on("context", (event) => {
    const res = expandGrillMeUserMessages(event.messages);
    return res.changed ? { messages: res.messages } : undefined;
  });

  pi.registerTool({
    name: "ask_question",
    label: "结构化提问",
    description:
      "向用户发起结构化选择题提问（支持单选、多选、推荐项徽标与自定义输入）。适用于澄清关键需求歧义或执行 /grill-me 深度访谈。",
    promptSnippet: "Ask the user structured single/multi-choice clarifying questions with recommended options",
    promptGuidelines: [
      "Use ask_question only when key requirements or design trade-offs are ambiguous, or during /grill-me interviews.",
      "Inspect existing files and code first instead of asking questions you can answer by reading the repo.",
      "Keep each call focused (1-2 tightly related questions) and mark your recommended option with recommended: true.",
    ],
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["questions"],
      properties: {
        title: {
          type: "string",
          description: "简短的提问标题（例如「确认架构方案」）",
        },
        mode: {
          type: "string",
          enum: ["ask", "grill"],
          description: "常规澄清用 ask，/grill-me 访谈用 grill",
        },
        questions: {
          type: "array",
          minItems: 1,
          maxItems: 5,
          description: "问题列表（建议每次 1-2 题）",
          items: {
            type: "object",
            additionalProperties: false,
            required: ["question", "options"],
            properties: {
              id: { type: "string", description: "可选题目 ID" },
              question: { type: "string", description: "清晰简洁的问题内容" },
              description: { type: "string", description: "可选补充说明" },
              multiSelect: { type: "boolean", description: "是否允许多选，默认 false" },
              allowCustom: { type: "boolean", description: "是否允许用户填写其他自定义答案，默认 true" },
              recommendedIndex: { type: "integer", description: "可选推荐选项下标（从 0 开始）" },
              options: {
                type: "array",
                minItems: 2,
                maxItems: 8,
                description: "候选选项列表",
                items: {
                  anyOf: [
                    { type: "string" },
                    {
                      type: "object",
                      additionalProperties: false,
                      required: ["label"],
                      properties: {
                        label: { type: "string", description: "选项文案" },
                        description: { type: "string", description: "可选简短说明" },
                        recommended: { type: "boolean", description: "是否为推荐选项" },
                      },
                    },
                  ],
                },
              },
            },
          },
        },
      },
    },
    async execute(_toolCallId, params, signal, _onUpdate, ctx) {
      let payload;
      try {
        payload = normalizeAskQuestionInput(params);
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: err instanceof Error ? err.message : "提问参数无效" }],
        };
      }

      const isWebUi = Boolean(process.env.PI_WEBUI_SESSION_ID);
      let outcome: { cancelled: boolean; answers: AskQuestionAnswer[] };

      if (isWebUi && typeof ctx.ui?.input === "function") {
        const envelope = encodeAskQuestionEnvelope(payload);
        const rawValue = await ctx.ui.input(payload.title, envelope, { signal });
        outcome = parseAskQuestionResponse(rawValue, payload);
      } else {
        try {
          outcome = await runAskQuestionCliFallback(payload, ctx, signal);
        } catch (err) {
          return {
            isError: true,
            content: [{ type: "text", text: err instanceof Error ? err.message : "无法向用户发起提问" }],
          };
        }
      }

      const summary = formatAskQuestionSummary(payload, outcome.answers, outcome.cancelled);
      return {
        content: [{ type: "text", text: summary }],
        details: {
          kind: "askQuestion",
          title: payload.title,
          mode: payload.mode ?? "ask",
          questions: payload.questions,
          answers: outcome.answers,
          cancelled: outcome.cancelled,
        },
      };
    },
  });

  pi.registerTool({
    name: "web_fetch",
    label: "读取网页",
    description: "安全抓取单个公网 HTTP/HTTPS 网页并转换为干净的 Markdown 正文（内置 SSRF 防护与体积/长度限制）。",
    promptSnippet: "Fetch a public HTTP/HTTPS webpage and convert HTML to clean truncated Markdown",
    promptGuidelines: [
      "Use web_fetch to read a specific public documentation page or article URL.",
      "Do not pass localhost, loopback, or private network URLs to web_fetch.",
    ],
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["url"],
      properties: {
        url: { type: "string", description: "要抓取的公网 http:// 或 https:// 网页 URL" },
        maxChars: {
          type: "integer",
          minimum: 1000,
          maximum: 40000,
          description: "返回正文的最大字符数（默认 16000）",
        },
      },
    },
    async execute(_toolCallId, params, signal) {
      const url = typeof params.url === "string" ? params.url : "";
      const maxChars = typeof params.maxChars === "number" ? params.maxChars : undefined;
      try {
        const result = await webFetch({ url, maxChars }, { signal });
        const headerLines = [
          `来源：${result.finalUrl}`,
          result.title ? `标题：${result.title}` : null,
          `状态：HTTP ${result.status}（${result.contentType}）`,
        ].filter(Boolean);
        return {
          content: [{ type: "text", text: `${headerLines.join("\n")}\n\n${result.text}` }],
          details: {
            url: result.url,
            finalUrl: result.finalUrl,
            status: result.status,
            contentType: result.contentType,
            title: result.title,
            truncated: result.truncated,
            totalChars: result.totalChars,
          },
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: `抓取网页失败：${err instanceof Error ? err.message : String(err)}` }],
        };
      }
    },
  });

  pi.registerTool({
    name: "web_search",
    label: "联网搜索",
    description: "通过关键词进行联网搜索，返回标题、链接与摘要（默认免 Key DuckDuckGo，若已配置 Tavily/Brave/SearXNG 自动优先使用）。",
    promptSnippet: "Search the web and return concise titles, URLs, and snippets",
    promptGuidelines: [
      "Use web_search for up-to-date docs, versions, or external facts not present in the local workspace.",
      "Follow up with web_fetch when you need full content from a specific result URL.",
    ],
    parameters: {
      type: "object",
      additionalProperties: false,
      required: ["query"],
      properties: {
        query: { type: "string", description: "搜索关键词" },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 10,
          description: "返回结果条数（默认 5，最多 10）",
        },
      },
    },
    async execute(_toolCallId, params, signal) {
      const query = typeof params.query === "string" ? params.query : "";
      const limit = typeof params.limit === "number" ? params.limit : undefined;
      const agentDir = process.env.PI_WEBUI_AGENT_DIR;
      const config = agentDir ? readWebSearchConfigCached(agentDir) : { provider: "auto" as const };
      try {
        const result = await webSearch({ query, limit }, config, { signal });
        return {
          content: [{ type: "text", text: result.markdown }],
          details: {
            provider: result.provider,
            query: result.query,
            count: result.results.length,
            results: result.results,
          },
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: "text", text: `联网搜索失败：${err instanceof Error ? err.message : String(err)}` }],
        };
      }
    },
  });

  pi.registerCommand("grill-me", {
    description: "深度访谈对齐方案：先查代码再逐分支用问答卡提问并给出推荐项",
    async handler(args, ctx) {
      const topic = args.trim();
      const displayText = topic ? `/grill-me ${topic}` : "/grill-me";
      const idle = ctx.isIdle?.() ?? true;
      pi.sendUserMessage(
        displayText,
        idle ? { expandPromptTemplates: false } : { deliverAs: "followUp", expandPromptTemplates: false },
      );
    },
  });
}
