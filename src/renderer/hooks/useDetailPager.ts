import { startTransition, useEffect, useEffectEvent, useLayoutEffect, useState, type RefObject } from "react";

export interface TabTurn {
  strip: HTMLElement;
  prepared?: boolean;
  marker: HTMLElement;
  markerStyle(progress: number): { transform: string };
  valid(): boolean;
  preview(show: boolean): void;
  select(): void;
}

// A located work can sit above another work, with a different selection.
// Resolve a gesture only against the library that was touched.
const pagers = new WeakMap<HTMLElement, (step: number) => TabTurn | undefined>();

export function detailTurn(library: HTMLElement, startY: number, direction: 1 | -1) {
  const tabs = library.querySelector<HTMLElement>('[role="tablist"]');
  // Use the sticky header's actual position. Side margins and the space below
  // a short list belong to the same page as the rows.
  if (direction === 1 && (!tabs || startY < tabs.getBoundingClientRect().top)) return "back";
  return pagers.get(library)?.(-direction) ?? (direction === 1 ? "back" : "stop");
}

export function useDetailPager<T extends string>(
  library: RefObject<HTMLElement | null>, tabs: readonly { id: T }[], active: T | undefined, select: (tab: T) => void,
  retain: boolean,
) {
  const [preview, setPreview] = useState<{ id: T; step: number; top: number; height: number }>();
  const [prepared, setPrepared] = useState<T[]>(() => retain && active ? [active] : []);
  if (retain && active && !prepared.includes(active)) setPrepared([...prepared, active]);
  const pending = retain && !preview ? tabs.find(tab => !prepared.includes(tab.id))?.id : undefined;

  // Give the cover and selected list the first paint. Prepare one small pane
  // per idle period, yielding to an active gesture even on older WebKit.
  useEffect(() => {
    if (!pending || !window.requestAnimationFrame) return;
    let idle: number | undefined, timer: number | undefined;
    const prepare = () => {
      if (library.current?.querySelector(".work-detail-strip[data-turning]")) {
        timer = window.setTimeout(prepare, 80);
        return;
      }
      startTransition(() => setPrepared(ids => ids.includes(pending) ? ids : [...ids, pending]));
    };
    const frame = window.requestAnimationFrame(() => {
      if (window.requestIdleCallback) idle = window.requestIdleCallback(prepare, { timeout: 350 });
      else timer = window.setTimeout(prepare, 32);
    });
    return () => {
      window.cancelAnimationFrame(frame);
      if (idle !== undefined) window.cancelIdleCallback(idle);
      window.clearTimeout(timer);
    };
  }, [library, pending]);

  const turn = useEffectEvent((step: number): TabTurn | undefined => {
    const index = tabs.findIndex(tab => tab.id === active);
    const next = tabs[index + step];
    const strip = library.current?.querySelector<HTMLElement>(".work-detail-strip");
    const viewport = strip?.parentElement;
    const bar = library.current?.querySelector<HTMLElement>('[role="tablist"]');
    const from = bar?.children[index];
    const to = bar?.children[index + step];
    const marker = from?.querySelector<HTMLElement>(".work-detail-tab-marker");
    if (!next || !strip || !viewport || !bar || !from || !to || !marker) return;
    const origin = from.getBoundingClientRect();
    const destination = to.getBoundingClientRect();
    const distance = destination.left - origin.left;
    const scale = (destination.width - origin.width) / (marker.offsetWidth || 1);
    const start = strip.getBoundingClientRect().top;
    const top = Math.max(0, bar.getBoundingClientRect().bottom - start);
    const height = Math.max(0, (strip.closest(".detail-stack")?.getBoundingClientRect().bottom ?? 0) - start);
    const pane = retain && strip.querySelector<HTMLElement>(`[data-detail-pane="${next.id}"]`);
    return {
      strip, marker, prepared: !!pane,
      markerStyle: progress => ({ transform: `translateX(${progress * distance}px) scaleX(${1 + progress * scale})` }),
      valid: () => strip.isConnected && from.getAttribute("aria-selected") === "true" &&
        (step > 0 ? from.nextElementSibling : from.previousElementSibling) === to,
      preview: show => {
        if (!pane) {
          if (show && retain) setPrepared(ids => ids.includes(next.id) ? ids : [...ids, next.id]);
          setPreview(show ? { id: next.id, step, top, height } : undefined);
          return;
        }
        // The pane is already inert. Only move its wrapper. A cancelled
        // swipe requires no React work, and selection stays with the old tab.
        viewport.style.minHeight = show ? height + "px" : "";
        pane.hidden = !show && !pane.hasAttribute("role");
        pane.toggleAttribute("data-neighbour", show);
        pane.style.top = show ? top + "px" : "";
        pane.style.translate = show ? `${step * 100}% 0` : "";
      },
      select: () => select(next.id),
    };
  });
  useLayoutEffect(() => {
    const node = library.current!;
    pagers.set(node, turn);
    return () => { pagers.delete(node); };
  }, [library]);

  useLayoutEffect(() => {
    // Only pan the strip itself. scrollIntoView would also move the detail
    // viewport on entry or when returning from a different work.
    const tab = library.current?.querySelector<HTMLElement>('[aria-selected="true"]');
    const bar = tab?.parentElement;
    if (!tab || !bar || bar.scrollWidth <= bar.clientWidth) return;
    const bounds = tab.getBoundingClientRect();
    const area = bar.getBoundingClientRect();
    bar.scrollLeft += Math.min(0, bounds.left - area.left) + Math.max(0, bounds.right - area.right);
  }, [active, library]);

  return { preview, prepared: retain ? prepared : [] };
}
