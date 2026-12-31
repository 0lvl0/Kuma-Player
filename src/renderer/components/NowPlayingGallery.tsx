import { gatewayReady } from "../tauri/mediaRecovery";
import { CaretLeft, CaretRight, Images } from "@phosphor-icons/react";
import { memo, useEffect, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { swipeThreshold, useWorkGallery } from "../hooks/useWorkGallery";
import { ContextMenu, menuPoint, type MenuPoint } from "./ContextMenu";
import { ArtworkReel } from "./ArtworkReel";
import { WorkImage } from "./WorkImageTile";
import { sharedImage, workImageBatch } from "../hooks/workImages";
import { cardPreview, localCardPreview, PlayerCover } from "./CardArtwork";
import { audioTrackName } from "./PlaybackControls";
import type { WorkSummary } from "./types";
import "./now-playing-gallery.css";

// The parent button is keyed by URL. Keep each reveal local and let the
// browser defer offscreen photos without starting a cover retry timer.
const GalleryThumbnail = memo(function GalleryThumbnail({ url, eager }: { url: string; eager?: boolean }) {
  const [ready, setReady] = useState(false);
  return <WorkImage src={url} preview alt="" loading={eager ? "eager" : "lazy"} decoding="async" fetchPriority="low" draggable={false}
    data-artwork={ready ? "ready" : "loading"} onLoad={async ({ currentTarget }) => {
      try { await currentTarget.decode?.(); }
      catch { if (!currentTarget.naturalWidth) return; }
      setReady(true);
    }} />;
});

// Some WebViews lack CanvasRenderingContext2D.filter. Blur the 24×16 tint
// once per photo, before scaling it to the window. Two weighted passes work
// with cross-origin images and never read pixels back from the canvas.
function blurTint(canvas: HTMLCanvasElement, context: CanvasRenderingContext2D) {
  const scratch = document.createElement("canvas");
  scratch.width = canvas.width;
  scratch.height = canvas.height;
  const temp = scratch.getContext("2d");
  if (!temp) return;
  const weights = [1, 2, 4, 6, 7, 6, 4, 2, 1];
  for (const [target, source] of [[temp, canvas], [context, scratch]] as const) {
    target.save();
    target.clearRect(0, 0, canvas.width, canvas.height);
    target.globalCompositeOperation = "lighter";
    weights.forEach((weight, index) => {
      target.globalAlpha = weight / 33;
      const offset = index - 4;
      target.drawImage(source, source === canvas ? offset : 0, source === canvas ? 0 : offset);
    });
    target.restore();
  }
}

/** The parent keys this component by work.id; track changes keep the same gallery. */
export const NowPlayingGallery = memo(function NowPlayingGallery({ work, trackName }: {
  work: WorkSummary;
  trackName?: string | null;
}) {
  const tauri = window.dlsitePlayer?.isTauri === true;
  const track = tauri && trackName?.trim() ? trackName : null;
  const gallery = useWorkGallery(work);
  const { images, index, selected, multiple, setSelectedUrl, move, handleWheel } = gallery;
  const [failedUrls, setFailedUrls] = useState<ReadonlySet<string>>(() => new Set());
  useEffect(() => {
    if (!failedUrls.size) return;
    const retry = () => setFailedUrls(new Set());
    const event = window.dlsitePlayer?.recoverGateway ? gatewayReady : "online";
    window.addEventListener(event, retry);
    return () => window.removeEventListener(event, retry);
  }, [failedUrls]);
  const [menu, setMenu] = useState<MenuPoint | null>(null);
  const [hideThumbnails, setHideThumbnails] = useState(false);
  const galleryRef = useRef<HTMLElement>(null);
  const thumbnailsRef = useRef<HTMLDivElement>(null);
  const selectedThumbnailRef = useRef<HTMLButtonElement>(null);
  const drag = useRef<{ id: number; x: number; y: number } | null>(null);
  const base = useRef<HTMLCanvasElement>(null);
  const overlay = useRef<HTMLCanvasElement>(null);
  const [overlayVisible, setOverlayVisible] = useState(false);

  // Blur two small copies of the loaded artwork for the crossfade. No second
  // request or pixel readback is needed, even for cross-origin album covers.
  function updateBackdrop(image: HTMLImageElement) {
    const canvas = (overlayVisible ? base : overlay).current;
    const context = canvas?.getContext("2d");
    if (!canvas || !context) return;
    context.clearRect(0, 0, canvas.width, canvas.height);
    // Assigning an unknown property in WebKit silently creates an expando
    // instead of applying the blur. Check support before the first write.
    const canvasFilter = typeof context.filter === "string";
    if (canvasFilter) context.filter = "blur(2px) saturate(1.35)";
    const fallback = !canvasFilter || context.filter === "none";
    canvas.toggleAttribute("data-css-saturate", fallback);
    try {
      context.drawImage(image, -3, -2, canvas.width + 6, canvas.height + 4);
    } catch {
      // A replaced decoder can lose its image between onReady and drawing.
      return;
    }
    if (fallback) blurTint(canvas, context);
    setOverlayVisible(!overlayVisible);
  }

  useEffect(() => {
    const strip = thumbnailsRef.current;
    const thumbnail = selectedThumbnailRef.current;
    if (!strip || !thumbnail) return;
    const keepSelectionVisible = () => {
      const stripBounds = strip.getBoundingClientRect();
      const thumbnailBounds = thumbnail.getBoundingClientRect();
      const left = stripBounds.left + strip.clientLeft;
      const right = left + strip.clientWidth;
      // Scroll only the horizontal strip; scrollIntoView could move the playback page.
      if (thumbnailBounds.left < left) strip.scrollLeft = Math.max(0, strip.scrollLeft + thumbnailBounds.left - left);
      else if (thumbnailBounds.right > right) strip.scrollLeft += thumbnailBounds.right - right;
    };
    keepSelectionVisible();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(keepSelectionVisible);
    observer.observe(strip);
    return () => observer.disconnect();
  }, [index, images, hideThumbnails]);

  const startDrag = (event: PointerEvent<HTMLDivElement>) => {
    if (!event.isPrimary || event.button !== 0 || event.ctrlKey) return;
    event.preventDefault();
    if (!multiple) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY };
  };
  const trackDrag = (event: PointerEvent<HTMLDivElement>) => {
    const start = drag.current;
    if (!start || start.id !== event.pointerId) return;
    const dx = event.clientX - start.x;
    const horizontal = Math.abs(dx) > Math.abs(event.clientY - start.y);
    if (event.type === "pointermove") {
      const shift = horizontal ? Math.max(-36, Math.min(36, dx / 2)) : 0;
      event.currentTarget.style.setProperty("--gallery-drag", shift + "px");
      return;
    }
    drag.current = null;
    event.currentTarget.style.removeProperty("--gallery-drag");
    if (event.type === "pointerup" && horizontal && Math.abs(dx) >= swipeThreshold) move(-Math.sign(dx));
  };
  const handleKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    delete event.currentTarget.dataset.pointerFocus;
    if (event.defaultPrevented || event.nativeEvent.isComposing
      || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    // Playback shortcuts listen on document in the bubble phase.
    event.preventDefault();
    event.stopPropagation();
    if (!multiple) return;
    if (event.key === "Home") setSelectedUrl(images[0]!.url);
    else if (event.key === "End") setSelectedUrl(images[images.length - 1]!.url);
    else move(event.key === "ArrowLeft" ? -1 : 1);
  };
  const failed = selected && failedUrls.has(selected.url);
  const alt = selected?.cover ? "作品封面" : `作品图片 ${index + 1}`;

  return (
    <section className="now-playing-gallery" data-tauri-gallery={tauri || undefined}
      aria-label="作品图片浏览器" tabIndex={0} ref={galleryRef} onKeyDown={handleKeyDown}
      onPointerDownCapture={event => { event.currentTarget.dataset.pointerFocus = "true"; }}
      onBlur={event => { if (event.target === event.currentTarget) delete event.currentTarget.dataset.pointerFocus; }}
      onContextMenu={event => {
        if (!tauri || !multiple || event.defaultPrevented) return;
        if (event.target instanceof Element && event.target.closest("[data-context-menu]")) return;
        setMenu(menuPoint(event));
      }}>
      {selected && !failed && (
        <div className="now-playing-backdrop" aria-hidden="true">
          <canvas ref={base} width={24} height={16} />
          <canvas ref={overlay} width={24} height={16} style={{ opacity: overlayVisible ? 1 : 0 }} />
        </div>
      )}
      <div className="now-playing-art-stage now-playing-gallery-stage"
        onWheel={event => { if (!drag.current) handleWheel(event); }}>
        {tauri && selected ? (
          <ArtworkReel {...gallery} failed={failedUrls} onReady={updateBackdrop}
            onRetry={url => setFailedUrls(previous => {
              const next = new Set(previous);
              next.delete(url);
              return next;
            })}
            onError={url => setFailedUrls(previous => new Set(previous).add(url))} />
        ) : (
          <div className="now-playing-art now-playing-gallery-art" aria-label={!selected || selected.cover ? "正在播放封面" : "正在播放图片"}
            data-paged={multiple || undefined} onPointerDown={startDrag} onPointerMove={trackDrag}
            onPointerUp={trackDrag} onPointerCancel={trackDrag} onLostPointerCapture={trackDrag}>
            {!selected ? (
              <div className="now-playing-art-placeholder now-playing-gallery-placeholder">暂无作品图片</div>
            ) : failed ? (
              <div className="now-playing-gallery-placeholder now-playing-gallery-error" role="status">
                <span>图片加载失败</span>
                {multiple ? <span>可以切换查看其他图片。</span> : null}
              </div>
            ) : (
              <img
                className="now-playing-gallery-image"
                key={selected.url}
                src={selected.url}
                alt={alt}
                draggable={false}
                onLoad={(event) => updateBackdrop(event.currentTarget)}
                onError={() => setFailedUrls((previous) => new Set(previous).add(selected.url))}
              />
            )}
          </div>
        )}
        {multiple ? <>
          <button type="button" className="now-playing-gallery-navigation now-playing-gallery-previous" aria-label="上一张图片" onClick={() => move(-1)}>
            <CaretLeft aria-hidden="true" size={21} weight="bold" />
          </button>
          <button type="button" className="now-playing-gallery-navigation now-playing-gallery-next" aria-label="下一张图片" onClick={() => move(1)}>
            <CaretRight aria-hidden="true" size={21} weight="bold" />
          </button>
        </> : null}
      </div>
      {selected || track ? (
        <div className={multiple || track ? "now-playing-gallery-controls" : "visually-hidden"}>
          {track && <span className="now-playing-gallery-track" title={track} dir="auto"
            data-context-menu="音轨名称" data-context-copy={audioTrackName(track)} data-context-copy-label="复制音轨名">{audioTrackName(track)}</span>}
          {selected && <output className="now-playing-gallery-counter" aria-label="图片位置" aria-live="polite" aria-atomic="true">
            {index + 1} / {images.length}
          </output>}
        </div>
      ) : null}
      {multiple && !hideThumbnails ? (
        <div className="now-playing-gallery-thumbnails" role="group" aria-label="作品图片缩略图" ref={thumbnailsRef}>
          {images.map((image, imageIndex) => (
            <button
              className="now-playing-gallery-thumbnail"
              key={image.url}
              type="button"
              aria-label={`查看第 ${imageIndex + 1} 张图片`}
              aria-current={imageIndex === index ? "true" : undefined}
              ref={imageIndex === index ? selectedThumbnailRef : undefined}
              onClick={() => setSelectedUrl(image.url)}
            >
              {sharedImage(image.url) ? <GalleryThumbnail url={image.url} eager={images.length <= workImageBatch + 1} />
                : tauri && image.cover
                ? <PlayerCover url={localCardPreview(cardPreview(image.url))} lazy />
                : <GalleryThumbnail url={tauri ? localCardPreview(cardPreview(image.url)) : image.url} />}
            </button>
          ))}
        </div>
      ) : null}
      {multiple && menu && <ContextMenu label="图片浏览" point={menu}
        onClose={() => setMenu(null)} onEscape={() => {
          if (galleryRef.current) delete galleryRef.current.dataset.pointerFocus;
          galleryRef.current?.focus({ preventScroll: true });
        }}>
        <button type="button" role="menuitem" onClick={() => move(-1)}>
          <CaretLeft size={17} aria-hidden="true" />上一张图片
        </button>
        <button type="button" role="menuitem" onClick={() => move(1)}>
          <CaretRight size={17} aria-hidden="true" />下一张图片
        </button>
        <button type="button" role="menuitem" onClick={() => setHideThumbnails(value => !value)}>
          <Images size={17} aria-hidden="true" />{hideThumbnails ? "显示缩略图" : "隐藏缩略图"}
        </button>
      </ContextMenu>}
    </section>
  );
});
