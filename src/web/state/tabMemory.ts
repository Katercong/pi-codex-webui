// Tab-scoped UI preferences. Never serialize attachments or replay a message.
export function recall(key: string) {
  try {
    return sessionStorage.getItem("pi.ui." + key) ?? "";
  } catch {
    return "";
  }
}
export function remember(key: string, value: string) {
  try {
    if (value) sessionStorage.setItem("pi.ui." + key, value);
    else sessionStorage.removeItem("pi.ui." + key);
  } catch {
    /* Storage may be disabled or full. */
  }
}
