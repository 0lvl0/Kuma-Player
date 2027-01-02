/** The independent downloader predates mode selection. Its payload remains valid without a mode. */
export interface NasDownloadIndependentInput { mode?: "independent"; serviceUrl: string; token?: string }
export interface NasDownloadIndependentConfig {
  mode?: "independent";
  serviceUrl: string;
  hasToken: boolean;
  otherServiceUrls?: string[];
}

export interface NasDownloadNativeTargetsInput { kikoeruRootId: number }
export interface NasDownloadNativeTargets {
  libraries: string[];
  watcherEnabled: boolean;
  serverUrl: string;
}
export interface NasDownloadNativeInput extends NasDownloadNativeTargetsInput {
  mode: "native";
  rootFolderName: string;
}
export interface NasDownloadNativeConfig extends NasDownloadNativeInput {
  /** In native mode this identifies Kikoeru. Its credentials stay in the host. */
  serviceUrl: string;
  hasToken: false;
  watcherEnabled: boolean;
  independentServiceUrl: string;
  independentHasToken: boolean;
  otherServiceUrls?: string[];
}
export type NasDownloadConfig = NasDownloadIndependentConfig | NasDownloadNativeConfig;
export type NasDownloadConfigureInput = NasDownloadIndependentInput | NasDownloadNativeInput | { mode: "default" };

export function isNasDownloadConfigured(config?: NasDownloadConfig | null): boolean {
  if (!config?.serviceUrl?.trim()) return false;
  if (config.mode === "native") {
    return Number.isSafeInteger(config.kikoeruRootId) && config.kikoeruRootId > 0 && Boolean(config.rootFolderName?.trim());
  }
  return config.hasToken === true;
}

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
  /** Processed entries are not necessarily verified successes on Kikoeru. */
  succeededFiles?: number;
  failedFiles?: number;
  serverAccepted?: boolean;
  resubmitRequired?: boolean;
  currentFilePercent?: number;
  totalBytes: number;
  downloadedBytes: number;
  currentFile: string | null;
  error: string | null;
  destination: string | null;
  createdAt: string;
  updatedAt: string;
}
export interface NasDownloadNativeStatus {
  native: true;
  watcherEnabled: boolean;
  version: "Kikoeru";
  kikoeruOnline: true;
  message: null;
}
export interface NasDownloadIndependentStatus {
  native?: false;
  version: string;
  proxyConfigured: boolean;
  proxyOnline: boolean;
  sourceOnline: boolean;
  kikoeruOnline: boolean;
  libraryWritable: boolean;
  freeBytes: number;
  message: string | null;
}
export type NasDownloadStatus = NasDownloadNativeStatus | NasDownloadIndependentStatus;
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
    case "placeholder": return "作品目录中有同名路径，但未找到有效音视频文件。请核对目录后重新检查。";
    case "link": return "作品目录中的同名路径包含链接，未确认媒体文件。请核对链接或目录后重新检查。";
    case "unreadable": return "无法完整检查作品目录。请确认目录可访问且有读取权限后重试。";
  }
  if (inventory?.inLibrary && inventory.indexed !== true) {
    return "检测到同名目录，旧版下载服务未核实媒体文件。请核对目录或升级服务后重新检查。";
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
