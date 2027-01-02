import { useEffect, useRef, useState, type RefObject } from "react";
import { mediaPlaybackUrl, type ResolveMediaCachePayload } from "../../shared/mediaCache";
import type { PlaybackPlan } from "../../shared/playbackRuntime";
import type { PlaybackSession } from "./usePlaybackSession";

type NetworkInfo = EventTarget & { saveData?: boolean; effectiveType?: string; type?: string };

// Only spend bandwidth after the current track is safely buffered. Never fetch
// a speculative video, follow a mixed queue using the wrong account, or create
// a hidden media element just to wake a second decoder.
export function watchNextAudio(element: HTMLAudioElement, candidate: ResolveMediaCachePayload) {
  const prefetch = window.dlsitePlayer?.prefetchAudio;
  if (!prefetch) return;
  const connection = (navigator as Navigator & { connection?: NetworkInfo }).connection;
  const controller = new AbortController();
  const { signal } = controller;
  let requested = false;
  let pending = false;
  let stableFrom = element.currentTime;
  const cancel = () => {
    stableFrom = element.currentTime;
    if (!pending) return;
    pending = false;
    void prefetch(null).catch(() => {});
  };
  const consider = () => {
    if (requested || element.paused || element.ended || element.seeking || element.readyState < 3
        || navigator.onLine === false || connection?.saveData || connection?.type === "cellular"
        || connection?.effectiveType?.includes("2g")) return;
    const { currentTime, duration, buffered } = element;
    const left = duration - currentTime;
    if (!Number.isFinite(left) || left < 0.25 || left > Math.min(12, duration * .35)
        || currentTime - stableFrom < .75) return;
    for (let i = 0; i < buffered.length; i++) {
      if (buffered.start(i) > currentTime || buffered.end(i) < Math.min(duration - .15, currentTime + 6)) continue;
      requested = pending = true;
      void prefetch(candidate).catch(() => {}).finally(() => { pending = false; });
      break;
    }
  };
  element.addEventListener("timeupdate", consider, { signal });
  for (const name of ["pause", "waiting", "seeking", "error", "emptied", "ended"]) {
    element.addEventListener(name, cancel, { signal });
  }
  window.addEventListener("offline", cancel, { signal });
  window.addEventListener("kuma:limit-prefetch", cancel, { signal });
  connection?.addEventListener("change", cancel, { signal });
  return () => { controller.abort(); cancel(); };
}

// Rust sees a constant-size queue snapshot. No IPC on timeupdate, nor on the
// critical path of the first play. Fall back to the local controls if the host
// is older, or when the user skips faster than the previous reply can arrive.
export function usePlaybackPlan(session: PlaybackSession | null, audio: RefObject<HTMLAudioElement | null>,
  currentUrl: string | null, pauseAtTrackEnd = false) {
  const generation = useRef(0);
  const [result, setResult] = useState<{ source: PlaybackSession; plan: PlaybackPlan } | null>(null);
  useEffect(() => {
    const planPlayback = window.dlsitePlayer?.planPlayback;
    const revision = ++generation.current;
    if (!session || !planPlayback) {
      setResult(null);
      return;
    }
    const { queue, queueIndex, repeatMode } = session;
    let active = true;
    void planPlayback({ generation: revision, queueLength: queue.length, queueIndex, repeatMode })
      .then(plan => {
        if (active && plan.generation === revision) setResult({ source: session, plan });
      }).catch(() => { if (active) setResult(null); });
    return () => { active = false; };
  }, [session]);

  const plan = result?.source === session ? result.plan : undefined;
  useEffect(() => {
    // Keep manual skips available. Arming the timer only retires the prefetch watcher.
    if (pauseAtTrackEnd) return;
    const index = plan?.advanceIndex;
    if (index == null || !session || session.waitingForPlay || !currentUrl || !audio.current
        || session.track.type !== "audio") return;
    const next = session.queue[index];
    if (next?.type !== "audio") return;
    const workId = (session.owners?.get(next) ?? session.work).id;
    const url = mediaPlaybackUrl(next);
    if (!workId.startsWith("kikoeru:") || !url || !/^https?:\/\//i.test(url)) return;
    return watchNextAudio(audio.current, {
      url, workId, type: "audio", relativePath: next.relativePath, sizeBytes: next.sizeBytes,
      mediaId: next.id,
    });
  }, [audio, currentUrl, plan, session, pauseAtTrackEnd]);
  return plan;
}
