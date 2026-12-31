import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { coverScrollRoot } from "./useNearComicViewport";
import { limitReturningCovers } from "./coverPool";
import { thumbnailBusy } from "./thumbnailIdle";

// Previews share the loopback origin with playback. Keep two slots free
// for newly visible cards while preparing nearby rows and hidden panes.
const parallel = 4;
type Request = { url: string | null; frame: Element; root: Element; start: () => void; background?: boolean };
const waiting = new Set<Request>();
let active = 0, background = 0;
let scheduled = false;
let retry: number | undefined;

function drain() {
  if (scheduled || active >= parallel || !waiting.size) return;
  scheduled = true;
  // Batch the whole intersection callback before assigning slots: when
  // scrolling down, the first new cards can be in the *upper* overscan.
  queueMicrotask(() => {
    scheduled = false;
    const visible: Request[] = [], nearby: Request[] = [];
    const bounds = new Map<Element, DOMRect>();
    for (const request of waiting) {
      if (!request.frame.isConnected) continue;
      if (request.frame.closest("[hidden], [data-neighbour]")) {
        nearby.push(request);
        continue;
      }
      const rect = request.frame.getBoundingClientRect();
      const area = bounds.get(request.root) ?? request.root.getBoundingClientRect();
      bounds.set(request.root, area);
      const inside = area.top === area.bottom || (rect.bottom > area.top && rect.top < area.bottom);
      (inside ? visible : nearby).push(request);
      if (visible.length + active >= parallel) break;
    }
    const claimed = new Set<string>();
    function grant(request: Request) {
      waiting.delete(request);
      active++;
      if (request.url) claimed.add(request.url);
      request.start();
    }
    visible.forEach(grant);
    limitReturningCovers(parallel - active, claimed);
    if (!nearby.length || active >= parallel || background >= 2) return;
    if (thumbnailBusy()) {
      retry ??= window.setTimeout(() => { retry = undefined; drain(); }, 100);
      return;
    }
    for (const request of nearby.slice(0, Math.min(parallel - active, 2 - background))) {
      request.background = true;
      background++;
      grant(request);
    }
    limitReturningCovers(parallel - active, claimed);
  });
}

export function useCoverSlot(frame: RefObject<Element | null>, pending: boolean, attempt: number, url: string | null) {
  const foreground = useRef(true);
  const token = useMemo(() => pending ? Symbol() : null, [pending, attempt, url]);
  const [granted, setGranted] = useState<symbol | null>(null);
  useEffect(() => {
    if (!token || !frame.current) return;
    const root = frame.current.closest(coverScrollRoot);
    if (!root) {
      foreground.current = true;
      setGranted(token);
      return;
    }
    const request: Request = { url, root, frame: frame.current, start: () => {
      foreground.current = !request.background;
      setGranted(token);
    } };
    waiting.add(request);
    drain();
    return () => {
      if (!waiting.delete(request)) {
        active--;
        if (request.background) background--;
        drain();
      }
      if (!waiting.size && retry !== undefined) {
        window.clearTimeout(retry);
        retry = undefined;
      }
    };
  }, [frame, token, url]);
  return { permitted: !pending || granted === token, foreground };
}
