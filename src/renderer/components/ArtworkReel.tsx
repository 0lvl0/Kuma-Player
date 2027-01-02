import { useReelCoverRetry } from "../hooks/useCoverRetry";
import { gatewayReady } from "../tauri/mediaRecovery";
import { Fragment, useEffectEvent, useLayoutEffect, useMemo, useReducer, useRef, useState, type PointerEvent } from "react";
import { flushSync } from "react-dom";
import fallbackCover from "../../../build/icon-source.png";
import { consumePanWheel, galleryPan, macTrackpad, reelAxis, type GalleryPan } from "../hooks/reelGesture";
import { dragVelocity, releaseProgress, releaseSlope } from "../hooks/gestureMotion";
import { useArtworkZoom } from "../hooks/useArtworkZoom";
import { useImageZoom } from "../hooks/useImageZoom";
import { ArtworkPreview } from "./ArtworkPreview";
import { WorkImage } from "./WorkImageTile";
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

type Pan = { origin: number; width: number; time: number; reduced: boolean; velocity: ReturnType<typeof dragVelocity> };
type Drag = Pan & {
  touch: DetailTouch | null;
  id: number; x: number; y: number; canPage: boolean; moved: boolean;
};
const flicked = (distance: number, elapsed: number) => distance >= 32 && distance > elapsed * .45;
const outerPage = (n: number) => Math.sign(n) * Math.ceil(Math.abs(n));
const reducedMotion = () => window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true;

// Only already decoded originals can stay beyond the active pages. Keep the
// actual keyed img, so returning to a photo needs no new request or reveal.
type DecodedPhoto = { url: string; bytes: number; viewed: boolean };
const extraBytes = 144 * 1024 * 1024;
const extraPhotos = 16;

/** Position is measured in pages relative to the selection, even while it loads.
 * Only the two pages straddling the viewport move, including across the wrap. */
