import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Dirent, Stats } from "node:fs";
import { expect, test } from "@playwright/test";
import { scanLibrary } from "../../src/main/library/libraryScanner";
import { resolveValidationRoots } from "./readOnlyLibraryValidation";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const defaultFixtureLibraryPath = path.resolve(__dirname, "../fixtures/library");
const mediaExtensions = new Set([".wav", ".mp3", ".m4a", ".flac", ".aac", ".ogg", ".mp4", ".m4v", ".mov", ".jpg", ".jpeg", ".png", ".webp", ".gif", ".srt", ".vtt", ".lrc", ".ass"]);
const audioExtensions = new Set([".wav", ".mp3", ".m4a", ".flac", ".aac", ".ogg"]);
const generatedExtensions = new Set([".db", ".sqlite", ".json", ".log", ".cache"]);
const generatedNames = new Set([".scanner-cache", ".thumbnails", "thumbs.db"]);

interface TreeSnapshot {
  fileCount: number;
  topLevelModifiedAt: Record<string, number>;
  generatedPaths: string[];
  volatilePaths: string[];
  hasRjLayout: boolean;
  hasGenericFolderLayout: boolean;
  hasSingleFileLayout: boolean;
}

test("scans a supplied library path without writing into it", async () => {
  const libraryPath = process.env.READ_ONLY_LIBRARY_PATH ?? defaultFixtureLibraryPath;
  const libraryRoot = path.resolve(libraryPath);
  const validationRoots = resolveValidationRoots(libraryRoot, process.env.READ_ONLY_LIBRARY_SAMPLE_PATHS);

  for (const validationRoot of validationRoots) {
    const before = await snapshotTree(validationRoot);
    const result = await scanLibrary(validationRoot);
    const after = await snapshotTree(validationRoot);

    if (before.volatilePaths.length === 0 && after.volatilePaths.length === 0) {
      expect(after.fileCount).toBe(before.fileCount);
    }
    expect(after.topLevelModifiedAt).toEqual(before.topLevelModifiedAt);
    expect(after.generatedPaths).toEqual(before.generatedPaths);

    if (before.hasRjLayout) {
      expect(result.works.some((work) => work.sourceType === "local" && work.rjCode)).toBe(true);
    }

    if (before.hasGenericFolderLayout) {
      expect(result.works.some((work) => work.sourceType === "local" && work.workKind === "folder" && !work.rjCode)).toBe(true);
    }

    if (before.hasSingleFileLayout) {
      expect(result.works.some((work) => work.sourceType === "local" && work.workKind === "single_file")).toBe(true);
    }
  }
});

async function snapshotTree(root: string): Promise<TreeSnapshot> {
  const entries = await fs.readdir(root, { withFileTypes: true });
  const topLevelModifiedAt: Record<string, number> = {};
  let fileCount = 0;
  const rootIsRjLayout = /^RJ\d{6,}/i.test(path.basename(root));
  let hasRjLayout = rootIsRjLayout;
  let hasGenericFolderLayout = false;
  let hasSingleFileLayout = false;
  const generatedPaths: string[] = [];
  const volatilePaths: string[] = [];

  for (const entry of entries) {
    const entryPath = path.join(root, entry.name);
    const stats = await safeStat(root, entryPath, volatilePaths);
    if (!stats) continue;
    topLevelModifiedAt[entry.name] = Number(stats.mtimeMs);

    if (entry.isFile()) {
      fileCount += 1;
      hasSingleFileLayout ||= !rootIsRjLayout && audioExtensions.has(path.extname(entry.name).toLowerCase());
      if (isGeneratedPath(entryPath)) generatedPaths.push(entryPath);
      continue;
    }

    if (!entry.isDirectory()) continue;

    const folderSummary = await summarizeFolder(root, entryPath, volatilePaths);
    fileCount += folderSummary.fileCount;
    hasRjLayout ||= /^RJ\d{6,}$/i.test(entry.name) && folderSummary.hasMedia;
    hasGenericFolderLayout ||= !rootIsRjLayout && !/^RJ\d{6,}$/i.test(entry.name) && folderSummary.hasMedia;
    generatedPaths.push(...folderSummary.generatedPaths);
  }

  return {
    fileCount,
    topLevelModifiedAt,
    generatedPaths: generatedPaths.sort(),
    volatilePaths: volatilePaths.sort(),
    hasRjLayout,
    hasGenericFolderLayout,
    hasSingleFileLayout,
  };
}

async function summarizeFolder(root: string, folderPath: string, volatilePaths: string[]): Promise<{ fileCount: number; hasMedia: boolean; generatedPaths: string[] }> {
  const entries = await safeReadDir(root, folderPath, volatilePaths);
  if (!entries) return { fileCount: 0, hasMedia: false, generatedPaths: [] };

  let fileCount = 0;
  let hasMedia = false;
  const generatedPaths: string[] = [];

  for (const entry of entries) {
    const entryPath = path.join(folderPath, entry.name);

    if (entry.isDirectory()) {
      const nested = await summarizeFolder(root, entryPath, volatilePaths);
      fileCount += nested.fileCount;
      hasMedia ||= nested.hasMedia;
      generatedPaths.push(...nested.generatedPaths);
      continue;
    }

    if (!entry.isFile()) continue;

    fileCount += 1;
    hasMedia ||= mediaExtensions.has(path.extname(entry.name).toLowerCase());
    if (isGeneratedPath(entryPath)) generatedPaths.push(path.relative(root, entryPath));
  }

  return { fileCount, hasMedia, generatedPaths };
}

async function safeReadDir(root: string, folderPath: string, volatilePaths: string[]): Promise<Dirent[] | null> {
  try {
    return await fs.readdir(folderPath, { withFileTypes: true });
  } catch (error) {
    if (isVolatileFileSystemError(error)) {
      volatilePaths.push(path.relative(root, folderPath));
      return null;
    }
    throw error;
  }
}

async function safeStat(root: string, filePath: string, volatilePaths: string[]): Promise<Stats | null> {
  try {
    return await fs.stat(filePath);
  } catch (error) {
    if (isVolatileFileSystemError(error)) {
      volatilePaths.push(path.relative(root, filePath));
      return null;
    }
    throw error;
  }
}

function isVolatileFileSystemError(error: unknown): boolean {
  if (!error || typeof error !== "object" || !("code" in error)) return false;
  return error.code === "ENOENT" || error.code === "ESTALE" || error.code === "EIO";
}

function isGeneratedPath(filePath: string): boolean {
  const parsed = path.parse(filePath);
  const name = parsed.base.toLowerCase();
  const ext = parsed.ext.toLowerCase();

  return generatedNames.has(name) || generatedExtensions.has(ext) || /thumb|thumbnail/i.test(name);
}
