"use client";

import type { PendingAttachment } from "../../state/AppProvider";
import { IconClose } from "../ui/Icons";
import { formatFileSize, getFileBadge } from "./uploadedFiles";

export interface AttachmentStripProps {
  items: PendingAttachment[];
  onRemove: (id: string) => void;
  onRetry?: (item: Extract<PendingAttachment, { kind: "file" }>) => void;
}

function toImageSrc(data: string, mimeType: string): string {
  if (data.startsWith("data:")) return data;
  return `data:${mimeType};base64,${data}`;
}

export function AttachmentStrip({ items, onRemove, onRetry }: AttachmentStripProps) {
  if (items.length === 0) return null;

  return (
    <div className="composer-attachments" role="list" aria-label="待发送附件">
      {items.map((item) => {
        if (item.kind === "image") {
          return (
            <div key={item.id} className="attachment-chip" role="listitem">
              <img
                className="attachment-thumb"
                src={toImageSrc(item.attachment.data, item.attachment.mimeType)}
                alt={item.name}
              />
              <span className="attachment-name" title={item.name}>
                {item.name}
              </span>
              <button
                type="button"
                className="attachment-remove"
                aria-label={`移除 ${item.name}`}
                onClick={() => onRemove(item.id)}
              >
                <IconClose width={12} height={12} />
              </button>
            </div>
          );
        }

        const badge = getFileBadge(item.name);
        const meta =
          item.status === "uploading"
            ? `上传中 ${item.progress}%`
            : item.status === "error"
              ? item.error || "上传失败"
              : formatFileSize(item.sizeBytes);

        return (
          <div
            key={item.id}
            className={`attachment-chip is-file${item.status === "error" ? " is-error" : ""}${item.status === "uploading" ? " is-uploading" : ""}`}
            role="listitem"
          >
            <span className="attachment-ext mono" aria-hidden="true">
              {badge}
            </span>
            <span className="attachment-file-info">
              <span className="attachment-name" title={item.name}>
                {item.name}
              </span>
              <span className="attachment-meta tnum" title={meta}>
                {meta}
              </span>
            </span>
            {item.status === "error" && item.file && onRetry && (
              <button
                type="button"
                className="attachment-retry"
                aria-label={`重试上传 ${item.name}`}
                onClick={() => onRetry(item)}
              >
                重试
              </button>
            )}
            <button
              type="button"
              className="attachment-remove"
              aria-label={`移除 ${item.name}`}
              onClick={() => onRemove(item.id)}
            >
              <IconClose width={12} height={12} />
            </button>
          </div>
        );
      })}
    </div>
  );
}

export default AttachmentStrip;
