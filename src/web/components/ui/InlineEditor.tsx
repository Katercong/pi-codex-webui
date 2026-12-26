import { useLayoutEffect, useRef, type ReactNode } from "react";

// Animate the space left by the editor, without retaining stale inputs or duplicate IDs.
export function InlineEditor({ children }: { children: ReactNode }) {
  const slot = useRef<HTMLDivElement>(null);
  const height = useRef(0);
  const open = !!children;
  useLayoutEffect(() => {
    const node = slot.current;
    if (!node) return;
    if (open) {
      const measure = () => {
        height.current = node.offsetHeight;
      };
      measure();
      const observer = new ResizeObserver(measure);
      observer.observe(node);
      return () => observer.disconnect();
    }
    // Skip the outgoing animation when another editor needs the space immediately.
    if (node.closest(".modal-body")?.querySelector(".inline-edit")) {
      height.current = 0;
      return;
    }
    if (height.current > 0 && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
      const animation = node.animate([{ height: height.current + "px" }, { height: "0px" }], {
        duration: 170,
        easing: "ease-out",
      });
      height.current = 0;
      return () => animation.cancel();
    }
  }, [open]);
  return <div ref={slot}>{children}</div>;
}
