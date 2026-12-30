import { useEffect, useMemo, useState, type RefObject } from "react";
import { coverScrollRoot } from "./useNearComicViewport";

// Mobile previews share the loopback origin with playback. Bound both fetches
// and decodes, leaving room for the current track and the full-size artwork.
const parallel = 4;
type Request = { frame: Element; root: Element; start: () => void };
const waiting = new Set<Request>();
let active = 0;
let scheduled = false;

function drain() {
  if (scheduled || active >= parallel || !waiting.size) return;
  scheduled = true;
  // Batch the whole intersection callback before assigning slots: when
  // scrolling down, the first new cards can be in the *upper* overscan.
  queueMicrotask(() => {
    scheduled = false;
    const visible: Request[] = [], nearby: Request[] = [];
    for (const request of waiting) {
      if (!request.frame.isConnected) continue;
      const rect = request.frame.getBoundingClientRect();
      const bounds = request.root.getBoundingClientRect();
      (rect.bottom > bounds.top && rect.top < bounds.bottom ? visible : nearby).push(request);
      if (visible.length + active >= parallel) break;
    }
    for (const request of [...visible, ...nearby]) {
      if (active >= parallel) return;
      waiting.delete(request);
      active++;
      request.start();
    }
  });
}

export function useCoverSlot(frame: RefObject<Element | null>, pending: boolean, attempt: number) {
  const token = useMemo(() => pending ? Symbol() : null, [pending, attempt]);
  const [granted, setGranted] = useState<symbol | null>(null);
  useEffect(() => {
    if (!token || !frame.current) return;
    const root = frame.current.closest(coverScrollRoot);
    if (!root) {
      setGranted(token);
      return;
    }
    const request = { root, frame: frame.current, start: () => setGranted(token) };
    waiting.add(request);
    drain();
    return () => {
      if (!waiting.delete(request)) {
        active--;
        drain();
      }
    };
  }, [frame, token]);
  return !pending || granted === token;
}
