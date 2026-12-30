import { pathToFileURL } from "node:url";
import type { LibrarySubtitleItem, LibraryWorkSummary } from "../../shared/types.js";
import type { ScannedFile, ScannedWork } from "./libraryScanner.js";
import { findMatchingSubtitle } from "./subtitleMatcher.js";

interface FileCounts {
  audioCount: number;
  imageCount: number;
  videoCount: number;
  subtitles: number;
  remote: number;
}

export function libraryCard(work: ScannedWork, progress = 0, counts?: FileCounts): LibraryWorkSummary {
  const remote = counts ? counts.remote : work.files.some(file => isPlayableMediaFile(file) && /^https?:\/\//i.test(file.path));
  return {
    id: work.id,
    sourceType: work.sourceType,
    externalId: work.externalId,
    rjCode: work.rjCode,
    workKind: work.workKind,
    language: work.language,
    creator: work.creator,
    title: work.title,
    coverPath: work.coverPath ? toFileUrl(work.coverPath) : null,
    rootPaths: work.rootPaths,
    audioCount: counts?.audioCount ?? countFiles(work, "audio"),
    imageCount: counts?.imageCount ?? countFiles(work, "image"),
    videoCount: counts?.videoCount ?? countFiles(work, "video"),
    hasSubtitles: Boolean(counts?.subtitles ?? countFiles(work, "subtitle")),
    ...(remote ? { hasRemoteMedia: true } : {}),
    progress,
    lastPlayedAt: work.lastPlayedAt ?? null,
    ...(work.lastPlayedRelativePath ? { lastPlayedRelativePath: work.lastPlayedRelativePath } : {}),
    filesDeferred: true,
    mediaFiles: [],
    subtitleFiles: [],
    metadataJson: work.metadataJson ?? null,
  };
}

export function libraryFiles(files: ScannedFile[]): Pick<LibraryWorkSummary, "mediaFiles" | "subtitleFiles"> {
  const subtitleFiles: LibrarySubtitleItem[] = files
    .filter(file => file.type === "subtitle")
    .map(file => ({ path: file.path, relativePath: file.relativePath, url: toFileUrl(file.path) }));
  return {
    mediaFiles: files.filter(isPlayableMediaFile).map(file => ({
      type: file.type,
      path: file.path,
      relativePath: file.relativePath,
      url: toFileUrl(file.path),
      durationMs: file.durationMs ?? null,
      sizeBytes: file.sizeBytes,
      matchedSubtitle: file.type === "audio" || file.type === "video"
        ? findMatchingSubtitle(file.relativePath, subtitleFiles) ?? null
        : null,
    })),
    subtitleFiles,
  };
}

export function mapScannedWorksToSummaries(
  works: ScannedWork[],
  playbackProgressMap?: Map<string, number>,
): LibraryWorkSummary[] {
  return works.map(work => {
    const { filesDeferred, hasRemoteMedia, ...summary } = libraryCard(work, playbackProgressMap?.get(work.id));
    return { ...summary, ...libraryFiles(work.files) };
  });
}

function countFiles(work: ScannedWork, type: "audio" | "image" | "video" | "subtitle"): number {
  return work.files.filter(file => file.type === type).length;
}

function isPlayableMediaFile(file: ScannedFile): file is ScannedFile & { type: "audio" | "video" | "image" } {
  return file.type === "audio" || file.type === "video" || file.type === "image";
}

function toFileUrl(filePath: string): string {
  if (/^https?:\/\//i.test(filePath)) return filePath;
  return pathToFileURL(filePath).toString();
}
