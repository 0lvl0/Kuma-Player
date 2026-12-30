import { imageKey } from "./imageUpdate";

// A single original per authorized gateway URL, shared by the detail grid,
// both reels, the thumbnail strip and the lightbox. Never use a filename,
// work number or a URL with its signature stripped as a cache key.
const maxBytes = 64 * 1024 * 1024;
const maxEntries = 48;
const parallel = 2;
const warmCount = 12;
const idle = 10 * 60_000;
type Priority = 0 | 1 | 2 | 3; // selected, adjacent, visible thumbnail, background
type Reader = { priority: Priority; preview: boolean; show?: (src: string | null, reused: boolean) => void };
type Entry = {
  url: string; readers: Set<Reader>; loading: boolean; size: number; last: number;
  original?: string; small?: string; failed?: boolean; retired?: boolean; stream?: boolean;
  attempts: number; retry?: number; changed?: boolean;
};
const pool = new Map<string, Entry>();
let running = 0, scheduled = false;

export function sharedImage(url: string) {
  return !!window.dlsitePlayer?.readWorkImage && !window.dlsitePlayer.isMobile &&
    /^http:\/\/127\.0\.0\.1:\d+\/kuma\/[a-f0-9]{32}\/image[a-f0-9]{64}(?:[a-f0-9]{32}|\.[a-z0-9_-]{38,45000})?\/file\.[a-z0-9]+$/i.test(url);
}

function dispose(entry: Entry) {
  window.clearTimeout(entry.retry);
  if (pool.get(entry.url) === entry) pool.delete(entry.url);
  if (entry.original && !entry.stream) URL.revokeObjectURL(entry.original);
  if (entry.small && entry.small !== entry.original) URL.revokeObjectURL(entry.small);
}

export function clearWorkImages() {
  const entries = [...pool.values()];
  pool.clear();
  for (const item of entries) {
    item.retired = true;
    window.clearTimeout(item.retry);
    // Keep displayed pixels until unmount, but never leave a pending
    // subscriber waiting on a generation that cannot publish anymore.
    if (!item.readers.size) dispose(item);
    else for (const reader of item.readers) {
      if (!(reader.preview ? item.small : item.original)) reader.show?.(null, false);
    }
  }
}

export function updateWorkImages(key: string) {
  for (const item of pool.values()) {
    if (imageKey(item.url) !== key) continue;
    if (!item.readers.size && !item.loading) dispose(item);
    else item.changed = true;
  }
  schedule();
}

// Only mounted elements pin resources. A speculative read can be evicted
// without restarting itself. Release the least recently used originals first.
function trim() {
  let bytes = 0;
  for (const item of pool.values()) bytes += item.size;
  for (const item of pool.values()) {
    if (bytes <= maxBytes && pool.size <= maxEntries) break;
    if (!item.loading && item.original && ![...item.readers].some(reader => reader.show)) {
      bytes -= item.size;
      dispose(item);
    }
  }
}

async function thumbnail(src: string) {
  const image = new Image();
  image.decoding = "async";
  image.src = src;
  await image.decode?.();
  const scale = 480 / Math.max(image.naturalWidth, image.naturalHeight);
  if (scale >= 1) return;
  // Never perform the canvas read/resize in the first frame of a swipe.
  if (document.querySelector(".work-detail-strip[data-turning], .gallery-reel[data-moving]")) {
    await new Promise(resolve => window.setTimeout(resolve, 160));
  }
  const canvas = document.createElement("canvas");
  canvas.width = Math.max(1, Math.round(image.naturalWidth * scale));
  canvas.height = Math.max(1, Math.round(image.naturalHeight * scale));
  const context = canvas.getContext("2d");
  if (!context) return;
  try {
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    return await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, "image/webp", .85));
  } finally {
    canvas.width = canvas.height = 0;
  }
}

function deliver(item: Entry, reader: Reader, reused: boolean) {
  const src = reader.preview ? item.small : item.original;
  if (src || item.failed) reader.show?.(src ?? null, reused);
}

