import { useEffectEvent, useLayoutEffect, useRef, type RefObject } from "react";
import { galleryMagnify, type GalleryMagnify } from "./reelGesture";

type Point = { x: number; y: number };
type Pose = Point & { scale: number };
const fit: Pose = { x: 0, y: 0, scale: 1 };
const tapWindow = 300;
const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y);
const bound = (value: number, extent: number) => Math.max(-extent, Math.min(value, extent));

// The img fills the viewport, but object-fit: contain can leave empty space
// on either axis. Only the painted part can be dragged past an edge.
function measure(view: HTMLElement, selector: string) {
  const image = view.querySelector<HTMLImageElement>(selector);
  if (!image?.naturalWidth || !image.naturalHeight || !view.clientWidth || !view.clientHeight) return;
  const { clientWidth: width, clientHeight: height } = view;
  // Ignore the mobile dialog's opening transform.
  const host = view.closest(".dialog-overlay") ?? view;
  const bounds = host.getBoundingClientRect();
  const original = Math.max(image.naturalWidth / width, image.naturalHeight / height);
  const center = { x: bounds.left + bounds.width / 2, y: bounds.top + bounds.height / 2 };
  const fittedWidth = image.naturalWidth / original;
  const fittedHeight = image.naturalHeight / original;
  return {
    image, original,
    place(start: Pose, from: Point, to: Point, requested: number): Pose {
      const scale = Math.max(Math.min(1, original), Math.min(requested, Math.max(8, original * 2)));
      if (scale === 1) return fit;
      const limitX = Math.max(0, (fittedWidth * scale - width) / 2);
      const limitY = Math.max(0, (fittedHeight * scale - height) / 2);
      const ratio = scale / start.scale;
      return { scale,
        x: bound(to.x - center.x - (from.x - center.x - start.x) * ratio, limitX),
        y: bound(to.y - center.y - (from.y - center.y - start.y) * ratio, limitY),
      };
    },
  };
}

