import { useLayoutEffect, useRef, useState } from "react";

// Pace presentation only. Copy, recovery and session history always use the original text.
export function usePacedText(text: string, streaming: boolean) {
  const [visible, setVisible] = useState(streaming ? "" : text);
  const state = useRef({
    target: visible,
    cursor: visible.length,
    frame: 0,
    last: 0,
    start: 0,
    lastPacket: 0,
    interval: 245,
    rate: 0,
    live: streaming,
  });
  useLayoutEffect(() => {
    const s = state.current;
    return () => {
      cancelAnimationFrame(s.frame);
      s.frame = 0;
    };
  }, []);
  useLayoutEffect(() => {
    const s = state.current;
    const now = performance.now();
    const append = text.startsWith(s.target);
    const grew = text.length > s.target.length;
    s.target = text;
    s.live ||= streaming;
    const finish = () => {
      cancelAnimationFrame(s.frame);
      s.frame = 0;
      s.cursor = s.target.length;
      setVisible(s.target);
    };
    if (!s.live || !append || document.hidden || matchMedia("(prefers-reduced-motion: reduce)").matches) {
      finish();
      s.live = streaming;
      return;
    }
    if (grew) {
      if (s.lastPacket) s.interval = s.interval * 0.65 + Math.min(400, now - s.lastPacket) * 0.35;
      s.lastPacket = now;
      s.start = now;
      const windowMs = Math.min(360, Math.max(92, s.interval * 1.12));
      s.rate = Math.max(0.034, (text.length - s.cursor) / windowMs);
    }
    if (!streaming) s.live = false;
    if (s.frame || s.cursor >= text.length) return;
    s.last = now;
    const tick = (time: number) => {
      s.frame = 0;
      s.cursor += Math.max(0, time - s.last) * s.rate;
      s.last = time;
      if (s.cursor >= s.target.length || time - s.start >= 360 || document.hidden) {
        finish();
        return;
      }
      let end = Math.floor(s.cursor);
      // Never split a UTF-16 pair. Reveal the first character without waiting for a packet.
      if (end === 0) end = 1;
      if (/[\uD800-\uDBFF]/.test(s.target[end - 1])) end++;
      setVisible(s.target.slice(0, end));
      s.frame = requestAnimationFrame(tick);
    };
    s.frame = requestAnimationFrame(tick);
  }, [text, streaming]);
  return text.startsWith(visible) ? visible : text;
}
