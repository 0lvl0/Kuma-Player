import { useCallback, useEffect, useRef, useState } from "react";
import { channels } from "../../main/ipc/channels";
import { mediaPlaybackUrl, type ResolveMediaCachePayload } from "../../shared/mediaCache";
import type { LibraryMediaItem } from "../../shared/types";
import { api } from "../api/client";

export interface CachedMediaUrl {
  url: string | null;
  offline: boolean;
  switchToOffline?: (stillCurrent: () => boolean) => Promise<boolean>;
  retry?: () => void;
  warning: string | null;
  dismissWarning: () => void;
}

type ResolvedMediaUrl = Omit<CachedMediaUrl, "dismissWarning" | "retry"> & { key: string };
type MediaAddress = string | { url: string; offline: true };

function isOfflineAddress(value: MediaAddress): value is Exclude<MediaAddress, string> {
  return typeof value === "object" && value?.offline === true && typeof value.url === "string" && !!value.url.trim();
}

const cacheUnavailableMessage = "临时缓存不可用，已继续直接播放远程文件。";

export function useCachedMediaUrl(media: LibraryMediaItem | null, workId?: string | null): CachedMediaUrl {
  const type = media?.type === "audio" || media?.type === "video" ? media.type : null;
  const url = type ? mediaPlaybackUrl(media) : null;
  const selected = useRef(media);
  selected.current = media;
  const canCache = window.dlsitePlayer?.supportsMediaCache === true && Boolean(workId && url && /^https?:\/\//i.test(url));
  const preferOffline = window.dlsitePlayer?.isTauri === true && !!workId?.startsWith("kikoeru:");
  const requestKey = canCache ? JSON.stringify([url, workId, type, preferOffline && media?.relativePath,
    preferOffline && media?.id]) : null;
  const [resolved, setResolved] = useState<ResolvedMediaUrl | null>(null);
  const [attempt, setAttempt] = useState(0);
  const retry = useCallback(() => setAttempt(n => n + 1), []);
  const dismissWarning = useCallback(() => {
    setResolved((current) => current?.warning ? { ...current, warning: null } : current);
  }, []);

  useEffect(() => {
    let cancelled = false;
    setResolved(null);
    if (!requestKey || !url || !workId || !type) return;

    // Snapshot hints at track selection. Metadata updates must not reload active media.
    const payload: ResolveMediaCachePayload = {
      url, workId, type, sizeBytes: selected.current?.sizeBytes, relativePath: selected.current?.relativePath,
      ...(preferOffline ? { preferOffline: true, mediaId: selected.current?.id } : {}),
    };
    const resolve = () => api.invoke<MediaAddress>(channels.mediaCacheResolve, payload);
    // Keep the old decoder and its position until an explicit re-selection
    // actually finds a local copy. A late reply cannot undo a skip or pause.
    const switchToOffline = async (stillCurrent: () => boolean) => {
      if (cancelled || !stillCurrent()) return false;
      try {
        const result = await resolve();
        if (cancelled || !stillCurrent() || !isOfflineAddress(result)) return false;
        setResolved({ key: requestKey, url: result.url, offline: true, warning: null });
        return true;
      } catch {
        return false;
      }
    };
    void (async () => {
      let nextUrl: string | null = url;
      let warning: string | null = null;
      try {
        const cachedUrl = await resolve();
        if (preferOffline && isOfflineAddress(cachedUrl)) {
          if (!cancelled) setResolved({ key: requestKey, url: cachedUrl.url, offline: true, warning: null });
          return;
        }
        if (typeof cachedUrl === "string" && cachedUrl.trim()) nextUrl = cachedUrl;
        else warning = cacheUnavailableMessage;
      } catch {
        warning = cacheUnavailableMessage;
      }
      // In Tauri the resolver also enforces account grants. A failed lookup
      // must not send a signed remote address straight to the decoder.
      if (warning && window.dlsitePlayer?.isTauri) {
        nextUrl = null;
        warning = "无法获取播放地址，请重试或重新打开作品。";
      }
      if (!cancelled) setResolved({ key: requestKey, url: nextUrl, warning, offline: false,
        switchToOffline: preferOffline && nextUrl ? switchToOffline : undefined });
    })();

    return () => { cancelled = true; };
  }, [requestKey, url, workId, type, attempt, preferOffline]);

  if (!requestKey) return { url, offline: false, warning: null, dismissWarning };
  // A previous track's result must never reach the player while its replacement resolves.
  const current = resolved?.key === requestKey ? resolved : null;
  return { url: current?.url ?? null, warning: current?.warning ?? null, dismissWarning,
    offline: current?.offline ?? false, switchToOffline: current?.switchToOffline,
    ...(current?.url === null ? { retry } : {}) };
}
