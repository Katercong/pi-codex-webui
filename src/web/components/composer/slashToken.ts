/**
 * 输入框内联斜杠命令令牌（Slash Command Token）纯逻辑。
 * 零 DOM 依赖，支持：插入保护、局部编辑对账（内部修改自动退化为普通文本）、
 * 尾部 Backspace / 头部 Delete 整块原子删除，以及用户消息前导指令识别。
 */

export interface SlashTokenRange {
  start: number;
  end: number;
  name: string;
  raw: string;
}

const LEADING_COMMAND_RE = /^(\s*)(\/[A-Za-z][A-Za-z0-9_:-]*)(?=\s|$)([\s\S]*)$/;

export function isValidTokenBoundary(text: string, start: number, end: number): boolean {
  const beforeOk = start === 0 || /\s/.test(text[start - 1] ?? "");
  const afterOk = end === text.length || /\s/.test(text[end] ?? "");
  return beforeOk && afterOk;
}

/**
 * 将补全选中的 /command 作为受保护令牌插入指定区间。
 * 若紧邻后方已存在空格，不重复插入双空格，仅把光标移至空格后。
 */
export function insertSlashToken(
  prevText: string,
  replaceStart: number,
  replaceEnd: number,
  name: string,
  prevTokens: readonly SlashTokenRange[],
): { text: string; caret: number; tokens: SlashTokenRange[] } {
  const raw = `/${name}`;
  const before = prevText.slice(0, replaceStart);
  const after = prevText.slice(replaceEnd);
  const hasTrailingSpace = after.startsWith(" ");
  const inserted = hasTrailingSpace ? raw : `${raw} `;
  const nextText = `${before}${inserted}${after}`;
  const delta = inserted.length - (replaceEnd - replaceStart);
  const caret = hasTrailingSpace ? replaceStart + raw.length + 1 : replaceStart + inserted.length;

  const kept: SlashTokenRange[] = [];
  for (const tok of prevTokens) {
    if (tok.end <= replaceStart) {
      if (nextText.slice(tok.start, tok.end) === tok.raw && isValidTokenBoundary(nextText, tok.start, tok.end)) {
        kept.push(tok);
      }
      continue;
    }
    if (tok.start >= replaceEnd) {
      const s = tok.start + delta;
      const e = tok.end + delta;
      if (nextText.slice(s, e) === tok.raw && isValidTokenBoundary(nextText, s, e)) {
        kept.push({ ...tok, start: s, end: e });
      }
    }
  }

  if (isValidTokenBoundary(nextText, replaceStart, replaceStart + raw.length)) {
    kept.push({ start: replaceStart, end: replaceStart + raw.length, name, raw });
  }
  kept.sort((a, b) => a.start - b.start);
  return { text: nextText, caret, tokens: kept };
}

/**
 * 通过最小公共前缀/后缀 diff 对账既有令牌：
 * - 令牌之前的编辑：同步平移；
 * - 令牌之后的编辑：原地保留（但若破坏空白边界如 `/planx` 则立即退化）；
 * - 触及令牌内部：立即移除保护（退化为普通文本）。
 */
export function reconcileSlashTokens(
  prevText: string,
  nextText: string,
  prevTokens: readonly SlashTokenRange[],
): SlashTokenRange[] {
  if (prevTokens.length === 0 || nextText.length === 0) return [];
  if (prevText === nextText) {
    return prevTokens.filter(
      (tok) => nextText.slice(tok.start, tok.end) === tok.raw && isValidTokenBoundary(nextText, tok.start, tok.end),
    );
  }

  const minLen = Math.min(prevText.length, nextText.length);
  let pref = 0;
  while (pref < minLen && prevText[pref] === nextText[pref]) {
    pref += 1;
  }

  let suff = 0;
  const maxSuff = minLen - pref;
  while (
    suff < maxSuff &&
    prevText[prevText.length - 1 - suff] === nextText[nextText.length - 1 - suff]
  ) {
    suff += 1;
  }

  const prevChangeEnd = prevText.length - suff;
  const nextChangeEnd = nextText.length - suff;
  const delta = nextChangeEnd - prevChangeEnd;

  const nextTokens: SlashTokenRange[] = [];
  for (const tok of prevTokens) {
    if (prevChangeEnd <= tok.start) {
      const s = tok.start + delta;
      const e = tok.end + delta;
      if (s >= 0 && e <= nextText.length && nextText.slice(s, e) === tok.raw && isValidTokenBoundary(nextText, s, e)) {
        nextTokens.push({ ...tok, start: s, end: e });
      }
      continue;
    }
    if (pref >= tok.end) {
      if (nextText.slice(tok.start, tok.end) === tok.raw && isValidTokenBoundary(nextText, tok.start, tok.end)) {
        nextTokens.push(tok);
      }
    }
    // 其余情况说明编辑触及了令牌内部或边界，直接丢弃保护以退化为普通文本
  }

  return nextTokens;
}

/**
 * 尾部 Backspace / 头部 Delete 原子删除整块指令令牌。
 * 仅在折叠光标（无选区）且恰好贴合令牌边界时触发；位于令牌内部返回 null 以交回默认编辑并退化。
 */
export function applyAtomicTokenDelete(
  text: string,
  caretStart: number,
  caretEnd: number,
  key: "Backspace" | "Delete",
  tokens: readonly SlashTokenRange[],
): { text: string; caret: number; tokens: SlashTokenRange[] } | null {
  if (caretStart !== caretEnd || tokens.length === 0) return null;
  const target = tokens.find((tok) => (key === "Backspace" ? caretStart === tok.end : caretStart === tok.start));
  if (!target) return null;

  const delStart = target.start;
  let delEnd = target.end;
  if (delStart === 0 && text[delEnd] === " ") {
    delEnd += 1;
  } else if (delStart > 0 && text[delStart - 1] === " " && text[delEnd] === " ") {
    delEnd += 1;
  }

  const nextText = text.slice(0, delStart) + text.slice(delEnd);
  const removedLen = delEnd - delStart;
  const nextTokens: SlashTokenRange[] = [];
  for (const tok of tokens) {
    if (tok === target) continue;
    if (tok.end <= delStart) {
      nextTokens.push(tok);
    } else if (tok.start >= delEnd) {
      nextTokens.push({ ...tok, start: tok.start - removedLen, end: tok.end - removedLen });
    }
  }
  return { text: nextText, caret: delStart, tokens: nextTokens };
}

/**
 * 识别文本前导斜杠指令（如 `/plan`、`/grill-me`、`/skill:foo`）。
 * 严格要求 `/` 后紧跟字母且内部不含 `/`，避免误判 `/Users/foo/bar` 或 `/api/health` 等路径。
 */
export function detectLeadingSlashCommand(
  text: string,
): { prefix: string; command: string; rest: string } | null {
  const match = LEADING_COMMAND_RE.exec(text);
  if (!match) return null;
  return {
    prefix: match[1] ?? "",
    command: match[2]!,
    rest: match[3] ?? "",
  };
}

/**
 * 外部回填（如 /rewind）将空输入框填入含已知命令的文本时，自动恢复对应的高亮令牌。
 */
export function extractKnownLeadingToken(
  text: string,
  knownNames: ReadonlySet<string>,
): SlashTokenRange[] {
  const detected = detectLeadingSlashCommand(text);
  if (!detected) return [];
  const name = detected.command.slice(1);
  if (!knownNames.has(name)) return [];
  const start = detected.prefix.length;
  const end = start + detected.command.length;
  return [{ start, end, name, raw: detected.command }];
}
