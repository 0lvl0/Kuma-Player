import { useLayoutEffect, useMemo, useRef, useState, type RefObject } from "react";
import type { WorkSummary } from "../components/types";
import { remountPosition, revealCard } from "./useCatalogSnapshot";

interface LibraryPosition {
  id: string;
  top: number;
  loadedCount?: number;
  offset?: number;
}

// Session-only bookmarks. Never retain a work, its cover, or a DOM node.
export function createLibraryPositions() {
  return {
    pages: new Map<string, LibraryPosition>(),
    folder: null as { source: string; path: string } | null,
  };
}

type LibraryPositions = ReturnType<typeof createLibraryPositions>;
const maxPositions = 24;

function visibleRow(list: HTMLElement, top: number, count: number) {
  const grid = list.querySelector(".work-grid");
  if (!grid?.childElementCount) return;
  // On a fast mobile fling the visible DOM can still describe the previous
  // frame. Use the virtual grid's actual row geometry without forcing layout.
  const pitch = Number(grid.parentElement?.dataset.rowPitch);
  const columns = Number(grid.parentElement?.dataset.columns);
  if (pitch && columns) return { index: Math.min(count - 1, Math.floor(top / pitch) * columns) };
  // Desktop cards vary in height. Locate the first row inside the viewport
  // without walking the entire list or retaining any of its nodes.
  const cells = grid.children;
  const edge = list.getBoundingClientRect().top;
  const focused = document.activeElement?.closest(".work-card");
  if (focused?.parentElement === grid) {
    const rect = focused.getBoundingClientRect();
    if (rect.bottom > edge && rect.top < edge + list.clientHeight) {
      return { index: Array.prototype.indexOf.call(cells, focused) as number, offset: rect.top - edge };
    }
  }
  let lo = 0, hi = cells.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (cells[mid].getBoundingClientRect().top < edge) lo = mid + 1;
    else hi = mid;
  }
  const cell = cells[lo];
  const rect = cell.getBoundingClientRect();
  return { index: Number(cell.getAttribute("data-work-index") ?? lo), offset: rect.height ? rect.top - edge : undefined };
}

function readPosition(list: HTMLElement, items: WorkSummary[]): LibraryPosition | undefined {
  const top = Math.max(0, list.scrollTop);
  const row = visibleRow(list, top, items.length);
  if (!row || !items[row.index]) return;
  return { id: items[row.index].id, top, loadedCount: items.length, offset: row.offset };
}

