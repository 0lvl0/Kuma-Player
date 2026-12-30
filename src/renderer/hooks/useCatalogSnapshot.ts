import { createContext, useContext, useLayoutEffect, type RefObject } from "react";

// Desktop unmounts the catalog when the full player opens. Mobile keeps
// the live page underneath, so it must not receive a second scroll restore.
export const CatalogSnapshot = createContext<RefObject<(() => void) | null> | null>(null);

interface Position {
  id: string;
  top: number;
  path?: string | null;
  loadedCount?: number;
}

export function useCatalogSnapshot(list: RefObject<HTMLElement | null>, selector: string,
  destination?: RefObject<Position | null>, local?: { id: string }[], path?: string | null) {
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
