import { clearWorkImages, trimWorkImages, updateWorkImages } from "./workImages";
import { imageKey, replaceImage } from "./imageUpdate";
import { thumbnailBusy } from "./thumbnailIdle";

// Keep the actual decoded node when a card leaves a virtual row.
// Reassigning src (even to the same URL) can make WebKit reopen the gateway.
const limit = 96 * 1024 * 1024;
const capacity = 128;
const idleMs = 10 * 60_000;
const covers = new Map<string, { url: string; image: HTMLImageElement; bytes: number; time: number }>();
// Mobile originals share the same pixel budget. One swipe through an album
// must not displace an entire catalog of small covers.
// The reel keeps two wrap copies at either end. Count those four nodes
// against the pixel limit too, even when WebKit shares their backing store.
const slideNodes = 6 + 4;
const slides = new Map<string, boolean>();
const stale = new WeakSet<HTMLImageElement>();
const invalid = new WeakSet<HTMLImageElement>();
const decoding = new WeakMap<HTMLImageElement, { src: string; done: Promise<void> }>();
const returning = new Map<string, { image: HTMLImageElement; timer: number }>();
let used = 0, slideBytes = 0;
let generation = 0;
let revision = 0;
let pending: { url: string; image: HTMLImageElement } | undefined;

// A verified replacement can update in place. A confirmed removal must
// retire the old pixels without opening a second request for a missing file.
export function imageChanged(change: string | { removed: string }) {
  const key = typeof change === "string" ? change : change?.removed;
  if (typeof key !== "string" || !/^[a-f0-9]{64}$/.test(key)) return;
  for (const [id, entry] of covers) if (imageKey(entry.url) === key) remove(id);
  cancelPending(url => imageKey(url) === key);
  if (typeof change === "string") updateWorkImages(key);
  revision++;
  for (const node of document.images) {
    const url = node.getAttribute("src");
    if (!url || node.dataset.workSrc || imageKey(url) !== key) continue;
    if (typeof change !== "string") {
      invalid.add(node);
      node.removeAttribute("src");
      node.dispatchEvent(new Event("kuma:cover-removed"));
      continue;
    }
    const original = url.split("?")[0]!;
    node.dataset.artworkOrigin = original;
    replaceImage(node, original + "?rev=" + revision);
  }
}

export function coverGeneration() {
  return generation;
}

function cancelPending(matches: (url: string) => boolean) {
  if (pending && matches(pending.url)) takePendingCover(pending.url)?.removeAttribute("src");
  for (const url of returning.keys()) if (matches(url)) takePendingCover(url)?.removeAttribute("src");
}

function dropParkedCovers() {
  generation++;
  cancelPending(() => true);
  for (const id of covers.keys()) remove(id);
}

export function clearCoverPool() {
  dropParkedCovers();
  clearWorkImages();
}

// Pressure is not a permission change. Keep subscribers and their in-flight
// reads alive, and don't let a subsequent unmount refill the evicted pool.
export function trimCoverPool() {
  dropParkedCovers();
  trimWorkImages();
}

// A local indexed path has two aliases (cover and attachment). Ignore the
// single role bit only for invalidation, never for reading or reusing pixels.
function localKey(url: string) {
  const match = /^(http:\/\/127\.0\.0\.1:\d+\/kuma\/[a-f0-9]{32}\/)([a-f0-9]+)\/(?:file\.[a-z0-9]+|preview\.jpg)$/i.exec(url);
  if (!match) return;
  return match[1] + match[2].replace(/^([a-f0-9]{16})[01]([a-f0-9]{64})$/i, "$1:$2");
}

export function clearLocalCovers(urls?: Iterable<string>) {
  const changed = urls === undefined ? undefined : new Set(Array.from(typeof urls === "string" ? [urls] : urls, localKey));
  const matches = (url: string) => {
    const key = localKey(url);
    return !!key && (!changed || changed.has(key));
  };
  for (const [id, entry] of covers) if (matches(entry.url)) remove(id);
  cancelPending(matches);
  for (const image of document.images) {
    if (matches(image.getAttribute("src") ?? "")) invalid.add(image);
  }
}

export function peekCover(url: string) {
  const entry = covers.get(url);
  if (!entry) return;
  if (entry.image.complete && entry.image.naturalWidth) return entry.image;
  remove(url);
}

function remove(id: string, transfer?: HTMLImageElement) {
  const entry = covers.get(id);
  if (!entry) return;
  if (slides.delete(id)) slideBytes -= entry.bytes;
  used -= entry.bytes;
  covers.delete(id);
  if (entry.image !== transfer && !entry.image.isConnected) entry.image.removeAttribute("src");
}

// Wrap copies are simultaneously visible during a snap. Keep their own
// nodes so remounting one cannot force a no-store GET behind a reused slide.
function coverId(url: string, slide?: "main" | "wrap") {
  return slide === "wrap" ? "wrap:" + url : url;
}

export function takeCover(url: string, slide?: "main" | "wrap") {
  const id = coverId(url, slide);
  const image = peekCover(id);
  if (image && slide !== "wrap" && performance.now() - covers.get(id)!.time >= idleMs && imageKey(url)) {
    stale.add(image);
  }
  remove(id, image);
  return image;
}

export function takePendingCover(url: string) {
  const held = returning.get(url);
  if (held) {
    returning.delete(url);
    window.clearTimeout(held.timer);
    held.image.onload = held.image.onerror = null;
    return held.image;
  }
  if (pending?.url !== url) return;
  const { image } = pending;
  pending = undefined;
  return image;
}