export function ArtworkReel({ images, index, offset: step, move, detailTitle, failed, onError, onRetry, onReady }: Props) {
  const detail = detailTitle !== undefined;
  const [showPosition, setShowPosition] = useState(false);
  const suppressClick = useRef(false);
  const viewer = useRef<HTMLDivElement>(null);
  const surface = useRef<HTMLDivElement>(null);
  const current = useRef<HTMLImageElement>(null);
  const drag = useRef<Drag | null>(null);
  const trackpad = useRef<Pan | null>(null);
  const releaseSpeed = useRef<number | undefined>(undefined);
  const position = useRef(0);
  const animation = useRef(0);
  const inertia = useRef(0);
  const selected = images[index]!;
  const [anchor, setAnchor] = useState(selected.url);
  const [preview, setPreview] = useState(true);
  const [ready, signalReady] = useReducer(value => value + 1, 0);
  const [band, setBand] = useState(0);
  const [outgoing, setOutgoing] = useState<Map<number, string> | null>(null);
  const count = images.length;
  const urls = useMemo(() => new Map(images.map((image, i) => [image.url, i])), [images]);
  const [decoded, setDecoded] = useState<DecodedPhoto[]>([]);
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
  const { fullscreen, zoom } = useArtworkZoom(surface, detail && index === 0);
  const slide = outgoing ? (step < 0 ? "previous" : "next") : undefined;

  // Change the rendered pair only when crossing a page boundary. Pointer moves
  // and easing frames inside the same pair never render the thumbnail list.
  function place(value: number, syncPair = false) {
    const page = outerPage(value);
    if (page !== outerPage(position.current)) {
      // Pointer and animation frames must mount the next pair before shifting
      // the existing pixels. Selection changes already run in a layout effect.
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

  function settle(velocity?: number) {
    stop();
    const start = position.current;
    const finish = () => {
      place(0);
      setOutgoing(null);
      animation.current = 0;
    };
    if (!start || reducedMotion()) return finish();
    const duration = 120 + 150 * Math.min(1, Math.abs(start));
    const slope = releaseSlope(-start, duration, velocity);
    const since = performance.now();
    const tick = (now: number) => {
      const t = Math.max(0, (now - since) / duration);
      if (t >= 1) return finish();
      place(start * (1 - releaseProgress(t, slope)), true);
      animation.current = requestAnimationFrame(tick);
    };
    animation.current = requestAnimationFrame(tick);
  }

  // Move the page immediately. An image load must never start, stop or replay a slide.
  useLayoutEffect(() => {
    if (anchor === selected.url) return;
    trackpad.current = null;
    if (current.current?.dataset.ready) remember(current.current, selected.url);
    setAnchor(selected.url);
    setPreview(false);
    if (fullscreen && step) setShowPosition(true);
    // A thumbnail jump can break the natural order. Keep both visible pages
    // in their exact positions if the next gesture interrupts that jump.
    if (step) {
      const leaving = new Map([[-step, anchor]]);
      for (const [url, page] of pages) {
        if (page !== null && page !== step && url !== selected.url) leaving.set(page - step, url);
      }
      setOutgoing(leaving);
    }
    place(step ? position.current - step : 0);
    settle(releaseSpeed.current);
    releaseSpeed.current = undefined;
  }, [selected.url]);

  useLayoutEffect(() => {
    const image = current.current;
    if (image?.dataset.preloadFailed) {
      delete image.dataset.preloadFailed;
      // A shared image is already promoted to foreground by WorkImage.
      if (!image.dataset.workSrc) image.src = selected.url;
    } else if (image?.dataset.ready) {
      onReady?.(image);
      if (preview) {
        // Keep the small cover underneath the original until its fade ends.
        if (reducedMotion() || !surface.current?.querySelector(".artwork-preview:not([hidden])")) {
          setPreview(false);
          return;
        }
        const timer = window.setTimeout(() => setPreview(false), 220);
        return () => window.clearTimeout(timer);
      }
    }
  }, [selected.url, ready]);

  function retryOriginal(image: HTMLImageElement, original: string) {
    delete image.dataset.fallbackApplied;
    delete image.dataset.ready;
    if (image.dataset.workSrc) image.dispatchEvent(new Event("kuma:retry-image"));
    else image.src = original;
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

  function remember(image: HTMLImageElement, url: string) {
    if (window.dlsitePlayer?.isMobile || image.dataset.fallbackApplied || image.dataset.preloadFailed) return;
    const bytes = image.naturalWidth * image.naturalHeight * 4;
    if (!bytes || bytes > extraBytes) return;
    const viewed = image === current.current;
    setDecoded(previous => {
      // Most recent visits first. Speculative decodes can use leftover space
      // but should never displace a photo the user has actually looked at.
      const next = previous.filter(photo => photo.url !== url);
      const firstPreload = viewed ? 0 : next.findIndex(photo => !photo.viewed);
      next.splice(firstPreload < 0 ? next.length : firstPreload, 0, { url, bytes, viewed });
      return next;
    });
  }

  async function loaded(image: HTMLImageElement, url: string) {
    const src = image.src;
    if (image.decode) {
      try { await image.decode(); }
      catch { if (!image.naturalWidth) return; }
    }
    if (!image.isConnected || image.src !== src) return;
    image.dataset.ready = "true";
    remember(image, url);
    // A preloaded neighbour can become current while decode is in flight.
    if (image === current.current) signalReady();
  }

  useLayoutEffect(() => {
    if (!showPosition) return;
    if (!fullscreen || count < 2) {
      setShowPosition(false);
      return;
    }
    const timer = window.setTimeout(() => setShowPosition(false), 1500);
    return () => window.clearTimeout(timer);
  }, [fullscreen, showPosition, selected.url, count]);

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
    if (trackpad.current) {
      trackpad.current = null;
      settle(0);
    }
    const held = drag.current;
    if (!held) return;
    drag.current = null;
    suppressClick.current = !!held.touch;
    if (held.canPage && (!held.touch || held.touch.axis === "page")) settle(0);
  }

  // The inner reel is still moving into place during the first 310 ms.
  useImageZoom(viewer, fullscreen ? selected.url : undefined, "img:not([aria-hidden]):not([hidden])", () => {
    cancelDrag();
    stop();
    place(0);
    setOutgoing(null);
  }, swiped => zoom(false, swiped));

  const pan = useEffectEvent(({ phase, distance }: GalleryPan) => {
    if (viewer.current?.hasAttribute("data-magnified")) return;
    const time = performance.now();
    if (phase === "start") {
      const reel = surface.current;
      const width = reel?.getBoundingClientRect().width;
      if (drag.current || count < 2 || !reel || !width) return;
      stop();
      trackpad.current = { origin: position.current, width, time, reduced: reducedMotion(),
        velocity: dragVelocity(time, distance) };
    }
    const held = trackpad.current;
    if (!held) return;
    if (phase === "cancel") return cancelDrag();
    // AppKit sends cumulative points, including reversals, but never momentum.
    // One stroke can cross at most one photo, even on the compact cover.
    if (!held.reduced) place(held.origin + Math.max(-1, Math.min(1, distance / held.width)), true);
    if (phase !== "end") return held.velocity.sample(distance, time);
    trackpad.current = null;
    const velocity = held.velocity.at(time) / held.width;
    const travel = Math.abs(distance);
    if (travel > Math.min(held.width * .3, 110) || flicked(travel, time - held.time)) {
      releaseSpeed.current = velocity;
      flushSync(() => move(Math.sign(distance)));
    } else settle(velocity);
  });

  useLayoutEffect(() => {
    const reel = surface.current;
    const onPan = (event: Event) => pan((event as CustomEvent<GalleryPan>).detail);
    reel?.addEventListener(galleryPan, onPan);
    // In the top layer WebKit can choose non-cancelable wheel events for
    // the whole gesture if it sees no listener at first contact.
    const wheel = (event: WheelEvent) => { if (trackpad.current) consumePanWheel(event); };
    if (macTrackpad()) reel?.addEventListener("wheel", wheel, { passive: false });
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
      reel?.removeEventListener(galleryPan, onPan);
      reel?.removeEventListener("wheel", wheel);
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
    trackpad.current = null;
    suppressClick.current = false;
    if (!fullscreen) event.currentTarget.closest<HTMLElement>(".now-playing-gallery")?.focus({ preventScroll: true });
    const canPage = count > 1;
    const touch: DetailTouch | null = count > 1 && event.pointerType === "touch" && (fullscreen || (detail && window.dlsitePlayer?.isMobile)) ? {
      axis: "pending", continuing: !!animation.current,
      list: fullscreen ? null : event.currentTarget.closest<HTMLElement>(".detail-stack"),
      lastY: event.clientY, lastTime: event.timeStamp, velocity: 0,
    } : null;
    const stoppingScroll = !!inertia.current;
    stopScroll();
    event.currentTarget.setPointerCapture(event.pointerId);
    if (canPage && !touch) stop();
    drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY, time: event.timeStamp,
      origin: position.current, width: event.currentTarget.getBoundingClientRect().width,
      canPage, reduced: reducedMotion(), moved: stoppingScroll, touch, velocity: dragVelocity(event.timeStamp) };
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
      // Once a pan has started, keep tracking through zero on a reversal.
      if (!held.canPage || !held.width || held.reduced) return;
      if (!horizontal && (touch || position.current === held.origin)) return;
      held.velocity.sample(dx, event.timeStamp);
      place(held.origin + dx / held.width, true);
      return;
    }
    if (!held.canPage || (touch && !horizontal)) return;
    const flick = flicked(distance, event.timeStamp - held.time);
    const dragged = held.width ? distance > held.width * .3 : distance >= swipeThreshold;
    const velocity = held.width ? held.velocity.at(event.timeStamp) / held.width : 0;
    if (!horizontal || (!flick && !dragged)) return settle(velocity);
    const pages = Math.sign(dx) * (held.width ? Math.max(1, Math.round(distance / held.width)) : 1);
    if (pages % count === 0) {
      place(position.current - pages);
      return settle(velocity);
    }
    releaseSpeed.current = velocity;
    move(pages);
  }

  // Keep the pair under the pointer mounted across the selection commit.
  const from = anchor === selected.url ? index : images.findIndex(image => image.url === anchor);
  const pages = new Map<string, number | null>();
  pages.set(selected.url, 0);
  if (from >= 0) {
    // A long drag may show the current URL again, one full cycle away.
    for (const page of band ? [band - Math.sign(band), band] : [0]) {
      const leaving = outgoing?.get(page);
      const url = leaving && urls.has(leaving) ? leaving : images[((from + page) % count + count) % count]!.url;
      pages.set(url, page);
    }
    // A hidden neighbour keeps its decoded node when it enters the reel.
    for (const direction of [-1, 1]) {
      const url = images[(from + direction + count) % count]!.url;
      if (!pages.has(url)) pages.set(url, null);
    }
  }

  // The gesture and its neighbours own their nodes regardless of size.
  // A selection change rebases the pages in a layout effect before paint.
  // Wait for that new pair before evicting anything to make room for it.
  let remaining = extraBytes, slots = extraPhotos;
  const retained = decoded.filter(({ url, bytes }) => {
    if (!urls.has(url) || failed?.has(url)) return false;
    if (pages.has(url)) return true;
    if (anchor === selected.url && (slots <= 0 || bytes > remaining)) return false;
    pages.set(url, null);
    remaining -= bytes;
    slots--;
    return true;
  });
  // Forget evictions with their nodes. A future render must never recreate
  // a discarded img as an unsolicited background request.
  if (retained.length !== decoded.length) setDecoded(retained);

  const alt = detail
    ? index === 0 ? `${detailTitle} 封面` : `${detailTitle} 图片 ${index + 1}`
    : selected.cover ? "作品封面" : `作品图片 ${index + 1}`;

  // Reordering the outgoing image at release recreates its WebKit layer.
  // Only sort the mounted pair and bounded set of retained neighbours.
  const mounted = [...pages].sort(([a], [b]) => (urls.get(a) ?? -1) - (urls.get(b) ?? -1));
  return (
    <div ref={viewer} className={detail ? "artwork-viewer work-detail-cover-view" : "artwork-viewer"}
      data-crop={fullscreen && detail && index === 0 || undefined}
      popover={fullscreen ? "manual" : undefined}
      tabIndex={fullscreen ? -1 : undefined}
      role={fullscreen ? "dialog" : undefined} aria-modal={fullscreen || undefined}
      aria-label={fullscreen ? "全屏查看图片" : undefined}
      aria-description={fullscreen ? "左右滑动翻页，上下滑动、轻点或按 Esc 退出全屏。双击切换原图大小和适应屏幕，双指捏合缩放，放大后拖动查看" : undefined}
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
        {preview && !failed?.has(selected.url) && <ArtworkPreview url={selected.url} />}
        {mounted.map(([url, page]) => {
          const active = url === selected.url;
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
            <Fragment key={url}>
              <WorkImage ref={active ? current : undefined} src={url} hidden={page === null}
                decoding="async" fetchPriority={active ? "high" : "low"}
                className={detail ? active ? "work-detail-cover" : undefined : "now-playing-gallery-image"}
                style={style} draggable={false} aria-hidden={!active || undefined} alt={active ? alt : ""}
                data-outgoing={page !== null && !active && !!outgoing || undefined}
                data-slide={page !== null ? slide : undefined}
                onLoad={event => void loaded(event.currentTarget, url)}
                onError={({ currentTarget }) => {
                  if (currentTarget.dataset.ready) {
                    delete currentTarget.dataset.ready;
                    setDecoded(previous => previous.filter(photo => photo.url !== url));
                  }
                  if (currentTarget !== current.current) {
                    // A background failure shouldn't poison the first real visit.
                    currentTarget.dataset.preloadFailed = "true";
                  } else if (onError) onError(url);
                  else if (!currentTarget.dataset.fallbackApplied) {
                    if (images[0]?.cover && url === images[0].url) setMissingCover(url);
                    currentTarget.dataset.fallbackApplied = url;
                    currentTarget.src = fallbackCover;
                  }
                }} />
              {style && <span className="gallery-wait" style={{ transform: style.transform }}
                role="progressbar" aria-label="正在加载图片" aria-hidden={!active || undefined} />}
            </Fragment>
          );
        })}
      </div>
      {fullscreen && <div className="artwork-shade" aria-hidden="true" />}
      {(fullscreen || detail) && count > 1 && (
        <span key={fullscreen ? "full" : "compact"} className="work-detail-cover-position"
          aria-hidden={fullscreen && !showPosition ? true : undefined}>{index + 1} / {count}</span>
      )}
    </div>
  );
}
