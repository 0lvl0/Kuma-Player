import { useCallback, useLayoutEffect, useRef } from "react";
import { flushSync } from "react-dom";

// Mobile's fixed player extends beyond the workspace, across the mini bar,
// tabs and safe areas. Slide the live sheet over the same preview used by pulls.
function slidePlayer(player: HTMLElement, open: boolean, finish: (open?: boolean) => void) {
  const events = new AbortController();
  const options = { signal: events.signal };
  player.dataset.pulling = "button";
  const frames = [{ translate: "0 100%" }, { translate: "0 0%" }];
  const animation = player.animate(open ? frames : frames.reverse(), {
    duration: open ? 290 : 230, fill: "both",
    easing: open ? "cubic-bezier(.3,.14,.24,1)" : "cubic-bezier(.38,.05,.68,.48)",
  });
  // Give WebKit a frame to lay out the gallery before starting the clock.
  animation.pause();
  const start = requestAnimationFrame(() => animation.play());
  function dispose() {
    cancelAnimationFrame(start);
    events.abort();
    animation.cancel();
    delete player.dataset.pulling;
  }
  function settle() {
    dispose();
    finish(open);
  }
  const complete = () => flushSync(settle);
  // The pull takes over the current position and keeps the preview visible.
  player.addEventListener("kuma:player-pull", () => { dispose(); finish(); }, options);
  animation.addEventListener("finish", complete, options);
  window.addEventListener("resize", complete, options);
  document.addEventListener("visibilitychange", complete, options);
  window.matchMedia?.("(prefers-reduced-motion: reduce)").addEventListener?.("change", complete, options);
  return { player, dispose, settle, move(next: boolean) {
    if (open === next) return;
    open = next;
    // At time zero reverse() would seek to the opposite end first.
    if (!animation.currentTime) return complete();
    animation.reverse();
  } };
}

// Video has its own reversible animation in useVideoDock.
export function usePlayerTransition(audio: boolean, setVisible: (open: boolean) => void,
  preview?: (visible: boolean) => void) {
  const active = useRef<ViewTransition | null>(null);
  const slide = useRef<ReturnType<typeof slidePlayer> | null>(null);
  useLayoutEffect(() => {
    // A cross-album skip replaces the sheet. Honor a dismissal already in flight.
    if (slide.current && !slide.current.player.isConnected) slide.current.settle();
  });
  useLayoutEffect(() => () => slide.current?.dispose(), []);

  return useCallback((open: boolean) => {
    if (slide.current) return slide.current.move(open);
    if (!audio || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      setVisible(open);
      return;
    }

    if (preview) {
      if (!Element.prototype.animate) return setVisible(open);
      flushSync(() => {
        if (open) setVisible(true);
        preview(true);
      });
      const player = document.querySelector<HTMLElement>(".workspace > .mobile-player");
      if (!player || player.matches("[data-pulling], [data-departing]")) return setVisible(open);
      slide.current = slidePlayer(player, open, expanded => {
        slide.current = null;
        if (expanded === undefined) return;
        if (expanded) preview(false);
        else setVisible(false);
      });
      return;
    }

    if (!document.startViewTransition) return setVisible(open);
    const root = document.documentElement;
    root.dataset.playerMotion = "";
    const transition = document.startViewTransition(() => flushSync(() => setVisible(open)));
    active.current = transition;
    // A second toggle can skip the first transition before its snapshots are ready.
    void transition.ready.catch(() => {});
    void transition.finished.then(() => {
      if (active.current !== transition) return;
      active.current = null;
      delete root.dataset.playerMotion;
    });
  }, [audio, setVisible, preview]);
}
