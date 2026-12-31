import { useEffect, useEffectEvent, useRef, useState } from "react";
import { watchPageVisibility } from "./watchPageVisibility";
import { mobileThumbnailScroll } from "./thumbnailIdle";

interface Target {
  intersects: boolean;
  prepare: boolean;
  update: (intersects: boolean, hidden: boolean, trim?: boolean) => void;
}

interface CoverObserver {
  observer: IntersectionObserver;
  targets: Map<Element, Target>;
  hidden: () => boolean;
  dispose: () => void;
}

const observers = new Map<Element | null, CoverObserver>();
export const catalogScrollRoot = ".voice-comic-library, .fs-library-results, .local-library-body";
export const coverScrollRoot = `${catalogScrollRoot}, .detail-stack`;

function scrollRoot(target: Element): Element | null {
  const library = target.closest(coverScrollRoot);
  if (library) return library;
  let parent = target.parentElement;
  while (parent && parent !== document.body && parent !== document.documentElement) {
    const style = getComputedStyle(parent);
    if (/(auto|scroll)/.test(`${style.overflowY} ${style.overflowX}`)) return parent;
    parent = parent.parentElement;
  }
  return null;
}

function observeCover(target: Element, initial: boolean, prepare: boolean, update: Target["update"]): () => void {
  const root = scrollRoot(target);
  let pool = observers.get(root);
  if (!pool) {
    const targets = new Map<Element, Target>();
    const visibility = watchPageVisibility(root, () => {
      const covered = visibility.hidden();
      for (const slot of targets.values()) {
        if (slot.intersects || slot.prepare) slot.update(slot.intersects, covered);
      }
    });
    // Keep the usual fast back gesture, but release hidden WebKit resources
    // on pressure. Preserve intersection state for the next foreground event.
    const trim = (event: Event) => {
      if ((event as CustomEvent).detail !== "memory-warning") return;
      const covered = visibility.hidden();
      for (const slot of targets.values()) {
        if (covered || !slot.intersects) slot.update(slot.intersects, covered, true);
      }
    };
    if (window.dlsitePlayer?.isMobile) {
      window.addEventListener("kuma:audio-session", trim);
      root?.addEventListener("scroll", mobileThumbnailScroll, { passive: true });
    }
    // Start decoding the next few rows before they enter the catalog. Keep
    // the smaller back buffer and the mobile request limit during a fling.
    const catalog = window.dlsitePlayer?.isTauri && root?.matches(catalogScrollRoot);
    const rootMargin = window.dlsitePlayer?.isMobile
      ? (catalog ? "440px 0px 760px" : "440px 0px")
      : (catalog ? "180px 0px 640px" : "180px");
    const observer = new IntersectionObserver((entries) => {
      const covered = visibility.hidden();
      for (const entry of entries) {
        const slot = targets.get(entry.target);
        if (!slot || slot.intersects === entry.isIntersecting) continue;
        slot.intersects = entry.isIntersecting;
        slot.update(entry.isIntersecting, covered);
      }
    }, { root, rootMargin, threshold: 0 });
    pool = { observer, targets, hidden: visibility.hidden, dispose() {
      observer.disconnect();
      visibility.dispose();
      window.removeEventListener("kuma:audio-session", trim);
      root?.removeEventListener("scroll", mobileThumbnailScroll);
    } };
    observers.set(root, pool);
  }
  const current = pool;
  current.targets.set(target, { intersects: initial, prepare, update });
  if (initial) update(true, current.hidden());
  current.observer.observe(target);
  return () => {
    current.targets.delete(target);
    current.observer.unobserve(target);
    if (!current.targets.size) {
      current.dispose();
      if (observers.get(root) === current) observers.delete(root);
    }
  };
}

/** Mobile feeds keep their scroll geometry but release offscreen image nodes. */
export function useNearComicViewport(immediate: boolean, complete: boolean, release: boolean, prepare = false) {
  const container = useRef<HTMLSpanElement>(null);
  const [near, setNear] = useState(() => immediate || typeof IntersectionObserver === "undefined");
  const keep = !release && (immediate || complete);
  const decoded = useEffectEvent(() => complete);
  const wasNear = useEffectEvent(() => near);
  useEffect(() => {
    if (keep || typeof IntersectionObserver === "undefined" || !container.current) return;
    // Keep decoded pixels for short reversals. Cancel pending work immediately
    // so a fast scroll cannot fill the connection pool with discarded images.
    let timer: number | undefined;
    let trimmed = false;
    // Sorting can move an eager card outside the viewport without remounting it.
    // Its first "outside" notification must still release the previous request.
    const stop = observeCover(container.current, immediate || wasNear(), prepare, (intersects, hidden, trim) => {
      window.clearTimeout(timer);
      // The inert MutationObserver can run after a same-task warning but
      // before React commits it. Do not resurrect a decoded image in between.
      if (release && trim) trimmed = true;
      if (intersects && !hidden) trimmed = false;
      if (trimmed) setNear(false);
      else if (prepare) setNear(!hidden || decoded());
      else if (release && !intersects && decoded()) timer = window.setTimeout(() => setNear(false), 300);
      else setNear(intersects && (!hidden || decoded()));
    });
    return () => { stop(); window.clearTimeout(timer); };
  }, [keep, release, immediate, prepare]);
  return { container, near: keep || near };
}
