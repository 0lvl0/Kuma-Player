import { searchPullMotion } from "./searchPullMotion";

const threshold = 96;
const wheelPause = 140;
const blocked = "[inert], [hidden], [data-departing]";

export function attachSearchPull(list: HTMLElement, input: HTMLInputElement, hint: HTMLElement) {
  const controller = new AbortController();
  const { signal } = controller;
  const passive = { signal, passive: true };
  const motion = searchPullMotion(list, hint);
  let drag: { id: number; mouse: boolean; x: number; y: number; claimed: boolean } | undefined;
  let wheelTimer: number | undefined;
  let lastWheel = -Infinity;
  let distance = 0;
  let suppressClick = false;

  const available = () => list.scrollTop <= 0 && input.isConnected && !input.disabled && !document.hidden &&
    !list.closest(blocked) && !input.closest(blocked) &&
    !document.querySelector('[aria-modal="true"], [role="menu"], [data-back-popover]');
  const eligible = (target: EventTarget | null) => target instanceof Element &&
    !target.closest('input, textarea, select, a, [contenteditable="true"], [role="slider"], [draggable="true"]') &&
    available();

  function finish(cancel = false) {
    const pulled = drag?.claimed || wheelTimer !== undefined;
    const commit = !cancel && distance >= threshold && available();
    list.removeEventListener("touchmove", track);
    drag = undefined;
    window.clearTimeout(wheelTimer);
    wheelTimer = undefined;
    distance = 0;
    // WKWebView needs focus in the original touchend, before any animation,
    // timer or React update. Keep the same input mounted while typing.
    if (commit) {
      input.focus();
      if (input.value) input.select();
    }
    if (pulled) motion.release(commit);
  }
  const cancel = () => { if (drag || wheelTimer !== undefined) finish(true); };

  function move(x: number, y: number, event: TouchEvent | PointerEvent) {
    if (!drag) return;
    const dy = y - drag.y, dx = x - drag.x;
    if (event.defaultPrevented || list.scrollTop > 0) return cancel();
    if (!drag.claimed) {
      if (Math.max(Math.abs(dy), Math.abs(dx)) < 8) return;
      if (dy < 1.3 * Math.abs(dx) || dy <= 0 || !available()) return cancel();
      drag.claimed = true;
      if (drag.mouse) {
        list.setPointerCapture?.(drag.id);
        suppressClick = true;
      }
    }
    if (event.cancelable) event.preventDefault();
    distance = Math.max(0, dy);
    motion.pull(distance / threshold);
  }

  // Touch events survive the browser's pointercancel for native vertical pans.
  // Reserve only a downward contact that started at the very top.
  list.addEventListener("touchstart", event => {
    cancel();
    if (event.touches.length !== 1 || event.defaultPrevented || !eligible(event.target)) return;
    const { identifier: id, clientX: x, clientY: y } = event.touches[0];
    drag = { id, mouse: false, x, y, claimed: false };
    // Don't put ordinary list scrolling behind a blocking move listener.
    list.addEventListener("touchmove", track, { signal, passive: false });
  }, passive);
  function track(event: TouchEvent) {
    if (!drag || drag.mouse) return;
    const touch = event.touches[0];
    if (event.touches.length !== 1 || touch.identifier !== drag.id) return cancel();
    move(touch.clientX, touch.clientY, event);
  }
  list.addEventListener("touchend", event => {
    if (!drag || drag.mouse) return;
    const touch = event.changedTouches[0];
    if (!drag.claimed || event.defaultPrevented || event.touches.length || touch?.identifier !== drag.id) return cancel();
    if (event.cancelable) event.preventDefault();
    distance = touch.clientY - drag.y;
    finish();
  }, { signal, passive: false });
  list.addEventListener("touchcancel", cancel, passive);

  list.addEventListener("pointerdown", event => {
    suppressClick = false;
    if (event.pointerType !== "mouse" || event.button !== 0 || event.defaultPrevented) return;
    cancel();
    if (eligible(event.target)) drag = { id: event.pointerId, mouse: true, x: event.clientX, y: event.clientY, claimed: false };
  }, passive);
  list.addEventListener("pointermove", event => {
    if (drag?.mouse && drag.id === event.pointerId) move(event.clientX, event.clientY, event);
  }, { signal });
  window.addEventListener("pointerup", event => {
    if (!drag?.mouse || event.pointerId !== drag.id) return;
    distance = event.clientY - drag.y;
    finish(!drag.claimed || event.defaultPrevented);
  }, passive);
  list.addEventListener("pointercancel", () => { if (drag?.mouse) cancel(); }, passive);
  list.addEventListener("click", event => {
    if (!suppressClick || !event.detail) return;
    suppressClick = false;
    event.preventDefault();
    event.stopPropagation();
  }, { signal, capture: true });

  // Keep even a rejected burst rejected until quiet. Scrolling back up from
  // the middle must not convert its momentum into a new search at the top.
  list.addEventListener("wheel", event => {
    if (drag) return;
    const fresh = event.timeStamp - lastWheel >= wheelPause;
    lastWheel = event.timeStamp;
    if (!fresh && wheelTimer === undefined) return;
    if (event.defaultPrevented || event.altKey || event.metaKey || event.ctrlKey || event.shiftKey ||
        event.deltaY >= 0 || -event.deltaY < Math.abs(event.deltaX) * 1.3 ||
        (fresh && (!eligible(event.target) || document.activeElement === input))) return cancel();
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? list.clientHeight : 1;
    distance = Math.min(2 * threshold, (fresh ? 0 : distance) - event.deltaY * unit * .65);
    motion.pull(distance / threshold);
    window.clearTimeout(wheelTimer);
    wheelTimer = window.setTimeout(() => finish(), wheelPause);
  }, passive);
  window.addEventListener("blur", cancel, passive);
  document.addEventListener("visibilitychange", cancel, passive);
  return () => {
    controller.abort();
    window.clearTimeout(wheelTimer);
    motion.clear();
  };
}
