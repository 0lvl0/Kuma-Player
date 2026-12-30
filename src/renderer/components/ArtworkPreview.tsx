import { useLayoutEffect, useRef } from "react";
import { cardPreview, localCardPreview } from "./CardArtwork";
import { peekCover } from "../hooks/coverPool";
import "./artwork-preview.css";

/** Draw an already decoded card/slide while the original loads. Match the
 * entire URL (including the gateway capability), never cache, read back or
 * request another image. Release at most 192 × 192 pixels after the fade. */
export function ArtworkPreview({ url, ready = false }: { url: string; ready?: boolean }) {
  const surface = useRef<HTMLCanvasElement>(null);
  useLayoutEffect(() => {
    const canvas = surface.current;
    return () => { if (canvas) clear(canvas); };
  }, [url]);
  useLayoutEffect(() => {
    const canvas = surface.current;
    if (!canvas) return;
    if (ready) {
      if (canvas.hidden) return;
      const timer = window.setTimeout(() => clear(canvas), 220);
      return () => window.clearTimeout(timer);
    }
    const preview = localCardPreview(cardPreview(url));
    const retained = peekCover(preview);
    const sources = retained ? [retained] : document.querySelectorAll<HTMLImageElement>(
      '.card-artwork img[data-artwork="ready"], .comic-cover-image[data-ready="true"], .gallery-reel img[data-ready], .mobile-slide img[data-ready]',
    );
    for (const source of sources) {
      const path = source.dataset.workSrc ?? source.dataset.artworkOrigin ?? source.getAttribute("src");
      if ((path !== url && path !== preview) || !source.naturalWidth || !source.naturalHeight) continue;
      const scale = Math.min(1, 192 / Math.max(source.naturalWidth, source.naturalHeight));
      canvas.width = Math.max(1, Math.round(source.naturalWidth * scale));
      canvas.height = Math.max(1, Math.round(source.naturalHeight * scale));
      const context = canvas.getContext("2d");
      if (!context) return clear(canvas);
      try { context.drawImage(source, 0, 0, canvas.width, canvas.height); }
      catch { return clear(canvas); }
      canvas.style.setProperty("--preview-ratio", String(source.naturalWidth / source.naturalHeight));
      canvas.hidden = false;
      break;
    }
  }, [url, ready]);
  return <canvas aria-hidden="true" className="artwork-preview" hidden ref={surface} width={0} height={0} />;
}

function clear(canvas: HTMLCanvasElement) {
  canvas.hidden = true;
  canvas.width = canvas.height = 0;
}
