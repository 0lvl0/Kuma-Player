import { thumbnailBusy } from "./thumbnailIdle";

let worker: Worker | null | undefined;
let queue = Promise.resolve();

function resize(blob: Blob) {
  return new Promise<Blob | null | false>((resolve, reject) => {
    worker ??= new Worker(new URL("./workThumbnail.worker.ts", import.meta.url), { type: "module" });
    const timer = window.setTimeout(() => reject(), 8000);
    worker.onerror = event => {
      event.preventDefault();
      window.clearTimeout(timer);
      reject();
    };
    worker.onmessage = ({ data }: MessageEvent<Blob | null | false>) => {
      window.clearTimeout(timer);
      resolve(data);
    };
    worker.postMessage(blob);
  });
}

export function makeThumbnail(blob: Blob, src: string, cancelled: () => boolean) {
  const job = queue.then(async () => {
    while (!cancelled() && thumbnailBusy()) {
      await new Promise(resolve => window.setTimeout(resolve, 80));
    }
    if (cancelled()) return;
    if (worker !== null && typeof Worker !== "undefined" && typeof OffscreenCanvas !== "undefined") {
      try {
        const result = await resize(blob);
        // A single unsupported image does not disable the worker.
        if (result !== false) return result;
      } catch {
        worker?.terminate();
        worker = null;
      }
    }
    return fallback(src, cancelled);
  });
  queue = job.then(() => {}, () => {});
  return job;
}

// Older WebViews may lack a worker canvas. Decode asynchronously, then
// wait for a quiet frame before doing the single small draw on the UI thread.
async function fallback(src: string, cancelled: () => boolean) {
  const image = new Image();
  image.decoding = "async";
  image.src = src;
  await image.decode?.();
  const scale = 480 / Math.max(image.naturalWidth, image.naturalHeight);
  if (!(scale < 1)) return;
  do {
    if (cancelled()) return;
    await new Promise<void>(resolve => {
      if (window.requestIdleCallback) window.requestIdleCallback(() => resolve(), { timeout: 250 });
      else window.setTimeout(resolve, 32);
    });
  } while (thumbnailBusy());
  if (cancelled()) return;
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
