import { useRef, useId, type ReactNode } from "react";

export function ActionMenu({ label, children }: { label: string; children: ReactNode }) {
  const id = useId(),
    button = useRef<HTMLButtonElement>(null),
    menu = useRef<HTMLDivElement>(null);
  function place() {
    const anchor = button.current,
      node = menu.current;
    if (!anchor || !node || !node.matches(":popover-open")) return;
    const box = anchor.getBoundingClientRect();
    node.style.left =
      Math.max(8, Math.min(innerWidth - node.offsetWidth - 8, box.right - node.offsetWidth)) + "px";
    node.style.top =
      Math.max(
        8,
        box.bottom + node.offsetHeight + 12 <= innerHeight ? box.bottom + 4 : box.top - node.offsetHeight - 4,
      ) + "px";
  }
  return (
    <>
      <button
        className="action-trigger"
        type="button"
        ref={button}
        aria-label={label}
        title={label}
        aria-expanded="false"
        aria-controls={id}
        popoverTarget={id}
        onClick={(e) => {
          e.preventDefault();
          const node = menu.current!;
          node.togglePopover();
          place();
          if (node.matches(":popover-open"))
            node.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus({ preventScroll: true });
        }}
      >
        •••
      </button>
      <div
        className="action-list"
        role="group"
        aria-label={label}
        id={id}
        ref={menu}
        popover="auto"
        onToggle={() => {
          button.current?.setAttribute("aria-expanded", String(!!menu.current?.matches(":popover-open")));
          place();
        }}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.stopPropagation();
            e.preventDefault();
            menu.current?.hidePopover();
            button.current?.focus({ preventScroll: true });
          }
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            const options = Array.from(
              e.currentTarget.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"),
            );
            options[
              (options.indexOf(document.activeElement as HTMLButtonElement) +
                (e.key === "ArrowUp" ? -1 : 1) +
                options.length) %
                options.length
            ]?.focus();
          }
        }}
        onBlur={(e) => {
          if (
            e.relatedTarget &&
            !e.currentTarget.contains(e.relatedTarget) &&
            e.relatedTarget !== button.current
          )
            menu.current?.hidePopover();
        }}
        onClick={(e) => {
          if ((e.target as HTMLElement).closest("button")) {
            button.current?.focus({ preventScroll: true });
            menu.current?.hidePopover();
          }
        }}
      >
        {children}
      </div>
    </>
  );
}
