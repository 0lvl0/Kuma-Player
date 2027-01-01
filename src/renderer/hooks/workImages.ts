import { imageKey } from "./imageUpdate";
import { thumbnailBusy } from "./thumbnailIdle";
import { makeThumbnail } from "./workThumbnail";
import { gatewayReady } from "../tauri/mediaRecovery";

// A single original per authorized gateway URL, shared by the detail grid,
// both reels, the thumbnail strip and the lightbox. Never use a filename,
// work number or a URL with its signature stripped as a cache key.
// Encoded blobs only. Leave room for decoded slides, catalog covers,
// playback buffers and the WebView itself.
const maxBytes = 224 * 1024 * 1024;
const maxEntries = 192;
const parallel = 2;
export const workImageBatch = 64;
const idle = 10 * 60_000;
type Priority = 0 | 1 | 2 | 3; // selected, adjacent, visible thumbnail, background
type Reader = { priority: Priority; preview: boolean; show?: (src: string | null, reused: boolean) => void };
type Entry = {
  url: string; readers: Set<Reader>; loading: boolean; size: number; last: number;
  original?: string; small?: string; smallBytes?: number; failed?: boolean; retired?: boolean; stream?: boolean;
  attempts: number; retry?: number; changed?: boolean; thumbnail?: Blob;
};
const pool = new Map<string, Entry>();
let running = 0, scheduled = false, resizing = false;
let resume: number | undefined;

export function sharedImage(url: string) {
  return !!window.dlsitePlayer?.readWorkImage && !window.dlsitePlayer.isMobile &&
    /^http:\/\/127\.0\.0\.1:\d+\/kuma\/[a-f0-9]{32}\/image[a-f0-9]{64}(?:[a-f0-9]{32}|\.[a-z0-9_-]{38,45000})?\/file\.[a-z0-9]+$/i.test(url);
}

function dispose(entry: Entry) {
  entry.retired = true;
  entry.thumbnail = undefined;
  window.clearTimeout(entry.retry);
  if (pool.get(entry.url) === entry) pool.delete(entry.url);
  if (!pool.size) window.removeEventListener(gatewayReady, recoverImages);
  if (entry.original && !entry.stream) URL.revokeObjectURL(entry.original);
  if (entry.small && entry.small !== entry.original && entry.small !== entry.url) URL.revokeObjectURL(entry.small);
  entry.original = entry.small = undefined;
}

export function clearWorkImages() {
  window.removeEventListener(gatewayReady, recoverImages);
  window.clearTimeout(resume);
  resume = undefined;
  const entries = [...pool.values()];
  pool.clear();
  for (const item of entries) {
    item.retired = true;
    item.thumbnail = undefined;
    window.clearTimeout(item.retry);
    // Keep displayed pixels until unmount, but never leave a pending
    // subscriber waiting on a generation that cannot publish anymore.
    if (![...item.readers].some(reader => reader.show)) dispose(item);
    else for (const reader of item.readers) {
      if (!(reader.preview ? item.small : item.original)) reader.show?.(null, false);
    }
  }
}

function cancelBackoff(item: Entry) {
  window.clearTimeout(item.retry);
  item.retry = undefined;
  item.failed = false;
}

function recoverImages() {
  // The warmer can outlive a failed tile. Only retry mounted views on reconnect.
  for (const item of pool.values()) {
    if (!item.failed || ![...item.readers].some(reader => reader.show)) continue;
    item.attempts = 0;
    cancelBackoff(item);
  }
  schedule();
}

export function updateWorkImages(key: string) {
  for (const item of pool.values()) {
    if (imageKey(item.url) !== key) continue;
    if (!item.readers.size && !item.loading) dispose(item);
    else {
      item.changed = true;
      item.attempts = 0;
      if (item.failed) cancelBackoff(item);
    }
  }
  schedule();
}

export function trimWorkImages() {
  // A warmer has no subscriber. A visible preview awaiting its first decode
  // must keep its source, just like a foreground request still in flight.
  trim(true);
  schedule();
}

