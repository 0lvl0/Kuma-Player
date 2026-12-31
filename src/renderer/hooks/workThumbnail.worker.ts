// Receive a Blob reference, never the authorized gateway URL. The main
// thread sends one job at a time, so only one full bitmap is live here.
async function resize(blob: Blob) {
  const image = await createImageBitmap(blob);
  try {
    const scale = 480 / Math.max(image.width, image.height);
    if (scale >= 1) return null;
    const canvas = new OffscreenCanvas(Math.max(1, Math.round(image.width * scale)),
      Math.max(1, Math.round(image.height * scale)));
    const context = canvas.getContext("2d");
    if (!context) throw new Error("OffscreenCanvas unavailable");
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    return canvas.convertToBlob({ type: "image/webp", quality: .85 });
  } finally {
    image.close();
  }
}

self.onmessage = async ({ data }: MessageEvent<Blob>) => {
  try { self.postMessage(await resize(data)); }
  catch { self.postMessage(false); }
};
