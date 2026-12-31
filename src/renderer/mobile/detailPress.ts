// Some WebViews don't allow canceling touchend. In that case intercept just
// the compatibility click, never a subsequent independent pointer or key press.
function catchReleaseClick(tap?: () => void) {
  const controller = new AbortController();
  const options = { capture: true, signal: controller.signal };
  const timeout = window.setTimeout(stop, 600);
  function stop() {
    window.clearTimeout(timeout);
    controller.abort();
  }
  window.addEventListener("pointerdown", stop, options);
  window.addEventListener("keydown", stop, options);
  window.addEventListener("blur", stop, options);
  window.addEventListener("click", event => {
    if (!event.detail) return;
    stop();
    event.preventDefault();
    event.stopImmediatePropagation();
    tap?.();
  }, options);
}

// Keep touchstart/move passive so the native scroller can take over immediately.
// Consume touchend after a hold so the release doesn't tap the new sheet.
export function watchDetailPress(touch: Pick<Touch, "clientX" | "clientY" | "identifier">, show?: () => void, tap?: () => void) {
  const { clientX, clientY, identifier } = touch;
  const controller = new AbortController();
  const options = { capture: true, passive: true, signal: controller.signal };
  let opened = false;
  let moved = false;
  const timer = show && window.setTimeout(() => {
    opened = true;
    show();
  }, 450);
  const cancel = () => {
    window.clearTimeout(timer);
    controller.abort();
  };
  // Chromium can send pointermove before touchmove, then still produce a
  // click on release. Cancel that tap too, unless a native gesture takes over.
  window.addEventListener("pointermove", event => {
    if (event.pointerType === "touch" && Math.hypot(event.clientX - clientX, event.clientY - clientY) > 8) {
      window.clearTimeout(timer);
      moved = true;
    }
  }, options);
  window.addEventListener("touchmove", event => {
    const next = event.touches[0];
    if (!opened && (event.touches.length !== 1 || next.identifier !== identifier ||
        Math.hypot(next.clientX - clientX, next.clientY - clientY) > 8)) cancel();
  }, options);
  window.addEventListener("touchend", event => {
    const end = event.changedTouches[0];
    const pressed = !opened && !moved && end?.identifier === identifier && !event.touches.length &&
      Math.hypot(end.clientX - clientX, end.clientY - clientY) <= 8;
    cancel();
    if ((!opened && !moved && !tap) || event.defaultPrevented) return;
    if (!event.cancelable) return catchReleaseClick(pressed ? tap : undefined);
    event.preventDefault();
    if (pressed) tap?.();
  }, { ...options, passive: false });
  window.addEventListener("touchstart", cancel, options);
  window.addEventListener("touchcancel", cancel, options);
  // Completing a turn restores the incoming tab's own scrollTop. That queued
  // scroll event is not a drag; its touch movement is tracked above.
  if (!tap) window.addEventListener("scroll", () => { if (!opened) cancel(); }, options);
  window.addEventListener("blur", cancel, { signal: controller.signal });
  document.addEventListener("visibilitychange", cancel, options);
  return cancel;
}
