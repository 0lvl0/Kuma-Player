import { ListPlus, SkipForward } from "@phosphor-icons/react";
import { createContext, useCallback, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ModalDialog } from "../components/ModalDialog";
import type { EnqueueFile, QueuePlacement } from "../hooks/usePlaybackSession";

interface Selection {
  path: string;
  name: string;
  source: HTMLButtonElement;
}

function available({ source, path }: Selection) {
  return source.isConnected && !source.closest("[inert]") &&
    (!source.dataset.queueItem || source.dataset.queueItem === path);
}

// Keep touchstart/move passive so the native scroller can take over immediately.
// Consume touchend after a hold so the release doesn't tap the new sheet.
function watchHold(touch: React.Touch, show: () => void) {
  const { clientX, clientY, identifier } = touch;
  const controller = new AbortController();
  const options = { capture: true, passive: true, signal: controller.signal };
  let opened = false;
  let moved = false;
  const timer = window.setTimeout(() => {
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
    if ((opened || moved) && event.cancelable) event.preventDefault();
    cancel();
  }, { ...options, passive: false });
  window.addEventListener("touchstart", cancel, options);
  window.addEventListener("touchcancel", cancel, options);
  window.addEventListener("scroll", () => { if (!opened) cancel(); }, options);
  window.addEventListener("blur", cancel, { signal: controller.signal });
  document.addEventListener("visibilitychange", cancel, options);
  return cancel;
}

// The opener stays stable across playback ticks. Only the open sheet needs
// the latest queue callback, even when a work has thousands of tracks.
export const OpenTrackActions = createContext<((track: Selection, touch?: React.Touch) => void) | undefined>(undefined);

export function MobileTrackActions({ onEnqueue, children }: { onEnqueue: EnqueueFile; children: ReactNode }) {
  const [selection, select] = useState<Selection | null>(null);
  const titleId = useId();
  const close = () => select(null);
  const cancelHold = useRef<() => void>(undefined);
  useLayoutEffect(() => () => cancelHold.current?.(), []);
  const open = useCallback((track: Selection, touch?: React.Touch) => {
    cancelHold.current?.();
    const show = () => {
      if (!available(track)) return;
      track.source.focus({ preventScroll: true });
      select(track);
    };
    if (touch) cancelHold.current = watchHold(touch, show);
    else show();
  }, []);
  useLayoutEffect(() => {
    if (selection && !available(selection)) close();
  });
  function enqueue(placement: QueuePlacement) {
    close();
    // A refresh or navigation may already have replaced this work.
    if (selection && available(selection)) onEnqueue(selection.path, placement);
  }
  return <OpenTrackActions.Provider value={open}>
    {children}
    {selection && <ModalDialog titleId={titleId} className="mobile-menu mobile-track-actions" onClose={close}>
      <header>
        <h2 id={titleId} dir="auto">{selection.name}</h2>
        <button type="button" onClick={close}>取消</button>
      </header>
      <div><button type="button" data-enqueue="next" onClick={() => enqueue("next")}>
        <SkipForward size={22} aria-hidden="true" />下一首播放
      </button></div>
      <div><button type="button" data-enqueue="end" onClick={() => enqueue("end")}>
        <ListPlus size={22} aria-hidden="true" />加入队列末尾
      </button></div>
    </ModalDialog>}
  </OpenTrackActions.Provider>;
}
