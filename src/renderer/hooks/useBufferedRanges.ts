import { useContext, useEffect, useState, type CSSProperties } from "react";
import { useAudioBuffer, type AudioClock } from "../mobile/audioClock";
import { PlaybackScrubContext } from "./usePlaybackScrub";

type Span = readonly [number, number];

// Preserve holes after a seek. A decoder's buffered end is not a promise
// that all the bytes between the beginning and that point are available.
function fill(duration: number, ranges: readonly Span[]) {
  const stops: string[] = [];
  for (const [start, end] of ranges) {
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= Math.max(0, start) || start >= duration) continue;
    const from = Math.max(0, start) / duration * 100 + "%";
    const to = Math.min(duration, end) / duration * 100 + "%";
    stops.push(`transparent ${from}, var(--buffer-tint) ${from} ${to}, transparent ${to}`);
  }
  return stops.length ? `linear-gradient(to right, ${stops.join(", ")})` : undefined;
}

export function useBufferedRanges(duration: number, clock?: AudioClock): CSSProperties {
  const scope = useContext(PlaybackScrubContext);
  // A decoder can report read-ahead even when the entire file is on disk.
  const native = useAudioBuffer(scope?.offline ? undefined : clock);
  const total = !scope?.offline && Number.isFinite(duration) && duration > 0 ? duration : 0;
  const [web, setWeb] = useState<{ source: typeof scope; total: number; fill?: string }>();

  useEffect(() => {
    const element = scope?.mediaRef?.current;
    if (clock || !element || !scope?.mediaUrl || !total) return;
    const events = new AbortController();
    const options = { signal: events.signal };
    const clear = () => setWeb(undefined);
    const read = () => {
      if (document.hidden) return;
      if (element.error || element.getAttribute("src") !== scope.mediaUrl) return clear();
      try {
        const ranges = element.buffered;
        const spans: Span[] = [];
        for (let i = 0; i < ranges.length; i++) spans.push([ranges.start(i), ranges.end(i)]);
        const value = fill(total, spans);
        setWeb(old => old?.source === scope && old.total === total && old.fill === value
          ? old : { source: scope, total, fill: value });
      } catch {
        // A WebView can discard its ranges while replacing the decoder.
        clear();
      }
    };
    for (const event of ["loadedmetadata", "durationchange", "progress", "canplay", "playing", "seeked", "suspend"]) {
      element.addEventListener(event, read, options);
    }
    for (const event of ["emptied", "error", "loadstart"]) element.addEventListener(event, clear, options);
    document.addEventListener("visibilitychange", read, options);
    read();
    return () => events.abort();
  }, [scope, clock, total]);

  const value = clock ? (native && total ? fill(total, [native]) : undefined)
    : web?.source === scope && web.total === total ? web.fill : undefined;
  return { "--buffered-ranges": value } as CSSProperties;
}
