import { memo, useImperativeHandle, useLayoutEffect, useRef, type ComponentPropsWithRef } from "react";
import { sharedImage, watchWorkImage } from "../hooks/workImages";
import { replaceImage } from "../hooks/imageUpdate";
import { CardArtwork, localCardPreview } from "./CardArtwork";
import { isGatewayUrl } from "../tauri/mediaRecovery";

type Props = ComponentPropsWithRef<"img"> & { src: string; preview?: boolean };

// Only the desktop work viewer participates. Catalog lists and mobile
// WebViews keep their own lazy-loading and recovery policies.
export function WorkImage({ preview, ...props }: Props) {
  return sharedImage(props.src)
    ? <SharedImage key={props.src} {...props} preview={preview} />
    : <img {...props} />;
}

function SharedImage({ src, preview = false, ref, fetchPriority, loading, ...props }: Props) {
  const image = useRef<HTMLImageElement>(null);
  useImperativeHandle(ref, () => image.current!, []);
  useLayoutEffect(() => {
    const node = image.current!;
    let release: (() => void) | undefined;
    const start = () => {
      release = watchWorkImage(src, {
        priority: preview ? 2 : fetchPriority === "low" ? 1 : 0,
        preview,
        show: (value, reused) => {
          if (!node.isConnected) return;
          node.toggleAttribute("data-reused", reused);
          if (value && node.getAttribute("src") !== value) {
            delete node.dataset.fallbackApplied;
            delete node.dataset.preloadFailed;
            if (node.naturalWidth && node.src.startsWith("blob:")) replaceImage(node, value);
            else node.src = value;
          } else if (!value) node.dispatchEvent(new Event("error"));
        },
      });
    };
    // Don't enroll an entire long strip. The work-level warmer already
    // owns the first batch, regardless of which tab is visible.
    let observer: IntersectionObserver | undefined;
    if (loading === "lazy" && typeof IntersectionObserver !== "undefined") {
      observer = new IntersectionObserver(entries => {
        const near = entries[entries.length - 1]?.isIntersecting;
        if (!release && near) start();
        else if (release && !near) {
          release();
          release = undefined;
          node.removeAttribute("src");
        }
      }, {rootMargin: "240px"});
      observer.observe(node);
    } else start();
    const retry = () => { release?.(); start(); };
    node.addEventListener("kuma:retry-image", retry);
    return () => {
      node.removeEventListener("kuma:retry-image", retry);
      observer?.disconnect();
      release?.();
    };
  }, [src, preview, loading, fetchPriority]);
  return <img {...props} ref={image} fetchPriority={fetchPriority} data-work-src={src} />;
}

export const WorkImageTile = memo(function WorkImageTile({url, alt, eager = false}: {
  url: string; alt: string; eager?: boolean;
}) {
  if (!sharedImage(url)) return <CardArtwork alt={alt} url={localCardPreview(url)}
    prepare={eager && isGatewayUrl(url)} />;
  return <span className="card-artwork">
    <WorkImage src={url} preview alt={alt} loading={eager ? "eager" : "lazy"}
      draggable={false} decoding="async" data-artwork="loading"
      onLoad={event => { event.currentTarget.dataset.artwork = "ready"; }} />
  </span>;
});
