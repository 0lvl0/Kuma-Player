import fs from "node:fs/promises";
import path from "node:path";
import type { Dirent, Stats } from "node:fs";
import type { MediaType } from "../../shared/mediaTypes.js";
import type { LibraryWorkDirectoryDepth, SourceType, WorkKind, WorkLanguage } from "../../shared/types.js";
import { selectCoverPath, type CoverCandidate } from "./coverSelector.js";
import { classifyMediaFile } from "./mediaClassifier.js";
import {
  createLocalFolderWorkIdentity,
  createSingleFileWorkIdentity,
  type WorkIdentity,
} from "./workIdentity.js";

export interface ScannedFile {
  type: MediaType;
  path: string;
  relativePath: string;
  sizeBytes: number;
  modifiedAt: string;
  durationMs?: number | null;
}

export interface ScannedWork {
  id: string;
  sourceType: SourceType;
  externalId: string | null;
  rjCode: string | null;
  workKind: WorkKind;
  language: WorkLanguage;
  creator: string | null;
  title: string | null;
  rootPaths: string[];
  files: ScannedFile[];
  coverPath: string | null;
  lastPlayedAt?: string | null;
  lastPlayedRelativePath?: string;
  metadataJson?: Record<string, unknown> | null;
}

export interface ScanResult {
  works: ScannedWork[];
  unclassifiedPaths: string[];
  /** false 表示扫描期间有目录/文件暂时不可达，调用方不得据此清理旧索引 */
  complete: boolean;
  /** true 表示用户主动停止；调用方应保留已扫描到的部分而不清理索引 */
  stopped?: boolean;
}

export type ScanProgressPhase = "started" | "scanning" | "paused" | "completed";

export interface ScanProgress {
  phase: ScanProgressPhase;
  rootPath: string;
  visitedDirectories: number;
  visitedFiles: number;
  worksFound: number;
  unclassifiedPaths: number;
  currentPath: string | null;
}

export interface ScannedFileCacheEntry {
  type: MediaType;
  path: string;
  sizeBytes: number;
  modifiedAt: string;
}

export interface DirectoryCacheEntry {
  mtimeMs: number;
  fileCount: number;
  /** 目录内媒体文件清单；旧缓存行没有该字段时为 null，此时不得跳过目录 */
  files?: ScannedFileCacheEntry[] | null;
}

export interface ScanLibraryOptions {
  onProgress?: (progress: ScanProgress) => void;
  onWork?: (work: ScannedWork) => void;
  progressIntervalMs?: number;
  /** 传入目录缓存用于增量扫描，key 为绝对路径 */
  directoryCache?: Map<string, DirectoryCacheEntry>;
  /** 目录扫描完成后回调，返回该目录最新 mtime、文件数和已识别媒体文件清单 */
  onDirectoryScanned?: (
    directoryPath: string,
    mtimeMs: number,
    fileCount: number,
    files: ScannedFileCacheEntry[],
  ) => void;
  /** 暂停检查回调，返回 true 时扫描暂停等待 */
  shouldPause?: () => boolean;
  /** 暂停恢复的 Promise 提供器 */
  waitIfPaused?: () => Promise<void>;
  /** 停止检查回调，返回 true 时扫描提前终止 */
  shouldStop?: () => boolean;
  /** 0 表示所选文件夹本身是作品；1 表示其直接子文件夹各是一部作品 */
  workDirectoryDepth?: LibraryWorkDirectoryDepth;
}

interface WorkAccumulator {
  identity: WorkIdentity;
  rootPaths: Set<string>;
  files: ScannedFile[];
}

