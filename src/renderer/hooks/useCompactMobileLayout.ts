import { useMemo, useSyncExternalStore } from "react";

const phoneWidth = "(max-width: 740px), (max-height: 520px) and (max-width: 960px)";

export function isMobileApp() {
  return typeof window !== "undefined" && Boolean(window.dlsitePlayer?.isMobile);
}

// A MediaQueryList is live. Reusing the subscribed instance avoids creating
// another WebKit object every time React checks the snapshot during playback.
function useMobileQuery(query: string) {
  const store = useMemo(() => {
    const viewport = isMobileApp() && window.matchMedia ? window.matchMedia(query) : null;
    return {
      matches: () => viewport?.matches ?? false,
      subscribe(listener: () => void) {
        viewport?.addEventListener?.("change", listener);
        return () => viewport?.removeEventListener?.("change", listener);
      },
    };
  }, [query]);
  return useSyncExternalStore(store.subscribe, store.matches, () => false);
}

/** Keep tap targets and navigation in sync when rotating or resizing an iPad window. */
export function useCompactMobileLayout() {
  return useMobileQuery(phoneWidth);
}

// Card overlays use the catalog breakpoint, independent of player controls.
export function useHideCoverBadges() {
  return useMobileQuery("(max-width: 519px)");
}
