import type { LibraryMediaItem } from "./types.js";

export const MEDIA_CACHE_GIB = 1024 ** 3;
export const DEFAULT_MEDIA_CACHE_BYTES = 5 * MEDIA_CACHE_GIB;
export const MIN_MEDIA_CACHE_GIB = 1;
export const MAX_MEDIA_CACHE_GIB = 100;
export const MEDIA_CACHE_AUDIO_STATUS_BATCH_SIZE = 256;

export interface MediaCacheStats {
  usedBytes: number;
  maxBytes: number;
  entryCount: number;
  recoveryBytes?: number;
}

export interface ResolveMediaCachePayload {
  url: string;
  workId: string;
  type: "audio" | "video";
  preferOffline?: boolean;
  mediaId?: string;
  relativePath?: string;
  sizeBytes?: number;
}

export interface MediaCacheAudioStatusPayload {
  workId: string;
  tracks: Array<Pick<ResolveMediaCachePayload, "url" | "sizeBytes">>;
}

export function mediaPlaybackUrl(media: LibraryMediaItem | null): string | null {
  return media?.streamUrl?.trim() || media?.url || null;
}
