import { clearWorkImages, updateWorkImages } from "./workImages";
import { imageKey, replaceImage } from "./imageUpdate";

// Keep the actual decoded node when a desktop card leaves a virtual row.
// Reassigning src (even to the same URL) can make WebKit reopen the gateway.
const limit = 96 * 1024 * 1024;
const capacity = 128;
const idleMs = 10 * 60_000;
const covers = new Map<string, { image: HTMLImageElement; bytes: number; time: number }>();
let used = 0;
let generation = 0;
let revision = 0;

// The host sends this only after a different, verified original is ready.
// Parked cards can be dropped, mounted cards and mobile slides update in place.
export function imageChanged(key: string) {
  if (!/^[a-f0-9]{64}$/.test(key)) return;
  for (const url of covers.keys()) if (imageKey(url) === key) remove(url);
  updateWorkImages(key);
  revision++;
  for (const node of document.images) {
    const url = node.getAttribute("src");
    if (!url || node.dataset.workSrc || imageKey(url) !== key) continue;
    const original = url.split("?")[0]!;
    node.dataset.artworkOrigin = original;
    replaceImage(node, original + "?rev=" + revision);
  }
}

export function coverGeneration() {
  return generation;
}

export function clearCoverPool() {
  clearWorkImages();
  generation++;
  covers.clear();
  used = 0;
}

export function peekCover(url: string) {
  const entry = covers.get(url);
  if (!entry) return;
  if (performance.now() - entry.time < idleMs && entry.image.complete && entry.image.naturalWidth) {
    return entry.image;
  }
  remove(url);
}

function remove(url: string) {
  const entry = covers.get(url);
  if (!entry) return;
  used -= entry.bytes;
  covers.delete(url);
}

export function takeCover(url: string) {
  const image = peekCover(url);
  remove(url);
  return image;
}

export function retainCover(url: string, image: HTMLImageElement, epoch: number) {
  if (epoch !== generation || !image.complete || (image.dataset.artworkOrigin ?? image.getAttribute("src")) !== url) return;
  const bytes = image.naturalWidth * image.naturalHeight * 4;
  if (!bytes || bytes > limit) return;
  remove(url);
  while (covers.size >= capacity || used + bytes > limit) remove(covers.keys().next().value!);
  covers.set(url, { image, bytes, time: performance.now() });
  used += bytes;
}
