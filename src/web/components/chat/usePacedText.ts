import { useLayoutEffect, useRef, useState } from "react";

// Pace presentation only. Copy, recovery and session history always use the original text.
export function usePacedText(text: string, streaming: boolean, paceOnMount = false) {
  const [visible, setVisible] = useState(streaming || paceOnMount ? "" : text);
  const state = useRef({
    target: visible,
    cursor: visible.length,
    last: 0,
    lastPacket: 0,
    interval: 245,
    rate: 0,
    live: streaming || paceOnMount,
  });
  useLayoutEffect(() => {
    const s = state.current;
    const now = performance.now();
    const changed = text !== s.target;
    const continuous = text.startsWith(s.target) || text.startsWith(visible);
    const caughtUp = s.cursor >= s.target.length;
    s.live ||= streaming || (paceOnMount && !s.target);
    s.target = text;
    let frame = 0;
    const motion = matchMedia("(prefers-reduced-motion: reduce)");
    const finish = () => {
      cancelAnimationFrame(frame);
      s.cursor = text.length;
      s.live = streaming;
      setVisible(text);
    };
    if (!s.live || !continuous || document.hidden || motion.matches || s.cursor >= text.length) {
      finish();
      return;
    }
    if (changed) {
      if (s.lastPacket) s.interval = s.interval * 0.65 + Math.min(400, now - s.lastPacket) * 0.35;
      s.lastPacket = now;
      const remaining = text.length - s.cursor;
      const cadence = Math.min(320, Math.max(120, s.interval * 1.12));
      const windowMs = Math.min(1600, cadence + Math.sqrt(Math.max(0, remaining - 32)) * 24);
      s.rate = Math.max(0.12, remaining / windowMs);
    }
    if (caughtUp) s.last = now;
    const tick = (time: number) => {
      s.cursor += Math.max(0, time - s.last) * s.rate;
      s.last = Math.max(time, s.last);
      let end = Math.max(1, Math.floor(s.cursor));
      if (/[\uD800-\uDBFF]/.test(text[end - 1])) end++;
      if (end >= text.length || document.hidden || motion.matches) return finish();
      setVisible(text.slice(0, end));
      frame = requestAnimationFrame(tick);
    };
    const checkMotion = () => {
      if (document.hidden || motion.matches) finish();
    };
    document.addEventListener("visibilitychange", checkMotion);
    motion.addEventListener("change", checkMotion);
    frame = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(frame);
      document.removeEventListener("visibilitychange", checkMotion);
      motion.removeEventListener("change", checkMotion);
    };
  }, [text, streaming, paceOnMount]);
  return text.startsWith(visible) ? visible : text;
}
