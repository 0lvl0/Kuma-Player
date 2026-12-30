import type { LibraryMediaItem, LibrarySubtitleItem, LibraryWorkSummary } from "./types.js";

export type KikoeruSort = "updated" | "release" | "rating";
export type KikoeruSortOrder = "asc" | "desc";
export type KikoeruSubtitleFilter = boolean | "with" | "without" | "all";

/** Public account state only; tokens and passwords never leave the main process. */
export interface KikoeruAccountSummary {
  serverUrl: string;
  username: string;
  hasSavedPassword: boolean;
}

export interface KikoeruTag {
  id: number;
  name: string;
  searchName?: string;
  aliases?: string[];
  originalName?: string;
  count?: number;
}

export interface KikoeruWorksPageParams {
  page?: number;
  pageSize?: number;
  query?: string;
  tagId?: number;
  tagIds?: number[];
  asmrTagNames?: string[];
  sort?: KikoeruSort;
  order?: KikoeruSortOrder;
  subtitle?: KikoeruSubtitleFilter;
  sourceKey?: string;
}

export interface KikoeruWorksPage {
  items: LibraryWorkSummary[];
  currentPage: number;
  pageSize: number;
  totalCount: number;
  totalPages: number;
}

export interface KikoeruProbe {
  version: string | null;
  online: boolean;
  latencyMs: number;
}

export interface KikoeruTrackResult {
  mediaFiles: LibraryMediaItem[];
  subtitleFiles: LibrarySubtitleItem[];
  audioCount: number;
  imageCount: number;
  videoCount: number;
  hasSubtitles: boolean;
}
