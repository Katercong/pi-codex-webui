"use client";

import type { PendingAttachment } from "../../state/AppProvider";
import { IconClose } from "../ui/Icons";

export interface AttachmentStripProps {
  items: PendingAttachment[];
  onRemove: (id: string) => void;
}

function toImageSrc(data: string, mimeType: string): string {
  if (data.startsWith("data:")) return data;
  return `data:${mimeType};base64,${data}`;
}

export function AttachmentStrip({ items, onRemove }: AttachmentStripProps) {
  if (items.length === 0) return null;

  return (
    <div className="composer-attachments" role="list" aria-label="待发送图片附件">
      {items.map((item) => (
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
      ))}
    </div>
  );
}

export default AttachmentStrip;
