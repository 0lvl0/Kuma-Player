import { useCallback, useEffect, useEffectEvent, useRef } from "react";
import { flushSync } from "react-dom";
import { clickedDetailTurn, detailTabClick, detailTurn, type TabTurn } from "../hooks/useDetailPager";
import { consumePanWheel, macTrackpad, trackpadBlocked, workspacePan, type WorkspacePan } from "../hooks/reelGesture";
import { watchWorkspaceWheel } from "../hooks/workspaceWheel";
import { detailCurve, releaseEasing, releaseProgress, releaseSlope } from "../hooks/gestureMotion";
import { watchDetailPress } from "./detailPress";
import { librarySwipe } from "./librarySwitchMotion";

type Phase = "start" | "cancel" | "commit";
type Dismiss = (close?: () => void) => void;
type Direction = 1 | -1;
type Turn = TabTurn | (Omit<TabTurn, "marker" | "markerStyle" | "destination"> & { marker?: never });
type Action = "back" | Turn | Pick<Turn, "select" | "valid"> | NonNullable<ReturnType<typeof librarySwipe>>;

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
  returning?: boolean;
  finish?: () => void;
}
interface Swipe {
  id: number | "trackpad"; x: number; y: number;
  lastX: number; lastTime: number; velocity: number;
  direction: Direction;
  panel: HTMLElement;
  origin: Element;
  backButton?: HTMLButtonElement;
  scrollLeft: boolean;
  scrollRight: boolean;
  action?: Action;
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

function detailMotion(distance: number, speed?: number) {
  const curve = detailCurve(distance, speed);
  let elapsed = 0, last = 0;
  return (time: number) => {
    // Follow the frame clock, but don't skip most of the page in a single
    // paint if WebKit was stalled laying out the incoming content.
    elapsed += Math.min(34, Math.max(0, time - last));
    last = Math.max(last, time);
    const remaining = curve.remaining(Math.min(1, elapsed / curve.duration));
    return distance * remaining < .25 ? 1 : 1 - remaining;
  };
}

const playerSelector = ".workspace > .mobile-player, .workspace > .mobile-video.video-immersive";
const popoverSelector = "[data-back-popover]";
const busyDialog = '[aria-modal="true"][aria-busy="true"]';

function topOverlay() {
  const active = (selector: string) => Array.from(document.querySelectorAll<HTMLElement>(selector))
    .filter(el => !el.closest("[inert], [hidden]")).at(-1);
  return active('[aria-modal="true"]') ?? document.querySelector<HTMLElement>(playerSelector) ?? active(popoverSelector);
}

function topPanel(includeHome = false) {
  const overlay = topOverlay();
  if (overlay) return overlay;
  const player = document.querySelector<HTMLElement>(".workspace > .now-playing-view");
  if (player) return player;
  const panel = Array.from(document.querySelectorAll<HTMLElement>(".mobile-page"))
    .filter(node => !node.closest("[inert]") && node.dataset.page !== "index").at(-1);
  if (panel) return !includeHome && panel.dataset.page === "recent" ? undefined : panel;
  return document.querySelector<HTMLElement>(".workspace > .detail-stack:not([inert])")
    ?? document.querySelector<HTMLElement>('.mobile-page[data-page="index"]:not([inert]):has(> :is(.catalog-page, .mobile-lists) .library-switcher)')
    ?? undefined;
}

function pageBackButton(panel?: HTMLElement) {
  return Array.from(panel?.querySelectorAll<HTMLButtonElement>("button[data-page-back]") ?? [])
    .find(el => !el.closest("[inert], [hidden]"));
}

// Both panes already have live scroll positions. Use the same control as the toolbar.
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

// A touch during a snap lands on the viewport. The browser would retest
// the same coordinates after the snap and could click a different file.
// Hit-test only the pane that will stay, before finishing the animation.
function landingButton(layer: Layer, touch: Touch) {
  const pane = layer.panel.querySelector<HTMLElement>(layer.returning
    ? ':scope > [role="tabpanel"]' : ':scope > .work-detail-tab-panel:not([hidden]):not([role="tabpanel"])');
  if (!pane) return;
  const inert = pane.inert;
  const pointerEvents = pane.style.pointerEvents;
  try {
    pane.inert = false;
    pane.style.pointerEvents = "auto";
    const button = document.elementFromPoint(touch.clientX, touch.clientY)?.closest("button");
    if (button && pane.contains(button)) return button;
  } finally {
    pane.style.pointerEvents = pointerEvents;
    pane.inert = inert;
  }
}

// Use the same track actions as the regular long press or desktop context
// menu. Never retarget a hold if the row was unmounted or reused meanwhile.
function trackHold(button: HTMLButtonElement | undefined, touch: Touch, mobile: boolean) {
  if (!button?.matches(".work-detail-track-row")) return;
  const file = button.dataset.queueItem;
  return () => {
    if (!button.isConnected || button.closest("[inert], [hidden], [data-departing]") ||
        button.dataset.queueItem !== file || topOverlay()) return;
    if (mobile) {
      const more = button.nextElementSibling;
      if (more instanceof HTMLButtonElement && more.matches(".mobile-track-more")) more.click();
    } else if (!document.querySelector('[role="menu"]')) {
      button.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true,
        clientX: touch.clientX, clientY: touch.clientY }));
    }
  };
}