// Keep a ready thumbnail when dropping its much larger original. Neither
// the warmer nor a mounted thumbnail should re-request an evicted original.
function trim(pressure = false) {
  let bytes = 0;
  for (const item of pool.values()) bytes += item.size;
  for (const item of pool.values()) {
    if (!pressure && bytes <= maxBytes && pool.size <= maxEntries) break;
    if (!pressure && (item.loading || (!item.original && !item.small))) continue;
    const mounted = [...item.readers].filter(reader => reader.show);
    if (!mounted.length && (pressure || pool.size > maxEntries || !item.smallBytes || item.thumbnail)) {
      bytes -= item.size;
      dispose(item);
    } else if ((pressure || bytes > maxBytes) && item.original && item.smallBytes && !item.thumbnail
      && !item.loading && mounted.every(reader => reader.preview)) {
      URL.revokeObjectURL(item.original);
      item.original = undefined;
      bytes -= item.size - item.smallBytes;
      item.size = item.smallBytes;
    }
  }
}

function deliver(item: Entry, reader: Reader, reused: boolean) {
  const src = reader.preview ? item.small : item.original;
  if (src || item.failed) reader.show?.(src ?? null, reused);
}

// Hold at most one decoded bitmap. Pending jobs are just references to
// encoded originals, accounted by trim() and dropped with their owners.
async function shrink(item: Entry, blob: Blob, source: string) {
  resizing = true;
  const cancelled = () => item.thumbnail !== blob;
  try {
    const small = await makeThumbnail(blob, source, cancelled).catch(() => null);
    if (cancelled()) return;
    item.thumbnail = undefined;
    const oldSmall = item.small;
    item.size -= item.smallBytes ?? 0;
    item.small = source;
    item.smallBytes = undefined;
    if (small) {
      try {
        item.small = URL.createObjectURL(small);
        item.smallBytes = small.size;
        item.size += small.size;
      } catch { /* The original is still usable. */ }
    }
    for (const reader of item.readers) if (reader.preview) deliver(item, reader, false);
    if (oldSmall && oldSmall !== source && oldSmall !== item.url) URL.revokeObjectURL(oldSmall);
  } finally {
    resizing = false;
    trim();
    schedule();
  }
}

async function load(item: Entry) {
  item.loading = true;
  const refresh = item.changed;
  item.changed = false;
  const old = item.original;
  running++;
  try {
    const data = await window.dlsitePlayer.readWorkImage!(item.url);
    if (item.retired || pool.get(item.url) !== item) return;
    const signature = new Uint8Array(data, 0, 1)[0];
    const type = signature === 255 ? "image/jpeg" : signature === 137 ? "image/png"
      : signature === 71 ? "image/gif" : "image/webp";
    const blob = new Blob([data], {type});
    const next = URL.createObjectURL(blob);
    // The previous thumbnail may have completed while the read was pending.
    const oldSmall = item.small;
    // A thumbnail can outlive its original. Keep it visible across refresh
    // and never hold a reader slot while waiting for an idle canvas or worker.
    if (old && old === oldSmall) item.smallBytes = item.size;
    else if (old && !item.stream) URL.revokeObjectURL(old);
    item.original = next;
    item.stream = false;
    item.size = data.byteLength + (item.smallBytes ?? 0);
    if (refresh || !oldSmall) item.thumbnail = blob;
    for (const reader of item.readers) if (!reader.preview) deliver(item, reader, false);
  } catch (error) {
    const covered = old || (item.small && [...item.readers].every(reader => reader.preview));
    if (item.retired || (covered && error !== "work-image-stream")) return;
    // Unsupported formats and very large files still use the streaming
    // image element. Authorization and network failures never bypass IPC.
    if (error === "work-image-stream") {
      if (old && !item.stream) URL.revokeObjectURL(old);
      if (item.small && item.small !== old && item.small !== item.url) URL.revokeObjectURL(item.small);
      item.thumbnail = undefined;
      item.stream = true;
      item.size = 0;
      item.smallBytes = undefined;
      item.original = item.small = item.url;
    } else {
      if (item.original) URL.revokeObjectURL(item.original);
      item.original = undefined;
      item.size = item.smallBytes ?? 0;
      item.failed = true;
      const mounted = [...item.readers].some(r => r.show);
      if (mounted) window.addEventListener(gatewayReady, recoverImages, { once: true });
      if (item.attempts < 2 && mounted) {
        item.retry = window.setTimeout(() => {
          item.retry = undefined;
          item.failed = false;
          schedule();
        }, item.attempts++ === 0 ? 700 : 1800);
        return;
      }
    }
    for (const reader of item.readers) deliver(item, reader, false);
  } finally {
    item.loading = false;
    running--;
    if (!item.readers.size && (item.retired || item.failed || item.changed)) dispose(item);
    trim();
    schedule();
  }
}

