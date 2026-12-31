import { useLayoutEffect, useRef, type RefObject } from "react";
import type { LibraryMediaItem } from "../../shared/types";

const key = (file: LibraryMediaItem) => file.id ?? file.path;

/** Keep the file and the portion hidden behind the sticky tabs. The column
 * count can change even while the gallery is unmounted. */
export function useDetailImageAnchor(
  library: RefObject<HTMLElement | null>, images: LibraryMediaItem[], active: boolean,
) {
  const anchor = useRef<{ key: string; index: number; fraction: number } | null>(null);
  const grid = () => library.current?.querySelector<HTMLElement>(".work-detail-image-grid");
  const offset = (list = grid()) => {
    const saved = anchor.current;
    const pane = list?.parentElement;
    if (!list || !pane || !saved) return;
    const index = images[saved.index] && key(images[saved.index]) === saved.key
      ? saved.index : images.findIndex(file => key(file) === saved.key);
    const card = list.children[index]?.getBoundingClientRect();
    if (card?.height) return card.top - pane.getBoundingClientRect().top + saved.fraction * card.height;
  };

  useLayoutEffect(() => {
    if (!active || typeof ResizeObserver === "undefined") return;
    const list = grid();
    const pane = list?.parentElement;
    const stack = list?.closest<HTMLElement>(".detail-stack");
    const bar = library.current?.querySelector<HTMLElement>('[role="tablist"]');
    if (!list || !pane || !stack || !bar) return;
    const previous = stack.style.overflowAnchor;
    stack.style.overflowAnchor = "none";
    let top: number | undefined;
    const remember = () => {
      if (top === stack.scrollTop || !list.clientWidth || !stack.clientHeight) return;
      // The browser can clamp to a shorter grid before the compact header
      // finishes changing height. That forced scroll isn't a new selection.
      const clamped = top !== undefined && stack.scrollTop < top && stack.scrollTop + stack.clientHeight >= stack.scrollHeight - 1;
      top = stack.scrollTop;
      if (clamped) return;
      const edge = bar.getBoundingClientRect().bottom;
      const previousIndex = anchor.current?.index;
      anchor.current = null;
      if (list.getBoundingClientRect().top >= edge) return;
      // Rows are ordered but their height can vary with the caption.
      let start = 0, end = list.childElementCount;
      while (start < end) {
        const mid = (start + end) >>> 1;
        if (list.children[mid].getBoundingClientRect().bottom <= edge) start = mid + 1;
        else end = mid;
      }
      const card = list.children[start]?.getBoundingClientRect();
      if (card?.height && images[start]) {
        // Reopening after a reflow can put the same file in a later column.
        // Replacing it with the row's first file would drift on every turn.
        const index = previousIndex !== undefined && list.children[previousIndex]?.getBoundingClientRect().top === card.top
          ? previousIndex : start;
        anchor.current = { key: key(images[index]), index, fraction: (edge - card.top) / card.height };
      }
    };
    const resize = new ResizeObserver(() => {
      if (!list.clientWidth || !stack.clientHeight) return;
      // A scroll that raced the resize wins. Keep the same file through
      // successive resizes even when it is no longer first in its new row.
      remember();
      const saved = offset(list);
      if (saved === undefined) return;
      const delta = saved + pane.getBoundingClientRect().top - bar.getBoundingClientRect().bottom;
      if (Math.abs(delta) >= 0.5) stack.scrollTop += delta;
      top = stack.scrollTop;
    });
    resize.observe(list);
    resize.observe(stack);
    const hero = stack.querySelector(".work-detail-hero");
    if (hero) resize.observe(hero);
    window.addEventListener("resize", remember);
    stack.addEventListener("scroll", remember, { passive: true });
    return () => {
      resize.disconnect();
      stack.style.overflowAnchor = previous;
      window.removeEventListener("resize", remember);
      stack.removeEventListener("scroll", remember);
    };
  }, [active, images, library]);

  return () => offset();
}