// Dedicated controls keep the whole contact. A single cover has no pages
// to turn, so it behaves like the rest of the screen.
function ownsGesture(target: Element, panel: HTMLElement) {
  if (target.closest("label")?.control?.matches('[role="switch"], input[type="range"]')) return true;
  const reel = target.closest(".gallery-reel, .mobile-reel");
  if (reel && (reel.hasAttribute("data-paged") ||
      !reel.closest(".work-detail-cover-view, .now-playing-gallery-stage, .mobile-player"))) return true;
  if (target.closest(".now-playing-gallery-stage, .work-detail-cover-frame")?.querySelector(".gallery-reel[data-paged]")) return true;
  if (panel.matches(".mobile-art-viewer, .artwork-viewer, .lightbox-content, [data-pulling]") ||
    target.closest('input, select, textarea, [role="switch"], [contenteditable="true"], [role="slider"], [draggable="true"], ' +
      '[data-no-swipe-back], .mobile-queue-handle, [data-dragging], .lightbox-content, .now-playing-gallery-thumbnails, ' +
      '.mobile-tabs, .mobile-mini, .mobile-transport, .mobile-scrub')) return true;
  return false;
}

// Snapshot the range at contact. A native scroller may already have
// reached the edge when the first touchmove arrives in the WebView.
function startSwipe(panel: HTMLElement, target: Element, id: Swipe["id"], x: number, y: number, time: number): Swipe | undefined {
  // WebViews can snap a touch in a narrow gap to a nearby switch label.
  // Use the actual contact for gestures but keep native taps on their target.
  const settingsTouch = id !== "trackpad" && (panel.dataset.page === "settings" || panel.dataset.page === "preference");
  const origin = settingsTouch ? document.elementFromPoint?.(x, y) ?? target : target;
  if ((settingsTouch && !panel.contains(origin)) || ownsGesture(origin, panel)) return;
  let scrollLeft = false, scrollRight = false;
  for (let node: Element | null = origin; node; node = node.parentElement) {
    const range = node.scrollWidth - node.clientWidth;
    if (range > 1) {
      const style = getComputedStyle(node);
      if (/^(auto|scroll|overlay)$/.test(style.overflowX)) {
        const left = node.scrollLeft + (style.direction === "rtl" ? range : 0);
        scrollLeft ||= left > 1;
        scrollRight ||= left < range - 1;
        if (scrollLeft && scrollRight) return;
      }
    }
    if (node === panel) break;
  }
  return { id, x, y, maxY: 0, panel, origin, backButton: pageBackButton(panel),
    scrollLeft, scrollRight, direction: 1, lastX: x, lastTime: time, velocity: 0 };
}

