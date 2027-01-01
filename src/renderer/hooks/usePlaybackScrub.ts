import { createContext, useContext, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type RefObject } from "react";

export interface ScrubTransport {
  readonly previewing: boolean;
  readonly settlingScrub?: boolean;
  preview: (seconds: number | null) => void;
  seek: (seconds: number) => void;
  acceptsTime: (element: HTMLMediaElement, sought: boolean) => boolean;
}

// The footer owns the media clock, even when the visible slider is in the video view.
export interface PlaybackScrubScope {
  mediaUrl: string | null;
  offline?: boolean;
  mediaRef?: RefObject<HTMLMediaElement | null>;
  transport: RefObject<ScrubTransport | null>;
}
export const PlaybackScrubContext = createContext<PlaybackScrubScope | null>(null);

export function usePlaybackScrub(
  mediaUrl: string | null,
  file: string | null,
  getElement: () => HTMLMediaElement | null,
  publish: (seconds: number, committed: boolean) => void,
) {
  const scope = useContext(PlaybackScrubContext);
  const enabled = window.dlsitePlayer?.isTauri === true && Boolean(mediaUrl);
  const transport = useMemo<ScrubTransport | null>(() => {
    if (!enabled) return null;
    let previewing = false;
    let pending: { target: number; started: number; fromScrub: boolean } | null = null;
    return {
      get previewing() { return previewing; },
      get settlingScrub() { return pending?.fromScrub === true; },
      preview(seconds) {
        previewing = seconds !== null;
        publish(seconds ?? pending?.target ?? getElement()?.currentTime ?? 0, false);
      },
      seek(seconds) {
        const element = getElement();
        if (!element || !Number.isFinite(seconds)) return;
        const end = Number.isFinite(element.duration) && element.duration > 0 ? element.duration : seconds;
        const target = Math.max(0, Math.min(end, seconds));
        pending = { target, started: performance.now(), fromScrub: previewing };
        previewing = false;
        // Leave play/pause untouched and use an exact seek, including on key presses.
        element.currentTime = target;
        publish(target, true);
      },
      acceptsTime(element, sought) {
        if (pending) {
          // WebKit may deliver a queued timeupdate from the old position. Don't
          // wait forever for seeked when assigning the already-current position.
          if (element.seeking || (!sought && Math.abs(element.currentTime - pending.target) > 0.1
            && performance.now() - pending.started < 500)) return false;
          pending = null;
        }
        return true;
      },
    };
  }, [enabled, mediaUrl, file, getElement, publish]);

  useLayoutEffect(() => {
    if (!scope || !transport) return;
    scope.transport.current = transport;
    return () => { scope.transport.current = null; };
  }, [scope, transport]);
  return transport;
}

interface Drag {
  value: number | null;
  frame: number | null;
  cancelled: boolean;
  finish: (commit: boolean) => void;
}

interface ScrubTrack {
  position: (pointer: PointerEvent) => number | null;
  onScrubbingChange?: (active: boolean) => void;
}

export function useScrubGesture(
  total: number,
  onSeek: (seconds: number) => void,
  footer?: ScrubTransport | null,
) {
  const scope = useContext(PlaybackScrubContext);
  const active = useRef<Drag | null>(null);
  const [draft, setDraft] = useState<number | null>(null);
  const [inputRevision, setInputRevision] = useState(0);
  const tauri = window.dlsitePlayer?.isTauri === true;
  const enabled = tauri && total > 0;
  const transport = () => footer ?? scope?.transport.current;

  useLayoutEffect(() => () => active.current?.finish(false), []);
  useLayoutEffect(() => {
    if (!active.current) return;
    // A held native thumb can still send input after the track changes.
    // Retire that control only when a gesture actually gets interrupted.
    active.current.finish(false);
    setInputRevision(revision => revision + 1);
  }, [scope, footer, enabled]);

  function begin(event: ReactPointerEvent<HTMLElement>, track?: ScrubTrack) {
    if (!enabled || active.current || event.isPrimary === false || event.button > 0) return;
    const id = event.pointerId;
    const element = event.currentTarget;
    const owner = transport();
    const listeners = new AbortController();
    const capture = { capture: true, signal: listeners.signal };
    const update = (e: PointerEvent) => {
      if (!track) return true;
      const seconds = track.position(e);
      if (seconds === null) return false;
      change(seconds);
      return true;
    };
    const move = (e: PointerEvent) => { if (e.pointerId === id) update(e); };
    const release = (e: PointerEvent) => {
      if (e.pointerId === id) finish(update(e));
    };
    const cancelPointer = (e: PointerEvent) => { if (e.pointerId === id) finish(false); };
    const cancel = () => {
      finish(false);
      // Blur doesn't release a held native thumb, and its pointerup may be
      // lost. Replace only that range so late input can't look like a key seek.
      if (!track) setInputRevision(revision => revision + 1);
    };
    const escape = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || !active.current) return;
      e.preventDefault();
      if (track) return finish(false);
      // The native thumb can still send input while the pointer is held.
      active.current.cancelled = true;
      clearPreview(active.current, false);
    };
    function clearPreview(drag: Drag, commit: boolean) {
      if (drag.frame !== null) cancelAnimationFrame(drag.frame);
      if (drag.value === null) return;
      setDraft(null);
      if (owner === transport()) {
        if (commit) (owner?.seek ?? onSeek)(drag.value);
        else owner?.preview(null);
      }
      drag.value = null;
    }
    function finish(commit: boolean) {
      const drag = active.current;
      if (!drag) return;
      active.current = null;
      listeners.abort();
      track?.onScrubbingChange?.(false);
      clearPreview(drag, commit);
    }
    active.current = { value: null, frame: null, cancelled: false, finish };
    // Window capture also handles releasing outside the track.
    window.addEventListener("pointerup", release, capture);
    window.addEventListener("pointercancel", cancelPointer, capture);
    window.addEventListener("blur", cancel, { signal: listeners.signal });
    window.addEventListener("keydown", escape, capture);
    if (track) {
      event.preventDefault();
      element.setPointerCapture?.(id);
      window.addEventListener("pointermove", move, capture);
      window.addEventListener("resize", cancel, { signal: listeners.signal });
      element.addEventListener("lostpointercapture", cancelPointer, { signal: listeners.signal });
      document.addEventListener("visibilitychange", cancel, { signal: listeners.signal });
      track.onScrubbingChange?.(true);
      move(event.nativeEvent);
    }
  }

  function change(seconds: number) {
    if (!Number.isFinite(seconds)) return;
    const drag = active.current;
    if (drag?.cancelled || drag?.value === seconds) return;
    if (!drag) {
      const seek = enabled ? transport()?.seek : undefined;
      (seek ?? onSeek)(seconds);
      return;
    }
    // Keep the controlled native input responsive. Publish the latest lyrics
    // at most once per frame, without making the decoder chase the pointer.
    setDraft(seconds);
    const first = drag.value === null;
    drag.value = seconds;
    if (first) {
      transport()?.preview(seconds);
    } else if (drag.frame === null) {
      drag.frame = requestAnimationFrame(() => {
        drag.frame = null;
        transport()?.preview(drag.value);
      });
    }
  }

  return { draft, begin: enabled ? begin : undefined, change, inputRevision, mediaUrl: tauri ? scope?.mediaUrl : null };
}
