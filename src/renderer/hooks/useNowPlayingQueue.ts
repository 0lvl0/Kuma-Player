import { useCallback, useRef, useState } from "react";

interface QueueOptions {
  enabled: boolean;
  hasLyrics: boolean;
  queueLength: number;
  canRestore: boolean;
}

/** Both buttons on the audio detail page control the same subtitle slot. */
export function useNowPlayingQueue({ enabled, hasLyrics, queueLength, canRestore }: QueueOptions) {
  const [opener, setOpener] = useState<HTMLButtonElement | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const automatic = enabled && !hasLyrics && (queueLength > 1 || canRestore);
  if ((!enabled || automatic) && opener) setOpener(null);

  const close = useCallback(() => {
    setOpener(null);
    opener?.focus({ preventScroll: true });
  }, [opener]);

  function toggle(button: HTMLButtonElement) {
    if (opener) {
      setOpener(null);
    } else if (automatic) {
      // With no lyrics the queue is already visible. Jump back to the current track.
      const active = panelRef.current?.querySelector<HTMLButtonElement>("button.active");
      active?.focus({ preventScroll: true });
      active?.scrollIntoView?.({ block: "center" });
    } else {
      setOpener(button);
    }
  }

  return { panelRef, toggle, close, expanded: !!opener, visible: !!opener || automatic };
}

export type NowPlayingQueue = ReturnType<typeof useNowPlayingQueue>;
