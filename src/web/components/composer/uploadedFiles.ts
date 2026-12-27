import type { UploadedFileItem } from "@shared/index";

export const UPLOAD_BLOCK_HEADER = "[已上传文件]";

export interface ParsedUploadedFile {
  name: string;
  sizeLabel: string;
  mimeType: string;
  path: string;
  sessionId: string;
  uploadId: string;
}

export function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function getFileBadge(name: string): string {
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return "FILE";
  const ext = name.slice(dot + 1).replace(/[^A-Za-z0-9]/g, "").toUpperCase();
  if (!ext) return "FILE";
  return ext.length > 5 ? ext.slice(0, 5) : ext;
}

export function formatUploadedFilesPrefix(files: UploadedFileItem[]): string {
  const lines = files.map(
    (file) => `- ${file.name} | ${formatFileSize(file.sizeBytes)} | ${file.mimeType} | ${file.path}`,
  );
  return `${UPLOAD_BLOCK_HEADER}\n${lines.join("\n")}`;
}

export function parseUploadedFilesFromMessage(text: string): {
  files: ParsedUploadedFile[];
  bodyText: string;
} {
  if (!text.startsWith(`${UPLOAD_BLOCK_HEADER}\n`)) {
    return { files: [], bodyText: text };
  }
  const lines = text.split(/\r?\n/);
  const files: ParsedUploadedFile[] = [];
  let idx = 1;

  while (idx < lines.length) {
    const line = lines[idx]!;
    if (!line.startsWith("- ")) break;
    const parts = line.slice(2).split(" | ");
    if (parts.length < 4) break;
    const filePath = parts.slice(3).join(" | ").trim();
    const match = /[/\\]uploads[/\\]([A-Za-z0-9._-]+)[/\\]([^/\\]+)$/.exec(filePath);
    if (!match) break;
    files.push({
      name: parts[0]!.trim(),
      sizeLabel: parts[1]!.trim(),
      mimeType: parts[2]!.trim(),
      path: filePath,
      sessionId: match[1]!,
      uploadId: match[2]!,
    });
    idx += 1;
  }

  if (files.length === 0) {
    return { files: [], bodyText: text };
  }

  while (idx < lines.length && lines[idx] === "") idx += 1;
  return {
    files,
    bodyText: lines.slice(idx).join("\n"),
  };
}
