/** Keep subpixel motion between frames. WebKit can round every scrollTop write. */
export function createLyricScroll(box: HTMLElement, hideFuture = false) {
  let frame: number | undefined;
  let position = 0;
  let target = 0;
  let velocity = 0;
  let destination: HTMLElement | undefined;
  let tracking = false;
  let last = 0;
  let fade: Animation | undefined;

  function stop() {
    if (frame !== undefined) cancelAnimationFrame(frame);
    frame = undefined;
    velocity = 0;
    fade?.cancel();
    fade = undefined;
  }

  function tick(now: number) {
    // Exact critically damped spring step. Retargeting preserves velocity even at
    // high playback rates, independently of the display refresh rate.
    const dt = Math.max(0, (now - last) / 1000);
    last = now;
    const omega = tracking ? 48 : 15; // Reach 90% in ~80 ms while scrubbing, ~260 ms during playback.
    const offset = position - target;
    const slope = velocity + omega * offset;
    const decay = Math.exp(-omega * dt);
    position = target + (offset + slope * dt) * decay;
    velocity = (velocity - omega * slope * dt) * decay;
    if (Math.abs(target - position) < .35 || (position - target) * offset <= 0) {
      box.scrollTop = target;
      stop();
      return;
    }
    box.scrollTop = position;
    frame = requestAnimationFrame(tick);
  }

  function center(line: HTMLElement, animate: boolean, scrubbing = false) {
    const height = box.clientHeight;
    // With only a preview below the current line, clamp to the bottom
    // of the transcript without scrolling past the start of a tall line.
    const top = line.offsetTop - (hideFuture ? 0 : Math.max(0, (height - line.offsetHeight) / 2));
    const sameLine = line === destination;
    destination = line;
    const previousTarget = target;
    target = Math.max(0, Math.min(top, box.scrollHeight - height));
    if (!animate || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      stop();
      box.scrollTop = target;
      return;
    }
    if (frame === undefined) position = box.scrollTop;
    // Finish the same line at drag speed after release. When virtual rows
    // above it get measured, preserve its screen position and velocity.
    tracking = scrubbing || (tracking && sameLine && frame !== undefined);
    if (tracking && sameLine && previousTarget !== target) {
      position += target - previousTarget;
      box.scrollTop = position;
    }
    const distance = target - position;
    if (Math.abs(distance) < .5) return stop();
    if (distance * velocity < 0) velocity = 0;
    if (tracking) {
      // Keep the selected line in view even across a whole chapter. Never
      // restart a fade or enqueue animations as the finger changes direction.
      fade?.cancel();
      fade = undefined;
      const lag = Math.min(96, height * .2);
      if (Math.abs(distance) > lag) {
        position = target - Math.sign(distance) * lag;
        box.scrollTop = position;
        velocity = 0;
      }
    } else if (Math.abs(distance) > height) {
      // A large seek should reveal the destination immediately, not fly through a chapter.
      stop();
      position = target - Math.sign(distance) * Math.min(58, height * .2);
      box.scrollTop = position;
      fade = box.animate?.([{ opacity: .65 }, { opacity: 1 }], { duration: 320, easing: "ease-out" });
    }
    if (frame === undefined) {
      last = performance.now();
      frame = requestAnimationFrame(tick);
    }
  }

  return { center, stop };
}
