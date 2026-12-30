import { defaultRangeExtractor, useVirtualizer, type Range } from "@tanstack/react-virtual";
import { useCallback, useLayoutEffect, useRef, useState, type CSSProperties, type RefObject } from "react";

type Options = {
  count: number;
  current: number;
  estimate: number;
  padding: number;
  dragging?: number;
  getItemKey?: (index: number) => string;
};

// Keep short works in normal flow. Long works retain the native scroll surface,
// with measured rows for multi-line titles, translations and expanded controls.
export function usePlayerRows(box: RefObject<HTMLElement | null>, {
  count, current, estimate, padding, dragging = -1, getItemKey,
}: Options) {
  const enabled = count > 80 && typeof ResizeObserver !== "undefined";
  const [focused, setFocused] = useState(-1);
  const focusAfterMount = useRef<number | null>(null);
  const rangeExtractor = useCallback((range: Range) => {
    const indexes = defaultRangeExtractor(range);
    // Removing the source of a drag cancels pointer capture. Also keep the
    // focused control and the current row alive across off-screen jumps.
    for (const index of [dragging, focused, current]) {
      if (index >= 0 && index < range.count && !indexes.includes(index)) indexes.push(index);
    }
    return indexes.sort((a, b) => a - b);
  }, [current, dragging, focused]);
  const virtual = useVirtualizer<HTMLElement, HTMLElement>({
    enabled, count, getScrollElement: () => box.current,
    getItemKey, rangeExtractor, overscan: 8,
    // A remounted row may have been last measured before rotation or a font
    // change. Programmatic jumps need its new height before choosing a target.
    measureElement: (row, entry) => Math.round(entry?.borderBoxSize?.[0]?.blockSize ?? row.offsetHeight),
    estimateSize: () => estimate, paddingStart: padding, paddingEnd: padding,
    initialRect: { width: 360, height: 400 },
    initialOffset: Math.max(0, (current + .5) * estimate + padding - 200),
  });
  const rows = enabled ? virtual.getVirtualItems() : null;
  const rowAt = useCallback((index: number) =>
    box.current?.querySelector<HTMLElement>(`[data-index="${index}"]`), [box]);
  // scrollToIndex and the lyric spring already follow the changing target.
  // A second, deferred iOS correction would move it again after settling.
  const followTarget = useCallback(() => {
    virtual.shouldAdjustScrollPositionOnItemSizeChange = () => false;
  }, [virtual]);
  const measure = useCallback((row: HTMLElement | null) => {
    // A ref runs during React's commit, where a synchronous scroll correction
    // cannot re-render. Later ResizeObserver callbacks still anchor browsing.
    const adjust = virtual.shouldAdjustScrollPositionOnItemSizeChange;
    followTarget();
    virtual.measureElement(row);
    virtual.shouldAdjustScrollPositionOnItemSizeChange = adjust;
  }, [virtual, followTarget]);
  function browse() {
    virtual.shouldAdjustScrollPositionOnItemSizeChange = undefined;
  }

  const focusRow = useCallback((index: number) => {
    const row = rowAt(index);
    if (!row) return false;
    (row.matches("button") ? row : row.querySelector("button"))?.focus({ preventScroll: true });
    return true;
  }, [rowAt]);
  useLayoutEffect(() => {
    const index = focusAfterMount.current;
    if (index !== null && (index >= count || focusRow(index))) focusAfterMount.current = null;
  });

  const reveal = useCallback((index: number, align: "auto" | "center", focus = false, smooth = false) => {
    if (index < 0 || index >= count) return;
    if (focus) {
      focusAfterMount.current = focusRow(index) ? null : index;
      if (enabled) setFocused(index);
    }
    const behavior = smooth && !window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "smooth" : "auto";
    if (enabled) {
      followTarget();
      virtual.scrollToIndex(index, { align, behavior });
    } else rowAt(index)?.scrollIntoView?.({ block: align === "center" ? "center" : "nearest", behavior });
  }, [count, enabled, focusRow, followTarget, rowAt, virtual]);
  return {
    enabled, currentRow: rows?.find(row => row.index === current), rowAt, reveal, followTarget,
    map<T>(render: (index: number, top?: number) => T) {
      return rows ? rows.map(row => render(row.index, row.start))
        : Array.from({ length: count }, (_, index) => render(index));
    },
    measure: enabled ? measure : undefined,
    paneProps: enabled ? {
      "data-windowed": true,
      style: { "--rows-height": virtual.getTotalSize() + "px" } as CSSProperties,
      onPointerDownCapture: browse,
      onWheelCapture: browse,
      onFocus: (event: React.FocusEvent) => setFocused(Number(event.target.closest<HTMLElement>("[data-index]")?.dataset.index ?? -1)),
      onBlur: () => setFocused(-1),
    } : undefined,
  };
}
