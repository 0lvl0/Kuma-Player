type Point = Pick<PointerEvent, "clientX" | "clientY" | "type" | "timeStamp">;

const rates = [.05, .1, .25, .5, 1, 2, 4, 8];

// Measure once per contact. A manually rotated video has its own up/right axes.
export function createScrubPosition(track: HTMLElement, start: Point, duration: number, current: number,
  setRate: (rate: number) => void) {
  const turn = track.closest<HTMLElement>("[data-video-turn]")?.dataset.videoTurn;
  const { left, top, bottom, width, height } = track.getBoundingClientRect();
  const length = turn ? height : width;
  const along = (p: Point) => turn === "landscape" ? p.clientY - top
    : turn === "portrait" ? bottom - p.clientY : p.clientX - left;
  const fromTop = (p: Point) => turn === "landscape" ? window.innerWidth - p.clientX
    : turn === "portrait" ? p.clientX : p.clientY;
  const origin = fromTop(start);
  const below = (turn ? window.innerWidth : window.innerHeight) - origin;
  // Fit all steps above the home indicator, even with compact video controls.
  const up = Math.min(1, Math.max(.4, (origin - 24) / 168));
  const down = Math.min(1, Math.max(.4, (below - 24) / 136));
  const thresholds = [-136 * down, -106 * down, -76 * down, -46 * down, 56 * up, 112 * up, 168 * up];
  let level = rates.indexOf(1);
  const contact = along(start);
  let previous = contact;
  let seconds = current;
  let dragging = false;
  let canTap = true;

  return (pointer: Point) => {
    const lift = origin - fromTop(pointer);
    const old = level;
    // Separate entry/exit thresholds keep a resting finger from toggling rates.
    while (level < rates.length - 1 && lift >= thresholds[level] + 3) level++;
    while (level > 0 && lift <= thresholds[level - 1] - 3) level--;
    if (level !== old) setRate(rates[level]);

    const x = along(pointer);
    if (!length || !Number.isFinite(x)) return NaN;
    // The contact is the finger's origin, never the playhead's origin.
    // Only a short, stationary tap selects an absolute time on release.
    if (Math.abs(lift) > 8) canTap = false;
    if (Math.abs(x - contact) > 4) dragging = true;
    if (!dragging) {
      if (pointer.type !== "pointerup") return current;
      if (!canTap || pointer.timeStamp - start.timeStamp > 350) return null;
      seconds = contact / length * duration;
    } else {
      // Retain subpixel precision and apply each rate only to new travel.
      seconds += (x - previous) / length * duration * rates[level];
      previous = x;
    }
    seconds = Math.min(duration, Math.max(0, seconds));
    if (seconds === duration) return duration;
    // Repeated fractional deltas can leave a half-step just below the rounding boundary.
    return Math.min(duration, Math.round(seconds * 10 + 1e-6) / 10);
  };
}
