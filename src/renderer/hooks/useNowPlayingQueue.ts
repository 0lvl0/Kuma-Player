import { useCallback, useState } from "react";

interface QueueOptions {
  enabled: boolean;
  hasLyrics: boolean;
  queueLength: number;
}

/** Both buttons on the audio detail page control the same subtitle slot. */
export function useNowPlayingQueue({ enabled, hasLyrics, queueLength }: QueueOptions) {
  // Follow subtitle availability until the listener chooses a pane on this visit.
  const [choice, setChoice] = useState<"auto" | "closed" | HTMLButtonElement>("auto");
  if (!enabled && choice !== "auto") setChoice("auto");
  const opener = choice === "auto" || choice === "closed" ? null : choice;
  const visible = enabled && (choice === "auto" ? !hasLyrics && queueLength > 0 : !!opener);
  const collapsed = hasLyrics ? "auto" : "closed";

  const close = useCallback(() => {
    setChoice(collapsed);
    opener?.focus({ preventScroll: true });
  }, [collapsed, opener]);

  function toggle(button: HTMLButtonElement) {
    setChoice(visible ? collapsed : button);
  }

  return { toggle, close, manual: !!opener, visible };
}

export type NowPlayingQueue = ReturnType<typeof useNowPlayingQueue>;