export async function scanLibrary(libraryRoot: string, options: ScanLibraryOptions = {}): Promise<ScanResult> {
  const root = path.resolve(libraryRoot);
  const works = new Map<string, WorkAccumulator>();
  const unclassifiedPaths: string[] = [];
  const progressIntervalMs = options.progressIntervalMs ?? 500;
  const directoryCache = options.directoryCache ?? new Map<string, DirectoryCacheEntry>();
  const workDirectoryDepth: LibraryWorkDirectoryDepth = options.workDirectoryDepth === 0 ? 0 : 1;
  let complete = true;
  let stopped = false;
  let readFailures = 0;
  let visitedDirectories = 0;
  let visitedFiles = 0;
  let lastProgressAt = 0;

  async function stopOrPause(): Promise<boolean> {
    if (shouldStop()) return true;
    if (!options.shouldPause?.() || !options.waitIfPaused) return false;
    reportProgress("paused", null, true);
    await options.waitIfPaused();
    if (shouldStop()) return true;
    reportProgress("scanning", null, true);
    return false;
  }

  function reportProgress(phase: ScanProgressPhase, currentPath: string | null, force = false): void {
    if (!options.onProgress) return;

    const now = Date.now();
    if (!force && now - lastProgressAt < progressIntervalMs) return;
    lastProgressAt = now;
    options.onProgress({
      phase,
      rootPath: root,
      visitedDirectories,
      visitedFiles,
      worksFound: works.size,
      unclassifiedPaths: unclassifiedPaths.length,
      currentPath,
    });
  }

  reportProgress("started", root, true);

  function shouldStop(): boolean {
    if (stopped) return true;
    if (!options.shouldStop?.()) return false;
    complete = false;
    stopped = true;
    return true;
  }

  function emitWork(identity: WorkIdentity): void {
    if (!options.onWork) return;
    const accumulator = works.get(identity.id);
    if (!accumulator || accumulator.files.length === 0) return;
    options.onWork(createScannedWork(accumulator));
  }

  function recordReadFailure(): void {
    readFailures += 1;
    complete = false;
  }

  async function safeReadDir(currentPath: string, workRoot?: string): Promise<Dirent[] | null> {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        return await fs.readdir(currentPath, { withFileTypes: true });
      } catch (error) {
        if (isRetryableFileSystemError(error) && attempt < 3) {
          await retryDelay(attempt);
          continue;
        }
        if (isVolatileFileSystemError(error)) {
          // A vanished top-level entry can be reconciled. A missing subfolder
          // inside a work would otherwise produce a truncated track list.
          if (!isMissingFileSystemError(error) || currentPath === root || currentPath !== workRoot) recordReadFailure();
          unclassifiedPaths.push(currentPath);
          reportProgress("scanning", currentPath, true);
          return null;
        }

        throw error;
      }
    }
    return null;
  }

  async function safeStat(filePath: string): Promise<Stats | null> {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      try {
        return await fs.stat(filePath);
      } catch (error) {
        if (isRetryableFileSystemError(error) && attempt < 3) {
          await retryDelay(attempt);
          continue;
        }
        if (isVolatileFileSystemError(error)) {
          recordReadFailure();
          unclassifiedPaths.push(filePath);
          reportProgress("scanning", filePath, true);
          return null;
        }

        throw error;
      }
    }
    return null;
  }

  /**
   * 检查目录是否可以跳过（增量扫描）。
   * 只有叶子目录（没有子目录）且缓存带有完整文件清单时才允许跳过；
   * 旧格式缓存行（没有文件清单）一律重扫，避免跳过目录时丢失作品文件。
   */
  async function getValidCacheEntry(dirPath: string, entries: Dirent[]): Promise<DirectoryCacheEntry | null> {
    const cached = directoryCache.get(dirPath);
    if (!cached || !cached.files) return null;

    const stats = await safeStat(dirPath);
    if (!stats) return null;

    if (stats.mtimeMs !== cached.mtimeMs || entries.length !== cached.fileCount) return null;
    // Old scans may have cached only part of a directory after a read error.
    const files = new Map(cached.files.map((file) => [file.path, file.type]));
    const ignored: string[] = [];
    for (const entry of entries) {
      const entryPath = path.join(dirPath, entry.name);
      const type = classifyMediaFile(entryPath);
      if (!type) ignored.push(entryPath);
      else if (files.get(entryPath) !== type) return null;
    }
    if (cached.files.length !== entries.length - ignored.length) return null;
    for (const ignoredPath of ignored) unclassifiedPaths.push(ignoredPath);
    return cached;
  }

  function restoreCachedFiles(identity: WorkIdentity, cached: DirectoryCacheEntry): void {
    if (!cached.files?.length) return;
    const accumulator = getAccumulator(works, identity);
    accumulator.rootPaths.add(identity.rootPath);
    for (const file of cached.files) {
      const relativePath = identity.workKind === "single_file"
        ? path.basename(file.path)
        : path.relative(identity.rootPath, file.path);
      accumulator.files.push({
        type: file.type,
        path: file.path,
        relativePath,
        sizeBytes: file.sizeBytes,
        modifiedAt: file.modifiedAt,
      });
    }
  }

  async function scanWorkDirectory(identity: WorkIdentity, currentPath: string): Promise<void> {
    if (await stopOrPause()) return;
    const failuresBefore = readFailures;
    visitedDirectories += 1;
    reportProgress("scanning", currentPath);

    const entries = await safeReadDir(currentPath, identity.rootPath);
    if (!entries) return;

    // 增量检查：叶子目录 mtime 和文件数未变时跳过递归，并从缓存恢复文件清单
    const fileEntries = entries.filter((entry) => entry.isFile());
    const hasSubdirectories = entries.some((entry) => entry.isDirectory());
    if (!hasSubdirectories) {
      const cachedEntry = await getValidCacheEntry(currentPath, fileEntries);
      if (cachedEntry) {
        restoreCachedFiles(identity, cachedEntry);
        visitedFiles += fileEntries.length;
        reportProgress("scanning", currentPath);
        return;
      }
    }

    const dirFiles: ScannedFileCacheEntry[] = [];
    let fileCount = 0;
    for (const entry of entries) {
      if (await stopOrPause()) return;
      const entryPath = path.join(currentPath, entry.name);

      if (entry.isDirectory()) {
        await scanWorkDirectory(identity, entryPath);
        continue;
      }

      if (!entry.isFile()) continue;
      visitedFiles += 1;
      fileCount += 1;

      const mediaType = classifyMediaFile(entryPath);
      if (!mediaType) {
        unclassifiedPaths.push(entryPath);
        reportProgress("scanning", entryPath);
        continue;
      }

      if (identity.workKind === "single_file" && mediaType !== "audio" && mediaType !== "video") {
        unclassifiedPaths.push(entryPath);
        reportProgress("scanning", entryPath);
        continue;
      }

      const stats = await safeStat(entryPath);
      if (!stats) continue;

      const workRoot = identity.rootPath;
      const relativePath = identity.workKind === "single_file" ? path.basename(entryPath) : path.relative(workRoot, entryPath);
      const accumulator = getAccumulator(works, identity);
      accumulator.rootPaths.add(workRoot);
      accumulator.files.push({
        type: mediaType,
        path: entryPath,
        relativePath,
        sizeBytes: stats.size,
        modifiedAt: stats.mtime.toISOString(),
      });
      dirFiles.push({
        type: mediaType,
        path: entryPath,
        sizeBytes: stats.size,
        modifiedAt: stats.mtime.toISOString(),
      });
      reportProgress("scanning", entryPath);
    }

    if (stopped || readFailures !== failuresBefore) return;
    // 记录目录缓存
    const dirStats = await safeStat(currentPath);
    if (dirStats) {
      options.onDirectoryScanned?.(currentPath, dirStats.mtimeMs, fileCount, dirFiles);
    }
  }

  async function scanFolderWork(currentPath: string): Promise<void> {
    const identity = createLocalFolderWorkIdentity(currentPath, root);
    const failuresBefore = readFailures;
    await scanWorkDirectory(identity, currentPath);
    if (stopped || readFailures !== failuresBefore) {
      // Both onWork and the returned array can replace an entire DB index.
      works.delete(identity.id);
      return;
    }
    emitWork(identity);
  }

  async function scanDirectoryLevel(currentPath: string, currentDepth: number): Promise<void> {
    if (await stopOrPause()) return;
    visitedDirectories += 1;
    reportProgress("scanning", currentPath);

    const entries = await safeReadDir(currentPath);
    if (!entries) return;
    const containsWorkDirectories = currentDepth === workDirectoryDepth - 1;

    const orderedEntries = [...entries].sort((left, right) => {
      if (left.isFile() !== right.isFile()) return left.isFile() ? -1 : 1;
      return left.name.localeCompare(right.name);
    });
    for (const entry of orderedEntries) {
      if (await stopOrPause()) return;
      const entryPath = path.join(currentPath, entry.name);

      if (entry.isDirectory()) {
        if (containsWorkDirectories) {
          await scanFolderWork(entryPath);
        } else {
          await scanDirectoryLevel(entryPath, currentDepth + 1);
        }
        continue;
      }

      if (!entry.isFile()) continue;
      visitedFiles += 1;
      const mediaType = classifyMediaFile(entryPath);

      if (
        workDirectoryDepth === 1
        && currentDepth === 0
        && (mediaType === "audio" || mediaType === "video")
      ) {
        const stats = await safeStat(entryPath);
        if (!stats) continue;
        const identity = createSingleFileWorkIdentity(root, entryPath);
        const accumulator = getAccumulator(works, identity);
        accumulator.rootPaths.add(identity.rootPath);
        accumulator.files.push({
          type: mediaType,
          path: entryPath,
          relativePath: path.basename(entryPath),
          sizeBytes: stats.size,
          modifiedAt: stats.mtime.toISOString(),
        });
        emitWork(identity);
      } else {
        unclassifiedPaths.push(entryPath);
      }
      reportProgress("scanning", entryPath);
    }
  }

  if (workDirectoryDepth === 0) {
    await scanFolderWork(root);
  } else {
    await scanDirectoryLevel(root, 0);
  }

  reportProgress("completed", null, true);

  return {
    works: [...works.values()].map(createScannedWork),
    unclassifiedPaths: unclassifiedPaths.sort(),
    complete,
    stopped,
  };
}