async function load(item: Entry) {
  item.loading = true;
  item.changed = false;
  const old = item.original;
  const oldSmall = item.small;
  running++;
  try {
    const data = await window.dlsitePlayer.readWorkImage!(item.url);
    if (item.retired || pool.get(item.url) !== item) return;
    const signature = new Uint8Array(data, 0, 1)[0];
    const type = signature === 255 ? "image/jpeg" : signature === 137 ? "image/png"
      : signature === 71 ? "image/gif" : "image/webp";
    const next = URL.createObjectURL(new Blob([data], {type}));
    if (!old) {
      item.original = next;
      item.size = data.byteLength;
      for (const reader of item.readers) if (!reader.preview) deliver(item, reader, false);
    }
    // WebKit can refuse canvas allocation or encoding under memory pressure.
    // A local preview failure must never evict or re-fetch the original.
    const small = await thumbnail(next).catch(() => null);
    if (item.retired) {
      if (old) URL.revokeObjectURL(next);
      return;
    }
    item.original = next;
    item.size = data.byteLength;
    item.small = item.original;
    if (small) {
      try {
        item.small = URL.createObjectURL(small);
        item.size += small.size;
      } catch { /* The original is still usable. */ }
    }
    for (const reader of item.readers) if (old || reader.preview) deliver(item, reader, false);
    if (old && !item.stream) URL.revokeObjectURL(old);
    if (oldSmall && oldSmall !== old) URL.revokeObjectURL(oldSmall);
    item.stream = false;
  } catch (error) {
    if (item.retired || (old && error !== "work-image-stream")) return;
    // Unsupported formats and very large files still use the streaming
    // image element. Authorization and network failures never bypass IPC.
    if (error === "work-image-stream") {
      if (old && !item.stream) URL.revokeObjectURL(old);
      if (oldSmall && oldSmall !== old) URL.revokeObjectURL(oldSmall);
      item.stream = true;
      item.size = 0;
      item.original = item.small = item.url;
    } else {
      if (item.original) URL.revokeObjectURL(item.original);
      item.original = undefined;
      item.size = 0;
      item.failed = true;
      if (item.attempts < 2 && [...item.readers].some(r => r.show)) {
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
  if (scheduled || running >= parallel) return;
  scheduled = true;
  queueMicrotask(() => {
    scheduled = false;
    while (running < parallel) {
      let chosen: Entry | undefined, best = Infinity;
      for (const item of pool.values()) {
        if ((item.original && !item.changed) || item.loading || item.failed) continue;
        for (const reader of item.readers) if (reader.priority < best) {
          chosen = item;
          best = reader.priority;
        }
      }
      if (!chosen) break;
      void load(chosen);
    }
  });
}

export function watchWorkImage(url: string, reader: Reader) {
  let item = pool.get(url);
  if (item && !item.loading && !item.readers.size && (item.failed || performance.now() - item.last > idle)) {
    dispose(item);
    item = undefined;
  }
  if (!item) item = {url, readers: new Set(), loading: false, size: 0, last: 0, attempts: 0};
  // A failed speculative read must not consume the first visible request.
  if (item.failed && !item.retry && reader.show && (!item.attempts || reader.priority === 0)) item.failed = false;
  pool.delete(url);
  pool.set(url, item);
  item.readers.add(reader);
  if (!item.retry) deliver(item, reader, true);
  schedule();
  return () => {
    item.readers.delete(reader);
    if (item.readers.size) return;
    item.last = performance.now();
    if (item.retired || (!item.original && !item.loading) || item.failed) dispose(item);
    trim();
  };
}

export function prepareWorkImages(images: readonly { url: string; cover?: boolean }[]) {
  const releases = images.slice(0, warmCount + Number(!!images[0]?.cover)).filter(image => sharedImage(image.url))
    .map(({url}) => watchWorkImage(url, {priority:3, preview:false}));
  return () => releases.forEach(release => release());
}
