import { useReelCoverRetry } from "../hooks/useCoverRetry";
import { gatewayReady } from "../tauri/mediaRecovery";
import { useLayoutEffect, useReducer, useRef, useState, type PointerEvent } from "react";
import { MusicNotes } from "@phosphor-icons/react";
import { flushSync } from "react-dom";
import fallbackCover from "../../../build/icon-source.png";
import { reelAxis } from "../hooks/reelGesture";
import { useArtworkZoom } from "../hooks/useArtworkZoom";
import { ArtworkPreview } from "./ArtworkPreview";
import { swipeThreshold, type useWorkGallery } from "../hooks/useWorkGallery";
import "./now-playing-gallery.css";

type Gallery = ReturnType<typeof useWorkGallery>;
type Props = Pick<Gallery, "images" | "index" | "offset" | "move"> & ({
  detailTitle: string;
  failed?: never;
  onError?: never;
  onRetry?: never;
  onReady?: never;
} | {
  detailTitle?: never;
  failed: ReadonlySet<string>;
  onError: (url: string) => void;
  onRetry: (url: string) => void;
  onReady: (image: HTMLImageElement) => void;
});

type DetailTouch = {
  axis: ReturnType<typeof reelAxis>;
  continuing: boolean;
  list: HTMLElement | null;
  lastY: number;
  lastTime: number;
  velocity: number;
};

type Drag = {
  touch: DetailTouch | null;
  id: number; x: number; y: number; time: number; origin: number; width: number;
  canPage: boolean; reduced: boolean; moved: boolean; waiting: HTMLImageElement[];
};
const outerPage = (n: number) => Math.sign(n) * Math.ceil(Math.abs(n));
const reducedMotion = () => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;

/** Position is measured in pages relative to the last loaded selection.
 * Only the two pages straddling the viewport move, including across the wrap. */
