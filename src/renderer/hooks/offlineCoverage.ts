import { audioExtensions, imageExtensions, subtitleExtensions, videoExtensions, type MediaType } from "../../shared/mediaTypes";
import type { OfflineFile } from "../../shared/offline";
import type { LibrarySubtitleItem, LibraryWorkSummary } from "../../shared/types";

const extensions: Record<MediaType, readonly string[]> = {
  audio: audioExtensions, video: videoExtensions, image: imageExtensions, subtitle: subtitleExtensions,
};

// Only call with the album resolved by the host for this exact online work.
// Older downloads have no upstream media ID. Keep their full folder path and
// reject every known conflict, including a replacement at the same path.
export function offlineCoverage(work: LibraryWorkSummary, saved: OfflineFile[]) {
  const local = new Map(saved.filter(f => !f.missing).map(f => [f.relativePath, f]));
  const downloaded = new Set<string>();
  const unavailable = new Map<string, string>();
  const entries = new Map<string, { id: string; path: string; kind: MediaType; size: number | null }>();
  function add(file: LibrarySubtitleItem, kind: MediaType) {
    const { relativePath: path, id = "", sizeBytes } = file;
    if (entries.has(path)) {
      downloaded.delete(path);
      unavailable.set(path, "路径重复");
      return;
    }
    const size = sizeBytes != null && Number.isSafeInteger(sizeBytes) && sizeBytes > 0 ? sizeBytes : null;
    entries.set(path, { path, id, size, kind });
    const stored = local.get(path);
    const extension = /\.([^./]+)$/.exec(path)?.[1].toLowerCase();
    if (stored) {
      if (stored.type !== kind || stored.sizeBytes <= 0 || (size && size !== stored.sizeBytes)
        || (stored.mediaId && stored.mediaId !== id)) {
        unavailable.set(path, "版本不同");
      } else {
        downloaded.add(path);
        unavailable.set(path, "已下载");
      }
    } else if (!id.trim()) unavailable.set(path, "缺少文件标识");
    else if (!extension || !extensions[kind].includes(extension)) unavailable.set(path, "暂不支持");
  }
  for (const media of work.mediaFiles) add(media, media.type);
  for (const subtitle of work.subtitleFiles) add(subtitle, "subtitle");
  const remaining = entries.size - unavailable.size;
  const conflict = [...unavailable.values()].includes("版本不同");
  const complete = downloaded.size > 0 && !remaining && !conflict;
  return { entries, downloaded, unavailable, remaining, conflict, complete };
}
