import { createContext, useContext, useLayoutEffect, type RefObject } from "react";

// Only desktops that unmount the catalog need a full-player snapshot.
export const CatalogSnapshot = createContext<RefObject<(() => void) | null> | null>(null);

export interface CatalogPosition {
  id: string;
  top: number;
  path?: string | null;
  loadedCount?: number;
  offset?: number;
  origin?: { list: RefObject<HTMLElement | null>; index: number };
}

// Leave even a partly visible selection alone. Otherwise align the nearest
// edge, including when the card is taller than a phone in landscape.
export function selectionShift(start: number, end: number, height: number) {
  if (!height || end <= start || (end > 0 && start < height)) return 0;
  return Math.abs(start) < Math.abs(end - height) ? start : end - height;
}

export function revealCard(list: HTMLElement, rect: Pick<DOMRect, "top" | "bottom">) {
  const viewport = list.getBoundingClientRect();
  const shift = selectionShift(rect.top - viewport.top, rect.bottom - viewport.top, viewport.height);
  if (shift) list.scrollTop += shift;
}

// A retained page freezes its data while covered, but rotation can still
// change its columns and recycle the selected card. Keep the index in that
// frozen list only for the duration of this trip into details.
export function catalogSelection(list: RefObject<HTMLElement | null>, id: string, index: number): CatalogPosition {
  const box = list.current;
  const local = box?.querySelector(".work-grid-viewport .work-grid")?.children[index]?.getBoundingClientRect();
  const offset = local?.height && box ? local.top - box.getBoundingClientRect().top : undefined;
  return { id, top: box?.scrollTop ?? 0, offset, origin: { list, index } };
}

// Media queries can rerender an inert page while the user is still in
// details. Only a genuinely remounted catalog should consume this snapshot.
export function remountPosition(position?: RefObject<CatalogPosition | null>) {
  const target = position?.current;
  return target?.origin?.list.current ? null : target;
}

export function revealRetainedCatalog(position: RefObject<CatalogPosition | null>) {
  const target = position.current;
  position.current = null;
  const view = target?.origin?.list.current;
  if (!view || !target?.origin) return;
  const { index } = target.origin;
  const extent = view.querySelector<HTMLElement>(".catalog-extent");
  const card = extent
    ? extent.querySelector(`[data-work-index="${index}"]`) ??
      Array.from(extent.querySelectorAll<HTMLElement>("[data-work-id]")).find(node => node.dataset.workId === target.id)
    : view.querySelector(".work-grid")?.children[index];
  if (card) return revealCard(view, card.getBoundingClientRect());
  const pitch = Number(extent?.dataset.rowPitch);
  const columns = Number(extent?.dataset.columns);
  if (extent && columns && pitch && index >= 0) {
    const top = extent.getBoundingClientRect().top + Math.floor(index / columns) * pitch;
    const gap = parseFloat(getComputedStyle(extent.firstElementChild!).rowGap) || 0;
    revealCard(view, { top, bottom: top + pitch - gap });
  }
}

export function useCatalogSnapshot(list: RefObject<HTMLElement | null>, selector: string,
  destination?: RefObject<CatalogPosition | null>, local?: { id: string }[], path?: string | null) {
  const snapshot = useContext(CatalogSnapshot);
  useLayoutEffect(() => {
    if (!snapshot || !destination || !window.dlsitePlayer?.isTauri || window.dlsitePlayer.isMobile) return;
    const capture = () => {
      const box = list.current;
      if (!box) return;
      const cards = box.querySelectorAll<HTMLElement>(selector);
      if (!cards.length) return;
      // Rows are in display order. Find a visible card without measuring
      // each item in a large, non-windowed local library.
      const top = box.getBoundingClientRect().top;
      let lo = 0, hi = cards.length - 1;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (cards[mid].getBoundingClientRect().top < top) lo = mid + 1;
        else hi = mid;
      }
      const id = local?.[lo]?.id ?? cards[lo].dataset.workId;
      if (id) destination.current = { id, top: box.scrollTop, path, loadedCount: local?.length };
    };
    snapshot.current = capture;
    return () => { if (snapshot.current === capture) snapshot.current = null; };
  }, [snapshot, list, selector, destination, local, path]);
}
