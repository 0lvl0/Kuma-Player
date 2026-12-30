import { useEffect, useLayoutEffect, useRef, type RefObject } from "react";

function releaseDetachedVideo(video: HTMLVideoElement) {
  if (video.isConnected || !video.hasAttribute("src")) return;
  const pip = video.ownerDocument.pictureInPictureElement === video;
  if (pip || ("webkitPresentationMode" in video && video.webkitPresentationMode === "picture-in-picture")) {
    video.addEventListener(pip ? "leavepictureinpicture" : "webkitpresentationmodechanged",
      () => releaseDetachedVideo(video), { once: true });
    return;
  }
  if (!video.paused) video.pause();
  video.removeAttribute("src");
  video.load();
}

// Scale the picture uniformly (including portrait video in a wide window).
// Clip only the letterbox area that would extend beyond the thumbnail.
function videoDockFrame(video: HTMLVideoElement, full: DOMRect, slot: DOMRect) {
  const width = video.videoWidth || full.width;
  const height = video.videoHeight || full.height;
  const fit = (rect: DOMRect) => Math.min(rect.width / width, rect.height / height);
  const scale = fit(slot) / fit(full);
  const x = slot.left - full.left + (slot.width - full.width * scale) / 2;
  const y = slot.top - full.top + (slot.height - full.height * scale) / 2;
  const vertical = Math.max(0, (full.height - slot.height / scale) / 2);
  const horizontal = Math.max(0, (full.width - slot.width / scale) / 2);
  const clip = vertical > 0.5 || horizontal > 0.5
    ? { vertical, horizontal } : null;
  return { x, y, scale, clip };
}

// Keep the video connected, even in WebViews where reparenting pauses playback.
// Measure only on a layout change, never from timeupdate or a per-frame loop.
export function useVideoDock(stage: RefObject<HTMLElement | null>, docked: boolean, source: string | null) {
  const previous = useRef({ docked, source });
  const lastSlot = useRef<DOMRect | null>(null);
  const motion = useRef<Animation | null>(null);

  // React clears videoRef on removal. Keep the old element until PlayerBar's
  // passive cleanup has read its final position, then drop the decoder source.
  const hasVideo = Boolean(source);
  useEffect(() => {
    if (!hasVideo || window.dlsitePlayer?.isTauri !== true) return;
    const video = stage.current?.querySelector("video");
    if (!video) return;
    return () => queueMicrotask(() => releaseDetachedVideo(video));
  }, [hasVideo, stage]);

  useLayoutEffect(() => {
    const toggled = previous.current.docked !== docked && previous.current.source === source;
    previous.current = { docked, source };
    if (!source) return;
    const frame = stage.current?.parentElement;
    const shell = frame?.closest<HTMLElement>(".app-shell");
    const slot = shell?.querySelector<HTMLElement>(".player-video-slot");
    const video = frame?.querySelector("video");
    if (!frame || !shell || !slot || !video) return;

    const position = () => {
      const full = shell.getBoundingClientRect();
      const box = slot.getBoundingClientRect();
      if (!box.width || !box.height) return;
      lastSlot.current = box;
      frame.style.setProperty("--dock-x", `${box.left - full.left}px`);
      frame.style.setProperty("--dock-y", `${box.top - full.top}px`);
      frame.style.setProperty("--dock-w", `${box.width}px`);
      frame.style.setProperty("--dock-h", `${box.height}px`);
    };
    if (docked) {
      if (document.fullscreenElement === stage.current) void document.exitFullscreen().catch(() => {});
      position();
    }

    const box = lastSlot.current;
    const reduce = window.matchMedia?.("(prefers-reduced-motion: reduce)");
    // A mobile drag has already carried the picture offscreen. Only position
    // the persistent video in its slot, without replaying the full-size zoom.
    const dismissed = docked && frame.matches("[data-pulling], [data-departing]");
    if (dismissed) motion.current?.cancel();
    if (toggled && !dismissed && box && frame.animate && !reduce?.matches) {
      const running = motion.current;
      if (running?.playState === "running") {
        if (running.currentTime === 0 && running.playbackRate > 0) running.cancel();
        else running.reverse();
      } else {
        // Keep layout constant during the zoom. The compact CSS box takes over on the last frame.
        const full = shell.getBoundingClientRect();
        if (!full.width || !full.height) return;
        const size = { left: "0px", top: "0px", width: `${full.width}px`, height: `${full.height}px`,
          transformOrigin: "0 0", borderRadius: "0px" };
        const { x, y, scale, clip } = videoDockFrame(video, full, box);
        const small = { ...size, transform: `translate(${x}px, ${y}px) scale(${scale})`,
          ...(clip && { clipPath: `inset(${clip.vertical}px ${clip.horizontal}px)` }) };
        const large = { ...size, transform: "translate(0px, 0px) scale(1)",
          ...(clip && { clipPath: "inset(0px 0px)" }) };
        motion.current = frame.animate(docked ? [large, small] : [small, large],
          { duration: 285, easing: "cubic-bezier(.22,.72,.22,1)" });
      }
    }

    const observer = docked && typeof ResizeObserver !== "undefined" ? new ResizeObserver(position) : null;
    observer?.observe(shell);
    observer?.observe(slot);
    const workspace = frame.closest(".workspace");
    if (workspace) observer?.observe(workspace);
    const settle = () => {
      motion.current?.cancel();
      if (docked) position();
    };
    window.addEventListener("resize", settle);
    reduce?.addEventListener?.("change", settle);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", settle);
      reduce?.removeEventListener?.("change", settle);
    };
  }, [docked, source, stage]);

  useLayoutEffect(() => () => {
    motion.current?.cancel();
    if (window.dlsitePlayer?.isTauri) motion.current = null;
    lastSlot.current = null;
  }, [source]);
}
