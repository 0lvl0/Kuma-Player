import { useCallback, useEffect, useEffectEvent, useRef } from "react";
import { flushSync } from "react-dom";
import { detailTurn, type TabTurn } from "../hooks/useDetailPager";
import { consumePanWheel, macTrackpad, trackpadBlocked, workspacePan, type WorkspacePan } from "../hooks/reelGesture";
import { releaseEasing, releaseProgress, releaseSlope } from "../hooks/gestureMotion";

type Phase = "start" | "cancel" | "commit";
type Dismiss = (close?: () => void) => void;
type Direction = 1 | -1;
type Turn = TabTurn | (Omit<TabTurn, "marker" | "markerStyle"> & { marker?: never });

interface Layer {
  owner: HTMLElement;
  tab?: Turn;
  panel: HTMLElement;
  under?: HTMLElement;
  direction: Direction;
  player: boolean;
  width: number;
  offset: number;
  animations: Animation[];
  frame?: number;
  finish?: () => void;
}
interface Swipe {
  id: number | "trackpad"; x: number; y: number;
  lastX: number; lastTime: number; velocity: number;
  direction: Direction;
  panel: HTMLElement;
  library?: HTMLElement;
  tab?: Turn;
  horizontal?: boolean;
  maxY: number;
  layer?: Layer;
}

// Dampen small changes from the displayed position, not from the last touch.
// Slow drags keep advancing, with less than 2px of lag. At 8px the finger
// leads directly, including the first horizontal move and a quick reversal.
function dragOffset(layer: Layer, distance: number) {
  const delta = distance - layer.offset;
  const t = Math.abs(delta) / 8;
  if (distance <= 0 || distance >= layer.width || t >= 1) return distance;
  const gain = .2 + .8 * t * t * (3 - 2 * t);
  return layer.offset + delta * gain;
}

function topDialog() {
  return Array.from(document.querySelectorAll<HTMLElement>('[aria-modal="true"]'))
    .filter(el => !el.closest("[inert]")).at(-1);
}
function activeButton(selector: string) {
  return Array.from(document.querySelectorAll<HTMLButtonElement>(selector)).find(el => !el.closest("[inert]"));
}

const playerSelector = ".workspace > .mobile-player, .workspace > .mobile-video.video-immersive";
function topPanel() {
  const overlay = topDialog() ?? document.querySelector<HTMLElement>(playerSelector);
  if (overlay) return overlay;
  if (macTrackpad()) {
    const player = document.querySelector<HTMLElement>(".workspace > .audio-now-playing");
    if (player) return player;
  }
  const panel = Array.from(document.querySelectorAll<HTMLElement>(".mobile-page"))
    .filter(node => !node.closest("[inert]") && node.dataset.page !== "index").at(-1);
  if (panel) return panel.dataset.page === "recent" ? undefined : panel;
  return document.querySelector<HTMLElement>(".workspace > .detail-stack:not([inert])") ?? undefined;
}

// Both panes already have live scroll positions. Use the same control as the
// toolbar, including its automatic queue-only mode when there are no lyrics.
function readingTurn(panel: HTMLElement, direction: Direction): Turn | undefined {
  const toggle = panel.querySelector<HTMLButtonElement>('button[aria-controls="now-playing-queue"]');
  const strip = panel.querySelector<HTMLElement>(".now-playing-content");
  const expanded = direction === 1;
  if (!strip || !toggle || toggle.disabled || toggle.getAttribute("aria-expanded") !== String(expanded)) return;
  return {
    strip,
    valid: () => strip.isConnected && toggle.isConnected && !toggle.disabled &&
      toggle.getAttribute("aria-expanded") === String(expanded),
    preview: show => {
      if (!show || expanded) return;
      const list = strip.querySelector<HTMLElement>(".player-queue-list");
      const row = list?.querySelector("button.active");
      if (row && list) {
        const bounds = row.getBoundingClientRect();
        list.scrollTop += bounds.top - list.getBoundingClientRect().top + (bounds.height - list.clientHeight) / 2;
      }
    },
    select: () => toggle.click(),
  };
}

