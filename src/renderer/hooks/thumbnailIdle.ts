// Mobile scrolling has no desktop hover marker. A passive listener on
// each scroll container only records a deadline, without a React update.
let scrollingUntil = 0;
export function mobileThumbnailScroll() {
  scrollingUntil = performance.now() + 110;
}

// Only sample the DOM when there is work to start.
export function thumbnailBusy() {
  if (performance.now() < scrollingUntil || document.querySelector(
    "[data-catalog-scrolling], [data-turning], [data-moving], [data-panning], [data-pulling], [data-departing], [data-scrubbing], input[type=range]:active",
  )) return true;
  for (const media of document.querySelectorAll<HTMLMediaElement>("audio, video")) {
    if (media.seeking || (!media.paused && !media.ended && media.readyState < 3)) return true;
  }
  return false;
}