export function useLibraryPositions({ positions, list, key, items, pageSize, continuous, mobile, returnPosition, pending }: {
  positions: LibraryPositions; list: RefObject<HTMLDivElement | null>; key: string; items: WorkSummary[];
  pageSize: number; continuous: boolean; mobile: boolean; pending: boolean;
  returnPosition?: RefObject<LibraryPosition | null>;
}) {
  const [cursor, setCursor] = useState({ key: "", gridKey: "", page: 1 });
  const anchor = useRef<{ key: string; width: number; position?: LibraryPosition } | null>(null);
  const totalPages = Math.max(1, Math.ceil(items.length / pageSize));
  const entering = cursor.key !== key;
  const fromDetail = remountPosition(list, returnPosition);
  const target = fromDetail ?? (continuous && entering ? positions.pages.get(key) : undefined);
  const index = target ? items.findIndex(item => item.id === target.id) : -1;
  const waiting = !!target && pending && (index < 0 || (target.loadedCount ?? 0) > items.length);
  // A virtual grid first measured on a handful of title matches cannot
  // scroll to the old offset until it mounts with the complete extent.
  const gridKey = entering ? (waiting ? "pending:" + key : key) : cursor.gridKey;
  const count = waiting || index < 0 ? 1 : Math.max(index + 1, continuous ? target?.loadedCount ?? 0 : 0);
  const restoredPage = Math.ceil(count / pageSize);
  // A new filter starts at the first batch. For a return, mount the original
  // extent before restoring the scroll offset so the browser won't clamp it.
  const currentPage = Math.min(totalPages, entering || (fromDetail && !continuous)
    ? restoredPage : Math.max(cursor.page, restoredPage));
  const visibleWorks = useMemo(() => items.slice(
    continuous ? 0 : (currentPage - 1) * pageSize, currentPage * pageSize,
  ), [continuous, items, currentPage, pageSize]);

  useLayoutEffect(() => {
    const box = list.current;
    if (!box) return;
    const nextKey = waiting ? "" : key;
    if (cursor.key !== nextKey || cursor.page !== currentPage || cursor.gridKey !== gridKey) {
      setCursor({ key: nextKey, gridKey, page: currentPage });
    }
    if (!entering && !fromDetail) return;
    if (waiting) {
      if (cursor.gridKey !== gridKey) box.scrollTop = 0;
      return;
    }
    if (returnPosition && fromDetail) returnPosition.current = null;
    if (!target || index < 0) {
      if (target) positions.pages.delete(key);
      box.scrollTop = 0;
      return;
    }
    const cell = continuous && mobile
      ? box.querySelector(`[data-work-index="${index}"]`)
      : box.querySelector(".work-grid")?.children[continuous ? index : index % pageSize];
    // The mobile virtual grid measures its own anchor on mount. On desktop
    // retain the visible work if rows above it changed while we were away.
    box.scrollTop = !mobile && cell && target.offset !== undefined
      ? box.scrollTop + cell.getBoundingClientRect().top - box.getBoundingClientRect().top - target.offset
      : target.top;
    if (fromDetail && cell) {
      cell.querySelector<HTMLButtonElement>(".work-card-main")?.focus({ preventScroll: true });
      if (!mobile) revealCard(box, cell.getBoundingClientRect());
    }
  }, [continuous, currentPage, cursor, entering, fromDetail, gridKey, index, key, list, mobile, pageSize, positions, returnPosition, target, waiting]);

  useLayoutEffect(() => {
    const box = list.current;
    if (!box || !continuous || !visibleWorks.length) return;
    const previous = positions.pages.get(key);
    if (previous && !waiting) previous.loadedCount = visibleWorks.length;
    // Desktop local/history rows have variable heights and don't use
    // CatalogGrid. Measure a single anchor before the column count changes.
    const watch = !mobile && !waiting && typeof ResizeObserver !== "undefined";
    const capture = () => {
      if (waiting) {
        if (box.scrollTop <= 0) return;
        // New input while filenames are still arriving supersedes a deferred return.
        if (returnPosition) returnPosition.current = null;
        setCursor({ key, gridKey, page: currentPage });
      }
      const position = readPosition(box, visibleWorks);
      if (watch) anchor.current = { key, width: box.clientWidth, position };
      positions.pages.delete(key);
      if (position && (position.top || visibleWorks.length > pageSize)) {
        positions.pages.set(key, position);
        if (positions.pages.size > maxPositions) positions.pages.delete(positions.pages.keys().next().value!);
      }
    };
    const reflow = () => {
      const saved = anchor.current;
      if (!saved || saved.key !== key || saved.width === box.clientWidth) return false;
      // Don't overwrite a newer user scroll, even before its event fires.
      const { position } = saved;
      if (position?.offset !== undefined && Math.abs(position.top - box.scrollTop) <= 1) {
        const index = visibleWorks.findIndex(work => work.id === position.id);
        const cell = box.querySelector(".work-grid")?.children[index];
        if (cell) box.scrollTop += cell.getBoundingClientRect().top - box.getBoundingClientRect().top - position.offset;
      }
      capture();
      return true;
    };
    const onScroll = () => {
      // A queued scroll may run after layout changes but before ResizeObserver.
      // Reconcile the old anchor before recording a row from the new layout.
      if (!reflow()) capture();
    };
    const observer = watch ? new ResizeObserver(reflow) : null;
    if (observer) {
      // A sidebar or breakpoint can also rerender the list in the same frame.
      reflow();
      anchor.current = { key, width: box.clientWidth, position: readPosition(box, visibleWorks) };
      observer.observe(box);
      box.addEventListener("focusin", capture);
    } else anchor.current = null;
    box.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      observer?.disconnect();
      box.removeEventListener("focusin", capture);
      box.removeEventListener("scroll", onScroll);
    };
  }, [continuous, currentPage, gridKey, key, list, pageSize, positions, returnPosition, visibleWorks, waiting]);

  return { currentPage, totalPages, visibleWorks, gridKey, restore: !waiting && index >= 0 ? target : undefined,
    setPage: (page: number) => setCursor(previous => previous.key === key ? { ...previous, page } : previous) };
}
