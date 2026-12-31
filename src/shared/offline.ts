import type { LibraryWorkSummary } from "./types";

export type OfflineFile = { relativePath: string; sizeBytes: number; type: string; missing?: boolean };
export type OfflineAlbum = { work: LibraryWorkSummary; files: OfflineFile[] };
export type OfflineSummary = {
  work: LibraryWorkSummary; fileCount: number; sizeBytes: number; missing?: boolean;
};
export type OfflineProgress = {
  workId: string; title: string; relativePath: string;
  completed: number; total: number; bytes: number;
};
export interface OfflineStore {
  summary?: (verify?: boolean) => Promise<OfflineSummary[]>;
  list: (workId?: string) => Promise<{ albums: OfflineAlbum[]; availableBytes: number | null }>;
  download: (input: {
    workId: string; upstreamId: string; title: string; creator?: string | null; rjCode?: string | null;
    selected: { relativePath: string; id: string }[];
  }) => Promise<{ id: string; added: number; cancelled: boolean }>;
  progress: () => Promise<OfflineProgress | null>;
  cancel: (workId: string) => Promise<void>;
  remove: (id: string, paths: string[]) => Promise<void>;
}
