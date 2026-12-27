import type { AssistantMessage, ChatMessage } from "../../shared/index.js";

// Messages and nested tool arguments are JSON values. Object key order is immaterial.
function equal(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a)) return Array.isArray(b) && a.length === b.length && a.every((v, i) => equal(v, b[i]));
  if (Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every(
      (k) =>
        Object.hasOwn(b, k) && equal((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]),
    )
  );
}

export function chatMessagesEqual(a: ChatMessage, b: ChatMessage): boolean {
  return equal(a, b);
}

export function reuseUnchangedMessages(prev: ChatMessage[], next: ChatMessage[]): ChatMessage[] {
  const key = (m: ChatMessage) => ("entryId" in m && m.entryId) || m.id;
  const previous = new Map(prev.map((m) => [key(m), m]));
  const result = next.map((m) => {
    const old = previous.get(key(m));
    return old && chatMessagesEqual(old, m) ? old : m;
  });
  return prev.length === result.length && result.every((m, i) => prev[i] === m) ? prev : result;
}

export function stepsEqual(a?: AssistantMessage[], b?: AssistantMessage[]) {
  return a === b || !!(a && b && a.length === b.length && a.every((step, i) => step === b[i]));
}
