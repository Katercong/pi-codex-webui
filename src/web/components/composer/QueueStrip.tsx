"use client";

import type { QueueEntry } from "../../state/AppProvider";

export interface QueueStripProps {
  items: QueueEntry[];
  onClear: () => void;
}

export function QueueStrip({ items, onClear }: QueueStripProps) {
  if (items.length === 0) return null;

  return (
    <div className="queue-strip" aria-label="待发送队列">
      <div className="queue-strip-head">
        <span className="queue-strip-title">
          待发送队列 (<span className="tnum">{items.length}</span>)
        </span>
        <button type="button" className="queue-clear-btn" onClick={onClear}>
          清空并回填
        </button>
      </div>
      <div className="queue-strip-list">
        {items.map((item) => (
          <div key={item.id} className="queue-strip-item">
            <span className={`queue-kind-tag ${item.kind === "steer" ? "is-steer" : "is-follow"}`}>
              {item.kind === "steer" ? "插话引导" : "排队下条"}
            </span>
            <span className="queue-item-text" title={item.text}>
              {item.text}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
}

export default QueueStrip;
