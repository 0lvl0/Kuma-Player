import type { WorkspacePan } from "./reelGesture";

// WebView2 exposes pixel deltas without contact or momentum phases. Keep
// one owner for the entire burst, including a rejected start and its tail.
const quietMs = 110;

export function watchWorkspaceWheel(signal: AbortSignal, pan: (sample: WorkspacePan, time: number) => boolean) {
  let stroke: { origin: Element; y: number; distance: number; vertical: number; claimed: boolean } | undefined;
  let last = -Infinity;
  let timer: number | undefined;
  function finish(phase: "end" | "cancel") {
    window.clearTimeout(timer);
    const held = stroke;
    stroke = undefined;
    if (held?.claimed) {
      const { origin, y, distance } = held;
      pan({ origin, y, distance, phase }, last);
    }
  }
  const cancel = () => finish("cancel");
  document.addEventListener("wheel", event => {
    const { target, deltaX, deltaY, timeStamp } = event;
    if (timeStamp - last >= quietMs) {
      finish("end");
      if (target instanceof Element && target.closest(".workspace")) {
        stroke = { origin: target, y: event.clientY, distance: 0, vertical: 0, claimed: false };
      }
    }
    last = timeStamp;
    if (!stroke) return;
    if (event.defaultPrevented || event.deltaMode !== 0 || event.ctrlKey || event.metaKey ||
        event.altKey || event.shiftKey || (!stroke.claimed && !stroke.origin.isConnected)) return cancel();

    // Match the initial axis lock of the native AppKit gesture.
    stroke.distance += deltaX;
    stroke.vertical += deltaY;
    const { origin, y, distance, vertical, claimed } = stroke;
    if (!claimed && (Math.abs(distance) < 2 || Math.abs(distance) <= Math.abs(vertical) * 1.55)) {
      if (Math.abs(vertical) >= 5) stroke = undefined;
      return;
    }
    if (!pan({ origin, y, distance, phase: claimed ? "move" : "start" }, last)) return cancel();
    stroke.claimed = true;
    if (event.cancelable && Math.abs(deltaX) > Math.abs(deltaY)) event.preventDefault();
    window.clearTimeout(timer);
    timer = window.setTimeout(() => finish("end"), quietMs);
  }, { signal, passive: false });
  window.addEventListener("blur", cancel, { signal });
  document.addEventListener("visibilitychange", cancel, { signal });
  signal.addEventListener("abort", cancel, { once: true });
}
