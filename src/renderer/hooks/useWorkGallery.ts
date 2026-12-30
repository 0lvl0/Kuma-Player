import { useEffect, useMemo, useRef, useState, type WheelEvent } from "react";
import { prepareWorkImages } from "./workImages";
import { kikoeruImageUrl } from "../../shared/kikoeruProvider";
import type { WorkSummary } from "../components/types";

interface GalleryImage {
  url: string;
  cover: boolean;
}

type Selection = { url: string | null; offset: number };
const initial: Selection = { url: null, offset: 0 };

export const swipeThreshold = 44;
const accumulationGapMs = 160;
const gestureGapMs = 75;
const initialBurstMs = 90;

// Both gallery hosts are keyed by work.id. A track or metadata refresh keeps the selected URL.
export function useWorkGallery(work: WorkSummary) {
  const images = useMemo(() => {
    const next: GalleryImage[] = [];
    const seen = new Set<string>();
    const add = (url: string | null | undefined, cover: boolean) => {
      // Compare the complete URL verbatim: query parameters can carry signatures.
      if (!url || seen.has(url)) return;
      seen.add(url);
      next.push({ url: kikoeruImageUrl(work.id, url), cover });
    };
    add(work.coverPath, true);
    // Indexed local files have two routes for the same path. The cover
    // flag differs, but the gateway, work id and full path digest must match.
    // Use the alias only for comparison, never for fetching a resource.
    if (window.dlsitePlayer?.isTauri) {
      const indexed = work.coverPath?.match(/^(http:\/\/127\.0\.0\.1:\d+\/kuma\/[a-f0-9]{32}\/[a-f0-9]{16})1([a-f0-9]{64}\/file\.[a-z0-9]+)$/);
      if (indexed) seen.add(indexed[1] + "0" + indexed[2]);
    }
    for (const media of work.mediaFiles ?? []) {
      if (media.type === "image") add(media.url, false);
    }
    return next;
  }, [work.id, work.coverPath, work.mediaFiles]);
  useEffect(() => prepareWorkImages(images), [images]);
  const [{ url: selectedUrl, offset }, setSelection] = useState(initial);
  const wheel = useRef({ last: 0, distance: 0, turnedAt: null as number | null, tail: 0 });
  // The mobile player owns its own numeric selection. Its gallery URL stays
  // unset even during repeated track changes in an image-heavy album.
  const selectedIndex = selectedUrl === null ? -1 : images.findIndex((image) => image.url === selectedUrl);
  if (selectedUrl !== null && selectedIndex < 0) {
    // Persist the fallback so an image reappearing later cannot steal selection.
    setSelection(initial);
  }
  const index = Math.max(0, selectedIndex);
  const selected = images[index];
  const multiple = images.length > 1;

  const setSelectedUrl = (url: string) => {
    if (url === selectedUrl) return;
    const target = images.findIndex((image) => image.url === url);
    setSelection({ url, offset: Math.sign(target - index) });
  };

  const move = (offset: number) => {
    if (!multiple) return;
    setSelection((current) => {
      const from = Math.max(0, images.findIndex((image) => image.url === current.url));
      // At either end the numeric index reverses, but the gesture does not.
      const url = images[(from + offset % images.length + images.length) % images.length]!.url;
      return { url, offset };
    });
  };

  const handleWheel = (event: WheelEvent<HTMLDivElement>) => {
    const { deltaX, deltaY, deltaMode, timeStamp } = event;
    if (!multiple || event.ctrlKey || event.metaKey || event.altKey
      || Math.abs(deltaX) <= Math.abs(deltaY)) return;

    // The macOS bridge already delivered the pan or mouse wheel input.
    if (event.isTrusted && window.dlsitePlayer?.nativeGallerySwipes) return;
    if (deltaMode === 2) return move(Math.sign(deltaX));

    const unit = deltaMode === 1 ? 16 : 1;
    const delta = deltaX * unit;
    const magnitude = Math.abs(delta);
    const swipe = wheel.current;
    const gap = timeStamp - swipe.last;
    swipe.last = timeStamp;

    const reversed = delta * swipe.distance < 0;
    if (swipe.turnedAt !== null && gap < gestureGapMs) {
      // Without native phases, require the previous stroke to slow down before
      // accepting new acceleration. A long stroke or a mid-stroke dip is not a repeat.
      const restart = timeStamp - swipe.turnedAt >= initialBurstMs
        && swipe.tail <= 8 && magnitude >= Math.max(14, swipe.tail * 2);
      swipe.tail = magnitude;
      if (!restart && (!reversed || magnitude < 8)) return;
    }
    if (swipe.turnedAt !== null || reversed || gap >= accumulationGapMs) {
      swipe.distance = 0;
      swipe.turnedAt = null;
    }

    swipe.distance += delta;
    if (Math.abs(swipe.distance) >= swipeThreshold) {
      swipe.turnedAt = timeStamp;
      swipe.tail = magnitude;
      move(Math.sign(swipe.distance));
    }
  };

  return { images, index, selected, multiple, offset, setSelectedUrl, move, handleWheel };
}
