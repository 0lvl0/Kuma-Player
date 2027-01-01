import { createContext, useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import type { SleepChoice, SleepTimer } from "../../shared/rendererApi";

export const maxSleepMinutes = 1440;

export const SleepTimerContext = createContext<ReturnType<typeof useSleepTimer> | null>(null);

export function useSleepTimer(stopPlayback: () => void, trackKey: string | null = null, native = false) {
  const host = window.dlsitePlayer?.sleepTimer;
  const [timer, setTimer] = useState<SleepTimer | null>(null);
  const [pending, setPending] = useState(!!host);
  const [error, setError] = useState("");
  // A failed initial read leaves the native deadline unknown. Only null
  // confirms there is no timer to clear before arming a WebView track.
  const active = useRef<SleepTimer | null | undefined>(undefined);
  const webTrack = useRef<{ key: string | null; clearedBefore: number } | null>(null);
  const clearedId = useRef(0);
  const stop = useEffectEvent(stopPlayback);

  const apply = useCallback((next: SleepTimer | null, requestedTrack?: string | null) => {
    if (next?.track && next.id !== undefined) {
      // Releasing the native queue clears its timer. A late read/set reply
      // belongs to the WebView only if the timer survived until handoff.
      const web = webTrack.current;
      if (web && (!requestedTrack || requestedTrack === web.key) && next.id > web.clearedBefore) next = { track: true };
      else if (next.id <= clearedId.current) next = null;
    }
    active.current = next;
    setTimer(next);
    setError("");
  }, []);

  const finishWebTrack = useCallback(() => {
    if (!active.current?.track || active.current.id !== undefined) return false;
    apply(null);
    return true;
  }, [apply]);

  // Keep the one-shot timer on the same audio file when the system
  // decoder hands it to the WebView, before releasing the native queue.
  const handoffWebTrack = useCallback(() => {
    if (!trackKey) return;
    webTrack.current = { key: trackKey, clearedBefore: clearedId.current };
    if (active.current?.track && active.current.id !== undefined) apply({ track: true });
  }, [apply, trackKey]);

  useEffect(() => {
    if (webTrack.current?.key !== trackKey) {
      webTrack.current = null;
      finishWebTrack();
    }
  }, [trackKey, timer, finishWebTrack]);

  useEffect(() => {
    if (!host) return;
    // On mobile the process and its audio queue can outlive the WebView.
    let live = true;
    const off = host.onTrackCleared?.(id => {
      clearedId.current = Math.max(clearedId.current, id);
      if (active.current?.track && active.current.id === id) apply(null);
    });
    const refresh = () => {
      const previous = active.current;
      if (document.hidden || !previous?.track || previous.id === undefined) return;
      void host.read().then(saved => {
        if (live && active.current === previous) apply(saved);
      }).catch(() => {});
    };
    document.addEventListener("visibilitychange", refresh);
    void host.read().then(saved => {
      if (live) apply(saved);
    }).catch(() => {
      if (live) setError("无法读取定时状态，请重新设置。");
    }).finally(() => {
      if (live) setPending(false);
    });
    return () => {
      live = false;
      off?.();
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [host, apply]);

  const change = useCallback(async (choice: SleepChoice) => {
    if (pending || (choice === "track" && !trackKey) || (typeof choice === "number" &&
      (!Number.isInteger(choice) || choice < 1 || choice > maxSleepMinutes))) return false;
    if (host) setPending(true);
    try {
      if (choice === "track" && (!native || !host)) {
        // Mobile video and decoder fallbacks end in the WebView. Replace
        // any native wall-clock timer before arming this renderer's track.
        if (host && active.current !== null) await host.set(null);
        webTrack.current = { key: trackKey, clearedBefore: clearedId.current };
        apply({ track: true });
      } else if (host) {
        if (choice === "track") webTrack.current = null;
        apply(await host.set(choice), trackKey);
      } else {
        apply(typeof choice === "number" ? { minutes: choice, deadline: Date.now() + choice * 60_000 } : null);
      }
      return true;
    } catch {
      setError(choice === null ? "取消定时失败，请重试。" : "启动定时失败，请重试。");
      return false;
    } finally {
      if (host) setPending(false);
    }
  }, [pending, host, apply, native, trackKey]);

  useEffect(() => {
    if (!timer || timer.track) return;
    const expire = () => {
      if (active.current !== timer) return;
      apply(null);
      stop();
    };
    const check = () => {
      if (Date.now() >= timer.deadline) expire();
    };
    let timeout: number;
    const schedule = () => {
      const remaining = timer.deadline - Date.now();
      if (remaining <= 0) expire();
      else timeout = window.setTimeout(schedule, remaining);
    };
    // Media events keep the deadline effective in a throttled hidden window.
    // A native stop may also arrive after cancellation or a replacement.
    const off = host?.onExpired(deadline => { if (deadline === timer.deadline) expire(); });
    document.addEventListener("visibilitychange", check);
    document.addEventListener("timeupdate", check, true);
    window.addEventListener("pageshow", check);
    schedule();
    return () => {
      window.clearTimeout(timeout);
      document.removeEventListener("visibilitychange", check);
      document.removeEventListener("timeupdate", check, true);
      window.removeEventListener("pageshow", check);
      off?.();
    };
  }, [timer, host, apply]);

  return useMemo(() => ({ timer, pending, error, change, finishWebTrack, handoffWebTrack }),
    [timer, pending, error, change, finishWebTrack, handoffWebTrack]);
}
