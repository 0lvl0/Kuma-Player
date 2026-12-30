import { useEffect, useRef } from "react";
import { catalogScrollRoot } from "./useNearComicViewport";
import { watchPageVisibility } from "./watchPageVisibility";
import "./scroll-feed.css";

export interface ScrollFeed {
  hasMore: boolean;
  loading: boolean;
  error: string | null;
  loadMore: () => void;
  /** Keep usable rows in the scroll view, separately from any in-flight pages. */
  batchSize?: number;
  /** Warm the next batches without fetching their artwork. */
  prepare?: (pages: 1 | 2) => void;
  resetKey: string;
}

/** The scroll container, not the window, owns the end of each catalog. */
export function ScrollFeedEnd({ feed, loaded = 0 }: { feed: ScrollFeed; loaded?: number }) {
  const end = useRef<HTMLDivElement>(null);
  const { hasMore, loading, error, loadMore, resetKey } = feed;
  const current = useRef({ feed, loaded });
  current.current = { feed, loaded };
  const recheck = useRef<() => void>(null);
  useEffect(() => {
    const target = end.current;
    const root = target?.closest<HTMLElement>(catalogScrollRoot) ?? target?.parentElement;
    if (!target || !root || !hasMore) return;
    const mobile = window.dlsitePlayer?.isMobile;
    const screens = mobile ? 4 : 2;
    const lookAheadMs = mobile ? 2400 : 1200;
    let fired = false;
    let prepared = 0;
    let count = -1;
    let lastTop = 0;
    let lastTime: number | undefined;
    let lastMotion = -Infinity;
    let speed = 0;
    const check = (time?: number) => {
      if (recheck.current !== measure || !target.isConnected || visibility.hidden()) return;
      const { feed: page, loaded: size } = current.current;
      if (!page.hasMore || page.error) return;
      const height = root.clientHeight;
      if (!height) return;
      const top = Math.max(0, root.scrollTop);
      // Keep measuring throughout an in-flight page. A response can arrive
      // mid-fling, or after the last scroll event in a short swipe.
      if (time !== undefined) {
        const elapsed = lastTime === undefined ? Infinity : time - lastTime;
        speed = elapsed > 0 && elapsed <= 150 ? Math.max(0, top - lastTop) / elapsed : 0;
        lastTop = top;
        lastTime = time;
        lastMotion = performance.now();
      }
      if (size !== count) {
        count = size;
        fired = false;
        prepared = 0;
      }
      const remaining = root.scrollHeight - top - height;
      // Count rows using the full grid extent. Mounted cards are only a
      // moving slice of the catalog, so DOM child count is not the queue size.
      const grid = target.previousElementSibling;
      const rows = page.batchSize && grid instanceof HTMLElement ? grid : null;
      const pitch = Number(rows?.dataset.rowPitch);
      const columns = Number(rows?.dataset.columns);
      const left = pitch && columns
        ? size - Math.ceil((top + height) / pitch) * columns
        : Math.floor(size * Math.max(0, remaining) / root.scrollHeight);
      const replenish = page.batchSize && left <= 2 * page.batchSize;
      // Wide grids may fit most of a batch on the first screen.
      const depth = page.batchSize || top > 0 || remaining <= 2 * height ? 2 : 1;
      if (page.prepare && prepared < depth) {
        prepared = depth;
        page.prepare(depth);
      }
      if (page.loading || fired) return;
      // Make already prepared results scrollable as soon as the reserve
      // runs low, even at rest. Faster gestures can ask for more rows.
      let lead = top > 0 || (mobile && !page.prepare) ? screens * height : height;
      if (performance.now() - lastMotion <= 150) {
        lead = Math.max(lead, Math.min(2 * screens * height, speed * lookAheadMs));
      }
      if (!replenish && remaining > lead) return;
      fired = true;
      page.loadMore();
    };
    const onScroll = (event: Event) => check(event.timeStamp);
    const measure = () => check();
    recheck.current = measure;
    const visibility = watchPageVisibility(root, () => {
      // The same DOM can survive a trip to a playlist while its query
      // cancels the append. Discard that page's pending request flags.
      if (visibility.hidden()) return;
      count = -1;
      lastTime = undefined;
      speed = 0;
      measure();
    });
    const observer = typeof IntersectionObserver === "undefined" ? null : new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) check();
    }, { root, rootMargin: `0px 0px ${root.clientHeight * screens}px` });
    observer?.observe(target);
    const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    resize?.observe(root);
    root.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("resize", measure);
    return () => {
      recheck.current = null;
      observer?.disconnect();
      resize?.disconnect();
      visibility.dispose();
      root.removeEventListener("scroll", onScroll);
      window.removeEventListener("resize", measure);
    };
  }, [resetKey, hasMore]);

  // Let the grid commit its new height before deciding whether to refill.
  useEffect(() => {
    if (!hasMore || error) return;
    const frame = window.requestAnimationFrame(() => recheck.current?.());
    return () => window.cancelAnimationFrame(frame);
  }, [resetKey, loaded, hasMore, loading, error]);
  return <div ref={end} className="library-feed-end" role="status" aria-live="polite">
    {error ? <>{error}<button className="library-header-action" type="button" onClick={loadMore}>重新加载</button></>
      : loading ? "正在加载更多作品…" : !hasMore ? "已显示全部作品" : null}
  </div>;
}
