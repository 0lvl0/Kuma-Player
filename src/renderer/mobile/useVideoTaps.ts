import { useCallback, useEffect, useRef, useState, type MouseEvent } from "react";
import type { NowPlayingViewProps } from "../components/NowPlayingView";

const doubleTapMs = 280;
const tapRadius = 48;
const sideFraction = 0.35;

type TapZone = "backward" | "center" | "forward";
type TapHint = { zone: "center"; expectedPlaying: boolean } | { zone: "backward" | "forward"; seconds: number };

type Tap = {
  x: number;
  y: number;
  zone: TapZone;
  timer: ReturnType<typeof setTimeout>;
};

// Pair confirmed clicks so a swipe claimed by the navigation layer never seeks.
// Touch browsers don't consistently dispatch a native double-click.
export function useVideoTaps(source: string | null, toggleControls: () => void,
  { playing, onTogglePlay, onSeekBy }: Pick<NowPlayingViewProps, "playing" | "onTogglePlay" | "onSeekBy">) {
  const pending = useRef<Tap | null>(null);
  const [hint, setHint] = useState<TapHint | null>(null);

  const cancelTap = useCallback(() => {
    if (pending.current) clearTimeout(pending.current.timer);
    pending.current = null;
  }, []);

  useEffect(() => {
    setHint(null);
    return cancelTap;
  }, [source, cancelTap]);

  useEffect(() => {
    if (!hint) return;
    const timer = setTimeout(() => setHint(null), 650);
    return () => clearTimeout(timer);
  }, [hint]);

  function tap(event: MouseEvent<HTMLDivElement>, backwardSeconds: number, forwardSeconds: number) {
    const { left, width, top, bottom, height } = event.currentTarget.getBoundingClientRect();
    const { clientX: x, clientY: y } = event;
    // Measure the whole stage, including the side bars on a portrait video.
    const turn = event.currentTarget.dataset.videoTurn;
    const position = turn === "landscape" ? (y - top) / height
      : turn === "portrait" ? (bottom - y) / height : (x - left) / width;
    const zone = position < sideFraction ? "backward" : position > 1 - sideFraction ? "forward" : "center";
    const first = pending.current;
    cancelTap();
    if (first && Math.hypot(x - first.x, y - first.y) <= tapRadius) {
      if (first.zone !== zone) return;
      if (zone === "center") {
        onTogglePlay();
        setHint({ zone, expectedPlaying: !playing });
      } else {
        const seconds = zone === "forward" ? forwardSeconds : backwardSeconds;
        onSeekBy(zone === "forward" ? seconds : -seconds);
        setHint({ zone, seconds });
      }
      return;
    }
    pending.current = { x, y, zone, timer: setTimeout(() => {
      pending.current = null;
      toggleControls();
    }, doubleTapMs) };
  }

  // The media element reports play/pause asynchronously. Don't announce the old state.
  const awaitingPlayback = hint?.zone === "center" && hint.expectedPlaying !== playing;
  return { tap, cancelTap, hint: awaitingPlayback ? null : hint };
}
