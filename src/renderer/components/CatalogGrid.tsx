import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { selectionShift, type CatalogPosition } from "../hooks/useCatalogSnapshot";
import "./catalog-grid.css";

type Range = {
  columns: number; pitch: number; from: number; to: number; offset: number; height: number; cardHeight: number;
  width: number; viewport: number;
};
// Enough to measure complete rows even in a four-column iPad window. Window
// the first 40-work server page as well, before it is covered by the player.
const firstBatch = 24;

// A taller viewport or fewer rows can clamp scrollTop without user input.
function scrolledSince(list: HTMLElement, previous: number) {
  const top = Math.max(0, list.scrollTop);
  return Math.abs(top - previous) > 1 &&
    (top > previous || top + list.clientHeight < list.scrollHeight - 1);
}

/** Keep the native scroll surface and its end sentinel. Only equal-height
 * rows can be windowed using the measured CSS columns and pitch. */
export function CatalogGrid<T extends { id: string }>({ items, children, className, restore }: {
  items: T[];
  children: (value: T, index: number, total?: number) => ReactNode;
  className: string;
  restore?: CatalogPosition;
}) {
  const grid = useRef<HTMLDivElement>(null);
  const count = items.length;
  const hostApi = window.dlsitePlayer;
  // Keep the wrappers even on short first pages: crossing the windowing
  // threshold must not remount an already decoded or focused card.
  const fixedCells = hostApi?.isTauri && !hostApi.isMobile &&
    (hostApi.platform === "darwin" || hostApi.platform === "win32");
  const supportsWindowing = hostApi?.isMobile || fixedCells;
  // A short result still needs its reading position when columns reflow.
  // Only recycling offscreen cards depends on the number of works.
  const trackPosition = supportsWindowing && count > 0 && typeof ResizeObserver !== "undefined";
  const windowed = trackPosition && count > firstBatch;
  const [range, setRange] = useState<Range | null>(null);
  const mountedRange = useRef<Range | null>(null);
  const reposition = useRef<{ from?: number; to: number } | null>(null);
  const anchor = useRef<{ index: number; fraction: number; top: number; end: boolean } | null>(null);
  const [initial] = useState(() => {
    if (!restore || !windowed) return;
    const index = items.findIndex(item => item.id === restore.id);
    if (index >= 0) return { top: restore.top, index, selected: !!restore.origin };
  });
  const target = useRef(initial);
  useLayoutEffect(() => {
    const host = grid.current;
    const list = host?.parentElement?.parentElement;
    if (!trackPosition || !host || !list) {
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
    const update = (event?: Event) => {
      if (!pitch) return;
      const rows = Math.ceil(count / columns);
      const from = reposition.current?.from;
      if (from !== undefined && scrolledSince(list, from)) reposition.current = null;
      const top = Math.max(0, reposition.current?.to ?? list.scrollTop);
      const row = Math.min(rows - 1, Math.floor(top / pitch));
      // Seed a restored position before its first scroll event. A resize may
      // already have changed the column count when that event arrives.
      if (!anchor.current || (reposition.current === null && list.clientWidth === width && list.clientHeight === viewport
          && (anchor.current.top !== top || anchor.current.index >= count))) {
        remember(top, row);
      }
      // Advance the desktop buffer in pairs, keeping a full screen in both
      // directions. Track the actual scroll anchor even between updates.
      // Short lists keep every card mounted and only render on remeasurement.
      const first = !windowed ? 0 : fixedCells ? row - row % 2 : row;
      if (first === lastRow) return;
      lastRow = first;
      // One screen on either side covers inertia and the image preload margin.
      const buffer = Math.ceil(Math.max(660, viewport) / pitch) + 1;
      const start = Math.max(0, first - buffer);
      const end = windowed ? Math.min(rows, first + buffer * 2 + (fixedCells ? 1 : 0)) : rows;
      const next = {
        columns, pitch, width, viewport, from: start * columns, to: end * columns, offset: start * pitch,
        height: rows * pitch - gap, cardHeight: pitch - gap,
      };
      // A scrollbar jump can skip every mounted row. Fill that empty viewport
      // before paint, leaving ordinary scrolling and remeasurement batched.
      const prior = mountedRange.current;
      if (event?.isTrusted && windowed && prior && !reposition.current &&
          (top + viewport <= prior.offset || top >= prior.to / prior.columns * prior.pitch)) {
        flushSync(() => setRange(next));
      } else setRange(next);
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
        const { top, index, selected } = target.current;
        const offset = Math.floor(index / nextColumns) * step;
        if (selected) {
          // The initial section can be a slice around a deep selection.
          // Compute its final row in the full extent before revealing it.
          const start = host.getBoundingClientRect().top - list.getBoundingClientRect().top + list.scrollTop + offset - top;
          reposition.current = { to: top + selectionShift(start, start + height, list.clientHeight) };
        } else {
          reposition.current = { to: offset + step > top && offset < top + list.clientHeight ? top : offset };
        }
        target.current = undefined;
      } else if (pitch && anchor.current && (columns !== nextColumns || pitch !== step || viewport !== list.clientHeight)) {
        // A scroll can land between the sidebar change and ResizeObserver.
        // Capture the latest row unless reflow simply clamped the position.
        const top = Math.max(0, list.scrollTop);
        if (scrolledSince(list, anchor.current.top)) {
          remember(top, Math.floor(top / pitch));
        }
        // Keep the original work even if it is no longer first in its new row.
        const { index, fraction, end } = anchor.current;
        reposition.current = { from: top, to: end ? Infinity : (Math.floor(index / nextColumns) + fraction) * step };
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
  }, [count, trackPosition, windowed, fixedCells]);
  useLayoutEffect(() => {
    mountedRange.current = range;
    if (!range) return;
    const list = grid.current?.parentElement?.parentElement;
    const move = reposition.current;
    reposition.current = null;
    // On append, recheck the bottom after committing the new extent. An extra
    // work can fill the existing row without adding another row to scroll to.
    if (!list || (!move && !anchor.current?.end)) return;
    // CSS may have reflowed the rows before this range committed. Preserve
    // the end anchor until ResizeObserver measures the new viewport.
    if (!move && (range.width !== list.clientWidth || range.viewport !== list.clientHeight)) return;
    if (move) {
      // A newer scroll may already be visible before its event is delivered.
      if (move.from !== undefined && scrolledSince(list, move.from)) return;
      list.scrollTop = move.to === Infinity ? list.scrollHeight : move.to;
    }
    if (anchor.current) {
      anchor.current.top = list.scrollTop;
      anchor.current.end = list.scrollTop > 0 && list.scrollHeight - list.clientHeight - list.scrollTop <= 1;
      if (!list.scrollTop) {
        anchor.current.index = 0;
        anchor.current.fraction = 0;
      }
    }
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
  return supportsWindowing ? <div className="catalog-extent" data-columns={range?.columns} data-row-pitch={range?.pitch}
    style={{ height: section?.height, position: section ? "relative" : undefined, overflowAnchor: "none" }}>
    {content}
  </div> : content;
}