// Lock one action for the entire stroke. A right swipe only falls back
// to the page's Back action when no local control can go further.
function horizontalAction({ origin, panel, direction, y, scrollLeft, scrollRight }: Swipe, mobile: boolean, reduced: boolean): Action | undefined {
  if (direction === 1 ? scrollLeft : scrollRight) return;
  if (panel.matches(".mobile-page")) {
    const group = panel.querySelector<HTMLElement>(".library-switcher");
    if (group) {
      const turn = librarySwipe(group, origin, direction, panel.clientWidth, reduced);
      if (turn || !mobile || group.contains(origin)) return turn;
    }
    // Recent has no underlying page to reveal.
    if (panel.dataset.page === "recent") return;
  }
  const library = panel.querySelector<HTMLElement>(".work-detail-library");
  if (library) {
    const turn = detailTurn(library, y, direction);
    if (turn) return turn;
  }
  if (origin.closest(".now-playing-panel")) {
    const turn = readingTurn(panel, direction);
    if (turn) return turn;
  }
  // The mobile queue and compact lyrics use their own button animations.
  if (origin.closest(".mobile-reading, .mobile-preview")) {
    const queue = panel.querySelector<HTMLButtonElement>('button[aria-controls="mobile-player-queue"][aria-expanded]');
    const expanded = queue?.getAttribute("aria-expanded");
    const button = expanded === String(direction === 1) ? queue
      : direction === 1 && panel.querySelector<HTMLButtonElement>(".mobile-small-cover");
    if (button && !button.disabled) return {
      valid: () => button.isConnected && !button.disabled && queue?.getAttribute("aria-expanded") === expanded,
      select: () => button.click(),
    };
  }
  if (direction === 1) return "back";
}

