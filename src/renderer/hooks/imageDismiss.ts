import { dragVelocity, releaseEasing } from "./gestureMotion";
import { compactFrame } from "./useArtworkZoom";

// Keep the scroll position and the image's own pinch transform untouched.
// The reel follows the finger while the whole overlay reveals the page below.
export function imageDismiss(view: HTMLElement, selector: string, close: () => void) {
  const layer = view.closest<HTMLElement>(".lightbox-overlay, .dialog-overlay, .artwork-viewer")!;
  const reel = view.querySelector<HTMLElement>(".gallery-reel") ?? view;
  const shade = layer.querySelector<HTMLElement>(".image-shade, .artwork-shade")!;
  const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)");
  let animations: Animation[] = [];
  let height = 0, offset = 0, origin = 0;
  let velocity: ReturnType<typeof dragVelocity> | undefined;
  let closing = false;

  const scale = (y: number) => 1 - .14 * Math.min(1, Math.abs(y) / (height * .55));
  const opacity = (y: number) => 1 - .78 * Math.min(1, Math.abs(y) / (height * .55));
  const translate = (y: number) => `0 ${y}px`;
  function paint(y: number) {
    offset = y;
    reel.style.translate = translate(y);
    reel.style.scale = String(scale(y));
    shade.style.opacity = String(opacity(y));
  }
  function stop() {
    for (const animation of animations) {
      animation.onfinish = null;
      animation.cancel();
    }
    animations = [];
  }
  function reset() {
    if (!height) return;
    stop();
    height = origin = offset = 0;
    velocity = undefined;
    closing = false;
    delete layer.dataset.dismissing;
    reel.style.translate = reel.style.scale = shade.style.opacity = "";
  }
  function begin(time: number) {
    if (closing) return;
    if (animations.length) {
      // Catch a returning picture at the last composited frame.
      const y = parseFloat(getComputedStyle(reel).translate.split(" ")[1]);
      stop();
      paint(Number.isFinite(y) ? y : offset);
    }
    height = view.clientHeight || window.innerHeight;
    origin = offset;
    velocity = dragVelocity(time, origin);
    layer.dataset.dismissing = "true";
  }
  function move(distance: number, time: number) {
    if (!velocity) return;
    const y = origin + distance;
    if (y !== offset) velocity.sample(y, time);
    if (reduced?.matches) offset = y;
    else paint(y);
  }
  function end(time: number, cancelled: boolean) {
    if (!velocity) return;
    const speed = cancelled ? 0 : velocity.at(time);
    velocity = undefined;
    const travel = Math.abs(offset);
    const outward = speed * Math.sign(offset);
    const threshold = Math.min(150, Math.max(72, height * .17));
    closing = !cancelled && ((travel >= threshold && outward > -.45) || (travel >= 36 && outward > .6));
    const finish = () => closing ? close() : reset();
    if (reduced?.matches || !reel.animate || travel < 1) return finish();

    // A cover has a real destination. Files without a cover slot continue
    // out in the direction of the swipe instead of snapping back to centre.
    const slot = layer === view ? view.parentElement : layer.closest(".mobile-player-stage")?.querySelector<HTMLElement>(".mobile-art-return");
    const image = closing ? view.querySelector<HTMLImageElement>(selector) : null;
    const small = slot && image?.naturalWidth && image.naturalHeight
      ? compactFrame(image, slot, layer.getBoundingClientRect(), view.hasAttribute("data-crop"), layer !== view) : undefined;
    const fly = closing && !small;
    const extra = Math.min(height * .45, 230 + Math.abs(speed) * 55);
    const target = fly ? offset + Math.sign(offset) * extra : 0;
    const duration = small ? 320 : fly ? Math.max(165, 265 - outward * 32) : Math.min(310, 180 + travel * .7);
    const timing = { duration, fill: "both", easing: releaseEasing(target - offset, duration, speed) } as const;
    // Continue the release velocity briefly before curving towards the cover.
    const easing = !fly && outward > 0
      ? `cubic-bezier(.22,${-Math.min(.38, outward * duration * .22 / travel)},.3,1)` : timing.easing;
    const motion = reel.animate({ translate: [translate(offset), translate(target)] }, { ...timing, easing });
    const size = reel.animate([
      { scale: scale(offset), ...(small?.clipPath && { clipPath: "inset(0px 0px round 0px)" }) },
      { scale: scale(target), opacity: fly ? 0 : 1, ...small },
    ], timing);
    const fade = shade.animate({ opacity: [opacity(offset), closing ? 0 : 1] }, timing);
    animations = [motion, size, fade];
    motion.onfinish = finish;
  }
  return { begin, move, end, reset, get closing() { return closing; } };
}
