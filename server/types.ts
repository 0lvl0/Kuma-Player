import type { MediaType } from "../src/shared/mediaTypes.js";
import type { SourceType, WorkKind, WorkLanguage } from "../src/shared/types.js";

export interface ServerMediaFile {
  id: string;
  workId: string;
  type: MediaType;
  absolutePath: string;
  relativePath: string;
  sizeBytes: number;
  modifiedAt: string;
  mediaVersion?: string;
}

export interface ServerWork {
  id: string;
  sourceType: SourceType;
  externalId: string | null;
  rjCode: string | null;
  workKind: WorkKind;
  language: WorkLanguage;
  creator: string | null;
  title: string | null;
  circle: string | null;
  rootPath: string;
  coverAssetId: string | null;
  /** Filesystem time of the earliest video-bearing source, supplied by the comic scanner. */
  sourceCreatedAt?: string;
  files: ServerMediaFile[];
  metadataJson: Record<string, unknown> | null;
}

export interface LibraryIndex {
  scannedAt: string;
  rootPath: string;
  works: ServerWork[];
}

export interface RemoteMediaItem {
  id: string;
  sizeBytes?: number;
  mediaVersion?: string;
  type: Extract<MediaType, "audio" | "video" | "image">;
  path: string;
  relativePath: string;
  url: string;
  streamUrl: string | null;
}

export interface RemoteSubtitleItem {
  id: string;
  path: string;
  relativePath: string;
  url: string;
}
