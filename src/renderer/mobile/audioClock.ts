import { useSyncExternalStore } from "react";
import type { ScrubTransport } from "../hooks/usePlaybackScrub";

// Only the visible timeline and lyrics subscribe. A native clock sample does
// not need to rerender a large catalog or rebuild the entire queue.
export function audioClock(seek: (seconds: number) => void, onSeekIntent?: () => void) {
  const listeners = new Set<() => void>();
  let position = 0;
  let draft: number | null = null;
  let buffered: readonly [number, number] | null = null;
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
      buffered = null;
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
    buffered: () => buffered,
    clearBuffer() {
      if (!buffered) return;
      buffered = null;
      publish();
    },
    update(seconds: number, end?: number) {
      // The host reports a contiguous prefix ahead of its playhead, not
      // ahead of a drag preview. Keep unchanged snapshots referentially stable.
      const before = buffered;
      if (!Number.isFinite(seconds) || seconds < 0 || end === undefined || !Number.isFinite(end) || end <= seconds) {
        buffered = null;
      } else if (buffered?.[0] !== seconds || buffered[1] !== end) buffered = [seconds, end];
      const next = Number.isFinite(seconds) ? Math.max(0, seconds) : position;
      const moved = position !== next;
      position = next;
      if (before !== buffered || (moved && draft === null)) publish();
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

const noBuffer = () => null;
export function useAudioBuffer(clock: AudioClock | undefined): readonly [number, number] | null {
  return useSyncExternalStore(clock?.subscribe ?? idle, clock?.buffered ?? noBuffer);
}