// A horizontal scroller keeps a contact to the end, even at its boundaries.
// Single-image covers allow navigation. A paged cover owns both directions.
function ownsGesture(target: Element, panel: HTMLElement) {
  const reel = target.closest(".gallery-reel");
  if (reel && !reel.matches(".work-detail-cover-view > .gallery-reel:not([data-paged])")) return true;
  if (panel.matches(".mobile-art-viewer, .artwork-viewer, .lightbox-content, [data-pulling]") ||
    target.closest('input, select, textarea, [contenteditable="true"], [role="slider"], [draggable="true"], ' +
      '[data-no-swipe-back], .mobile-queue-handle, [data-dragging], .mobile-reel, .lightbox-content, ' +
      '.mobile-tabs, .mobile-mini, .mobile-transport, .mobile-scrub')) return true;
  for (let node: Element | null = target; node; node = node.parentElement) {
    if (node.scrollWidth > node.clientWidth + 1 && /^(auto|scroll|overlay)$/.test(getComputedStyle(node).overflowX)) return true;
    if (node === panel) break;
  }
  return false;
}

// Navigation lives in React. Only the interactive displacement runs outside
// React, so the list, artwork and playback controls do not render on each move.
export function useMobileBack(mobile: boolean, onBack: () => boolean, preview?: (phase: Phase) => void) {
  const dismiss = useRef<Dismiss>(close => close?.());
  const back = useEffectEvent(() => {
    const dialog = topDialog();
    if (dialog || document.querySelector(".mobile-player")) {
      const escape = new KeyboardEvent("keydown", {key: "Escape", bubbles: true, cancelable: true});
      if (!(dialog ?? document).dispatchEvent(escape) || dialog) return true;
    }
    const settings = activeButton(".mobile-settings-back, [data-playlist-back]");
    if (settings) {
      settings.click();
      return true;
    }
    return onBack();
  });
  const reveal = useEffectEvent((phase: Phase) => {
    if (preview) preview(phase);
    else if (phase === "commit") back();
  });
  useEffect(() => {
    const controller = new AbortController();
    const options = { signal: controller.signal };
    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    let swipe: Swipe | undefined;
    let settling: Layer | undefined;
    let committing = false;
    let detachMove: (() => void) | undefined;
    const stopTracking = () => {
      detachMove?.();
      detachMove = undefined;
    };

    const prepare = (panel = topPanel(), direction: Direction = 1, tab?: Turn): Layer | undefined => {
      if (!panel || reduced?.matches || !panel.animate || !panel.offsetWidth) return;
      if (tab) {
        const width = tab.strip.offsetWidth;
        if (!width) return;
        if (tab.prepared) tab.preview(true);
        else flushSync(() => tab.preview(true));
        tab.strip.dataset.turning = "";
        return { owner: panel, panel: tab.strip, tab, player: false, direction, width, offset: 0, animations: [] };
      }
      const dialog = panel.matches('[aria-modal="true"]');
      if (dialog && !panel.matches(".dialog-box:not(.mobile-art-viewer)")) return;
      const player = panel.matches(playerSelector);
      if (player && (panel.matches("[data-pulling]") || panel.querySelector(".mobile-reading-queue:not([inert])"))) return;
      const under = panel.previousElementSibling;
      const width = dialog ? window.innerWidth : panel.offsetWidth;
      const previous = !player && !dialog && under instanceof HTMLElement &&
        under.matches(".mobile-page, .workspace > .detail-stack") ? under : undefined;
      if (previous) previous.dataset.revealed = "";
      if (player) reveal("start");
      panel.dataset.departing = "";
      return { owner: panel, panel, under: previous, player, direction, width, offset: 0, animations: [] };
    };
    const style = (layer: Layer, x: number) => ({
      translate: `${-.21 * layer.direction * (layer.width - x)}px 0px`, opacity: String(.74 + .26 * x / layer.width),
    });
    const paint = (layer: Layer, distance: number) => {
      const x = layer.offset = Math.min(layer.width, Math.max(0, distance));
      layer.panel.style.translate = `${layer.direction * x}px 0px`;
      if (layer.tab?.marker) Object.assign(layer.tab.marker.style, layer.tab.markerStyle(x / layer.width));
      if (layer.under) Object.assign(layer.under.style, style(layer, x));
    };
    const reset = (layer: Layer) => {
      if (layer.frame !== undefined) cancelAnimationFrame(layer.frame);
      for (const animation of layer.animations) {
        animation.onfinish = animation.oncancel = null;
        animation.cancel();
      }
      layer.panel.style.removeProperty("translate");
      layer.tab?.marker?.style.removeProperty("transform");
      delete layer.panel.dataset.departing;
      if (layer.tab && !layer.tab.marker) {
        // Reset both panes before restoring the toolbar's click transition.
        layer.panel.dataset.turning = "done";
        void layer.panel.offsetWidth;
      }
      delete layer.panel.dataset.turning;
      if (layer.under) {
        delete layer.under.dataset.revealed;
        layer.under.style.removeProperty("translate");
        layer.under.style.removeProperty("opacity");
      }
    };
    const settle = (layer: Layer, speed: number | undefined, close?: () => void) => {
      settling = layer;
      const finish = () => {
        if (settling !== layer) return;
        settling = undefined;
        const tab = layer.tab;
        const commit = !!close && layer.owner === topPanel() && (!tab || tab.valid()) &&
          (!macTrackpad() || !trackpadBlocked());
        // Commit before removing the last keyframe. Otherwise the outgoing
        // page can reappear at x=0 for a frame when the renderer is busy.
        committing = true;
        try {
          if (tab?.prepared && !commit) tab.preview(false);
          else if (tab) flushSync(() => {
            tab.preview(false);
            if (commit) close();
          });
          else if (layer.player) flushSync(() => reveal(commit ? "commit" : "cancel"));
          else if (commit) flushSync(close);
        } finally { committing = false; reset(layer); }
      };
      const to = close ? layer.width : 0;
      const distance = Math.abs(to - layer.offset);
      if (distance < 1 || reduced?.matches) return finish();
      layer.finish = finish;
      const duration = Math.min(290, 115 + distance / (2.3 + Math.max(0, speed ?? 0)));
      if (macTrackpad() && speed !== undefined) {
        // WebKit can hold the first composited keyframe when switching from
        // direct manipulation to Web Animations. Paint all layers together.
        const from = layer.offset;
        const start = performance.now();
        const slope = releaseSlope(distance, duration, speed);
        const tick = () => {
          const t = (performance.now() - start) / duration;
          if (t >= 1) return finish();
          const progress = releaseProgress(t, slope);
          paint(layer, from + (to - from) * progress);
          layer.frame = requestAnimationFrame(tick);
        };
        layer.frame = requestAnimationFrame(tick);
        return;
      }
      const easing = speed === undefined ? "cubic-bezier(.19,.76,.25,1)" : releaseEasing(distance, duration, speed);
      const timing = { duration, easing, fill: "both" as const };
      const motion = layer.panel.animate([layer.offset, to].map(x => ({translate: `${layer.direction * x}px 0px`})), timing);
      layer.animations.push(motion);
      const tab = layer.tab;
      if (tab?.marker) layer.animations.push(tab.marker.animate([layer.offset, to].map(x => tab.markerStyle(x / layer.width)), timing));
      if (layer.under) layer.animations.push(layer.under.animate([style(layer, layer.offset), style(layer, to)], timing));
      // Count from release so the next frame advances all layers together.
      if (speed !== undefined) {
        const start = performance.now();
        for (const animation of layer.animations) animation.startTime = start;
      }
      motion.onfinish = motion.oncancel = finish;
    };
    const cancel = () => {
      stopTracking();
      const layer = settling ?? swipe?.layer;
      settling = swipe = undefined;
      if (layer?.player) reveal("cancel");
      layer?.tab?.preview(false);
      if (layer) reset(layer);
    };
    const exit = (close?: () => void) => {
      if (committing) { close?.(); return true; }
      if (settling || swipe?.layer) return true;
      const layer = prepare();
      if (!layer) {
        if (!close) return back();
        close();
        return true;
      }
      paint(layer, 0);
      settle(layer, undefined, close ?? back);
      return true;
    };
    if (mobile) {
      dismiss.current = exit;
      window.addEventListener("kuma:android-back", event => {
        if (exit()) event.preventDefault();
      }, options);
    }

    const ios = window.dlsitePlayer?.platform === "ios";
    document.addEventListener("touchstart", e => {
      // A second flick starts on the destination, even during the first snap.
      if (settling?.tab) settling.finish?.();
      if (settling) return;
      if (swipe) cancel();
      const target = e.target;
      if (e.defaultPrevented || e.touches.length !== 1 || !(target instanceof Element)) return;
      if (!mobile && !target.closest(".workspace > .detail-stack")) return;
      const panel = topPanel();
      if (!panel) return;
      const touch = e.touches[0];
      const page = panel.matches(".mobile-page, .detail-stack");
      if (page && !panel.contains(target)) return;
      if (ownsGesture(target, panel)) return;
      // Player and dialog controls retain their own drags and iOS edge exits.
      // An ordinary page accepts a rightward drag from its entire surface.
      const library = page ? panel.querySelector<HTMLElement>(".work-detail-library") ?? undefined : undefined;
      const rightEdge = ios && !library && touch.clientX >= window.innerWidth - 24;
      if (!page && (!ios || (!rightEdge && touch.clientX > 24))) return;
      swipe = { id: touch.identifier, x: touch.clientX, y: touch.clientY, maxY: 0, panel, library,
        direction: rightEdge ? -1 : 1, lastX: touch.clientX, lastTime: e.timeStamp, velocity: 0 };
      document.addEventListener("touchmove", track, { ...options, passive: false });
      detachMove = () => document.removeEventListener("touchmove", track);
    }, { ...options, passive: true });

    function track(e: TouchEvent) {
      if (!swipe) return;
      const touch = e.touches[0];
      if (e.defaultPrevented || e.touches.length !== 1 || touch.identifier !== swipe.id) return cancel();
      const delta = touch.clientX - swipe.x;
      const distance = Math.abs(delta);
      swipe.maxY = Math.max(swipe.maxY, Math.abs(touch.clientY - swipe.y));
      if (!swipe.horizontal) {
        if (Math.max(distance, swipe.maxY) < 10) return;
        // WKWebView can deliver the entire drag as non-cancelable when
        // touchmove was attached after touchstart. The detail's pan-y
        // already reserves horizontal movement for us. Keep native scroll
        // ownership elsewhere, and never reconsider a vertical start.
        if (distance <= swipe.maxY * 1.55 || swipe.panel !== topPanel() ||
          swipe.panel.matches("[data-pulling]") || (!e.cancelable && !(ios && swipe.library))) return cancel();
        if (swipe.library) {
          swipe.direction = delta > 0 ? 1 : -1;
          const turn = detailTurn(swipe.library, swipe.y, swipe.direction);
          if (turn === "stop") {
            if (e.cancelable) e.preventDefault();
            return cancel();
          }
          if (turn !== "back") swipe.tab = turn;
        } else if (delta * swipe.direction < 0) return cancel();
        swipe.horizontal = true;
        swipe.layer = prepare(swipe.panel, swipe.direction, swipe.tab);
      }
      if (e.cancelable) e.preventDefault();
      move(swipe, touch.clientX, e.timeStamp);
    }
    function move(contact: Swipe, x: number, time: number) {
      if (time - contact.lastTime >= 8) {
        contact.velocity = contact.direction * (x - contact.lastX) / (time - contact.lastTime);
        contact.lastX = x;
        contact.lastTime = time;
      }
      const dx = (x - contact.x) * contact.direction;
      if (contact.layer) paint(contact.layer, contact.id === "trackpad" ? dx : dragOffset(contact.layer, dx));
    }
    function finish(x: number, y: number, time: number, cancelled: boolean) {
      stopTracking();
      const contact = swipe;
      swipe = undefined;
      if (!contact?.horizontal) return;
      const abort = cancelled || contact.panel !== topPanel() || contact.panel.matches("[data-pulling]") ||
        (contact.id === "trackpad" && trackpadBlocked()) ||
        (contact.library && !contact.library.isConnected) || (contact.tab && !contact.tab.valid());
      const dx = contact.direction * (x - contact.x);
      const width = contact.layer?.width ?? window.innerWidth;
      const velocity = time - contact.lastTime > 90 ? 0 : contact.velocity;
      const commit = !abort && dx > Math.max(contact.maxY, Math.abs(y - contact.y)) * 1.4 &&
        ((dx >= Math.min(132, width * .31) && velocity > -.4) || (dx > 42 && velocity > .53));
      const action = contact.tab?.select ?? back;
      if (!contact.layer) {
        if (commit) action();
        return;
      }
      settle(contact.layer, commit ? velocity : -velocity, commit ? action : undefined);
    }
    const release = (e: TouchEvent) => {
      if (swipe?.id === "trackpad") return;
      const touch = e.changedTouches[0];
      finish(touch?.clientX ?? 0, touch?.clientY ?? 0, e.timeStamp,
        e.type === "touchcancel" || !touch || swipe?.id !== touch.identifier || !!e.touches.length || e.defaultPrevented);
    };
    if (!mobile && macTrackpad()) document.addEventListener(workspacePan, event => {
      const { phase, distance, origin, y } = (event as CustomEvent<WorkspacePan>).detail;
      // AppKit reports content offsets. The touch interaction uses finger displacement.
      const x = -distance;
      if (phase === "start") {
        if (settling?.tab) settling.finish?.();
        if (settling || swipe || origin.closest('.now-playing-gallery-thumbnails, [role="menu"], [role="dialog"]')) return;
        const panel = topPanel();
        if (!panel || !panel.contains(origin) || panel.matches('[aria-modal="true"]') || ownsGesture(origin, panel)) return;
        const library = panel.querySelector<HTMLElement>(".work-detail-library") ?? undefined;
        const direction = x > 0 ? 1 : -1;
        let tab: Turn | undefined;
        if (origin.closest(".now-playing-panel")) {
          tab = readingTurn(panel, direction);
          if (!tab) return;
        } else if (library) {
          const turn = detailTurn(library, y, direction);
          if (turn === "stop") return;
          if (turn !== "back") tab = turn;
        } else if (direction < 0) return;
        swipe = { id: "trackpad", x: 0, y, maxY: 0, panel, library, tab, direction, horizontal: true,
          lastX: 0, lastTime: event.timeStamp, velocity: 0, layer: prepare(panel, direction, tab) };
        if (swipe.layer) {
          // A departing page stops receiving pointer events. The workspace stays put.
          const area = panel.closest<HTMLElement>(".workspace") ?? panel;
          area.addEventListener("wheel", consumePanWheel, { passive: false });
          detachMove = () => area.removeEventListener("wheel", consumePanWheel);
        }
      }
      if (swipe?.id !== "trackpad") return;
      if (phase === "cancel") return finish(x, y, event.timeStamp, true);
      if (phase !== "end" || x !== swipe.lastX) move(swipe, x, event.timeStamp);
      if (phase === "end") finish(x, y, event.timeStamp, false);
    }, options);
    document.addEventListener("touchcancel", release, options);
    document.addEventListener("touchend", release, options);
    // The button or release has already chosen its destination. A resize
    // can end the animation early, but must not undo that choice. An active
    // drag with no release still cancels. finish() rechecks the top layer.
    const interrupt = () => {
      if (settling?.finish) settling.finish();
      else cancel();
    };
    window.addEventListener("resize", interrupt, options);
    window.addEventListener("blur", interrupt, options);
    document.addEventListener("visibilitychange", interrupt, options);
    reduced?.addEventListener?.("change", interrupt, options);
    return () => {
      cancel();
      controller.abort();
      dismiss.current = close => close?.();
    };
  }, [mobile]);
  return useCallback((close?: () => void) => dismiss.current(close), []);
}