export function ArtworkReel({ images, index, offset: step, move, detailTitle, failed, onError, onRetry, onReady }: Props) {
  const detail = detailTitle !== undefined;
  const [showPosition, setShowPosition] = useState(false);
  const suppressClick = useRef(false);
  const surface = useRef<HTMLDivElement>(null);
  const current = useRef<HTMLImageElement>(null);
  const drag = useRef<Drag | null>(null);
  const position = useRef(0);
  const animation = useRef(0);
  const inertia = useRef(0);
  const [shown, setShown] = useState<string | null>(null);
  const [ready, signalReady] = useReducer(value => value + 1, 0);
  const [band, setBand] = useState(0);
  const [outgoing, setOutgoing] = useState<{ url: string; page: number } | null>(null);
  const selected = images[index]!;
  const count = images.length;
  const [missingCover, setMissingCover] = useState<string | null>(null);
  const cover = selected.cover ? selected.url : null;
  useReelCoverRetry(surface, cover, !!cover && (detail ? missingCover === cover : !!failed?.has(cover)), () => {
    if (!cover) return;
    if (onRetry) onRetry(cover);
    else {
      setMissingCover(null);
      if (current.current?.dataset.fallbackApplied === cover) retryOriginal(current.current, cover);
    }
  });
  const from = images.findIndex(image => image.url === shown);
  const visible = from < 0 ? index : from;
  const { fullscreen, zoom } = useArtworkZoom(surface, detail && visible === 0);
  const pending = shown !== selected.url;
  const slide = outgoing && !pending ? (step < 0 ? "previous" : "next") : undefined;

  // Change the rendered pair only when crossing a page boundary. Pointer moves
  // and easing frames inside the same pair never render the thumbnail list.
  function place(value: number, syncPair = false) {
    const page = outerPage(value);
    if (page !== outerPage(position.current)) {
      // Pointer and animation frames must mount the next pair before shifting
      // the existing pixels. A reveal already runs inside a layout effect.
      if (syncPair) flushSync(() => setBand(page));
      else setBand(page);
    }
    position.current = value;
    surface.current?.style.setProperty("--reel-shift", `${-value * 100}%`);
  }

  function stop() {
    cancelAnimationFrame(animation.current);
    animation.current = 0;
  }

  function settle() {
    stop();
    const start = position.current;
    const finish = () => {
      place(0);
      setOutgoing(null);
      animation.current = 0;
    };
    if (!start || reducedMotion()) return finish();
    // Same remaining-distance timing and ease-out as the mobile CoverReel.
    const duration = 120 + 150 * Math.min(1, Math.abs(start));
    const since = performance.now();
    const tick = (now: number) => {
      const t = Math.max(0, (now - since) / duration);
      if (t >= 1) return finish();
      place(start * (1 - t) ** 3, true);
      animation.current = requestAnimationFrame(tick);
    };
    animation.current = requestAnimationFrame(tick);
  }

  function reveal() {
    if (!pending) return;
    if (current.current) onReady?.(current.current);
    setShown(selected.url);
    if (fullscreen && from >= 0 && step !== 0) setShowPosition(true);
    const animate = from >= 0 && step !== 0 && !failed?.has(selected.url) && !reducedMotion();
    if (animate) {
      // Rebase without moving the pixels under the pointer. A thumbnail jump
      // can have a different neighbour than the natural order of the reel.
      setOutgoing({ url: shown!, page: -step });
      place(position.current - step);
    } else {
      place(0);
    }
    settle();
  }

  useLayoutEffect(() => {
    if (!pending) {
      if (!drag.current && position.current && !animation.current) settle();
      return;
    }
    const image = current.current;
    // A preview or an interrupted slide can become current without a new load.
    if (failed?.has(selected.url) || image?.dataset.ready) reveal();
  }, [selected.url, pending, failed, ready]);

  function retryOriginal(image: HTMLImageElement, original: string) {
    delete image.dataset.fallbackApplied;
    delete image.dataset.ready;
    image.src = original;
  }

  useLayoutEffect(() => {
    if (!detail) return;
    const retry = () => {
      for (const image of surface.current?.querySelectorAll<HTMLImageElement>("img[data-fallback-applied]") ?? []) {
        const original = image.dataset.fallbackApplied;
        if (!original) continue;
        setMissingCover(null);
        retryOriginal(image, original);
      }
    };
    const event = window.dlsitePlayer?.recoverGateway ? gatewayReady : "online";
    window.addEventListener(event, retry);
    return () => window.removeEventListener(event, retry);
  }, [detail]);

  async function loaded(image: HTMLImageElement) {
    if (image.decode) {
      try { await image.decode(); }
      catch { if (!image.naturalWidth) return; }
    }
    image.dataset.ready = "true";
    // A preloaded neighbour can become current while decode is in flight.
    if (image === current.current) signalReady();
  }

  useLayoutEffect(() => {
    if (!showPosition) return;
    if (!fullscreen || count < 2) {
      setShowPosition(false);
      return;
    }
    // Count from the last revealed photo, not the start of a slow request.
    const timer = window.setTimeout(() => setShowPosition(false), 1500);
    return () => window.clearTimeout(timer);
  }, [fullscreen, showPosition, shown, count]);

  useLayoutEffect(() => {
    if (!fullscreen) return;
    const owner = detail ? surface.current : surface.current?.closest<HTMLElement>(".now-playing-gallery");
    surface.current?.parentElement?.focus({ preventScroll: true });
    return () => owner?.focus({ preventScroll: true });
  }, [fullscreen, detail]);

  function stopScroll() {
    if (inertia.current) cancelAnimationFrame(inertia.current);
    inertia.current = 0;
  }

  function scrollDetail(touch: DetailTouch, event: PointerEvent<HTMLDivElement>, reduced: boolean) {
    const list = touch.list;
    if (!list) return;
    const distance = touch.lastY - event.clientY;
    const elapsed = event.timeStamp - touch.lastTime;
    if (distance) {
      list.scrollTop += distance;
      const speed = distance / Math.max(8, elapsed);
      touch.velocity = elapsed > 90 ? speed : touch.velocity * .35 + speed * .65;
      touch.lastY = event.clientY;
      touch.lastTime = event.timeStamp;
    }
    if (event.type !== "pointerup" || reduced || event.timeStamp - touch.lastTime > 90 || Math.abs(touch.velocity) < .12) return;

    const start = performance.now();
    const origin = list.scrollTop;
    const limit = list.scrollHeight - list.clientHeight;
    const travel = Math.max(-2.5, Math.min(2.5, touch.velocity)) * 180;
    const glide = (now: number) => {
      const remaining = travel * Math.exp(-Math.max(0, now - start) / 180);
      const top = origin + travel - remaining;
      list.scrollTop = top;
      inertia.current = top > 0 && top < limit && Math.abs(remaining) > 1 ? requestAnimationFrame(glide) : 0;
    };
    inertia.current = requestAnimationFrame(glide);
  }

  function cancelDrag() {
    stopScroll();
    const held = drag.current;
    if (!held) return;
    drag.current = null;
    suppressClick.current = !!held.touch;
    if (held.canPage && (!held.touch || held.touch.axis === "page")) settle();
  }

  useLayoutEffect(() => {
    const interrupt = (event: globalThis.PointerEvent) => {
      if (event.pointerType === "touch" && !event.isPrimary && drag.current?.touch) cancelDrag();
      else if (!(event.target instanceof Node) || !surface.current?.contains(event.target)) stopScroll();
    };
    window.addEventListener("blur", cancelDrag);
    if (detail && window.dlsitePlayer?.isMobile) {
      window.addEventListener("pointerdown", interrupt, true);
      window.addEventListener("wheel", stopScroll, { passive: true });
    }
    return () => {
      window.removeEventListener("blur", cancelDrag);
      window.removeEventListener("pointerdown", interrupt, true);
      window.removeEventListener("wheel", stopScroll);
      stopScroll();
      stop();
    };
  }, [detail]);

  function begin(event: PointerEvent<HTMLDivElement>) {
    if (!event.isPrimary || event.button !== 0 || event.ctrlKey || drag.current) return;
    event.preventDefault();
    suppressClick.current = false;
    if (!fullscreen) event.currentTarget.closest<HTMLElement>(".now-playing-gallery")?.focus({ preventScroll: true });
    const canPage = count > 1 && !pending;
    const touch: DetailTouch | null = detail && count > 1 && event.pointerType === "touch" && window.dlsitePlayer?.isMobile ? {
      axis: "pending", continuing: !!animation.current || (pending && from >= 0),
      list: fullscreen ? null : event.currentTarget.closest<HTMLElement>(".detail-stack"),
      lastY: event.clientY, lastTime: event.timeStamp, velocity: 0,
    } : null;
    const stoppingScroll = !!inertia.current;
    stopScroll();
    event.currentTarget.setPointerCapture(event.pointerId);
    if (canPage && !touch) stop();
    drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY, time: event.timeStamp,
      origin: position.current, width: event.currentTarget.getBoundingClientRect().width,
      canPage, reduced: reducedMotion(), moved: stoppingScroll, touch,
      waiting: Array.from(event.currentTarget.querySelectorAll<HTMLImageElement>("img:not([data-ready])")) };
  }

  function track(event: PointerEvent<HTMLDivElement>) {
    const held = drag.current;
    if (!held || held.id !== event.pointerId) return;
    if (event.type !== "pointermove" && event.type !== "pointerup") return cancelDrag();
    const dx = held.x - event.clientX;
    const dy = held.y - event.clientY;
    const distance = Math.abs(dx);
    if (distance > 6 || Math.abs(dy) > 6) held.moved = true;
    const touch = held.touch;
    if (touch?.axis === "pending") {
      touch.axis = reelAxis(dx, dy, touch.continuing);
      if (touch.axis === "page" && held.canPage) {
        // Catch the current snap only after the finger commits to a new page.
        stop();
        held.origin = position.current;
      }
    }
    if (event.type === "pointerup") {
      drag.current = null;
      suppressClick.current = held.moved;
    }
    if (touch?.axis === "scroll") return scrollDetail(touch, event, held.reduced);
    const horizontal = touch ? touch.axis === "page" : distance > Math.abs(dy);
    if (event.type === "pointermove") {
      if (!held.canPage || !horizontal || !held.width || held.reduced) return;
      // Don't pull the current photo off an undecoded neighbour. Release still
      // selects it, and reveal starts the same slide as soon as it's ready.
      const neighbour = images[(index + Math.sign(dx) + count) % count]!.url;
      if (held.waiting.some(image => !image.dataset.ready && image.getAttribute("src") === neighbour)) return;
      place(held.origin + dx / held.width, true);
      return;
    }
    // A second flick can skip a slow image without exposing an empty frame.
    if (touch && !horizontal) return;
    if (!held.canPage && (!touch || count < 2 || from < 0)) return;
    const flick = distance >= 32 && distance > (event.timeStamp - held.time) * .45;
    const dragged = held.width ? distance > held.width * .3 : distance >= swipeThreshold;
    if (!horizontal || (!flick && !dragged)) return settle();
    const pages = Math.sign(dx) * (held.width ? Math.max(1, Math.round(distance / held.width)) : 1);
    if (pages % count === 0) {
      place(position.current - pages);
      return settle();
    }
    move(pages);
  }

  // The requested image stays mounted even if it hasn't loaded yet. This
  // keeps the previous image visible on slow connections and ignores stale loads.
  const pages = new Map<string, number | null>();
  pages.set(selected.url, pending && from >= 0 ? step : 0);
  if (from >= 0) {
    // A long drag may show the current URL again, one full cycle away.
    for (const page of band ? [band - Math.sign(band), band] : [0]) {
      const url = outgoing?.page === page ? outgoing.url : images[((from + page) % count + count) % count]!.url;
      if (!pending || url !== selected.url) pages.set(url, page);
    }
    // A hidden neighbour keeps its decoded node when it enters the reel.
    if (detail || fullscreen) {
      for (const direction of [-1, 1]) {
        const url = images[(from + direction + count) % count]!.url;
        if (!pages.has(url)) pages.set(url, null);
      }
    }
  }

  const alt = detail
    ? visible === 0 ? `${detailTitle} 封面` : `${detailTitle} 图片 ${visible + 1}`
    : selected.cover ? "作品封面" : `作品图片 ${index + 1}`;

  return (
    <div className={detail ? "artwork-viewer work-detail-cover-view" : "artwork-viewer"}
      popover={fullscreen ? "manual" : undefined}
      tabIndex={fullscreen ? -1 : undefined}
      role={fullscreen ? "dialog" : undefined} aria-modal={fullscreen || undefined}
      aria-label={fullscreen ? "全屏查看图片" : undefined}
      aria-description={fullscreen ? "单击任意位置或按 Esc 退出全屏" : undefined}
      onContextMenu={event => { if (fullscreen) event.preventDefault(); }}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing || event.ctrlKey || event.metaKey || event.altKey) return;
        if (!fullscreen) {
          if (event.key !== "Enter" && event.key !== " ") return;
          zoom(true);
        } else if (event.key === "Escape" || event.key === "Enter" || event.key === " ") zoom(false);
        else if (event.key === "ArrowLeft" || event.key === "ArrowRight") move(event.key === "ArrowLeft" ? -1 : 1);
        else if (event.key === "Tab") event.currentTarget.focus({ preventScroll: true });
        else return;
        event.preventDefault();
        event.stopPropagation();
      }}
      onClick={() => {
        if (!suppressClick.current) zoom();
        suppressClick.current = false;
      }}>
      <div ref={surface} className={detail ? "gallery-reel" : "now-playing-art now-playing-gallery-art gallery-reel"}
        role={!fullscreen ? "button" : undefined} tabIndex={fullscreen ? -1 : 0}
        aria-haspopup={!fullscreen ? "dialog" : undefined}
        aria-label={detail ? fullscreen ? undefined : "全屏查看图片" : selected.cover ? "正在播放封面" : "正在播放图片"}
        data-paged={count > 1 || undefined} data-moving={band !== 0 || undefined}
        onPointerDown={begin} onPointerMove={track} onPointerUp={track} onPointerCancel={track} onLostPointerCapture={track}
        onWheel={event => { if (drag.current) event.stopPropagation(); }}>
        {pending && from < 0 && !failed?.has(selected.url) &&
          <span aria-hidden="true" className="artwork-placeholder">
            <ArtworkPreview url={selected.url} /><MusicNotes size={40} weight="duotone" />
          </span>}
        {pending && from >= 0 && <span role="status" className="gallery-wait">正在加载第 {index + 1} 张图片…</span>}
        {[...pages].map(([url, page]) => {
          const active = url === selected.url;
          const primary = detail ? url === images[visible]!.url : active;
          const style = page === null ? undefined : {
            transform: `translate3d(calc(${page * 100}% + var(--reel-shift, 0%)), 0, 0)`,
            objectFit: detail && (fullscreen || url !== images[0]!.url) ? "contain" as const : undefined,
          };
          if (failed?.has(url)) return page === null ? null : (
            <div key={url} style={style} className="now-playing-gallery-placeholder now-playing-gallery-error"
              role="status" aria-hidden={!active || undefined}>
              <span>图片加载失败</span>
              {count > 1 && <span>可以切换查看其他图片。</span>}
            </div>
          );
          return (
            <img key={url} ref={active ? current : undefined} src={url} hidden={page === null}
              decoding="async" fetchPriority={active ? "high" : "low"}
              className={detail ? primary ? "work-detail-cover" : undefined : "now-playing-gallery-image"}
              style={style} draggable={false} aria-hidden={!primary || undefined} alt={primary ? alt : ""}
              data-waiting={active && pending && from >= 0 || undefined}
              data-outgoing={page !== null && !active && (pending || !!outgoing) || undefined}
              data-slide={page !== null ? slide : undefined}
              onLoad={event => void loaded(event.currentTarget)}
              onError={({ currentTarget }) => {
                if (onError) onError(url);
                else if (!currentTarget.dataset.fallbackApplied) {
                  if (images[0]?.cover && url === images[0].url) setMissingCover(url);
                  currentTarget.dataset.fallbackApplied = url;
                  currentTarget.src = fallbackCover;
                }
              }} />
          );
        })}
      </div>
      {fullscreen && <div className="artwork-shade" aria-hidden="true" />}
      {(fullscreen || detail) && count > 1 && (
        <span key={fullscreen ? "full" : "compact"} className="work-detail-cover-position"
          aria-hidden={fullscreen && !showPosition ? true : undefined}>{visible + 1} / {count}</span>
      )}
    </div>
  );
}