// The existing reels still own one-finger paging at fit. Listen before React
// and the player's native pull handler so a pinch can take over a live swipe.
export function useImageZoom(surface: RefObject<HTMLDivElement | null>, url: string | undefined,
  selector: string, interruptPage?: () => void, close?: () => void) {
  const interrupt = useEffectEvent(() => interruptPage?.());
  const singleTap = useEffectEvent(() => close?.());
  const reset = useRef<(() => void) | null>(null);
  const enabled = url !== undefined;
  useLayoutEffect(() => {
    const view = surface.current;
    if (!enabled || !view) return;
    const controller = new AbortController();
    const { signal } = controller;
    const contacts = new Map<number, Point>();
    let frame: ReturnType<typeof measure>;
    let pose = fit;
    let origin = fit;
    let start: Point | undefined;
    let span = 0;
    let owned = false;
    let moved = false;
    let lastTap: Point | undefined;
    let timer: number | undefined;
    let gestureStart: Pose | undefined;

    const paint = (next: Pose) => {
      pose = next;
      const image = frame?.image;
      if (!image) return;
      // Leave the carousel's translate3d transform and decoded node intact.
      image.style.translate = next === fit ? "" : `${next.x}px ${next.y}px`;
      image.style.scale = next === fit ? "" : String(next.scale);
      view.toggleAttribute("data-magnified", next !== fit);
    };
    const clearTap = () => {
      window.clearTimeout(timer);
      lastTap = undefined;
    };
    const clear = () => {
      clearTap();
      paint(fit);
      frame = gestureStart = undefined;
    };
    const cancel = () => {
      contacts.clear();
      owned = false;
      clear();
    };
    // Normal paging may cross several photos before finger one is lifted.
    // A keyboard change during a zoomed drag must release the old gesture.
    reset.current = () => owned ? cancel() : clear();
    const picture = () => frame ??= measure(view, selector);
    const toggle = (point: Point) => {
      clearTap();
      interrupt();
      const photo = picture();
      if (photo) paint(pose === fit ? photo.place(fit, point, point, photo.original) : fit);
    };
    const tap = (point: Point) => {
      if (lastTap && distance(lastTap, point) < 32) return toggle(point);
      clearTap();
      lastTap = point;
      timer = window.setTimeout(() => {
        lastTap = undefined;
        singleTap();
      }, tapWindow);
    };
    const fingers = () => {
      const [a, b] = contacts.values();
      return b ? { point: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 }, span: Math.max(1, distance(a, b)) }
        : { point: a, span: 0 };
    };
    const rebase = () => {
      origin = pose;
      ({ point: start, span } = fingers());
    };
    view.addEventListener("pointerdown", event => {
      if (event.button !== 0 || event.ctrlKey || (!event.isPrimary && !contacts.size)) return;
      window.clearTimeout(timer);
      contacts.set(event.pointerId, { x: event.clientX, y: event.clientY });
      moved = contacts.size > 1;
      owned = moved || pose !== fit;
      if (moved) {
        clearTap();
        interrupt();
      }
      if (owned) {
        view.setPointerCapture?.(event.pointerId);
        // A secondary contact also tells the player's pull handler to cancel.
        if (event.isPrimary) event.stopPropagation();
      }
      rebase();
    }, { signal });
    // The player can already have captured finger one on its outer section.
    const capture = { capture: true, signal };
    window.addEventListener("pointermove", event => {
      if (!start || !contacts.has(event.pointerId)) return;
      const point = { x: event.clientX, y: event.clientY };
      contacts.set(event.pointerId, point);
      if (distance(start, point) > 6) moved = true;
      if (!owned) return;
      const current = fingers();
      const scale = span ? origin.scale * current.span / span : origin.scale;
      const photo = picture();
      if (photo) paint(photo.place(origin, start, current.point, scale));
    }, capture);
    const release = (event: PointerEvent) => {
      if (!contacts.delete(event.pointerId) || !start) return;
      if (contacts.size) return rebase();
      const point = { x: event.clientX, y: event.clientY };
      if (event.type === "pointerup" && !moved && distance(start, point) <= 6) tap(point);
      else clearTap();
      owned = false;
    };
    window.addEventListener("pointerup", release, capture);
    window.addEventListener("pointercancel", release, capture);
    view.addEventListener("click", event => {
      // Real pointer taps were resolved above. Keyboard and accessibility
      // activations still use the viewer's immediate close action.
      if (event.detail) event.stopPropagation();
    }, { signal });

    const magnify = (point: Point, factor: number) => {
      if (contacts.size) return;
      clearTap();
      if (pose === fit) interrupt();
      const photo = picture();
      if (photo) paint(photo.place(pose, point, point, pose.scale * factor));
    };
    view.addEventListener(galleryMagnify, event => {
      const point = (event as CustomEvent<GalleryMagnify>).detail;
      magnify(point, point.factor);
    }, { signal });
    view.addEventListener("wheel", event => {
      if (!event.ctrlKey && pose === fit && !owned) return;
      event.preventDefault();
      event.stopPropagation();
      if (contacts.size || gestureStart) return;
      const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? view.clientHeight : 1;
      const point = { x: event.clientX, y: event.clientY };
      if (event.ctrlKey) return magnify(point, Math.exp(-event.deltaY * unit / 100));
      clearTap();
      const to = { x: point.x - event.deltaX * unit, y: point.y - event.deltaY * unit };
      if (frame) paint(frame.place(pose, point, to, pose.scale));
    }, { passive: false, signal });
    // WebKit trackpads report cumulative GestureEvent.scale. On iOS the
    // same gesture may also have pointer contacts, which take priority.
    const gesture = (event: Event) => {
      event.preventDefault();
      if (window.dlsitePlayer?.nativeGallerySwipes) return;
      if (event.type === "gestureend") {
        gestureStart = undefined;
      } else if (event.type === "gesturestart" && !contacts.size) {
        clearTap();
        interrupt();
        gestureStart = pose;
      } else if (gestureStart && !contacts.size) {
        const { clientX: x, clientY: y, scale } = event as MouseEvent & { scale: number };
        const photo = picture();
        if (photo && scale > 0) paint(photo.place(gestureStart, { x, y }, { x, y }, gestureStart.scale * scale));
      }
    };
    for (const type of ["gesturestart", "gesturechange", "gestureend"]) {
      view.addEventListener(type, gesture, { passive: false, signal });
    }
    window.addEventListener("resize", cancel, { signal });
    window.addEventListener("blur", cancel, { signal });
    return () => { controller.abort(); clear(); reset.current = null; };
  }, [surface, enabled, selector]);
  useLayoutEffect(() => { reset.current?.(); }, [url]);
}
