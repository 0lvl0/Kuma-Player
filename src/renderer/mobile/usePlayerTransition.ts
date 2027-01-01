import { useCallback, useLayoutEffect, useRef, useState } from "react";

const settle = "cubic-bezier(.27,.33,.18,1)";
const toggleEase = "cubic-bezier(.4,.04,.38,.99)";

// The carousel has to keep its scroll position, even for a tall or panoramic image.
// Match the thumbnail's object-fit: contain throughout the transition.
function moveArtwork(stage: HTMLElement, small: HTMLElement, animate: (node: Element, frames: Keyframe[]) => void, easing: string) {
  const reel = stage.querySelector<HTMLElement>(".mobile-reel");
  const image = reel?.querySelector<HTMLImageElement>('[data-current="true"] img');
  if (!reel || !image) return;
  const to = small.getBoundingClientRect();
  const from = image.getBoundingClientRect();
  const frame = reel.getBoundingClientRect();
  if (!from.width || !from.height || !to.width || !to.height) return;
  const x = from.left - frame.left + from.width / 2;
  const y = from.top - frame.top + from.height / 2;
  const scale = Math.min(to.width / from.width, to.height / from.height);
  const dx = to.left + to.width / 2 - frame.left - x * scale;
  const dy = to.top + to.height / 2 - frame.top - y * scale;
  const crop = (width: number, height: number, radius: number) => {
    const insets = [y - height / 2, frame.width - x - width / 2, frame.height - y - height / 2, x - width / 2];
    return "inset(" + insets.map(n => n + "px").join(" ") + " round " + radius + "px)";
  };
  const large = {
    transform: "translate(0px, 0px) scale(1)",
    clipPath: crop(from.width, from.height, parseFloat(getComputedStyle(image).borderRadius) || 20),
  };
  const thumb = {
    transform: `translate(${dx}px,${dy}px) scale(${scale})`,
    clipPath: crop(to.width / scale, to.height / scale, 12 / scale),
  };
  animate(reel, [{ ...large, easing }, thumb]);
}

function choreography(stage: HTMLElement, length: number) {
  const easing = toggleEase;
  const group: Animation[] = [];
  const animate = (node: Element, frames: Keyframe[]) => {
    group.push(node.animate(frames, { duration: length, fill: "both" }));
  };
  const small = stage.querySelector<HTMLElement>(".mobile-small-cover");
  function fade(node: Element | null, entering: boolean, transform: string, offset = entering ? .24 : .28) {
    if (!node) return;
    const shown = { opacity: 1, transform: "none" };
    const hidden = { opacity: 0, transform };
    animate(node, entering
      ? [hidden, { ...hidden, offset, easing }, shown]
      : [{ ...shown, easing: "ease-in-out" }, { ...hidden, offset }, hidden]);
  }
  if (small?.offsetWidth) {
    moveArtwork(stage, small, animate, easing);
    const heading = stage.querySelector(".mobile-reading .mobile-track-text");
    fade(heading, true, "translateX(20px)", .38);
    for (const node of stage.querySelectorAll(":scope > .mobile-track, .mobile-pages")) {
      fade(node, false, "translateY(-13px)");
    }
  }
  fade(stage.querySelector(".mobile-preview"), false, "translateY(9px)");
  fade(stage.querySelector(".mobile-reading-content"), true, "translateY(22px)");
  return group;
}

// Measure the visible art, not the slide. A portrait and a panoramic image
// occupy different portions of the same reel.
function playerLayout(stage: HTMLElement) {
  const reel = stage.querySelector<HTMLElement>(".mobile-reel");
  const image = reel?.querySelector('[data-current="true"] img');
  const title = stage.querySelector<HTMLElement>(":scope > .mobile-track");
  if (!reel || !image || !title) return;
  const box = reel.getBoundingClientRect();
  const art = image.getBoundingClientRect();
  const pages = stage.querySelector(".mobile-pages")?.getBoundingClientRect();
  return { reel, title, heading: title.getBoundingClientRect(), pages, width: art.width,
    x: box.x + box.width / 2, y: box.y + box.height / 2 };
}

