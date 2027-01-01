import { useSyncExternalStore } from "react";
import type { ScrubTransport } from "../hooks/usePlaybackScrub";

// Only the visible timeline and lyrics subscribe. A native clock sample does
// not need to rerender a large catalog or rebuild the entire queue.
export function audioClock(seek: (seconds: number) => void, onSeekIntent?: () => void) {
  const listeners = new Set<() => void>();
  let position = 0;
  let draft: number | null = null;
  const publish = () => {
    if (!document.hidden) for (const notify of listeners) notify();
  };
  const transport: ScrubTransport = {
    get previewing() { return draft !== null; },
    preview(seconds) {
      // A slow directory lookup must not switch tracks under a held thumb.
      if (seconds !== null && draft === null) onSeekIntent?.();
      draft = seconds;
      publish();
    },
    seek(seconds) {
      if (!Number.isFinite(seconds)) return;
      if (draft === null) onSeekIntent?.();
      draft = null;
      position = Math.max(0, seconds);
      publish();
      seek(position);
    },
    acceptsTime: () => false,
  };
  return {
    transport,
    subscribe(notify: () => void) {
      listeners.add(notify);
      if (listeners.size === 1) document.addEventListener("visibilitychange", publish);
      return () => {
        listeners.delete(notify);
        if (!listeners.size) document.removeEventListener("visibilitychange", publish);
      };
    },
    position: () => draft ?? position,
    update(seconds: number) {
      if (!Number.isFinite(seconds) || seconds === position) return;
      position = Math.max(0, seconds);
      if (draft === null) publish();
    },
  };
}
export type AudioClock = ReturnType<typeof audioClock>;
const idle = () => () => {};
const empty = () => 0;
export function useAudioTime(clock: AudioClock | undefined, webTime: number) {
  const time = useSyncExternalStore(clock?.subscribe ?? idle, clock?.position ?? empty);
  return clock ? time : webTime;
}
