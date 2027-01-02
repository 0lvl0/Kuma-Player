import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { flushSync } from "react-dom";

type Zoom = { opening: boolean; animations: Animation[]; width: number; height: number };

// The reel fills its slot, but the picture inside can be letterboxed or
// cropped. Match the rendered pixels, keeping the same scale on both axes.
export function compactFrame(image: HTMLImageElement, slot: HTMLElement, full: DOMRect, crop: boolean, roundImage = false) {
  const box = slot.getBoundingClientRect();
  const w = box.width - 2 * slot.clientLeft;
  const h = box.height - 2 * slot.clientTop;
  if (w <= 0 || h <= 0 || !full.width || !full.height) return;
  const smallFit = (crop ? Math.max : Math.min)(w / image.naturalWidth, h / image.naturalHeight);
  const scale = smallFit / Math.min(full.width / image.naturalWidth, full.height / image.naturalHeight);
  const x = box.left - full.left + (box.width - full.width) / 2;
  const y = box.top - full.top + (box.height - full.height) / 2;
  // The mobile player rounds the painted photo, even when it is letterboxed.
  const vertical = Math.max(0, (full.height - (roundImage ? image.naturalHeight * smallFit : h) / scale) / 2);
  const horizontal = Math.max(0, (full.width - (roundImage ? image.naturalWidth * smallFit : w) / scale) / 2);
  const radius = parseFloat(getComputedStyle(slot).borderTopLeftRadius) || 0;
  return {
    transform: `translate3d(${x}px, ${y}px, 0) scale(${scale})`,
    ...(crop || radius ? { clipPath: `inset(${vertical}px ${horizontal}px round ${radius / scale}px)` } : {}),
  };
}

export function useArtworkZoom(surface: RefObject<HTMLDivElement | null>, crop: boolean) {
  const [fullscreen, setFullscreen] = useState(false);
  const active = useRef<Zoom | null>(null);

  useLayoutEffect(() => {
    // Move the same element into the WebView's top layer. Its fixed position
    // no longer depends on clipping or compositing in the player layout.
    const viewer = surface.current?.parentElement;
    if (fullscreen && viewer?.isConnected) viewer.showPopover?.();
  }, [fullscreen, surface]);

  useLayoutEffect(() => {
    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    const settle = () => active.current?.animations[0]?.finish();
    const resize = () => {
      const running = active.current;
      if (running && (running.width !== window.innerWidth || running.height !== window.innerHeight)) {
        running.animations[0]!.finish();
      }
    };
    window.addEventListener("resize", resize);
    reduced?.addEventListener?.("change", settle);
    return () => {
      window.removeEventListener("resize", resize);
      reduced?.removeEventListener?.("change", settle);
      active.current?.animations.forEach(animation => animation.cancel());
      active.current = null;
    };
  }, []);

  function complete(transition: Zoom) {
    if (active.current !== transition) return;
    active.current = null;
    if (!transition.opening) flushSync(() => setFullscreen(false));
    const viewer = surface.current?.parentElement;
    if (viewer) delete viewer.dataset.zooming;
    transition.animations.forEach(animation => animation.cancel());
  }

  function zoom(open = !(active.current?.opening ?? fullscreen), swiped = false) {
    const running = active.current;
    if (swiped) {
      // The gesture has already animated out. Never restart at full size.
      if (running) {
        running.opening = false;
        return complete(running);
      }
      return setFullscreen(false);
    }
    if (running) {
      if (running.opening !== open) {
        running.opening = open;
        // Reversing at the starting edge would restart from the far end.
        const [motion] = running.animations;
        if (motion.currentTime === 0 && motion.playbackRate > 0) return complete(running);
        running.animations.forEach(animation => animation.reverse());
      }
      return;
    }
    if (open === fullscreen) return;
    const reel = surface.current;
    const viewer = reel?.parentElement;
    const slot = viewer?.parentElement;
    const image = reel?.querySelector<HTMLImageElement>("img[data-ready]:not([aria-hidden])");
    if (!reel?.animate || !viewer || !slot || !image?.naturalWidth || !image.naturalHeight
      || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return setFullscreen(open);

    // Keep the live reel in fullscreen layout for both directions. The slot
    // stays in the grid and can move while the user browses or resizes.
    viewer.dataset.zooming = "true";
    if (open) flushSync(() => setFullscreen(true));
    const small = compactFrame(image, slot, reel.getBoundingClientRect(), crop);
    if (!small) {
      delete viewer.dataset.zooming;
      return setFullscreen(open);
    }
    const large = { transform: "translate3d(0px, 0px, 0) scale(1)",
      ...(small.clipPath && { clipPath: "inset(0px 0px round 0px)" }) };
    const timing = { duration: open ? 310 : 260, easing: "cubic-bezier(.22,.72,.22,1)", fill: "both" } as const;
    const motion = reel.animate(open ? [small, large] : [large, small], timing);
    const shade = viewer.querySelector(".artwork-shade")!;
    const fade = shade.animate({ opacity: open ? [0, 1] : [1, 0] }, timing);
    const transition = { opening: open, animations: [motion, fade], width: window.innerWidth, height: window.innerHeight };
    active.current = transition;
    motion.onfinish = () => complete(transition);
  }
  return { fullscreen, zoom };
}