function getAccumulator(works: Map<string, WorkAccumulator>, identity: WorkIdentity): WorkAccumulator {
  const existing = works.get(identity.id);
  if (existing) return existing;

  const created = {
    identity,
    rootPaths: new Set<string>(),
    files: [],
  };
  works.set(identity.id, created);
  return created;
}

function isVolatileFileSystemError(error: unknown): boolean {
  if (!error || typeof error !== "object" || !("code" in error)) return false;
  return error.code === "ENOENT" || error.code === "ESTALE" || error.code === "EIO";
}

function isRetryableFileSystemError(error: unknown): boolean {
  if (!error || typeof error !== "object" || !("code" in error)) return false;
  return error.code === "ENOENT" || error.code === "ESTALE" || error.code === "EIO";
}

function isMissingFileSystemError(error: unknown): boolean {
  return Boolean(error && typeof error === "object" && "code" in error && error.code === "ENOENT");
}

function retryDelay(attempt: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 25 * (2 ** attempt)));
}

function createScannedWork(work: WorkAccumulator): ScannedWork {
  const files = [...work.files].sort((a, b) => a.relativePath.localeCompare(b.relativePath));
  const imageCandidates: CoverCandidate[] = files
    .filter((file) => file.type === "image")
    .map((file) => ({
      path: file.path,
      relativePath: file.relativePath,
      sizeBytes: file.sizeBytes,
    }));

  return {
    id: work.identity.id,
    sourceType: work.identity.sourceType,
    externalId: work.identity.externalId,
    rjCode: work.identity.rjCode,
    workKind: work.identity.workKind,
    language: work.identity.language,
    creator: work.identity.creator,
    title: work.identity.title,
    rootPaths: [...work.rootPaths].sort(),
    files,
    coverPath: selectCoverPath(imageCandidates),
  };
}
