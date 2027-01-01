import { startTransition, useEffect, useEffectEvent, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { thumbnailBusy } from "./thumbnailIdle";

export interface TabTurn {
  strip: HTMLElement;
  prepared?: boolean;
  marker: HTMLElement;
  destination: Element;
  markerStyle(progress: number, shift?: number): { transform: string };
  valid(): boolean;
  preview(show: boolean): void;
  select(): void;
}

// A located work can sit above another work, with a different selection.
// Resolve a gesture only against the library that was touched.
const pagers = new WeakMap<HTMLElement, (step: number) => TabTurn | undefined>();

export const detailTabClick = "kuma:detail-tab-click";

// Resolve after interrupting a previous turn, when the selected tab may have changed.
export function clickedDetailTurn(button: HTMLElement): { tab: TabTurn; direction: 1 | -1 } | undefined {
  const library = button.closest<HTMLElement>(".work-detail-library");
  if (!library || !button.parentElement) return;
  const buttons = Array.from(button.parentElement.children);
  const index = buttons.findIndex(tab => tab.getAttribute("aria-selected") === "true");
  const delta = buttons.indexOf(button) - index;
  if (index < 0 || !delta) return;
  const tab = pagers.get(library)?.(delta);
  if (tab) return { tab, direction: delta > 0 ? -1 : 1 };
}

export function detailTurn(library: HTMLElement, startY: number, direction: 1 | -1) {
  const tabs = library.querySelector<HTMLElement>('[role="tablist"]');
  // Use the sticky header's actual position. Side margins and the space below
  // a short list belong to the same page as the rows.
  if (!tabs || (direction === 1 && startY < tabs.getBoundingClientRect().top)) return;
  return pagers.get(library)?.(-direction);
}

export function useDetailPager<T extends string>(
  library: RefObject<HTMLElement | null>, tabs: readonly { id: T }[], active: T | undefined, select: (tab: T) => void,
  retain: readonly T[], resolveOffset?: (tab: T) => number | undefined,
) {
  const [preview, setPreview] = useState<{ id: T; step: number; top: number; height: number; saved: number }>();
  const [prepared, setPrepared] = useState<T[]>(() => active && retain.includes(active) ? [active] : []);
  const offsets = useRef(new Map<T, number>());
  const restore = useRef<{ id: T; base: number; saved: number } | undefined>(undefined);
  if (active && retain.includes(active) && !prepared.includes(active)) setPrepared([...prepared, active]);
  const pending = !preview ? retain.find(id => !prepared.includes(id)) : undefined;

  // Give the cover and selected list the first paint. Prepare one small pane
  // per idle period, yielding to an active gesture even on older WebKit.
  useEffect(() => {
    if (!pending || !window.requestAnimationFrame) return;
    let idle: number | undefined, timer: number | undefined;
    const prepare = () => {
      if (thumbnailBusy()) {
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

  // Tabs share the hero's scroll surface. Only rows behind a pinned tab bar
  // belong to one pane. Keep a partially visible hero still across a swipe.
  const placement = (id: T, bar: HTMLElement, strip: HTMLElement) => {
    const stack = strip.closest<HTMLElement>(".detail-stack");
    const bounds = bar.getBoundingClientRect();
    const start = strip.getBoundingClientRect().top;
    const hidden = Math.max(0, bounds.bottom - start);
    const area = stack?.getBoundingClientRect();
    const pinned = hidden > 0 || (area && bounds.top <= area.top + parseFloat(getComputedStyle(bar).top) + 1);
    const saved = pinned ? offsets.current.get(id) ?? 0 : 0;
    return { stack, hidden, saved, top: hidden - saved, height: Math.max(0, (area?.bottom ?? 0) - start) };
  };
  const switchTab = (id: T, button?: HTMLElement) => {
    // The gesture controller can animate a click. Keyboard navigation, media
    // actions and standalone details keep their synchronous selection.
    if (button && !button.dispatchEvent(new Event(detailTabClick, { bubbles: true, cancelable: true }))) return;
    select(id);
    if (!active || id === active) return;
    const bar = library.current?.querySelector<HTMLElement>('[role="tablist"]');
    const strip = library.current?.querySelector<HTMLElement>(".work-detail-strip");
    const detail = library.current?.closest<HTMLElement>(".work-detail");
    if (!bar || !strip || !detail) return;
    const { stack, hidden, saved } = placement(id, bar, strip);
    if (!stack) return;
    offsets.current.set(active, hidden);
    const base = Math.max(0, stack.scrollTop - hidden);
    // Reserve only the visible part of a short pane. Apply a deep position
    // after mounting its rows so a shorter outgoing pane cannot clamp it.
    detail.style.minHeight = base ? `calc(100% + ${base}px)` : "";
    restore.current = hidden || saved ? { id, base, saved } : undefined;
  };

  // Resolve a reflowed pane after its rows mount. A preview only moves its
  // own wrapper, never the shared scroll surface of the outgoing tab.
  const offset = (id: T, saved: number) => saved ? resolveOffset?.(id) ?? saved : 0;
  useLayoutEffect(() => {
    const next = restore.current;
    restore.current = undefined;
    const stack = library.current?.closest<HTMLElement>(".detail-stack");
    if (!stack || !next || next.id !== active) return;
    stack.scrollTop = next.base + offset(next.id, next.saved);

    // At the very start of a new pane a taller hero can unpin the tabs.
    // Preserve that boundary only while the user hasn't moved away from it.
    if (next.saved || !next.base || typeof ResizeObserver === "undefined") return;
    const bar = library.current?.querySelector<HTMLElement>('[role="tablist"]');
    const detail = library.current?.closest<HTMLElement>(".work-detail");
    const hero = detail?.querySelector(".work-detail-hero");
    if (!bar || !detail || !hero) return;
    let placed = stack.scrollTop;
    const resize = new ResizeObserver(() => {
      if (stack.scrollTop !== placed) return resize.disconnect();
      const gap = bar.getBoundingClientRect().top - stack.getBoundingClientRect().top - parseFloat(getComputedStyle(bar).top);
      if (gap > 1) {
        detail.style.minHeight = `calc(100% + ${placed + gap}px)`;
        stack.scrollTop = placed + gap;
        placed = stack.scrollTop;
      }
    });
    resize.observe(hero);
    return () => resize.disconnect();
  }, [active, library]);

  useLayoutEffect(() => {
    if (!preview?.saved) return;
    const saved = resolveOffset?.(preview.id);
    if (saved === undefined) return;
    const pane = library.current?.querySelector<HTMLElement>('.work-detail-tab-panel[inert]:not([hidden])');
    if (pane) pane.style.top = preview.top + preview.saved - saved + "px";
  }, [library, preview]);

  const turn = useEffectEvent((delta: number): TabTurn | undefined => {
    const index = tabs.findIndex(tab => tab.id === active);
    // Skip intervening panes on click, while the marker covers the full gap.
    const step = Math.sign(delta);
    const next = tabs[index + delta];
    const strip = library.current?.querySelector<HTMLElement>(".work-detail-strip");
    const viewport = strip?.parentElement;
    const bar = library.current?.querySelector<HTMLElement>('[role="tablist"]');
    const from = bar?.children[index];
    const to = bar?.children[index + delta];
    const marker = from?.querySelector<HTMLElement>(".work-detail-tab-marker");
    if (!next || !strip || !viewport || !bar || !from || !to || !marker) return;
    const origin = from.getBoundingClientRect();
    const destination = to.getBoundingClientRect();
    const distance = destination.left - origin.left;
    const scale = (destination.width - origin.width) / (marker.offsetWidth || 1);
    const { top, height, saved, hidden } = placement(next.id, bar, strip);
    const keep = retain.includes(next.id);
    const pane = keep && strip.querySelector<HTMLElement>(`[data-detail-pane="${next.id}"]`);
    return {
      strip, marker, destination: to, prepared: !!pane,
      markerStyle: (progress, shift = 0) => ({
        transform: `translateX(${progress * distance + shift}px) scaleX(${1 + progress * scale})`,
      }),
      valid: () => strip.isConnected && from.getAttribute("aria-selected") === "true" &&
        bar.children[index] === from && bar.children[index + delta] === to,
      preview: show => {
        if (!pane) {
          if (show && keep) setPrepared(ids => ids.includes(next.id) ? ids : [...ids, next.id]);
          setPreview(show ? { id: next.id, step, top, height, saved } : undefined);
          return;
        }
        // The pane is already inert. Only move its wrapper. A cancelled
        // swipe requires no React work, and selection stays with the old tab.
        viewport.style.minHeight = show ? height + "px" : "";
        pane.hidden = !show && !pane.hasAttribute("role");
        pane.toggleAttribute("data-neighbour", show);
        pane.style.top = show ? hidden - offset(next.id, saved) + "px" : "";
        pane.style.translate = show ? `${step * 100}% 0` : "";
      },
      select: () => switchTab(next.id),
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

  return { preview, prepared: prepared.filter(id => retain.includes(id)), switchTab };
}