// Both directions share a timeline. Keep the reading layout mounted until the
// last frame so the text can fade out and a second tap can reverse in place.
function captionMotion(stage: HTMLElement, tablet: boolean, duration: number) {
  const player = stage.parentElement!;
  if (stage.querySelector<HTMLElement>(".mobile-small-cover")?.offsetWidth) {
    return choreography(stage, duration);
  }

  player.setAttribute("data-cover-only", "");
  const from = playerLayout(stage);
  player.removeAttribute("data-cover-only");
  const to = playerLayout(stage);
  if (!from?.width || !to?.width) return [];
  const current = to.reel.querySelector<HTMLElement>('[data-current="true"]');
  if (current) to.reel.scrollLeft = current.offsetLeft;

  const timing: KeyframeAnimationOptions = { duration, fill: "both", easing: toggleEase };
  const offset = (old: DOMRect, next: DOMRect) =>
    `translate(${old.x - next.x + (old.width - next.width) / 2}px,${old.y - next.y + (old.height - next.height) / 2}px)`;
  const motion = [to.reel.animate([
    { transform: `translate(${from.x - to.x}px, ${from.y - to.y}px) scale(${from.width / to.width})` },
    { transform: "none" },
  ], timing)];

  function reveal(node: Element, offset: number, y: number) {
    const hidden = { opacity: 0, transform: `translateY(${y}px)` };
    motion.push(node.animate([hidden, { ...hidden, offset, easing: "ease-in-out" },
      { opacity: 1, transform: "none" }], { duration, fill: "both" }));
  }
  const coverTitle = player.querySelector<HTMLElement>(".mobile-cover-title");
  if (coverTitle) {
    // A centered title may wrap differently. Crossfade it clear of the moving cover.
    const bounds = player.getBoundingClientRect();
    Object.assign(coverTitle.style, {
      left: `${from.heading.left - bounds.left}px`, top: `${from.heading.top - bounds.top}px`,
      width: `${from.heading.width}px`, height: `${from.heading.height}px`,
    });
    motion.push(coverTitle.animate([{ opacity: 1, easing: "ease-in-out" },
      { opacity: 0, offset: .29 }, { opacity: 0 }], { duration, fill: "both" }));
    reveal(to.title, .4, 14);
  } else {
    motion.push(to.title.animate([{ transform: offset(from.heading, to.heading) }, { transform: "none" }], timing));
  }
  const pane = stage.querySelector(".mobile-reading-content") ?? stage.querySelector(".mobile-preview");
  if (pane) reveal(pane, tablet ? .53 : .43, 18);

  const pages = stage.querySelector(".mobile-pages");
  if (pages && from.pages && to.pages) {
    const delta = `${from.pages.x - to.pages.x + (from.pages.width - to.pages.width) / 2}px ${from.pages.y - to.pages.y}px`;
    motion.push(pages.animate([{ translate: delta }, { translate: "none" }], timing));
  }
  return motion;
}

// Keep both layers in the same slot until the reversible exchange finishes.
function exchangeQueue(stage: HTMLElement, duration: number) {
  const motion: Animation[] = [];
  const timing: KeyframeAnimationOptions = { duration, fill: "both" };
  const lyrics = stage.querySelector(".mobile-reading-lyrics");
  const queue = stage.querySelector(".mobile-reading-queue");
  // Let the queue own completion. The previous track's lyrics can disappear mid-transition.
  if (queue) motion.push(queue.animate([
    { opacity: 0, transform: "translateX(14px)" },
    { opacity: 0, transform: "translateX(14px)", offset: .32, easing: settle },
    { opacity: 1, transform: "none" },
  ], timing));
  if (lyrics) motion.push(lyrics.animate([
    { opacity: 1, transform: "none", easing: "ease-in-out" },
    { opacity: 0, transform: "translateX(-14px)", offset: .44 },
    { opacity: 0, transform: "translateX(-14px)" },
  ], timing));
  return motion;
}