function schedule() {
  if (scheduled) return;
  scheduled = true;
  queueMicrotask(() => {
    scheduled = false;
    let pending = 0, next: Entry | undefined, priority = Infinity;
    for (const item of pool.values()) {
      if (!item.thumbnail) continue;
      let rank = Infinity;
      for (const reader of item.readers) if (reader.preview) rank = Math.min(rank, reader.priority);
      if (rank === Infinity) continue;
      pending++;
      if (rank < priority) { priority = rank; next = item; }
    }
    const defer = () => {
      resume ??= window.setTimeout(() => { resume = undefined; schedule(); }, 100);
    };
    if (next && !resizing) {
      if (thumbnailBusy()) defer();
      else void shrink(next, next.thumbnail!, next.original!);
    }
    while (running <= parallel) {
      let chosen: Entry | undefined, best = Infinity;
      for (const item of pool.values()) {
        if ((item.original && !item.changed) || item.loading || item.failed) continue;
        for (const reader of item.readers) {
          const available = reader.preview ? item.small : item.original;
          if (available && !item.changed) continue;
          const rank = available ? 3 : reader.priority;
          if (rank >= best) continue;
          chosen = item;
          best = rank;
        }
      }
      // If both background slots are blocked, a click can still start
      // immediately. Joining an in-flight URL never consumes another slot.
      if (!chosen || (running === parallel && best !== 0)) break;
      // Bound speculative reads + their queued thumbnails together. Clicks
      // and adjacent originals never wait for this low-priority backlog.
      if (best >= 2 && running + pending >= parallel) break;
      if (best >= 2 && thumbnailBusy()) { defer(); break; }
      void load(chosen);
    }
  });
}

export function watchWorkImage(url: string, reader: Reader) {
  let item = pool.get(url);
  if (item && !item.loading && !item.readers.size) {
    if (item.failed) {
      dispose(item);
      item = undefined;
    } else if (performance.now() - item.last > idle) {
      // A check is due. Deliver the previous pixels first, and let the
      // check compete only with other background work.
      item.changed = true;
    }
  }
  if (!item) item = {url, readers: new Set(), loading: false, size: 0, last: 0, attempts: 0};
  // A failed speculative read must not consume the first visible request.
  if (item.failed && reader.show && (!item.attempts || reader.priority === 0)) cancelBackoff(item);
  pool.delete(url);
  pool.set(url, item);
  item.readers.add(reader);
  if (!item.retry || (reader.preview && item.small)) deliver(item, reader, true);
  schedule();
  return () => {
    item.readers.delete(reader);
    if (item.readers.size) {
      if (item.retired && ![...item.readers].some(r => r.show)) dispose(item);
      else if (!reader.preview && reader.show) trim();
      return;
    }
    item.last = performance.now();
    if (item.retired || (!item.original && !item.small && !item.loading) || item.failed) dispose(item);
    trim();
  };
}

export function prepareWorkImages(images: readonly { url: string; cover?: boolean }[]) {
  const releases = images.slice(0, workImageBatch + Number(!!images[0]?.cover)).filter(image => sharedImage(image.url))
    .map(({url}) => watchWorkImage(url, {priority:3, preview:true}));
  return () => releases.forEach(release => release());
}
