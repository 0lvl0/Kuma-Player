import { readPreference } from "./uiPreferences";

export interface PlaybackSeekIntervals {
  backwardSeconds: number;
  forwardSeconds: number;
}

export const defaultPlaybackSeekSeconds = 15;
export const minimumPlaybackSeekSeconds = 1;
export const maximumPlaybackSeekSeconds = 300;

export const playbackSeekBackwardStorageKey = "playback.seekBackwardSeconds";
export const playbackSeekForwardStorageKey = "playback.seekForwardSeconds";

export function normalizePlaybackSeekSeconds(
  value: unknown,
  fallback = defaultPlaybackSeekSeconds,
): number {
  if (value === null || value === undefined || (typeof value === "string" && value.trim() === "")) {
    return fallback;
  }

  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(
    maximumPlaybackSeekSeconds,
    Math.max(minimumPlaybackSeekSeconds, Math.round(parsed)),
  );
}

export function readPlaybackSeekIntervals(
  storage?: Pick<Storage, "getItem">,
): PlaybackSeekIntervals {
  return {
    backwardSeconds: normalizePlaybackSeekSeconds(readPreference(playbackSeekBackwardStorageKey, storage)),
    forwardSeconds: normalizePlaybackSeekSeconds(readPreference(playbackSeekForwardStorageKey, storage)),
  };
}

export function savePlaybackSeekInterval(
  direction: keyof PlaybackSeekIntervals,
  seconds: number,
  storage: Pick<Storage, "setItem"> = localStorage,
): number {
  const normalized = normalizePlaybackSeekSeconds(seconds);
  const key = direction === "backwardSeconds" ? playbackSeekBackwardStorageKey : playbackSeekForwardStorageKey;
  storage.setItem(key, String(normalized));
  return normalized;
}
