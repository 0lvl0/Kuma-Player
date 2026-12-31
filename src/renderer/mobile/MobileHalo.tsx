import { memo, useLayoutEffect, useRef } from "react";

// Reuse the decoded slide. Preserve its proportions and keep enough detail for
// a continuous blur without retaining the original or reading cross-origin pixels.
const sampleEdge = 192;
export const MobileHalo = memo(function MobileHalo({ src }: { src: string }) {
  const surface = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const canvases = surface.current?.querySelectorAll("canvas");
    const release = (inactiveOnly: boolean) => {
      canvases?.forEach(canvas => {
        if (inactiveOnly && canvas.hasAttribute("data-active")) return;
        canvas.width = canvas.height = 0;
        canvas.removeAttribute("data-active");
      });
    };
    const pressure = (event: Event) => {
      if ((event as CustomEvent).detail === "memory-warning") release(true);
    };
    window.addEventListener("kuma:audio-session", pressure);
    return () => {
      window.removeEventListener("kuma:audio-session", pressure);
      release(false);
    };
  }, []);
  useLayoutEffect(() => {
    const layer = surface.current;
    const player = layer?.parentElement;
    if (!layer || !player) return;
    const selector = '.mobile-slide[data-current="true"] img';
    const draw = (image: HTMLImageElement | HTMLCanvasElement) => {
      const width = image instanceof HTMLImageElement ? image.naturalWidth : image.width;
      const height = image instanceof HTMLImageElement ? image.naturalHeight : image.height;
      if (!width || !height) return;
      const canvas = layer.querySelector<HTMLCanvasElement>("canvas:not([data-active])");
      const brush = canvas?.getContext("2d");
      if (!canvas || !brush) return;
      const scale = Math.min(1, sampleEdge / Math.max(width, height));
      canvas.width = Math.max(1, Math.round(width * scale));
      canvas.height = Math.max(1, Math.round(height * scale));
      brush.imageSmoothingQuality = "high";
      try { brush.drawImage(image, 0, 0, canvas.width, canvas.height); }
      catch { return; }
      layer.querySelector("canvas[data-active]")?.removeAttribute("data-active");
      canvas.dataset.active = "true";
    };
    const matches = (image: HTMLImageElement) =>
      (image.dataset.artworkOrigin ?? image.getAttribute("src")) === src;
    const image = player.querySelector<HTMLImageElement>(selector);
    if (image?.complete && image.naturalWidth && matches(image)) draw(image);
    // A pooled slide attaches in its own layout effect and may already have
    // decoded. Otherwise seed the first tint from its matching preview.
    else queueMicrotask(() => {
      const node = player.querySelector<HTMLImageElement>(selector);
      if (!node?.isConnected || !matches(node)) return;
      if (node.complete && node.naturalWidth) return draw(node);
      if (layer.querySelector("canvas[data-active]")) return;
      const preview = node.closest(".mobile-slide")?.querySelector<HTMLCanvasElement>(".artwork-preview:not([hidden])");
      if (preview?.width && preview.height) draw(preview);
    });
    const loaded = (event: Event) => {
      if (event.target instanceof HTMLImageElement && event.target.matches(selector) && matches(event.target)) draw(event.target);
    };
    player.addEventListener("load", loaded, true);
    return () => player.removeEventListener("load", loaded, true);
  }, [src]);
  return <div className="mobile-halo" ref={surface} aria-hidden="true">
    <canvas width={0} height={0} /><canvas width={0} height={0} />
  </div>;
});
