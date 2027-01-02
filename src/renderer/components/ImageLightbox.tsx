import { gatewayReady } from "../tauri/mediaRecovery";
import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from "react";
import { createPortal, flushSync } from "react-dom";
import { ArtworkPreview } from "./ArtworkPreview";
import { WorkImage } from "./WorkImageTile";
import { dragVelocity, releaseProgress, releaseSlope } from "../hooks/gestureMotion";
import { reelAxis } from "../hooks/reelGesture";
import { useImageZoom } from "../hooks/useImageZoom";

interface LightboxImage {
  url: string;
  relativePath: string;
}

interface ImageLightboxProps {
  images: LightboxImage[];
  initialIndex: number;
  open: boolean;
  onClose: () => void;
}

type Drag = {
  id: number; x: number; y: number; left: number; time: number; velocity: ReturnType<typeof dragVelocity>;
  axis?: ReturnType<typeof reelAxis>; continuing: boolean;
};

export function ImageLightbox({ images, initialIndex, open, onClose }: ImageLightboxProps) {
  if (!open || !images.length) return null;
  // Keep the preview outside the detail pane's scrolling and stacking contexts.
  return createPortal(
    <Preview key={initialIndex} images={images} initialIndex={initialIndex} onClose={onClose} />,
    document.body,
  );
}

function Preview({ images, initialIndex, onClose }: Omit<ImageLightboxProps, "open">) {
  const [index, setIndex] = useState(initialIndex);
  // Repeated keys can put the destination several pages ahead of the pixels.
  const [visible, setVisible] = useState(initialIndex);
  const strip = useRef<HTMLDivElement>(null);
  const drag = useRef<Drag | null>(null);
  const moved = useRef(false);
  const frame = useRef(0);
  const last = images.length - 1;
  const clamp = (page: number) => Math.max(0, Math.min(last, page));

  useLayoutEffect(() => {
    const previous = document.activeElement;
    const overflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    const view = strip.current!;
    view.scrollLeft = initialIndex * view.clientWidth;
    view.focus({ preventScroll: true });
    return () => {
      cancelAnimationFrame(frame.current);
      document.body.style.overflow = overflow;
      if (previous instanceof HTMLElement) previous.focus({ preventScroll: true });
    };
  }, [initialIndex]);

  function align(view: HTMLElement, page: number) {
    cancelAnimationFrame(frame.current);
    frame.current = 0;
    if (drag.current) moved.current = true;
    drag.current = null;
    view.scrollLeft = page * view.clientWidth;
    delete view.dataset.panning;
    setVisible(page);
  }

  useImageZoom(strip, images[visible]?.url, ".lightbox-slide:not([aria-hidden]) .lightbox-image", () => {
    setIndex(visible);
    align(strip.current!, visible);
  }, onClose);

  useLayoutEffect(() => {
    const view = strip.current!;
    const resize = () => align(view, index);
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, [index]);

  function turnTo(page: number, velocity?: number) {
    const view = strip.current!;
    cancelAnimationFrame(frame.current);
    drag.current = null;
    const target = clamp(page);
    setIndex(target);
    const start = view.scrollLeft;
    const width = view.clientWidth;
    const distance = target * width - start;
    if (!width || Math.abs(distance) <= 1 || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return align(view, target);
    let center = clamp(Math.round(start / width));
    setVisible(center);

    // Native snap handles trackpads. During a drag, ease just the remaining distance.
    view.dataset.panning = "true";
    const duration = 120 + 150 * Math.min(1, Math.abs(distance) / width);
    const slope = releaseSlope(distance, duration, velocity);
    const since = performance.now();
    const step = (now: number) => {
      const t = Math.max(0, (now - since) / duration);
      if (t >= 1 || view.clientWidth !== width) return align(view, target);
      const left = start + distance * releaseProgress(t, slope);
      const next = clamp(Math.round(left / width));
      if (next !== center) {
        // A burst can cross several pages before the next scroll event.
        center = next;
        flushSync(() => setVisible(next));
      }
      view.scrollLeft = left;
      frame.current = requestAnimationFrame(step);
    };
    frame.current = requestAnimationFrame(step);
  }

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.ctrlKey || event.metaKey || event.altKey) return;
      if (event.key === "Escape" || event.key === "Enter" || event.key === " ") onClose();
      else if (event.key === "ArrowLeft") turnTo(index - 1);
      else if (event.key === "ArrowRight") turnTo(index + 1);
      else if (event.key !== "Tab") return;
      event.preventDefault();
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [index, last, onClose]);

  function begin(event: PointerEvent<HTMLDivElement>) {
    if (!event.isPrimary || event.button !== 0 || event.ctrlKey) return;
    const view = event.currentTarget;
    view.setPointerCapture(event.pointerId);
    const continuing = !!frame.current;
    cancelAnimationFrame(frame.current);
    frame.current = 0;
    if (view.clientWidth) {
      // Catch a moving page without inheriting distant keyboard requests.
      const page = view.scrollLeft / view.clientWidth;
      setIndex(clamp(Math.max(Math.floor(page), Math.min(index, Math.ceil(page)))));
    }
    moved.current = false;
    drag.current = { id: event.pointerId, x: event.clientX, y: event.clientY, left: view.scrollLeft,
      time: event.timeStamp, velocity: dragVelocity(event.timeStamp), continuing,
      axis: event.pointerType === "touch" ? "pending" : undefined };
    view.dataset.panning = "true";
  }

  function track(event: PointerEvent<HTMLDivElement>) {
    const held = drag.current;
    if (!held || held.id !== event.pointerId) return;
    const view = event.currentTarget;
    const dx = held.x - event.clientX;
    const distance = Math.abs(dx);
    const vertical = Math.abs(held.y - event.clientY);
    if (Math.max(distance, vertical) > 6) moved.current = true;
    if (held.axis === "pending") held.axis = reelAxis(dx, vertical, held.continuing);
    const horizontal = held.axis ? held.axis === "page" : distance > vertical;
    if (event.type === "pointermove") {
      if (horizontal) {
        held.velocity.sample(dx, event.timeStamp);
        view.scrollLeft = held.left + dx;
      }
      return;
    }
    const flick = distance >= 32 && distance > (event.timeStamp - held.time) * .45;
    const turn = event.type === "pointerup" && horizontal && (flick || distance > view.clientWidth * .3);
    turnTo(index + (turn ? Math.sign(dx) : 0), event.type === "pointerup" ? held.velocity.at(event.timeStamp) : 0);
  }

  return (
    <div className="lightbox-overlay">
      <div className="image-shade" aria-hidden="true" />
      <div ref={strip} className="lightbox-content" data-context-menu="图片查看操作" role="dialog" aria-modal="true" aria-label="图片查看"
        aria-description="左右滑动或按方向键翻页，上下滑动、轻点或按 Esc 关闭。双击切换原图大小和适应屏幕，双指捏合缩放，放大后拖动查看" tabIndex={-1}
        onPointerDown={begin} onPointerMove={track} onPointerUp={track} onPointerCancel={track} onLostPointerCapture={track}
        onClick={() => { if (!moved.current) onClose(); }}
        onScroll={({ currentTarget: view }) => {
          if (!view.clientWidth || frame.current) return;
          const page = clamp(Math.round(view.scrollLeft / view.clientWidth));
          if (page !== visible) setVisible(page);
          if (!drag.current && index !== page) setIndex(page);
        }}>
        {/* The desktop context menu dispatches commands through these hidden controls. */}
        <div hidden onClick={event => event.stopPropagation()}>
          <button type="button" data-context-action="prevImage" disabled={!index} onClick={() => turnTo(index - 1)} />
          <button type="button" data-context-action="nextImage" disabled={index === last} onClick={() => turnTo(index + 1)} />
          <button type="button" data-context-action="closeImage" onClick={onClose} />
        </div>
        {images.map((image, i) => (
          <div key={i} className="lightbox-slide" aria-hidden={i !== visible || undefined}>
            {(Math.abs(i - visible) <= 1 || Math.abs(i - index) <= 1) &&
              <Photo key={image.url} image={image} active={i === visible} />}
          </div>
        ))}
      </div>
      {last > 0 && <output className="lightbox-indicator">{visible + 1} / {images.length}</output>}
    </div>
  );
}

