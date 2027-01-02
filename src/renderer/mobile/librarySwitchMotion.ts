import { useLayoutEffect, useRef, type MouseEvent } from "react";
import { detailCurve } from "../hooks/gestureMotion";

type Box = Pick<DOMRect, "left" | "width">;
const markerSelector = ".library-switcher-marker";
const releaseSpeeds = new WeakMap<HTMLElement, number>();

function transform(base: Box, from: Box, to: Box, progress: number) {
  const left = from.left + (to.left - from.left) * progress;
  const width = from.width + (to.width - from.width) * progress;
  return `translate3d(${left - base.left}px,0,0) scaleX(${width / base.width})`;
}

function reset(marker: HTMLElement) {
  marker.getAnimations?.().forEach(animation => animation.cancel());
  marker.style.removeProperty("transform");
}

function slide(marker: HTMLElement, from: Box, speed?: number) {
  reset(marker);
  if (!marker.animate || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
  const to = marker.getBoundingClientRect();
  const distance = Math.abs(to.left - from.left);
  if (!to.width || !from.width || distance < .5) return;
  const curve = detailCurve(distance, speed);
  marker.animate(curve.keyframes().map(({ progress, easing }) => ({
    transform: transform(to, from, to, progress), easing,
  })), { duration: curve.duration, fill: "backwards" });
}

// A selection can replace the entire catalog, or reveal an already mounted
// one. Measure the moving highlight before navigation and rebase it on the
// newly selected button before the next paint.
export function useLibrarySwitchMotion() {
  const stack = useRef<HTMLDivElement>(null);
  const pending = useRef<{ group: string; from: Box; speed?: number } | null>(null);
  const capture = (event: MouseEvent) => {
    if (!(event.target instanceof Element)) return;
    const button = event.target.closest<HTMLButtonElement>('.library-switcher button[aria-pressed="false"]');
    if (!button || button.disabled || button.hasAttribute("data-requires-setup")) return;
    const group = button.parentElement;
    const marker = group?.querySelector<HTMLElement>(markerSelector);
    if (!group?.dataset.group || !marker) return;
    pending.current = { group: group.dataset.group, from: marker.getBoundingClientRect(), speed: releaseSpeeds.get(marker) };
    reset(marker);
  };
  useLayoutEffect(() => {
    const request = pending.current;
    if (!request) return;
    pending.current = null;
    const marker = stack.current?.querySelector<HTMLElement>(`.mobile-page:not([inert]) ${markerSelector}`);
    if (marker?.closest<HTMLElement>(".library-switcher")?.dataset.group === request.group) {
      slide(marker, request.from, request.speed);
    }
  });
  return { ref: stack, onClickCapture: capture };
}

function available(button: Element | null): button is HTMLButtonElement {
  return button instanceof HTMLButtonElement && !button.disabled && !button.hasAttribute("data-requires-setup");
}

// Dragging the selected segment moves it directly. Swiping the list moves
// toward the next segment in reading order as the finger travels left.
export function librarySwipe(group: HTMLElement, origin: Element, direction: 1 | -1, pageWidth: number, reduced: boolean) {
  const current = group.querySelector<HTMLButtonElement>('button[aria-pressed="true"]');
  const marker = current?.querySelector<HTMLElement>(markerSelector);
  if (!current || current.disabled || !marker) return;
  const direct = current.contains(origin);
  const step = direct ? direction : -direction;
  const neighbour = (button: Element) => step > 0 ? button.nextElementSibling : button.previousElementSibling;
  const next = neighbour(current);
  if (!available(next)) return;

  const base = current.getBoundingClientRect();
  const from = marker.getBoundingClientRect();
  const adjacent = next.getBoundingClientRect();
  const width = direct ? Math.abs(adjacent.left - base.left) : Math.min(352, pageWidth * .8);
  // A single drag can cross both gaps in the three-part playlist switcher.
  const far = direct ? neighbour(next) : null;
  const last = available(far) ? far.getBoundingClientRect() : adjacent;
  const extent = direct ? Math.abs(last.left - base.left) : width;
  let target = next;
  reset(marker);
  const valid = () => marker.isConnected && !current.disabled && current.getAttribute("aria-pressed") === "true" &&
    target.parentElement === group && available(target);
  return {
    width, valid,
    move(distance: number) {
      target = available(far) && distance > (width + extent) / 2 ? far : next;
      if (reduced || !base.width || !extent) return;
      const progress = Math.min(1, Math.max(0, distance / extent));
      marker.style.transform = transform(base, from, last, progress);
    },
    finish(commit: boolean, velocity: number) {
      if (!valid()) return reset(marker);
      const speed = extent ? velocity * Math.abs(last.left - from.left) / extent : 0;
      if (!commit) return slide(marker, marker.getBoundingClientRect(), -speed);
      releaseSpeeds.set(marker, speed);
      target.click();
      releaseSpeeds.delete(marker);
    },
  };
}
