export function isSafeRelativePath(rel: string): boolean {
  if (!rel || rel.includes("\0") || rel.startsWith("/") || /^[A-Za-z]:/.test(rel)) return false;
  return !rel.split("/").some((seg) => seg === "..");
}
