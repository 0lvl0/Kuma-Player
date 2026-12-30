import type { LibraryRootType, LibraryWorkDirectoryDepth, LibraryWorkSummary } from "../../shared/types.js";
import type { DlsiteMetadata } from "../library/dlsiteMetadata.js";
import { fetchKikoeruWorks } from "../library/kikoeruClient.js";
import type { ScannedFile, ScannedWork, ScanLibraryOptions, ScanProgress, ScanResult } from "../library/libraryScanner.js";
import { libraryCard } from "../library/workSummary.js";

export interface LibraryScanPayload {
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

export interface RemoteLibrarySyncPayload {
  serverUrl: string;
  scan?: boolean;
}

export interface KikoeruLibrarySyncPayload {
  serverUrl: string;
}

export interface MetadataSyncAllPayload {
  force?: boolean;
}

export interface MetadataSyncAllResult {
  rjCode: string;
  status: "updated" | "skipped" | "failed";
  reason?: "already_cached" | "fetch_failed" | "update_failed";
}

export interface MetadataSyncAllResponse {
  total: number;
  updated: number;
  skipped: number;
  failed: number;
  results: MetadataSyncAllResult[];
}

interface CreateLibraryScanHandlerOptions {
  scanLibrary: (rootPath: string, options?: ScanLibraryOptions) => Promise<ScanResult>;
  selectDirectory: () => Promise<string | null>;
  onProgress?: (progress: ScanProgress) => void;
  onWorkFound?: (work: LibraryWorkSummary) => void | Promise<void>;
  persistRootPath?: (
    rootPath: string,
    rootType: LibraryRootType,
    workDirectoryDepth: LibraryWorkDirectoryDepth,
  ) => void;
  persistWork?: (work: ScannedWork) => string | void;
  reconcileRootIndex?: (scannedStableIds: string[]) => void;
  markRootScanned?: (rootPath: string) => void;
  ensureRootAvailable?: (rootPath: string, rootType: LibraryRootType) => Promise<string | void>;
  markRootUnreachable?: (rootPath: string) => void | Promise<void>;
}

interface MetadataSyncWork {
  id: string;
  sourceType: string;
  rjCode: string | null;
  metadataJson?: Record<string, unknown> | null;
}

interface CreateMetadataSyncAllHandlerOptions {
  listWorks: () => MetadataSyncWork[];
  fetchMetadata: (rjCode: string) => Promise<DlsiteMetadata | null>;
  downloadCoverImage: (imageUrl: string, destDir: string, rjCode: string) => Promise<string | null>;
  ensureCoverDirectory: () => Promise<string>;
  updateMetadataByStableId: (
    stableId: string,
    data: {
      metadata: Record<string, unknown>;
      title: string | null;
      circle: string | null;
      coverPath: string | null;
    },
  ) => void;
  delay: (ms: number) => Promise<void>;
  rateLimitMs?: number;
}

interface RemoteWorksResponse {
  items: LibraryWorkSummary[];
  nextCursor: string | null;
}

interface RemoteScanStatus {
  running: boolean;
  lastCompletedAt: string | null;
  lastError: string | null;
}

interface CreateRemoteLibrarySyncHandlerOptions {
  fetchJson: (url: string) => Promise<RemoteWorksResponse>;
  postJson?: (url: string) => Promise<unknown>;
  delay?: (ms: number) => Promise<void>;
  persistRoot?: (rootPath: string, rootType: LibraryRootType) => number;
  markRootScanned?: (rootId: number) => void;
  persistWork?: (work: ScannedWork, libraryRootId: number | null) => void;
}

interface CreateKikoeruLibrarySyncHandlerOptions {
  fetchWorks?: (serverUrl: string) => Promise<LibraryWorkSummary[]>;
  persistRoot?: (rootPath: string, rootType: LibraryRootType) => number;
  markRootScanned?: (rootId: number) => void;
  persistWork?: (work: ScannedWork, libraryRootId: number | null) => void;
}

export function createLibraryScanHandler({
  scanLibrary,
  selectDirectory,
  onProgress,
  onWorkFound,
  persistRootPath,
  persistWork,
  reconcileRootIndex,
  markRootScanned,
  ensureRootAvailable,
  markRootUnreachable,
}: CreateLibraryScanHandlerOptions) {
  return async (payload?: LibraryScanPayload): Promise<LibraryScanResponse> => {
    const rootPath = payload?.rootPath ?? (await selectDirectory());
    if (!rootPath) {
      return {
        rootPath: null,
        cancelled: true,
        works: [],
        unclassifiedPaths: [],
      };
    }

    const rootType = payload?.rootType ?? "local";
    const workDirectoryDepth: LibraryWorkDirectoryDepth = payload?.workDirectoryDepth === 0 ? 0 : 1;
    persistRootPath?.(rootPath, rootType, workDirectoryDepth);
    const availableRootPath = await ensureRootAvailable?.(rootPath, rootType);
    const scanRootPath = typeof availableRootPath === "string" && availableRootPath.trim()
      ? availableRootPath
      : rootPath;
    let result: ScanResult;
    const streamedWorks: LibraryWorkSummary[] = [];
    const streamedIds = new Set<string>();
    const streamWork = (work: ScannedWork): void => {
      if (streamedIds.has(work.id)) return;
      const scannedId = work.id;
      const persistedId = persistWork?.(work) ?? work.id;
      const persisted = persistedId === work.id ? work : { ...work, id: persistedId };
      const summary = libraryCard(persisted);
      streamedWorks.push(summary);
      // Scanner callbacks and the final result both use the pre-persistence ID.
      streamedIds.add(scannedId);
      void onWorkFound?.(summary); // 实时推送作品，扫描中即可见
    };
    try {
      result = await scanLibrary(scanRootPath, {
        onProgress,
        workDirectoryDepth,
        onWork: streamWork,
      });
    } catch (error) {
      await markRootUnreachable?.(scanRootPath);
      throw error;
    }
    // 用户主动停止：保留已扫描到的部分，但不清理索引（partial list 不代表作品已消失）
    const stopped = result.stopped === true;
    if (!result.complete && !stopped) {
      await markRootUnreachable?.(scanRootPath);
      throw new Error("扫描未完整完成，已保留原有资料库索引。请确认磁盘或网络目录可访问后重试。");
    }
    // 兜底：兼容不触发 onWork 的扫描实现（例如测试桩或旧调用方）
    for (const work of result.works) {
      streamWork(work);
    }
    if (!stopped) {
      reconcileRootIndex?.(streamedWorks.map((work) => work.id));
      markRootScanned?.(scanRootPath);
    }
    return {
      rootPath: scanRootPath,
      cancelled: false,
      works: streamedWorks,
      unclassifiedPaths: result.unclassifiedPaths,
      ...(stopped ? { stopped: true } : {}),
    };
  };
}

export function createRemoteLibrarySyncHandler({
  fetchJson,
  postJson = defaultPostJson,
  delay = defaultDelay,
  persistRoot,
  markRootScanned,
  persistWork,
}: CreateRemoteLibrarySyncHandlerOptions) {
  return async (payload: RemoteLibrarySyncPayload): Promise<LibraryScanResponse> => {
    const serverUrl = normalizeServerUrl(payload.serverUrl);
    if (payload.scan !== false) {
      await postJson(`${serverUrl}/api/admin/scan`);
      await waitForRemoteScan(serverUrl, fetchJson as unknown as (url: string) => Promise<RemoteScanStatus>, delay);
    }
    const response = await fetchJson(`${serverUrl}/api/works?limit=200`);
    const rootId = persistRoot?.(serverUrl, "remote");
    if (typeof rootId === "number") {
      markRootScanned?.(rootId);
    }

    const works = response.items.map((work) => ({
      ...work,
      rootPaths: [serverUrl, ...(work.rootPaths ?? [])],
    }));

    if (persistWork) {
      for (const work of works) {
        persistWork(libraryWorkSummaryToScannedWork(work), rootId ?? null);
      }
    }

    return {
      rootPath: serverUrl,
      cancelled: false,
      works,
      unclassifiedPaths: [],
    };
  };
}

export function createKikoeruLibrarySyncHandler({
  fetchWorks = fetchKikoeruWorks,
  persistRoot,
  markRootScanned,
  persistWork,
}: CreateKikoeruLibrarySyncHandlerOptions) {
  return async (payload: KikoeruLibrarySyncPayload): Promise<LibraryScanResponse> => {
    const serverUrl = normalizeServerUrl(payload.serverUrl);
    const works = (await fetchWorks(serverUrl)).map((work) => ({
      ...work,
      rootPaths: [`kikoeru:${serverUrl}`, ...(work.rootPaths ?? [])],
    }));
    const rootId = persistRoot?.(serverUrl, "kikoeru");
    if (typeof rootId === "number") {
      markRootScanned?.(rootId);
    }
    if (persistWork) {
      for (const work of works) {
        persistWork(libraryWorkSummaryToScannedWork(work), rootId ?? null);
      }
    }
    return {
      rootPath: serverUrl,
      cancelled: false,
      works,
      unclassifiedPaths: [],
    };
  };
}

async function waitForRemoteScan(
  serverUrl: string,
  fetchStatus: (url: string) => Promise<RemoteScanStatus>,
  delay: (ms: number) => Promise<void>,
): Promise<void> {
  const deadline = Date.now() + 10 * 60 * 1000;
  while (Date.now() < deadline) {
    const status = await fetchStatus(`${serverUrl}/api/admin/scan/status`);
    if (status.lastError) {
      throw new Error(`远程 NAS 扫描失败：${status.lastError}`);
    }
    if (!status.running) return;
    await delay(1000);
  }
  throw new Error("远程 NAS 扫描超时。");
}

async function defaultPostJson(url: string): Promise<unknown> {
  const response = await fetch(url, { method: "POST" });
  if (!response.ok) {
    throw new Error(`远程资料库请求失败：HTTP ${response.status}`);
  }
  return response.json();
}

function defaultDelay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeServerUrl(serverUrl: string): string {
  const trimmed = serverUrl.trim();
  if (!trimmed) throw new Error("请填写 NAS 后端地址。");
  const parsed = new URL(trimmed);
  return parsed.toString().replace(/\/$/, "");
}

export function libraryWorkSummaryToScannedWork(summary: LibraryWorkSummary): ScannedWork {
  const mediaFiles: ScannedFile[] = summary.mediaFiles.map((file) => ({
    type: file.type,
    path: file.path,
    relativePath: file.relativePath,
    sizeBytes: 0,
    modifiedAt: "",
  }));
  const subtitleFiles: ScannedFile[] = summary.subtitleFiles.map((file) => ({
    type: "subtitle" as const,
    path: file.path,
    relativePath: file.relativePath,
    sizeBytes: 0,
    modifiedAt: "",
  }));
  return {
    id: summary.id,
    sourceType: summary.sourceType,
    externalId: summary.externalId,
    rjCode: summary.rjCode,
    workKind: summary.workKind,
    language: summary.language,
    creator: summary.creator,
    title: summary.title,
    rootPaths: summary.rootPaths ?? [],
    files: [...mediaFiles, ...subtitleFiles],
    coverPath: summary.coverPath,
    metadataJson: summary.metadataJson ?? null,
  };
}

export function createMetadataSyncAllHandler({
  listWorks,
  fetchMetadata,
  downloadCoverImage,
  ensureCoverDirectory,
  updateMetadataByStableId,
  delay,
  rateLimitMs = 500,
}: CreateMetadataSyncAllHandlerOptions) {
  return async (payload: MetadataSyncAllPayload = {}): Promise<MetadataSyncAllResponse> => {
    const works = listWorks().filter(
      (work): work is MetadataSyncWork & { rjCode: string } =>
        work.sourceType !== "kikoeru" && typeof work.rjCode === "string" && work.rjCode.length > 0,
    );
    const results: MetadataSyncAllResult[] = [];
    let coverDirectory: string | null = null;
    let attemptedFetches = 0;

    for (const work of works) {
      if (work.metadataJson && !payload.force) {
        results.push({ rjCode: work.rjCode, status: "skipped", reason: "already_cached" });
        continue;
      }

      if (attemptedFetches > 0) {
        await delay(rateLimitMs);
      }
      attemptedFetches += 1;

      const metadata = await fetchMetadata(work.rjCode);
      if (!metadata) {
        results.push({ rjCode: work.rjCode, status: "failed", reason: "fetch_failed" });
        continue;
      }

      try {
        let coverPath: string | null = null;
        if (metadata.coverImageUrl) {
          coverDirectory ??= await ensureCoverDirectory();
          coverPath = await downloadCoverImage(metadata.coverImageUrl, coverDirectory, work.rjCode);
        }

        updateMetadataByStableId(work.id, {
          metadata: metadata as unknown as Record<string, unknown>,
          title: metadata.title,
          circle: metadata.circle,
          coverPath,
        });
        results.push({ rjCode: work.rjCode, status: "updated" });
      } catch {
        results.push({ rjCode: work.rjCode, status: "failed", reason: "update_failed" });
      }
    }

    return {
      total: works.length,
      updated: results.filter((result) => result.status === "updated").length,
      skipped: results.filter((result) => result.status === "skipped").length,
      failed: results.filter((result) => result.status === "failed").length,
      results,
    };
  };
}

export interface UpdateWorkPayload {
  stableId: string;
  title?: string;
  creator?: string;
  tags?: string[];
}

interface CreateUpdateWorkHandlerOptions {
  updateWork: (stableId: string, data: { title?: string; creator?: string; metadataJson?: Record<string, unknown> }) => void;
  getMetadata: (stableId: string) => Record<string, unknown> | null;
}

export function createUpdateWorkHandler({ updateWork, getMetadata }: CreateUpdateWorkHandlerOptions) {
  return (payload: UpdateWorkPayload): void => {
    const data: { title?: string; creator?: string; metadataJson?: Record<string, unknown> } = {};
    const hasLocalOverride = payload.title !== undefined || payload.creator !== undefined;

    if (payload.title !== undefined) data.title = payload.title;
    if (payload.creator !== undefined) data.creator = payload.creator;

    if (hasLocalOverride || payload.tags !== undefined) {
      const existing = getMetadata(payload.stableId) ?? {};
      const legacyTitle = existing.localMetadataOverride === true
        && existing.localTitleOverride === undefined && existing.localCreatorOverride === undefined;
      data.metadataJson = {
        ...existing,
        ...(payload.tags !== undefined ? { genres: payload.tags, localGenresOverride: true } : {}),
        ...(payload.creator !== undefined ? { localCreatorOverride: Boolean(payload.creator.trim()) } : {}),
        ...(payload.title !== undefined || legacyTitle ? { localTitleOverride: true } : {}),
        ...(hasLocalOverride ? { localMetadataOverride: true } : {}),
      };
    }

    updateWork(payload.stableId, data);
  };
}
