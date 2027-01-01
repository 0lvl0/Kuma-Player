import { createContext, useContext, useLayoutEffect, type RefObject } from "react";

// Only desktops that unmount the catalog need a full-player snapshot.
export const CatalogSnapshot = createContext<RefObject<(() => void) | null> | null>(null);

export interface CatalogPosition {
  id: string;
  top: number;
  path?: string | null;
  loadedCount?: number;
  offset?: number;
  origin?: { list: RefObject<HTMLElement | null>; index: number; width?: number };
}

// Keep partial cards in place on an ordinary return. A rotated phone may
// show only a sliver of the card, so reveal as much as fits in that case.
export function selectionShift(start: number, end: number, height: number, rotated = false) {
  if (!height || end <= start) return 0;
  const visible = Math.min(end, height) - Math.max(start, 0);
  if (rotated ? visible >= Math.min(end - start, height) - 1 : visible > 0) return 0;
  return Math.abs(start) < Math.abs(end - height) ? start : end - height;
}

export function revealCard(list: HTMLElement, rect: Pick<DOMRect, "top" | "bottom">, rotated = false) {
  const viewport = list.getBoundingClientRect();
  const shift = selectionShift(rect.top - viewport.top, rect.bottom - viewport.top, viewport.height, rotated);
  if (shift) list.scrollTop += shift;
}

// A retained page freezes its data while covered, but rotation can still
// change its columns and recycle the selected card. Keep the index in that
// frozen list only for the duration of this trip into details.
export function catalogSelection(list: RefObject<HTMLElement | null>, id: string, index: number): CatalogPosition {
  const box = list.current;
  const local = box?.querySelector(".work-grid-viewport .work-grid")?.children[index]?.getBoundingClientRect();
  const offset = local?.height && box ? local.top - box.getBoundingClientRect().top : undefined;
  return { id, top: box?.scrollTop ?? 0, offset, origin: { list, index, width: box?.clientWidth } };
}

// A covered catalog may rerender on rotation. A replacement, however, must
// seed its virtual rows before React detaches the old ref in the same commit.
export function remountPosition(list: RefObject<HTMLElement | null>, position?: RefObject<CatalogPosition | null>) {
  const target = position?.current;
  // Other retained pages (e.g. Recent) also rerender at layout breakpoints.
  // They must not consume a selection while its original catalog is mounted.
  return list.current && target?.origin?.list.current ? null : target;
}

export function revealRetainedCatalog(position: RefObject<CatalogPosition | null>) {
  const target = position.current;
  position.current = null;
  const view = target?.origin?.list.current;
  if (!view || !target?.origin) return;
  const { index, width } = target.origin;
  const rotated = window.dlsitePlayer?.isMobile && width !== undefined && width !== view.clientWidth;
  const extent = view.querySelector<HTMLElement>(".catalog-extent");
  const card = extent
    ? extent.querySelector(`[data-work-index="${index}"]`) ??
      Array.from(extent.querySelectorAll<HTMLElement>("[data-work-id]")).find(node => node.dataset.workId === target.id)
    : view.querySelector(".work-grid")?.children[index];
  if (card) return revealCard(view, card.getBoundingClientRect(), rotated);
  const pitch = Number(extent?.dataset.rowPitch);
  const columns = Number(extent?.dataset.columns);
  if (extent && columns && pitch && index >= 0) {
    const top = extent.getBoundingClientRect().top + Math.floor(index / columns) * pitch;
    const gap = parseFloat(getComputedStyle(extent.firstElementChild!).rowGap) || 0;
    revealCard(view, { top, bottom: top + pitch - gap }, rotated);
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