// A navigation can detach and reattach the same node mid-decode. Share
// its promise only while that exact resource is still being decoded.
export function decodeCover(image: HTMLImageElement) {
  const src = image.src;
  const current = decoding.get(image);
  if (current?.src === src) return current.done;
  const done = image.decode().finally(() => {
    if (decoding.get(image)?.done === done) decoding.delete(image);
  });
  decoding.set(image, { src, done });
  return done;
}

// Give a fast reversal a short opportunity to reclaim the actual request.
// Newly visible cards reclaim these slots before starting any other loads.
export function limitReturningCovers(free: number, claimed?: ReadonlySet<string>) {
  const available = [...returning.keys()].filter(url => !claimed?.has(url));
  for (const url of available.slice(0, Math.max(0, available.length - free))) {
    takePendingCover(url)?.removeAttribute("src");
  }
}

export function holdPendingCover(url: string, image: HTMLImageElement, epoch: number) {
  if (epoch !== generation || invalid.has(image) || image.getAttribute("src") !== url ||
    returning.has(url) || peekCover(url) || (image.complete && !image.naturalWidth)) {
    image.removeAttribute("src");
    return;
  }
  limitReturningCovers(1);
  const owns = () => returning.get(url)?.image === image;
  const cancel = () => { if (owns()) takePendingCover(url)?.removeAttribute("src"); };
  const finish = async () => {
    try {
      if (typeof image.decode === "function") await decodeCover(image);
      if (owns()) {
        takePendingCover(url);
        retainCover(url, image, epoch);
      }
    } catch { cancel(); }
  };
  image.fetchPriority = "low";
  returning.set(url, { image, timer: window.setTimeout(cancel, 500) });
  image.onload = finish;
  image.onerror = cancel;
  if (image.complete) void finish();
}

// Time alone does not make the previous pixels unusable. Recheck an idle
// cover through the same single low-priority loader as startup warmup.
export function recheckCover(url: string, image: HTMLImageElement, ready: () => void, slide?: "main" | "wrap") {
  if (stale.delete(image)) return warmCovers([url], { image, src: image.src, ready, slide });
}

export function prepareCatalogCovers(sources: readonly string[]) {
  return warmCovers(sources);
}

// Navigation takes over the same img even if its decode hasn't finished.
function warmCovers(sources: readonly string[], check?: {
  image: HTMLImageElement; src: string; ready: () => void; slide?: "main" | "wrap";
}) {
  const urls = [...new Set(sources.filter(imageKey))];
  const epoch = generation;
  let stopped = false, timer: number | undefined;
  const next = (delay: number) => {
    if (!stopped && urls.length && epoch === generation) timer = window.setTimeout(run, delay);
  };
  async function run() {
    if (stopped || epoch !== generation || navigator.onLine === false) return;
    if (check && (!check.image.isConnected || check.image.src !== check.src)) return;
    if (document.hidden || pending || returning.size || thumbnailBusy() ||
      document.querySelector('[data-artwork="loading"], .comic-cover-image[data-ready="false"], .mobile-slide[data-current=true] img:not([data-ready])')) {
      next(350);
      return;
    }
    const url = urls.shift()!;
    if (peekCover(url) || (!check && Array.from(document.images).some(img =>
      (img.dataset.artworkOrigin ?? img.getAttribute("src")) === url))) {
      next(0);
      return;
    }
    const image = new Image();
    image.fetchPriority = "low";
    image.decoding = "async";
    pending = { url, image };
    if (check) image.dataset.artworkOrigin = url;
    image.src = check ? url + "?rev=" + ++revision : url;
    const timeout = window.setTimeout(() => {
      if (pending?.image === image) image.removeAttribute("src");
    }, 15000);
    try {
      await decodeCover(image);
      if (pending?.image !== image || (check && (stopped || check.image.src !== check.src))) return;
      retainCover(url, image, epoch, check?.slide);
      if (check && peekCover(url) === image) {
        invalid.add(check.image);
        check.ready();
      }
    } catch { /* A foreground card owns recovery and retries. */ }
    finally {
      window.clearTimeout(timeout);
      if (pending?.image === image) pending = undefined;
      next(60);
    }
  }
  next(750);
  return () => { stopped = true; window.clearTimeout(timer); };
}

export function retainCover(url: string, image: HTMLImageElement, epoch: number, slide?: "main" | "wrap", viewed = true) {
  if (invalid.has(image) || epoch !== generation) {
    if (!image.isConnected) image.removeAttribute("src");
    return;
  }
  if (!image.complete || (image.dataset.artworkOrigin ?? image.getAttribute("src")) !== url) return;
  const bytes = image.naturalWidth * image.naturalHeight * 4;
  if (!bytes || bytes > (slide ? limit / 2 : limit)) return;
  const id = coverId(url, slide);
  remove(id, image);
  if (slide) {
    // Keep unused neighbours only in spare space. They must never evict
    // an image the user has already seen, including on fullscreen entry.
    if (!viewed && (used + bytes > limit || covers.size >= capacity)) return;
    while (slides.size >= slideNodes || slideBytes + bytes > limit / 2) {
      const unused = [...slides].find(([, seen]) => !seen);
      if (!viewed && !unused) return;
      remove(unused?.[0] ?? slides.keys().next().value!);
    }
    slides.set(id, viewed);
    slideBytes += bytes;
  }
  while (covers.size >= capacity || used + bytes > limit) remove(covers.keys().next().value!);
  covers.set(id, { url, image, bytes, time: performance.now() });
  used += bytes;
}
