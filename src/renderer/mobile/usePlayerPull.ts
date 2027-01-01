import { useEffectEvent, useLayoutEffect, useRef, type RefObject } from "react";
import { reelAxis } from "../hooks/reelGesture";
import { releaseEasing } from "../hooks/gestureMotion";

export interface ReelPan {
  turning(): boolean;
  begin(time: number): void;
  move(dx: number, time: number): void;
  end(dx: number, elapsed: number, cancelled: boolean, time: number): void;
}

interface PullOptions {
  enabled: boolean;
  onBack: () => void;
  onPlayerPull?: (phase: "start" | "cancel" | "commit") => void;
  reel?: RefObject<ReelPan | null>;
  cancelTap?: () => void;
}

interface Contact {
  id: number;
  x: number;
  y: number;
  time: number;
  axis: "pending" | "page" | "pull" | "ignore";
  paging?: ReelPan | null;
  continuing: boolean;
  canPull: boolean;
  origin: number;
  lastY: number;
  lastTime: number;
  velocity: number;
}

// Give the whole contact to a single recognizer. Near a diagonal the reel has
// priority, especially if a second flick arrives during its previous snap.
function direction(touch: Contact, dx: number, dy: number): Contact["axis"] {
  if (touch.paging) {
    const axis = reelAxis(dx, dy, touch.continuing);
    if (axis !== "scroll") return axis;
  } else if (Math.max(Math.abs(dx), Math.abs(dy)) < 9) return "pending";
  const vertical = touch.origin > 0 ? Math.abs(dy) : dy;
  if (touch.canPull && vertical > Math.abs(dx) * 1.2) return "pull";
  return "ignore";
}

