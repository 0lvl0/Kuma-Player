import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import "./catalog-grid.css";

type Range = { columns: number; pitch: number; from: number; to: number; offset: number; height: number; cardHeight: number };
// Enough to measure complete rows even in a four-column iPad window. Window
// the first 40-work server page as well, before it is covered by the player.
const firstBatch = 24;

/** Keep the native scroll surface and its end sentinel. Only equal-height
 * rows can be windowed using the measured CSS columns and pitch. */
export function CatalogGrid<T extends { id: string }>({ items, children, className, restore }: {
  items: T[];
  children: (value: T, index: number, total?: number) => ReactNode;
  className: string;
  restore?: { id: string; top: number };
}) {
  const grid = useRef<HTMLDivElement>(null);
  const count = items.length;
  const hostApi = window.dlsitePlayer;
  // Keep the wrappers even on short first pages: crossing the windowing
  // threshold must not remount an already decoded or focused card.
  const fixedCells = hostApi?.isTauri && !hostApi.isMobile &&
    (hostApi.platform === "darwin" || hostApi.platform === "win32");
  const supportsWindowing = hostApi?.isMobile || fixedCells;
  const windowed = supportsWindowing && count > firstBatch && typeof ResizeObserver !== "undefined";
  const [range, setRange] = useState<Range | null>(null);
  const reposition = useRef<number | null>(null);
  const anchor = useRef<{ index: number; fraction: number; top: number; end: boolean } | null>(null);
  const [initial] = useState(() => {
    if (!restore || !windowed) return;
    const index = items.findIndex(item => item.id === restore.id);
    if (index >= 0) return { top: restore.top, index };
  });
  const target = useRef(initial);
  useLayoutEffect(() => {
    const host = grid.current;
    const list = host?.parentElement?.parentElement;
    if (!windowed || !host || !list) {
      target.current = undefined;
      anchor.current = null;
      setRange(null);
      return;
    }
    let pitch = 0;
    let gap = 0;
    let columns = 0;
    let width = 0;
    let viewport = 0;
    let lastRow = -1;
    const remember = (top: number, row: number) => {
      anchor.current = { index: row * columns, fraction: top / pitch - row, top,
        end: reposition.current === null && top > 0 && list.scrollHeight - viewport - top <= 1 };
    };
    const update = () => {
      if (!pitch) return;
      const rows = Math.ceil(count / columns);
      const top = Math.max(0, reposition.current ?? list.scrollTop);
      const row = Math.min(rows - 1, Math.floor(top / pitch));
      // Seed a restored position before its first scroll event. A resize may
      // already have changed the column count when that event arrives.
      if (!anchor.current || (reposition.current === null && list.clientWidth === width && list.clientHeight === viewport
          && (anchor.current.top !== top || anchor.current.index >= count))) {
        remember(top, row);
      }
      // Advance the desktop buffer in pairs, keeping a full screen in both
      // directions. Track the actual scroll anchor even between updates.
      const first = fixedCells ? row - row % 2 : row;
      if (first === lastRow) return;
      lastRow = first;
      // One screen on either side covers inertia and the image preload margin.
      const buffer = Math.ceil(Math.max(660, viewport) / pitch) + 1;
      const start = Math.max(0, first - buffer);
      const end = Math.min(rows, first + buffer * 2 + (fixedCells ? 1 : 0));
      setRange({
        columns, pitch, from: start * columns, to: end * columns, offset: start * pitch,
        height: rows * pitch - gap, cardHeight: pitch - gap,
      });
    };
    const measure = () => {
      const item = host.firstElementChild;
      if (!item || !list.clientHeight) return;
      const style = getComputedStyle(host);
      const nextColumns = style.gridTemplateColumns.split(" ").length;
      // The button retains its intrinsic size even when the previous orientation
      // has fixed the outer article's height. Sample one row for fractional tracks.
      gap = parseFloat(style.rowGap);
      let height = 0;
      for (let i = 0; i < nextColumns && i < host.childElementCount; i++) {
        const card = host.children[i];
        const content = card.matches("article") ? card.firstElementChild : card;
        if (content) height = Math.max(height, content.getBoundingClientRect().height);
      }
      const step = height + gap;
      if (!step) return;
      if (target.current) {
        const { top, index } = target.current;
        const offset = Math.floor(index / nextColumns) * step;
        reposition.current = offset + step > top && offset < top + list.clientHeight ? top : offset;
        target.current = undefined;
      } else if (pitch && anchor.current && (columns !== nextColumns || pitch !== step || viewport !== list.clientHeight)) {
        // A scroll can land between the sidebar change and ResizeObserver.
        // The extent still uses the previous pitch. Capture the latest row
        // unless the taller viewport simply clamped the existing position.
        const top = Math.max(0, list.scrollTop);
        if (fixedCells && Math.abs(top - anchor.current.top) > 1 &&
            (top > anchor.current.top || top + list.clientHeight < list.scrollHeight - 1)) {
          remember(top, Math.floor(top / pitch));
        }
        // Keep the original work even if it is no longer first in its new row.
        const { index, fraction, end } = anchor.current;
        reposition.current = end ? Infinity : (Math.floor(index / nextColumns) + fraction) * step;
      } else if (!pitch && anchor.current) {
        // Appending a page keeps the previous position, not the new bottom.
        anchor.current.end = false;
      }
      width = list.clientWidth;
      viewport = list.clientHeight;
      pitch = step;
      columns = nextColumns;
      lastRow = -1;
      update();
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(list);
    list.addEventListener("scroll", update, { passive: true });
    return () => {
      observer.disconnect();
      list.removeEventListener("scroll", update);
      reposition.current = null;
    };
  }, [count, windowed, fixedCells]);
  useLayoutEffect(() => {
    if (!range) return;
    const list = grid.current?.parentElement?.parentElement;
    if (list && reposition.current !== null) {
      list.scrollTop = reposition.current === Infinity ? list.scrollHeight : reposition.current;
      if (anchor.current) {
        anchor.current.top = list.scrollTop;
        anchor.current.end = list.scrollTop > 0 && list.scrollHeight - list.clientHeight - list.scrollTop <= 1;
      }
    }
    reposition.current = null;
  }, [range]);
  // A deep return needs a focusable target even before the first measurement.
  // Mount a small section around that item, never the entire restored feed.
  const section = windowed && range && range.from < count ? range : null;
  const start = section?.from ?? (windowed && !range && initial && initial.index < count
    ? Math.max(0, initial.index - firstBatch / 2) : 0);
  const end = section?.to ?? (windowed ? start + firstBatch : count);
  const cards = start || end < count ? items.slice(start, end) : items;
  const content = <div ref={grid} className={className} data-fixed-cells={fixedCells && !!section || undefined}
    style={fixedCells ? { position: "relative", height: "100%" }
      : section ? { position: "absolute", insetInline: 0, top: section.offset, gridAutoRows: `${section.cardHeight}px` } : undefined}>
    {cards.map((value, index) => {
      const at = start + index;
      const card = children(value, at, windowed ? count : undefined);
      if (!fixedCells) return card;
      // CSS still owns column widths. Anchor each card to its absolute row
      // so recycling offscreen neighbours never moves the visible grid.
      return <div key={value.id} style={section ? {
        position: "absolute", insetInline: 0, gridColumn: `${at % section.columns + 1} / span 1`,
        top: Math.floor(at / section.columns) * section.pitch,
      } : { minWidth: 0 }}>{card}</div>;
    })}
  </div>;
  // WebKit can clamp scrollTop while React removes old cards, before the new
  // cards mount. Keep the native scroll extent independent of those mutations.
  return supportsWindowing ? <div className="catalog-extent" data-columns={section?.columns} data-row-pitch={section?.pitch}
    style={section ? { height: section.height, position: "relative", overflowAnchor: "none" } : undefined}>
    {content}
  </div> : content;
}
