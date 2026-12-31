/** Public NAS download protocol. Credentials never appear in these responses. */
export interface NasDownloadConfig { serviceUrl: string; hasToken: boolean; otherServiceUrls?: string[] }
export interface NasDownloadConfigureInput { serviceUrl: string; token?: string }
export type NasDownloadState = "queued" | "preparing" | "downloading" | "verifying" | "paused" | "failed" | "scan_pending" | "completed" | "exists";
export interface NasDownloadJob {
  id: string;
  workId: string;
  title: string;
  sourceUrl: string;
  state: NasDownloadState;
  /** Missing on older services. Null means manual retry, zero means due or already scanning. */
  retryInSeconds?: number | null;
  totalFiles: number;
  completedFiles: number;
  totalBytes: number;
  downloadedBytes: number;
  currentFile: string | null;
  error: string | null;
  destination: string | null;
  createdAt: string;
  updatedAt: string;
}
export interface NasDownloadStatus {
  version: string;
  proxyConfigured: boolean;
  proxyOnline: boolean;
  sourceOnline: boolean;
  kikoeruOnline: boolean;
  libraryWritable: boolean;
  freeBytes: number;
  message: string | null;
}
export interface NasDownloadSource { workId: string; sourceUrl: string }
export interface NasDownloadEnqueueInput extends NasDownloadSource {
  manifestId?: string;
  selectedPaths?: string[];
}
export interface NasInventoryInput { workId: string }
export interface NasWorkInventory {
  workId: string;
  state: "exists" | "missing" | "unknown";
  inLibrary: boolean | null;
  indexed: boolean | null;
  /** Older downloaders matched folder names without checking the files inside. */
  mediaStatus?: "present" | "placeholder" | "link" | "unreadable";
  destination: string | null;
  job: NasDownloadJob | null;
  message: string | null;
}

export function nasInventoryNotice(inventory?: NasWorkInventory | null): string | undefined {
  switch (inventory?.mediaStatus) {
    case "present": return;
    case "placeholder": return "NAS 有同名路径，但未找到有效音视频文件。请核对目录后重新检查。";
    case "link": return "NAS 同名路径包含链接，未确认媒体文件。请核对链接或目录后重新检查。";
    case "unreadable": return "无法完整检查 NAS 作品目录。请检查挂载和读取权限后重新检查。";
  }
  if (inventory?.inLibrary && inventory.indexed !== true) {
    return "NAS 检测到同名目录，旧版下载服务未核实媒体文件。请核对目录或升级服务后重新检查。";
  }
}
export interface NasDownloadEntry {
  path: string;
  type: "file" | "directory";
  size: number | null;
}
export interface NasDownloadPreview {
  workId: string;
  title: string;
  sourceUrl: string;
  manifestId: string;
  entries: NasDownloadEntry[];
  totalFiles: number;
  totalBytes: number;
  unknownSizeFiles: number;
}
export interface NasDownloadJobInput { jobId: string }

/** A single identity across RJ case, leading-zero and numeric API conventions. */
export function normalizeNasWorkId(input: unknown): string | null {
  if (typeof input !== "string" || !/^RJ\d{1,8}$/i.test(input.trim())) return null;
  const id = Number(input.trim().slice(2));
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  return `RJ${String(id).padStart(id >= 1_000_000 ? 8 : 6, "0")}`;
}