// Navigation lives in React. Only the interactive displacement runs outside
// React, so the list, artwork and playback controls do not render on each move.
export function useMobileBack(mobile: boolean, onBack: () => boolean, preview?: (phase: Phase) => void) {
  const dismiss = useRef<Dismiss>(close => close?.());
  const back = useEffectEvent(() => {
    const overlay = topOverlay();
    const target = overlay?.matches(playerSelector) ? undefined : overlay;
    if (target || document.querySelector(".mobile-player")) {
      const escape = new KeyboardEvent("keydown", {key: "Escape", bubbles: true, cancelable: true});
      if (!(target ?? document).dispatchEvent(escape) || target) return true;
    }
    // Follow the visible page's own Back action, including local navigation
    // state such as a selected playlist. Never click through a covered page.
    const button = pageBackButton(topPanel());
    if (button) {
      button.click();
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

    const prepare = (panel: HTMLElement | undefined, direction: Direction = 1, tab?: Turn): Layer | undefined => {
      if (!panel || panel.matches(popoverSelector) || reduced?.matches || !panel.animate || !panel.offsetWidth) return;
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
      // The reusable iOS scroll surface is empty when Settings covers a catalog.
      const sibling = panel.previousElementSibling;
      const under = sibling?.matches("[data-detail-frame]:not(.mobile-page)") ? sibling.previousElementSibling : sibling;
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
    const paint = (layer: Layer, distance: number, markerShift = 0) => {
      const x = layer.offset = Math.min(layer.width, Math.max(0, distance));
      layer.panel.style.translate = `${layer.direction * x}px 0px`;
      if (layer.tab?.marker) Object.assign(layer.tab.marker.style, layer.tab.markerStyle(x / layer.width, markerShift));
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
    const settle = (layer: Layer, speed: number | undefined, close?: () => void, markerLeft?: number) => {
      settling = layer;
      layer.returning = !close;
      if (!close && !layer.tab && !layer.player) layer.panel.dataset.departing = "returning";
      const finish = () => {
        if (settling !== layer) return;
        settling = undefined;
        const tab = layer.tab;
        const commit = !!close && layer.owner === topPanel() && !layer.owner.matches(busyDialog) && (!tab || tab.valid()) &&
          (mobile || !trackpadBlocked());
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
      const detail = layer.tab?.marker && (speed === undefined || macTrackpad()) ? detailMotion(distance, speed) : undefined;
      const duration = Math.min(290, 115 + distance / (2.3 + Math.max(0, speed ?? 0)));
      if (detail || (macTrackpad() && speed !== undefined)) {
        // WebKit can hold the first composited keyframe when switching from
        // direct manipulation to Web Animations. Paint all layers together.
        const from = layer.offset;
        let shift = 0;
        if (markerLeft !== undefined && layer.tab?.marker) {
          // Rebase the underline when a third click changes the marker's parent.
          paint(layer, from);
          shift = markerLeft - layer.tab.marker.getBoundingClientRect().left;
          if (shift) paint(layer, from, shift);
        }
        const start = performance.now();
        const slope = releaseSlope(distance, duration, speed);
        const tick = (now: number) => {
          const progress = detail ? detail(now - start)
            : releaseProgress(Math.min(1, (performance.now() - start) / duration), slope);
          if (progress >= 1 || (detail && !layer.tab?.valid())) return finish();
          paint(layer, from + (to - from) * progress, shift * (1 - progress));
          layer.frame = requestAnimationFrame(tick);
        };
        layer.frame = requestAnimationFrame(tick);
        return;
      }
      const tab = layer.tab;
      const curve = mobile && tab?.marker ? detailCurve(distance, speed) : undefined;
      const easing = speed === undefined ? "cubic-bezier(.19,.76,.25,1)" : releaseEasing(distance, duration, speed);
      const timing = { duration: curve?.duration ?? duration, easing: curve ? "linear" : easing, fill: "both" as const };
      // Move the strip and underline on a shared timeline, including when
      // the display changes refresh rate in the middle of a swipe.
      const stops = curve?.keyframes();
      const frames = (styleAt: (x: number) => Keyframe) => stops?.map(({ progress, easing }) => ({
        ...styleAt(layer.offset + (to - layer.offset) * progress), easing,
      })) ?? [styleAt(layer.offset), styleAt(to)];
      const motion = layer.panel.animate(frames(x => ({ translate: `${layer.direction * x}px 0px` })), timing);
      layer.animations.push(motion);
      if (tab?.marker) layer.animations.push(tab.marker.animate(frames(x => tab.markerStyle(x / layer.width)), timing));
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
      const action = swipe?.action;
      if (action && action !== "back" && "finish" in action) action.finish(false, 0);
      const layer = settling ?? swipe?.layer;
      settling = swipe = undefined;
      if (layer?.player) reveal("cancel");
      layer?.tab?.preview(false);
      if (layer) reset(layer);
    };
    document.addEventListener(detailTabClick, event => {
      const button = event.target;
      if (!(button instanceof HTMLElement) || reduced?.matches) return;
      const snap = settling;
      const previous = snap?.tab?.marker?.getBoundingClientRect().left;
      let offset = 0;
      if (snap?.tab?.marker && snap.frame !== undefined && snap.tab.valid()) {
        const returning = button === snap.tab.marker.parentElement;
        if (returning || button === snap.tab.destination) {
          event.preventDefault();
          if (returning === snap.returning) return;
          // Reverse the existing pair in place, even partway through a click.
          cancelAnimationFrame(snap.frame);
          settle(snap, undefined, returning ? undefined : snap.tab.select, previous);
          return;
        }
        // Keep the more visible pane in place if the new destination is
        // on the same side as the pane being replaced.
        if (snap.returning || snap.offset < snap.width / 2) {
          offset = snap.direction * snap.offset;
          flushSync(cancel);
        } else {
          offset = snap.direction * (snap.offset - snap.width);
        }
      }
      if (settling?.tab?.marker) settling.finish?.();
      if (swipe?.layer?.tab?.marker) cancel();
      const panel = topPanel();
      if (settling || swipe || !panel?.contains(button)) return;
      const turn = clickedDetailTurn(button);
      if (!turn) return;
      const layer = prepare(panel, turn.direction, turn.tab);
      if (!layer) return;
      event.preventDefault();
      layer.offset = Math.max(0, offset * layer.direction);
      settle(layer, undefined, turn.tab.select, previous);
    }, options);
    const exit = (close?: () => void) => {
      if (committing) { close?.(); return true; }
      // System Back is independent of a tab change. Finish that change first,
      // but never pop twice while a page dismissal is already committed.
      if (settling?.tab || settling?.returning) settling.finish?.();
      if (settling) return true;
      if (swipe) cancel();
      // Decide at input time. A submission may fail while an exit animation
      // would be running, making a delayed Escape discard the draft and error.
      const panel = topPanel();
      if (panel?.matches(busyDialog)) return true;
      if (panel?.matches(popoverSelector)) return back();
      const layer = prepare(panel);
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
    const begin = (contact: Swipe, delta: number) => {
      contact.direction = delta > 0 ? 1 : -1;
      const action = horizontalAction(contact, mobile, !!reduced?.matches);
      if (!action) return false;
      contact.action = action;
      if (action === "back") contact.layer = prepare(contact.panel, contact.direction);
      else if ("strip" in action) contact.layer = prepare(contact.panel, contact.direction, action);
      return true;
    };
    document.addEventListener("touchstart", e => {
      const snap = settling;
      if (snap?.tab || snap?.returning) {
        const touch = e.touches[0];
        const capture = snap.tab?.marker && e.touches.length === 1 && !e.defaultPrevented &&
          e.target instanceof Node && snap.panel.parentElement?.contains(e.target);
        const button = capture ? landingButton(snap, touch) : undefined;
        snap.finish?.();
        if (capture) {
          // Keep native scrolling and consecutive swipes available. Only a
          // stationary touch can act on the original, still-mounted button.
          watchDetailPress(touch, trackHold(button, touch, mobile), () => {
            if (button?.isConnected && !button.closest("[inert], [hidden], [data-departing]") &&
                snap.owner === topPanel()) button.click();
          });
        }
      }
      if (settling) return;
      if (swipe) cancel();
      const origin = e.target;
      if (e.defaultPrevented || e.touches.length !== 1 || !(origin instanceof Element)) return;
      const panel = topPanel(mobile);
      if (!panel || panel.matches(busyDialog) || (!mobile && trackpadBlocked())) return;
      const touch = e.touches[0];
      if (!mobile && window.dlsitePlayer?.isTauri) {
        const row = origin.closest<HTMLButtonElement>(".work-detail-track-row");
        if (row) watchDetailPress(touch, trackHold(row, touch, false));
      }
      if (panel.matches('[aria-modal="true"]')) {
        if (!ios || touch.clientX > 24) return;
      } else if (!panel.contains(origin)) return;
      swipe = startSwipe(panel, origin, touch.identifier, touch.clientX, touch.clientY, e.timeStamp);
      if (!swipe) return;
      // A sync can replace the row under the finger. Touch events still
      // target that detached node and no longer bubble to document.
      const detached = (event: Event) => {
        if (origin.isConnected || !(event instanceof TouchEvent)) return;
        if (event.type === "touchmove") track(event);
        else release(event);
      };
      origin.addEventListener("touchmove", detached, { passive: false });
      origin.addEventListener("touchend", detached);
      origin.addEventListener("touchcancel", detached);
      document.addEventListener("touchmove", track, { ...options, passive: false });
      detachMove = () => {
        document.removeEventListener("touchmove", track);
        origin.removeEventListener("touchmove", detached);
        origin.removeEventListener("touchend", detached);
        origin.removeEventListener("touchcancel", detached);
      };
    }, { ...options, passive: true });

    function track(e: TouchEvent) {
      if (!swipe) return;
      const touch = e.touches[0];
      if (e.defaultPrevented || e.touches.length !== 1 || touch.identifier !== swipe.id ||
          swipe.panel.matches(busyDialog)) return cancel();
      const delta = touch.clientX - swipe.x;
      const distance = Math.abs(delta);
      swipe.maxY = Math.max(swipe.maxY, Math.abs(touch.clientY - swipe.y));
      if (!swipe.action) {
        if (Math.max(distance, swipe.maxY) < 10) return;
        // WKWebView may mark the entire drag non-cancelable. The page
        // reserves horizontal movement via pan-y, with or without tabs.
        if (distance <= swipe.maxY * 1.55 || swipe.panel !== topPanel(mobile) || swipe.panel.matches("[data-pulling]")) return cancel();
        if (!e.cancelable && swipe.panel.matches('[aria-modal="true"]')) return cancel();
        if (!begin(swipe, delta)) return cancel();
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
      const action = contact.action;
      if (action && action !== "back" && "move" in action) action.move(dx);
      if (contact.layer) {
        const direct = contact.id === "trackpad" || (mobile && contact.layer.tab?.marker);
        paint(contact.layer, direct ? dx : dragOffset(contact.layer, dx));
      }
    }
    function finish(x: number, y: number, time: number, cancelled: boolean) {
      stopTracking();
      const contact = swipe;
      swipe = undefined;
      if (!contact?.action) return;
      const replaced = !contact.origin.isConnected && (contact.action !== "back" ||
        !contact.backButton || contact.backButton !== pageBackButton(contact.panel));
      const abort = cancelled || replaced || contact.panel !== topPanel(mobile) || contact.panel.matches("[data-pulling]") ||
        contact.panel.matches(busyDialog) ||
        (!mobile && trackpadBlocked()) || (contact.action !== "back" && !contact.action.valid());
      const dx = contact.direction * (x - contact.x);
      const width = contact.action !== "back" && "width" in contact.action ? contact.action.width
        : contact.layer?.width ?? window.innerWidth;
      const velocity = time - contact.lastTime > 90 ? 0 : contact.velocity;
      const commit = !abort && dx > Math.max(contact.maxY, Math.abs(y - contact.y)) * 1.4 &&
        ((dx >= Math.min(132, width * .31) && velocity > -.4) || (dx > 42 && velocity > .53));
      if (contact.action !== "back" && "finish" in contact.action) return contact.action.finish(commit, velocity);
      const action = contact.action === "back" ? back : contact.action.select;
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
    function pan({ phase, distance, origin, y }: WorkspacePan, time: number) {
      // Both AppKit and wheel events report content offsets.
      const x = -distance;
      if (phase === "start") {
        if (settling?.tab) settling.finish?.();
        if (settling || swipe || trackpadBlocked()) return false;
        const panel = topPanel();
        if (!panel || !panel.contains(origin) || panel.matches('[aria-modal="true"]')) return false;
        const contact = startSwipe(panel, origin, "trackpad", 0, y, time);
        if (!contact || !begin(contact, x)) return false;
        swipe = contact;
        if (macTrackpad() && swipe.layer) {
          // A departing page stops receiving pointer events. The workspace stays put.
          const area = panel.closest<HTMLElement>(".workspace") ?? panel;
          area.addEventListener("wheel", consumePanWheel, { passive: false });
          detachMove = () => area.removeEventListener("wheel", consumePanWheel);
        }
      }
      if (swipe?.id !== "trackpad") return false;
      if (phase === "cancel") finish(x, y, time, true);
      else {
        if (phase !== "end" || x !== swipe.lastX) move(swipe, x, time);
        if (phase === "end") finish(x, y, time, false);
      }
      return true;
    }
    if (!mobile && macTrackpad()) document.addEventListener(workspacePan, event => {
      pan((event as CustomEvent<WorkspacePan>).detail, event.timeStamp);
    }, options);
    if (!mobile && window.dlsitePlayer?.isTauri && window.dlsitePlayer.platform === "win32") {
      watchWorkspaceWheel(controller.signal, pan);
    }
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