function Photo({ image, active }: { image: LightboxImage; active: boolean }) {
  const [failed, setFailed] = useState(false);
  const [loaded, setLoaded] = useState(false);
  const photo = useRef<HTMLImageElement>(null);
  useEffect(() => {
    if (!failed) return;
    const retry = () => setFailed(false);
    const event = window.dlsitePlayer?.recoverGateway ? gatewayReady : "online";
    window.addEventListener(event, retry);
    return () => window.removeEventListener(event, retry);
  }, [failed]);
  if (failed) return active ? <span className="lightbox-error">图片加载失败</span> : null;
  return <>
    {active && <ArtworkPreview url={image.url} ready={loaded} />}
    {active && !loaded && <span className="lightbox-loading" role="status">正在载入图片…</span>}
    <WorkImage ref={photo} alt={image.relativePath} decoding="async" fetchPriority={active ? "high" : "low"}
      data-loaded={loaded} onLoad={async ({ currentTarget }) => {
        try { await currentTarget.decode?.(); }
        catch {
          if (photo.current === currentTarget && !currentTarget.naturalWidth) return setFailed(true);
        }
        if (photo.current === currentTarget) setLoaded(true);
      }} className="lightbox-image" draggable={false}
      onError={() => { setLoaded(false); setFailed(true); }} src={image.url} />
  </>;
}