function attach(section: HTMLElement, options: () => PullOptions) {
  const controller = new AbortController();
  const passive = { passive: true, signal: controller.signal };
  const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)");
  let touch: Contact | null = null;
  let motion: Animation | null = null;
  let offset = 0;
  let height = 0;
  let suppressClick = false;
  let preview = false;
  let committed = false;

  function translate(y: number) {
    offset = Math.max(0, y);
    section.style.translate = "0 " + offset + "px";
  }

  function stopMotion() {
    if (!motion) return;
    motion.onfinish = null;
    motion.cancel();
    motion = null;
  }

  function clear() {
    stopMotion();
    delete section.dataset.pulling;
    section.style.removeProperty("translate");
    offset = 0;
    committed = false;
    if (preview) options().onPlayerPull?.("cancel");
    preview = false;
  }

  function settle(close: boolean, speed: number) {
    const destination = close ? height : 0;
    const distance = Math.abs(destination - offset);
    const finish = () => {
      stopMotion();
      if (!close) return clear();
      const { onPlayerPull, onBack } = options();
      if (!onPlayerPull) {
        clear();
        return onBack();
      }
      // The shell may commit on a later frame. Keep the final position until
      // unmount, or until useVideoDock has moved the live decoder into its slot.
      translate(destination);
      preview = false;
      committed = true;
      onPlayerPull("commit");
    };
    if (distance < 1 || !section.animate || reduce?.matches) return finish();
    const velocity = Math.max(0, close ? speed : -speed);
    const duration = Math.max(105, Math.min(close ? 285 : 240, 115 + distance / (2.65 + velocity)));
    motion = section.animate([
      { translate: "0 " + offset + "px" }, { translate: "0 " + destination + "px" },
    ], { duration, fill: "both", easing: releaseEasing(distance, duration, velocity) });
    motion.startTime = performance.now();
    motion.onfinish = finish;
  }

  function interrupt() {
    if (!touch && !preview && !committed) return;
    if (touch) suppressClick = true;
    if (touch?.axis === "page") touch.paging?.end(0, 0, true, touch.time);
    touch = null;
    if (section.dataset.pulling !== "button") clear();
  }

  function start(event: PointerEvent) {
    if (event.isPrimary) suppressClick = false;
    if (event.pointerType !== "touch" || committed) return;
    if (!event.isPrimary) {
      if (touch) interrupt();
      return;
    }
    const target = event.target;
    if (!(target instanceof Element)) return;
    const control = target.closest("button, input, select, textarea");
    if (control) {
      // The locate button's ::after stretches over the title. Only the button
      // itself is a dedicated control; let a drag on the title pull as usual.
      if (!control.matches(".playing-title-link > button")) return;
      const box = control.getBoundingClientRect();
      if (event.clientX >= box.left && event.clientX < box.right &&
          event.clientY >= box.top && event.clientY < box.bottom) return;
    }
    const { enabled, reel } = options();
    const art = target.closest(".mobile-reel");
    const paging = art && (enabled || art.closest(".mobile-art-viewer")) ? reel?.current : null;
    const canPull = enabled && !target.closest(".dialog-overlay") &&
      !!(art || target.closest(".mobile-player-head, .now-playing-video-top, video") ||
         target.matches(".mobile-player, .mobile-player-stage, .mobile-artwork, .now-playing-video-stage"));
    if ((!paging && !canPull) || section.hasAttribute("data-departing")) return;
    if (motion) {
      suppressClick = true;
      // A new finger can catch a moving player. Read the interpolated position
      // once before cancelling the animation, never during pointermove.
      const current = parseFloat(getComputedStyle(section).translate.split(" ")[1]);
      stopMotion();
      translate(Number.isFinite(current) ? current : offset);
    }
    touch = { id: event.pointerId, x: event.clientX, y: event.clientY, time: event.timeStamp,
      axis: "pending", paging, canPull, continuing: !!paging?.turning(), origin: offset,
      velocity: 0, lastY: event.clientY, lastTime: event.timeStamp };
  }

  function move(event: PointerEvent) {
    if (!touch || event.pointerId !== touch.id) return;
    const dx = touch.x - event.clientX;
    const dy = event.clientY - touch.y;
    if (touch.axis === "pending") {
      touch.axis = direction(touch, dx, dy);
      if (touch.axis === "pending") return;
      suppressClick = true;
      options().cancelTap?.();
      if (touch.axis === "ignore") return;
      section.setPointerCapture?.(touch.id);
      if (touch.axis === "page") touch.paging?.begin(touch.time);
      else if (!preview) {
        height = Math.max(window.innerHeight, window.visualViewport?.height ?? 0, section.offsetHeight);
        // Wait for vertical intent so a tap or a horizontal pan never stops the slide.
        if (section.dataset.pulling === "button") {
          touch.origin = section.getBoundingClientRect().top;
          section.dispatchEvent(new Event("kuma:player-pull"));
        }
        section.dataset.pulling = "true";
        preview = true;
        options().onPlayerPull?.("start");
      }
    }
    if (touch.axis === "page") touch.paging?.move(dx, event.timeStamp);
    if (touch.axis !== "pull") return;
    const elapsed = event.timeStamp - touch.lastTime;
    if (elapsed >= 8) {
      touch.velocity = (event.clientY - touch.lastY) / elapsed;
      touch.lastY = event.clientY;
      touch.lastTime = event.timeStamp;
    }
    translate(touch.origin + dy);
  }

  function end(event: PointerEvent) {
    if (!touch || touch.id !== event.pointerId) return;
    const cancelled = event.type !== "pointerup";
    const last = touch;
    touch = null;
    if (last.axis === "page") last.paging?.end(last.x - event.clientX, event.timeStamp - last.time, cancelled, event.timeStamp);
    if (!preview) return;
    if (cancelled || last.axis !== "pull") return settle(false, 0);
    const distance = Math.max(0, last.origin + event.clientY - last.y);
    const speed = event.timeStamp - last.lastTime > 90 ? 0 : last.velocity;
    const close = (distance > height * .22 && speed > -.55) || (distance > 44 && speed > .55);
    settle(close, speed);
  }

  section.addEventListener("pointerdown", start, passive);
  section.addEventListener("pointermove", move, passive);
  section.addEventListener("pointerup", end, passive);
  section.addEventListener("pointercancel", end, passive);
  section.addEventListener("lostpointercapture", event => {
    // Ignore the bubbling loss of implicit capture on the cover or video.
    if (event.target === section) end(event);
  }, passive);
  section.addEventListener("click", event => {
    if (!suppressClick || !event.detail) return;
    event.preventDefault();
    event.stopPropagation();
  }, { capture: true, signal: controller.signal });
  const cancelGesture = () => { if (!committed) interrupt(); };
  window.addEventListener("blur", cancelGesture, passive);
  window.addEventListener("resize", cancelGesture, passive);
  document.addEventListener("visibilitychange", cancelGesture, passive);
  reduce?.addEventListener?.("change", cancelGesture, passive);
  return { interrupt, dispose: () => { controller.abort(); interrupt(); } };
}

export function usePlayerPull(options: PullOptions) {
  const section = useRef<HTMLElement>(null);
  const current = useEffectEvent(() => options);
  const controller = useRef<ReturnType<typeof attach> | null>(null);
  useLayoutEffect(() => {
    if (!section.current) return;
    const handlers = attach(section.current, current);
    controller.current = handlers;
    return () => { handlers.dispose(); controller.current = null; };
  }, []);
  useLayoutEffect(() => {
    if (!options.enabled) controller.current?.interrupt();
  }, [options.enabled]);
  return section;
}
