import type { AppDatabase } from "../database.js";
import type { DirectoryCacheEntry, ScannedFileCacheEntry } from "../../library/libraryScanner.js";

export type { DirectoryCacheEntry, ScannedFileCacheEntry } from "../../library/libraryScanner.js";

interface ScanCacheRow {
  directory_path: string;
  mtime_ms: number;
  file_count: number;
  files_json: string | null;
}

const mediaTypes = new Set(["audio", "image", "video", "subtitle"]);

export class ScanCacheRepository {
  constructor(private readonly db: AppDatabase) {}

  get(directoryPath: string): DirectoryCacheEntry | null {
    const row = this.db
      .prepare("SELECT directory_path, mtime_ms, file_count, files_json FROM scan_cache WHERE directory_path = ?")
      .get(directoryPath) as ScanCacheRow | undefined;
    if (!row) return null;
    return {
      mtimeMs: row.mtime_ms,
      fileCount: row.file_count,
      files: parseFilesJson(row.files_json),
    };
  }

  list(): Map<string, DirectoryCacheEntry> {
    const rows = this.db
      .prepare("SELECT directory_path, mtime_ms, file_count, files_json FROM scan_cache")
      .all() as ScanCacheRow[];
    const entries = new Map<string, DirectoryCacheEntry>();
    for (const row of rows) {
      entries.set(row.directory_path, {
        mtimeMs: row.mtime_ms,
        fileCount: row.file_count,
        files: parseFilesJson(row.files_json),
      });
    }
    return entries;
  }

  set(directoryPath: string, mtimeMs: number, fileCount: number, files: ScannedFileCacheEntry[]): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO scan_cache (directory_path, mtime_ms, file_count, files_json, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(directory_path) DO UPDATE SET
           mtime_ms = excluded.mtime_ms,
           file_count = excluded.file_count,
           files_json = excluded.files_json,
           updated_at = excluded.updated_at`,
      )
      .run(directoryPath, mtimeMs, fileCount, JSON.stringify(files), now);
  }

  clear(): void {
    this.db.prepare("DELETE FROM scan_cache").run();
  }
}

function parseFilesJson(value: string | null): ScannedFileCacheEntry[] | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed)) return null;
    const entries: ScannedFileCacheEntry[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") return null;
      const record = item as Record<string, unknown>;
      if (typeof record.path !== "string" || !mediaTypes.has(String(record.type))) return null;
      entries.push({
        type: record.type as ScannedFileCacheEntry["type"],
        path: record.path,
        sizeBytes: typeof record.sizeBytes === "number" ? record.sizeBytes : 0,
        modifiedAt: typeof record.modifiedAt === "string" ? record.modifiedAt : "",
      });
    }
    return entries;
  } catch {
    return null;
  }
}
