import type { LibraryWorkSummary } from "./types";

// The downloaded copy has its own library identity, independent of network state.
export function isOfflineWorkId(id: string) {
  return id.startsWith("local:offline:");
}

export type OfflineFile = { relativePath: string; sizeBytes: number; type: string; mediaId?: string; missing?: boolean };
export type OfflineMatch = { workId: string; id: string; fileCount: number };
export type OfflineMetadata = Pick<LibraryWorkSummary, "id" | "language" | "metadataJson">;
export type OfflineAlbum = { work: LibraryWorkSummary; files: OfflineFile[]; coverBytes?: number };
export type OfflineSummary = {
  work: LibraryWorkSummary; fileCount: number; sizeBytes: number; missing?: boolean;
};
export type OfflineTransferFile = { relativePath: string; sizeBytes: number | null };
export type OfflineProgress = {
  workId: string; title: string; relativePath: string;
  completed: number; total: number; bytes: number;
  fileBytes?: number; fileSize?: number | null;
  jobId?: string;
  files?: OfflineTransferFile[];
  completedSizes?: number[];
};
type Selection = { relativePath: string; id: string };
type SelectedFiles = { workId: string; upstreamId: string; selected: Selection[] };
export interface OfflineStore {
  matches?: (workIds: string[]) => Promise<OfflineMatch[]>;
  repairMetadata?: () => Promise<OfflineMetadata[]>;
  summary?: (verify?: boolean) => Promise<OfflineSummary[]>;
  list: (workId?: string) => Promise<{ albums: OfflineAlbum[]; availableBytes: number | null }>;
  sizes?: (input: SelectedFiles, signal: AbortSignal) => Promise<(Selection & { sizeBytes: number })[]>;
  download: (input: SelectedFiles & {
    title: string; creator?: string | null; rjCode?: string | null;
    language?: string; metadataJson?: LibraryWorkSummary["metadataJson"]; metadataPending?: boolean;
    coverPath?: string | null; coverOnly?: boolean;
  }) => Promise<{ id: string; added: number; cancelled: boolean; coverSaved?: boolean }>;
  progress: (known?: { knownJobId: string; knownCompleted: number }) => Promise<OfflineProgress | null>;
  cancel: (workId: string) => Promise<void>;
  remove: (id: string, paths: string[]) => Promise<void>;
}
