import { useCallback, useEffect, useEffectEvent, useRef } from "react";
import { flushSync } from "react-dom";
import { detailTurn, type TabTurn } from "../hooks/useDetailPager";

type Phase = "start" | "cancel" | "commit";
type Dismiss = (close?: () => void) => void;
type Direction = 1 | -1;
interface Layer {
  owner: HTMLElement;
  tab?: TabTurn;
  panel: HTMLElement;
  under?: HTMLElement;
  direction: Direction;
  player: boolean;
  width: number;
  offset: number;
  animations: Animation[];
  finish?: () => void;
}
interface Swipe {
  id: number; x: number; y: number;
  lastX: number; lastTime: number; velocity: number;
  direction: Direction;
  panel: HTMLElement;
  library?: HTMLElement;
  tab?: TabTurn;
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
  const panel = Array.from(document.querySelectorAll<HTMLElement>(".mobile-page"))
    .filter(node => !node.closest("[inert]") && node.dataset.page !== "index").at(-1);
  if (panel) return panel.dataset.page === "recent" ? undefined : panel;
  return document.querySelector<HTMLElement>(".workspace > .detail-stack:not([inert])") ?? undefined;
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
    let stopTracking: (() => void) | undefined;

    const prepare = (panel = topPanel(), direction: Direction = 1, tab?: TabTurn): Layer | undefined => {
      if (!panel || reduced?.matches || !panel.animate || !panel.offsetWidth) return;
      if (tab) {
        const width = tab.strip.offsetWidth;
        if (!width) return;
        flushSync(() => tab.preview(true));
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
      if (layer.tab) Object.assign(layer.tab.marker.style, layer.tab.markerStyle(x / layer.width));
      if (layer.under) Object.assign(layer.under.style, style(layer, x));
    };
    const reset = (layer: Layer) => {
      for (const animation of layer.animations) {
        animation.onfinish = null;
        animation.cancel();
      }
      layer.panel.style.removeProperty("translate");
      layer.tab?.marker.style.removeProperty("transform");
      delete layer.panel.dataset.departing;
      delete layer.panel.dataset.turning;
      if (layer.under) {
        delete layer.under.dataset.revealed;
        layer.under.style.removeProperty("translate");
        layer.under.style.removeProperty("opacity");
      }
    };
    const settle = (layer: Layer, speed: number, close?: () => void) => {
      settling = layer;
      const finish = () => {
        if (settling !== layer) return;
        settling = undefined;
        const tab = layer.tab;
        const commit = !!close && layer.owner === topPanel() && (!tab || tab.valid());
        // Commit before removing the last keyframe. Otherwise the outgoing
        // page can reappear at x=0 for a frame when the renderer is busy.
        committing = true;
        try {
          if (tab) flushSync(() => {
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
      const timing = { duration: Math.min(290, 115 + distance / (2.3 + Math.max(0, speed))),
        easing: "cubic-bezier(.19,.76,.25,1)", fill: "both" as const };
      const motion = layer.panel.animate([layer.offset, to].map(x => ({translate: `${layer.direction * x}px 0px`})), timing);
      layer.animations.push(motion);
      const tab = layer.tab;
      if (tab) layer.animations.push(tab.marker.animate([layer.offset, to].map(x => tab.markerStyle(x / layer.width)), timing));
      if (layer.under) layer.animations.push(layer.under.animate([style(layer, layer.offset), style(layer, to)], timing));
      layer.finish = finish;
      motion.onfinish = finish;
    };
    const cancel = () => {
      stopTracking?.();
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
      settle(layer, 0, close ?? back);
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
      stopTracking = () => document.removeEventListener("touchmove", track);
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
        // Never reconsider a vertical or diagonal start, even if the finger
        // curves sideways later or the scroller has reached its end.
        if (distance <= swipe.maxY * 1.55 || swipe.panel !== topPanel() ||
          swipe.panel.matches("[data-pulling]") || !e.cancelable) return cancel();
        if (swipe.library) {
          swipe.direction = delta > 0 ? 1 : -1;
          const turn = detailTurn(swipe.library, swipe.y, swipe.direction);
          if (turn === "stop") {
            e.preventDefault();
            return cancel();
          }
          if (turn !== "back") swipe.tab = turn;
        } else if (delta * swipe.direction < 0) return cancel();
        swipe.horizontal = true;
        swipe.layer = prepare(swipe.panel, swipe.direction, swipe.tab);
      }
      if (e.cancelable) e.preventDefault();
      if (e.timeStamp - swipe.lastTime >= 8) {
        swipe.velocity = swipe.direction * (touch.clientX - swipe.lastX) / (e.timeStamp - swipe.lastTime);
        swipe.lastX = touch.clientX;
        swipe.lastTime = e.timeStamp;
      }
      if (swipe.layer) paint(swipe.layer, dragOffset(swipe.layer, delta * swipe.direction));
    }
    const release = (e: TouchEvent) => {
      stopTracking?.();
      const contact = swipe;
      swipe = undefined;
      if (!contact?.horizontal) return;
      const touch = e.changedTouches[0];
      const abort = e.type === "touchcancel" || !touch || contact.id !== touch.identifier || e.touches.length ||
        e.defaultPrevented || contact.panel !== topPanel() || contact.panel.matches("[data-pulling]") ||
        (contact.library && !contact.library.isConnected) || (contact.tab && !contact.tab.valid());
      const dx = touch ? contact.direction * (touch.clientX - contact.x) : 0;
      const width = contact.layer?.width ?? window.innerWidth;
      const velocity = e.timeStamp - contact.lastTime > 90 ? 0 : contact.velocity;
      const commit = !abort && dx > Math.max(contact.maxY, Math.abs(touch.clientY - contact.y)) * 1.4 &&
        ((dx >= Math.min(132, width * .31) && velocity > -.4) || (dx > 42 && velocity > .53));
      const action = contact.tab?.select ?? back;
      if (!contact.layer) {
        if (commit) action();
        return;
      }
      settle(contact.layer, commit ? velocity : -velocity, commit ? action : undefined);
    };
    document.addEventListener("touchcancel", release, options);
    document.addEventListener("touchend", release, options);
    window.addEventListener("resize", cancel, options);
    window.addEventListener("blur", cancel, options);
    document.addEventListener("visibilitychange", cancel, options);
    reduced?.addEventListener?.("change", cancel, options);
    return () => {
      cancel();
      controller.abort();
      dismiss.current = close => close?.();
    };
  }, [mobile]);
  return useCallback((close?: () => void) => dismiss.current(close), []);
}