type Transition = "cc" | "queue-swap" | "queue-reader" | "queue-cover";

export function usePlayerTransition(hasLyrics: boolean, tablet = false, coverOnly = false, autoQueue = false) {
  const stage = useRef<HTMLDivElement>(null);
  const [queueChoice, setQueueChoice] = useState<boolean>();
  const queueOpen = queueChoice ?? autoQueue;
  const [transition, setTransition] = useState<Transition | null>(null);
  const swapping = transition === "queue-swap";
  const moving = transition === "queue-reader";
  const toggling = transition === "cc" || transition === "queue-cover";
  const queueMotion = swapping || transition === "queue-reader" || transition === "queue-cover";
  const queueMounted = queueOpen || queueMotion;
  const expanded = queueMounted || hasLyrics || toggling;
  const opening = queueMotion ? queueOpen : hasLyrics;
  const motion = useRef<Animation[]>([]);
  const cancel = useCallback(() => {
    for (const a of motion.current) {
      a.onfinish = null;
      a.cancel();
    }
    motion.current = [];
  }, []);
  const finish = useCallback(() => setTransition(null), []);

  const begin = useCallback((kind: Transition) => {
    if (transition !== kind) cancel();
    setTransition(stage.current?.animate && !window.matchMedia("(prefers-reduced-motion: reduce)").matches ? kind : null);
  }, [transition, cancel]);
  const beginToggle = useCallback(() => begin("cc"), [begin]);
  const changeQueue = useCallback((open: boolean, toLyrics = false) => {
    if (queueOpen === open) return;
    // Only a dismissal of the default queue needs to override automatic display.
    setQueueChoice(!open && !autoQueue ? undefined : open);
    if (toLyrics || hasLyrics) begin("queue-swap");
    else if (tablet && coverOnly) begin("queue-cover");
    else begin("queue-reader");
  }, [queueOpen, autoQueue, hasLyrics, tablet, coverOnly, begin]);

  // A track change may clear and reload cues while the queue is moving. Only
  // reverse for a change of destination, not for a subtitle load.
  useLayoutEffect(() => {
    if (!transition || !stage.current) {
      // Keep the last frame filled until React has committed the new layout.
      if (!opening && motion.current.length) {
        // The dots already followed the cover. Don't replay their page-change transition.
        for (const animation of stage.current?.querySelector(".mobile-pages")?.getAnimations() ?? []) {
          if ("transitionProperty" in animation && animation.transitionProperty === "transform") animation.cancel();
        }
      }
      cancel();
      if (transition) finish();
      return;
    }
    const length = swapping ? 300 : tablet ? 470 : 390;
    if (motion.current.length) {
      // reverse() seeks to the other endpoint when already at the destination.
      if (motion.current[0].currentTime === (opening ? length : 0)) return finish();
      for (const animation of motion.current) animation.reverse();
    } else {
      motion.current = swapping ? exchangeQueue(stage.current, length)
        : toggling ? captionMotion(stage.current, tablet, length)
        : choreography(stage.current, length);
      if (!opening) {
        for (const animation of motion.current) {
          animation.currentTime = length;
          animation.reverse();
        }
      }
    }
    const [lead] = motion.current;
    if (!lead) return finish();
    lead.onfinish = finish;
    const reduce = window.matchMedia("(prefers-reduced-motion: reduce)");
    window.addEventListener("resize", finish);
    reduce.addEventListener("change", finish);
    return () => {
      window.removeEventListener("resize", finish);
      reduce.removeEventListener("change", finish);
    };
  }, [transition, toggling, swapping, opening, finish, tablet, cancel]);
  useLayoutEffect(() => cancel, [cancel]);
  return { stage, moving, toggling, expanded, beginToggle,
    queueOpen, queueMounted, manualQueue: queueChoice === true, swapping, changeQueue };
}
