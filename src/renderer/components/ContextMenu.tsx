import { useEffectEvent, useLayoutEffect, useRef, type MouseEvent as ReactMouseEvent, type ReactNode } from "react";

export type MenuPoint = { x: number; y: number };

export function menuPoint(event: ReactMouseEvent | MouseEvent): MenuPoint {
  event.preventDefault();
  if (event.clientX || event.clientY) return { x: event.clientX, y: event.clientY };
  const box = (event.target as Element).getBoundingClientRect();
  return { x: box.left, y: box.bottom };
}

export function ContextMenu({ point, label, onClose, onEscape, children, editor }: {
  editor?: HTMLElement;
  point: MenuPoint | HTMLButtonElement;
  label: string;
  onClose: () => void;
  onEscape: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const close = useEffectEvent(onClose);
  const restoreFocus = useEffectEvent(onEscape);

  useLayoutEffect(() => {
    const popup = ref.current!;
    // Manual popovers survive the pointerup of the opening macOS right click.
    popup.showPopover?.();
    const { offsetWidth: width, offsetHeight: height } = popup;
    const fit = (p: number, size: number, limit: number) =>
      Math.max(6, Math.min(limit - size - 6, p + size + 6 > limit ? p - size : p));
    if (point instanceof HTMLButtonElement) {
      const box = point.getBoundingClientRect();
      const below = box.bottom + 6;
      const top = below + height + 6 <= innerHeight ? below : box.top - height - 6;
      popup.style.left = Math.max(6, Math.min(box.left, innerWidth - width - 6)) + "px";
      popup.style.top = Math.max(6, top) + "px";
    } else {
      popup.style.left = fit(point.x, width, window.innerWidth) + "px";
      popup.style.top = fit(point.y, height, window.innerHeight) + "px";
    }
    // Keep inline editors alive. Some fields save and unmount on blur.
    if (!editor) popup.querySelector<HTMLButtonElement>("button:enabled")?.focus({ preventScroll: true });

    const dismissOutside = (event: Event) => {
      if (event.type === "focusin" && event.target === editor) return;
      if (point instanceof HTMLButtonElement && event.target instanceof Node && point.contains(event.target)
        && (event.type === "pointerdown" || event.type === "focusin")) return;
      if (!(event.target instanceof Node) || !popup.contains(event.target)) close();
    };
    const listeners = new AbortController();
    const { signal } = listeners;
    // Escape must reach the menu before the player bar's document capture listener.
    window.addEventListener("keydown", event => {
      if (event.isComposing || event.defaultPrevented) return;
      if (event.key !== "Escape") {
        if (editor && event.target === editor) close();
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      close();
      restoreFocus();
    }, { capture: true, signal });
    document.addEventListener("pointerdown", dismissOutside, { signal });
    document.addEventListener("focusin", dismissOutside, { signal });
    if (point instanceof HTMLButtonElement) document.addEventListener("scroll", dismissOutside, { capture: true, signal });
    window.addEventListener("resize", close, { signal });
    window.addEventListener("blur", close, { signal });
    window.addEventListener("wheel", dismissOutside, { passive: true, signal });
    return () => listeners.abort();
  }, [point, editor]);

  return <div className="context-menu" ref={ref} role="menu" aria-label={label}
    data-back-popover={point instanceof HTMLButtonElement || undefined}
    popover={typeof HTMLElement.prototype.showPopover === "function" ? "manual" : undefined}
    onMouseDown={editor ? event => event.preventDefault() : undefined}
    onContextMenu={event => event.preventDefault()}
    onClick={event => {
      if (event.target instanceof Element && event.target.closest("button:enabled")) {
        // A dialog opened by this choice restores focus to the persistent trigger.
        if (point instanceof HTMLButtonElement) point.focus({ preventScroll: true });
        onClose();
      }
    }}
    onKeyDown={event => {
      event.stopPropagation();
      if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
      event.preventDefault();
      const items = Array.from(event.currentTarget.querySelectorAll("button:enabled")) as HTMLButtonElement[];
      const i = items.indexOf(document.activeElement as HTMLButtonElement);
      const next = event.key === "Home" ? 0 : event.key === "End" ? items.length - 1
        : (i + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
      items[next]?.focus({ preventScroll: true });
      items[next]?.scrollIntoView?.({ block: "nearest" });
    }}>
    {children}
  </div>;
}
