import type { LibraryMediaItem, LibraryWorkSummary } from "../shared/types";
import { isVoiceComicWork } from "./voiceComicAppCatalog";

// Match only the loopback video route produced by kuma-core/media. The digest
// covers the source, authorization scope, media URL and known size. A fresh
// envelope can change independently after eviction or a memory warning.
const sealedRoute = /^(http:\/\/127\.0\.0\.1:([1-9]\d{0,4})\/kuma\/[a-f0-9]{32}\/[a-f0-9]{64})\.([a-zA-Z0-9_-]{38,45000})(\/file\.[a-zA-Z0-9]{1,10})$/;

function routeIdentity(url: string) {
  const match = sealedRoute.exec(url);
  if (!match || Number(match[2]) > 65535 || match[3].length % 4 === 1) return null;
  return match[1] + match[4];
}

export function samePlaybackMedia(work: Pick<LibraryWorkSummary, "id">, media: LibraryMediaItem,
  activeWorkId: string | undefined, active: LibraryMediaItem | null) {
  if (work.id !== activeWorkId || !active || active.type !== media.type || active.path !== media.path) return false;
  if (!isVoiceComicWork(work)) return media.url === active.url;
  if (media.id !== active.id || media.relativePath !== active.relativePath || media.streamUrl !== active.streamUrl) return false;
  if (media.url === active.url) return true;
  if (!window.dlsitePlayer?.isTauri || media.type !== "video" || !media.id || media.streamUrl || media.sizeBytes !== active.sizeBytes) return false;
  const key = routeIdentity(active.url);
  return key !== null && key === routeIdentity(media.url);
}
