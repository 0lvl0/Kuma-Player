// A single critically damped spring follows the finger and returns to rest.
// Integrate in milliseconds so 60 Hz, 120 Hz and a delayed keyboard frame
// all follow the same curve. A second pull can catch the current motion.
export function searchPullMotion(list: HTMLElement, hint: HTMLElement) {
  const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)");
  let frame = 0, last = 0, position = 0, velocity = 0, target = 0;
  let releasing = false, origin = 0;
  const clear = () => {
    if (frame) cancelAnimationFrame(frame);
    frame = last = position = velocity = target = origin = 0;
    releasing = false;
    list.style.removeProperty("translate");
    list.style.removeProperty("filter");
    hint.style.removeProperty("--pull");
    hint.style.removeProperty("--fill");
    hint.removeAttribute("data-ready");
  };

  function paint() {
    const amount = Math.min(position, 1);
    const blur = amount * amount * (3 - 2 * amount);
    // Only filter the clipped viewport, never individual covers or the header.
    list.style.translate = `0 ${position * 50}px`;
    list.style.filter = `blur(${blur * 5}px) opacity(${1 - blur * .26})`;
    hint.style.setProperty("--pull", String(position));
  }

  function step(now: number) {
    frame = 0;
    // A layout pause while opening the keyboard must not skip the return.
    const elapsed = last ? Math.min(34, Math.max(0, now - last)) : 16;
    last = now;
    const rate = !releasing ? .115 : target ? .045 : .022;
    const delta = position - target;
    const carry = velocity + rate * delta;
    const decay = Math.exp(-rate * elapsed);
    position = target + (delta + carry * elapsed) * decay;
    velocity = (velocity - rate * carry * elapsed) * decay;
    if (!target && position < .002) return clear();
    paint();
    // Even a flick released before the first paint gets a continuous handoff.
    if (releasing && position >= .96) target = 0;
    if (Math.abs(position - target) + Math.abs(velocity) < .001) last = 0;
    else frame = requestAnimationFrame(step);
  }

  return {
    pull(progress: number) {
      hint.toggleAttribute("data-ready", progress >= 1);
      hint.style.setProperty("--fill", String(Math.min(progress, 1)));
      if (reduced?.matches) return;
      if (releasing) {
        // A new pull starts at the displayed offset. The progress ring and
        // trigger still measure just this contact, never the previous one.
        origin = position;
        velocity = Math.max(0, velocity);
        releasing = false;
      }
      // Increasing resistance past the threshold keeps the field in reach.
      const extent = progress <= 1 ? progress : 1 + .5 * (1 - Math.exp(2 * (1 - progress)));
      target = origin + extent * (1 - origin / 1.5);
      if (!frame) frame = requestAnimationFrame(step);
    },
    release(commit: boolean) {
      if (reduced?.matches || (!position && !commit)) return clear();
      hint.toggleAttribute("data-ready", commit);
      releasing = true;
      target = commit && position < .96 ? 1 : 0;
      // Carry the current speed without overshooting either end on a flick.
      velocity = Math.min(.009, Math.max(-.022 * position, velocity));
      if (!frame) frame = requestAnimationFrame(step);
    },
    clear,
  };
}
