import type { MediaType } from "./mediaTypes.js";

/**
 * `local` describes every work discovered from a filesystem library root.
 * Older saved work summaries can still carry the other filesystem values.
 */
export type SourceType =
  | "local"
  | "kikoeru"
  | "manual"
  | "dlsite"
  | "generic_folder"
  | "single_file";
export type WorkKind = "folder" | "single_file";
export type WorkLanguage = "ja" | "zh" | "en" | "mixed" | "unknown" | string;

export interface Work {
  id: number;
  sourceType: SourceType;
  externalId: string | null;
  workKind: WorkKind;
  language: WorkLanguage;
  creator: string | null;
  rjCode: string | null;
  title: string | null;
  circle: string | null;
  coverPath: string | null;
  rootPaths: string[];
  lastPlayedAt: string | null;
  metadataJson: Record<string, unknown> | null;
}

export interface LibraryWorkSummary {
  id: string;
  sourceType: SourceType;
  externalId: string | null;
  rjCode: string | null;
  workKind: WorkKind;
  language: WorkLanguage;
  creator: string | null;
  title: string | null;
  coverPath: string | null;
  rootPaths?: string[];
  audioCount: number;
  imageCount: number;
  videoCount: number;
  /** Online summaries can omit the file manifest. Zero is authoritative after loading it. */
  mediaCountsKnown?: boolean;
  hasSubtitles: boolean;
  progress: number;
  lastPlayedAt?: string | null;
  lastPlayedRelativePath?: string;
  /** Indexed card: counts are authoritative, file lists are not loaded yet. */
  filesDeferred?: boolean;
  hasRemoteMedia?: boolean;
  mediaFiles: LibraryMediaItem[];
  subtitleFiles: LibrarySubtitleItem[];
  metadataJson: Record<string, unknown> | null;
}

export interface RememberKikoeruWorkPayload {
  rootId: number;
  work: LibraryWorkSummary;
}

export interface LibraryCollectionSummary {
  id: number;
  name: string;
  workIds: string[];
}

export interface FavoriteWork {
  id: string;
  /** Online cards may not be indexed locally until first playback. */
  remote: LibraryWorkSummary | null;
}

export type LibraryRootStatus = "available" | "unreachable" | "removed";
export type LibraryRootType = "local" | "dlsite" | "remote" | "kikoeru";
export type LibraryWorkDirectoryDepth = 0 | 1;

export interface LibraryScanPayload {
  /** Only used for a new mobile selection. Paths come from the native picker. */
  importMode?: "folder" | "files";
  importTitle?: string;
  rootPath?: string;
  rootType?: LibraryRootType;
  workDirectoryDepth?: LibraryWorkDirectoryDepth;
}

export interface LibraryScanResponse {
  rootPath: string | null;
  cancelled: boolean;
  works: LibraryWorkSummary[];
  unclassifiedPaths: string[];
  /** true 表示用户主动停止，已保留已扫描到的作品 */
  stopped?: boolean;
}

export interface ScanProgress {
  phase: "preparing" | "copying" | "started" | "scanning" | "paused" | "completed";
  batch?: number;
  totalFiles?: number;
  copiedBytes?: number;
  rootPath: string;
  visitedDirectories: number;
  visitedFiles: number;
  worksFound: number;
  unclassifiedPaths: number;
  currentPath: string | null;
}

export interface LibraryRootSummary {
  id: number;
  /** A mobile picker batch managed by the host, even if its copy is missing. */
  imported?: boolean;
  /** The host rechecks the folder and work count before removing a stale record. */
  canForgetImport?: boolean;
  type: LibraryRootType;
  path: string;
  name: string;
  workDirectoryDepth: LibraryWorkDirectoryDepth;
  status: LibraryRootStatus;
  lastScannedAt: string | null;
  lastSeenAt: string | null;
  lastError: string | null;
  workCount: number;
}

export interface LibraryRootReconnectPayload {
  rootId: number;
  mountUrl?: string;
  force?: boolean;
}

export interface LibraryRootReconnectResult {
  connected: boolean;
  needsConfiguration: boolean;
  suggestedMountUrl: string | null;
  message: string;
  root: LibraryRootSummary;
}

export interface ClearPendingMetadataWorksPayload {
  stableIds: string[];
}

export interface ClearPendingMetadataWorksResult {
  removed: number;
}

export interface LibraryMediaItem {
  id?: string;
  type: Extract<MediaType, "audio" | "video" | "image">;
  path: string;
  relativePath: string;
  url: string;
  streamUrl?: string | null;
  durationMs?: number | null;
  sizeBytes?: number;
  matchedSubtitle?: LibrarySubtitleItem | null;
}

export interface LibrarySubtitleItem {
  id?: string;
  sizeBytes?: number | null;
  path: string;
  relativePath: string;
  url: string;
}

export interface MediaFile {
  id: number;
  workId: number;
  type: MediaType;
  path: string;
  relativePath: string;
  title: string | null;
  durationMs: number | null;
  sizeBytes: number;
  modifiedAt: string | null;
  sortOrder: number;
}

export interface SubtitleCue {
  id?: number;
  workId: number;
  fileId: number;
  startMs: number;
  endMs: number;
  sourceText: string;
  translatedText: string | null;
  editedText: string | null;
}

export type SubtitleFontScale = "small" | "medium" | "large";

export interface SubtitleOverlayStyle {
  fontScale: SubtitleFontScale;
}
