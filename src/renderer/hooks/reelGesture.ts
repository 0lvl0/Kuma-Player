/** Resolve only the initial touch intent. Keep the chosen axis until release.
 * A second flick during the previous snap has a wider diagonal tolerance. */
export function reelAxis(dx: number, dy: number, continuing: boolean): "pending" | "page" | "scroll" {
  const x = Math.abs(dx);
  const y = Math.abs(dy);
  if (Math.max(x, y) < 9) return "pending";
  if (x >= 8 && y <= x * (continuing ? 1.65 : 1.2)) return "page";
  return y < (continuing ? 26 : 15) ? "pending" : "scroll";
}

export const galleryPan = "kuma:gallery-pan";
export const imagePan = "kuma:image-pan";
const fullscreenImage = ".artwork-viewer[aria-modal], .lightbox-content";
export const galleryMagnify = "kuma:gallery-magnify";
export type GalleryMagnify = { x: number; y: number; factor: number };
export type GalleryPan = { phase: "start" | "move" | "end" | "cancel"; distance: number };
export type GallerySwipe = [number, number, number, 0 | 1 | 2 | "magnify" | "pull" | "wheel-y" | GalleryPan["phase"]];
export const workspacePan = "kuma:workspace-pan";
export const searchPan = "kuma:search-pan";
export type WorkspacePan = GalleryPan & { origin: Element; y: number };

export function macTrackpad() {
  return window.dlsitePlayer?.isTauri && window.dlsitePlayer.platform === "darwin";
}

// Only for a stroke AppKit has claimed. A simultaneous horizontal WebKit
// scroll stalls the first few frames after release.
export function consumePanWheel(event: WheelEvent) {
  if (event.cancelable && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey &&
      Math.abs(event.deltaX) > Math.abs(event.deltaY)) event.preventDefault();
}

export function trackpadBlocked(origin?: Element) {
  return Array.from(document.querySelectorAll('[role="dialog"], [role="menu"], .player-queue-list .dragging'))
    .some(node => !node.closest("[inert], [hidden]") &&
      !(origin && node.matches(".artwork-viewer") && node.contains(origin)));
}

// AppKit measures points from the bottom left. Hit-test only once per gesture:
// the cursor can leave the artwork or cross a navigation button during a pan.
export function gallerySwipeRouter() {
  let send: ((phase: GalleryPan["phase"], distance: number) => void) | undefined;
  return ([x, y, distance, mode]: GallerySwipe) => {
    if (mode === "start" || mode === "pull" || mode === "wheel-y" || mode === "magnify" || typeof mode === "number") {
      const top = window.innerHeight - y;
      const target = document.elementFromPoint(x, top);
      if (mode === "magnify") {
        const viewer = target?.closest(fullscreenImage);
        viewer?.dispatchEvent(new CustomEvent<GalleryMagnify>(galleryMagnify, {
          detail: { x, y: top, factor: 1 + distance },
        }));
        return;
      }
      if (mode === "wheel-y") {
        // Only phase-less mouse wheels need the quiet-period fallback.
        if (target?.closest("[data-search-pull]")) {
          target.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaY: distance }));
        }
        return;
      }
      const stage = target?.closest(".work-detail-cover-frame, .now-playing-gallery-stage");
      if (typeof mode === "number") {
        if (stage) target?.dispatchEvent(new WheelEvent("wheel", { bubbles: true, deltaX: distance, deltaMode: mode }));
        return;
      }
      send?.("cancel", 0);
      send = undefined;
      if (!target || target.closest("[inert]")) return;
      const viewer = target.closest(fullscreenImage);
      if (mode === "pull" && viewer) {
        send = (phase, distance) => viewer.dispatchEvent(
          new CustomEvent<GalleryPan>(imagePan, { detail: { phase, distance } }));
        send("start", distance);
        return;
      }
      if (trackpadBlocked(target)) return;
      if (mode === "pull") {
        // Retain the scroll surface even if the original cover is recycled.
        const list = target.closest("[data-search-pull]");
        if (!list) return;
        send = (phase, distance) => list.dispatchEvent(
          new CustomEvent<GalleryPan>(searchPan, { detail: { phase, distance } }));
        send("start", distance);
        return;
      }
      const reel = stage?.querySelector(".gallery-reel[data-paged]");
      if (reel) {
        send = (phase, distance) => {
          if (phase === "end" && (reel.closest("[inert]") || trackpadBlocked(reel))) phase = "cancel";
          reel.dispatchEvent(new CustomEvent<GalleryPan>(galleryPan, { detail: { phase, distance } }));
        };
      } else if (target.closest(".workspace")) {
        send = (phase, distance) => document.dispatchEvent(
          new CustomEvent<WorkspacePan>(workspacePan, { detail: { origin: target, y: top, phase, distance } }));
      }
    }
    send?.(mode, distance);
    if (mode === "end" || mode === "cancel") send = undefined;
  };
}
