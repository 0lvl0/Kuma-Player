import { defaultRangeExtractor, elementScroll, observeElementOffset, useVirtualizer, type Range } from "@tanstack/react-virtual";
import { useCallback, useLayoutEffect, useMemo, useRef, useState, type FocusEvent, type KeyboardEvent } from "react";

interface Folder {
  key: string;
  directory: string;
  start: number;
  tracks: unknown[];
}

interface Row {
  index: number;
  top: number;
}

export interface FolderWindow {
  heading?: Row;
  tracks: (Row & { local: number })[];
  measure: (node: HTMLElement | null) => void;
}

const folderGap = 18;

// One scroll window across all folders. Negative keys identify headings, so a
// collapse never changes the identity or global number of any remaining track.
export function useTrackWindow<T extends Folder>(
  groups: T[], collapsed: ReadonlySet<string>, visible: boolean, previewTop?: number, reveal?: unknown,
) {
  const host = useRef<HTMLDivElement>(null);
  const [margin, setMargin] = useState(0);
  const [focused, setFocused] = useState(-1);
  const rows = useMemo(() => {
    const entries: { group: T; local: number; key: number }[] = [];
    for (const group of groups) {
      if (group.directory || groups.length > 1) {
        entries.push({ group, local: -1, key: -group.start - 1 });
        if (collapsed.has(group.key)) continue;
      }
      for (let local = 0; local < group.tracks.length; local++) {
        entries.push({ group, local, key: group.start + local });
      }
    }
    return entries;
  }, [groups, collapsed]);
  const pending = useRef<{ index: number; row: (typeof rows)[number] } | null>(null);
  const scroller = () => host.current?.closest<HTMLElement>(".detail-stack") ?? null;
  const rangeExtractor = useCallback((range: Range) => {
    const indexes = defaultRangeExtractor(range);
    if (focused >= 0 && focused < range.count && !indexes.includes(focused)) {
      if (focused < indexes[0]) indexes.unshift(focused);
      else indexes.push(focused);
    }
    return indexes;
  }, [focused]);
  const virtual = useVirtualizer<HTMLElement, HTMLElement>({
    count: rows.length, getScrollElement: scroller, overscan: 8,
    // The neighbouring pane is translated to its own reading position. Its
    // first measurements must never scroll the shared surface mid-gesture.
    observeElementOffset(instance, notify) {
      notify(instance.scrollElement!.scrollTop - (previewTop ?? 0), false);
      return observeElementOffset(instance, notify);
    },
    scrollToFn(offset, options, instance) {
      // iOS can flush a deferred row-height correction after the tab tap.
      // Don't move the departing list or save that drift as its reading position.
      if (options.adjustments && host.current?.closest(".work-detail-strip[data-turning]")) return;
      if (previewTop === undefined) elementScroll(offset, options, instance);
    },
    // Measure the real viewport and hero in the same layout pass. Guessing a
    // full screen of tracks here mounts off-screen rows only to discard them.
    rangeExtractor, scrollMargin: margin,
    getItemKey: useCallback((i: number) => rows[i].key, [rows]),
    estimateSize: i => rows[i].local < 0 ? 46 + (i ? folderGap : 0)
      : rows[i].group.directory ? 50 : rows[i].local ? 47 : 46,
    measureElement: (node, entry) => Math.round(entry?.borderBoxSize?.[0]?.blockSize ?? node.offsetHeight)
      + (node.dataset.index !== "0" && node.classList.contains("work-detail-group-heading") ? folderGap : 0),
  });

  useLayoutEffect(() => {
    const list = host.current;
    const box = scroller();
    if (!list || !box) return;
    // The cover and expanding title are above the list in the same scroll
    // surface. Their final size can arrive after the first set of rows.
    let previous: number | undefined;
    const update = () => {
      const offset = Math.round(list.getBoundingClientRect().top - box.getBoundingClientRect().top
        + box.scrollTop - (previewTop ?? 0));
      if (offset === previous) return;
      if (previewTop === undefined && previous !== undefined && box.scrollTop > previous) box.scrollTop += offset - previous;
      previous = offset;
      setMargin(offset);
    };
    update();
    const observer = new ResizeObserver(update);
    for (const el of box.querySelectorAll(".work-detail-hero, .work-detail-tabs, .work-detail-toolbar, .work-detail")) {
      observer.observe(el);
    }
    return () => observer.disconnect();
  }, [visible, previewTop]);

  // Wait for the measured hero offset before seeking an unmounted row.
  const located = useRef(false);
  useLayoutEffect(() => {
    if (located.current || !reveal || !margin) return;
    const index = rows.findIndex(row => row.local >= 0 && row.group.tracks[row.local] === reveal);
    if (index < 0) return;
    located.current = true;
    virtual.scrollToIndex(index, { align: "center" });
  }, [rows, margin, virtual, reveal]);

  const sections = new Map<T, FolderWindow>();
  for (const item of virtual.getVirtualItems()) {
    const { group, local } = rows[item.index];
    let section = sections.get(group);
    if (!section) {
      section = { tracks: [], measure: virtual.measureElement };
      sections.set(group, section);
    }
    const top = item.start - margin;
    if (local < 0) section.heading = { index: item.index, top: top + (item.index ? folderGap : 0) };
    else section.tracks.push({ local, index: item.index, top });
  }

  const rowIndex = (target: EventTarget) => Number((target as HTMLElement).closest<HTMLElement>("[data-index]")?.dataset.index);
  function onFocus(event: FocusEvent) {
    pending.current = null;
    setFocused(rowIndex(event.target));
  }
  function onKeyDown(event: KeyboardEvent) {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || event.nativeEvent.isComposing) return;
    const i = rowIndex(event.target);
    const next = event.key === "Home" ? 0 : event.key === "End" ? rows.length - 1
      : event.key === "ArrowUp" ? i - 1 : event.key === "ArrowDown" ? i + 1 : null;
    if (next === null || !rows[next]) return;
    event.preventDefault();
    pending.current = { index:next, row:rows[next] };
    setFocused(next);
    virtual.scrollToIndex(next, { align: "center" });
  }
  useLayoutEffect(() => {
    if (pending.current === null) return;
    const {index, row} = pending.current;
    if (rows[index] !== row) {
      pending.current = null;
      return;
    }
    const target = host.current?.querySelector<HTMLElement>(`[data-index="${index}"]`);
    if (target) {
      pending.current = null;
      (target.matches("button") ? target : target.querySelector("button"))?.focus({ preventScroll: true });
    }
  });
  return { sections, hostProps: { ref: host, onFocus, onKeyDown, style: { height: virtual.getTotalSize() } } };
}
