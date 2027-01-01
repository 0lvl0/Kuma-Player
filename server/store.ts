import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { LibraryIndex, ServerMediaFile, ServerWork } from "./types.js";

// Pre-existing indexes kept video mtimes and the last successful scan, but no per-work addition time.
// For per-work lookups, the type index alone would scan every video in the library.
const legacyComicAddedAt = `MIN(works.scanned_at, COALESCE((
  SELECT MIN(modified_at) FROM media_files INDEXED BY idx_media_files_work_id
  WHERE work_id = works.id AND type = 'video'
), works.scanned_at))`;

interface PreviousComic {
  id: string;
  scanned_at: string;
  added_at: string | null;
  estimated_added_at: string;
}

function comicAddedAt(work: ServerWork, previous: PreviousComic | undefined, lastScan: string, scannedAt: string): string | null {
  if (!work.id.startsWith("voice-comic:")) return null;
  if (previous?.added_at) return previous.added_at;
  const sourceTime = work.sourceCreatedAt;
  if (previous) {
    // A replacement source can be newer than the scan that already contained this work.
    return sourceTime && sourceTime <= previous.scanned_at ? sourceTime : previous.estimated_added_at;
  }
  // A newly discovered work with an archived filesystem date arrived between scans.
  return sourceTime && sourceTime > lastScan && sourceTime <= scannedAt ? sourceTime : scannedAt;
}

export class IndexStore {
  private readonly db: DatabaseSync;

  constructor(dbPath: string) {
    this.db = new DatabaseSync(dbPath);
    // SQLite's built-in lower() only folds ASCII. Keep the catalog's Unicode search semantics.
    this.db.function("kuma_lower", { deterministic: true, directOnly: true }, value => String(value).toLowerCase());
    this.migrate();
  }

  close(): void {
    this.db.close();
  }

  saveIndex(index: LibraryIndex): void {
    const tx = this.db.prepare("DELETE FROM media_files");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const history = this.db.prepare(`
        SELECT id, scanned_at, added_at, COALESCE(added_at, ${legacyComicAddedAt}) AS estimated_added_at
        FROM works WHERE id GLOB 'voice-comic:*' ORDER BY scanned_at DESC
      `).all() as unknown as PreviousComic[];
      const previousComics = new Map(history.map((work) => [work.id, work]));
      const lastScan = history[0]?.scanned_at ?? "";
      tx.run();
      this.db.prepare("DELETE FROM works").run();

      const insertWork = this.db.prepare(`
        INSERT INTO works (
          id, source_type, external_id, rj_code, work_kind, language, creator, title,
          circle, root_path, cover_asset_id, metadata_json, scanned_at, added_at
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const insertFile = this.db.prepare(`
        INSERT INTO media_files (
          id, work_id, type, absolute_path, relative_path, size_bytes, modified_at, media_version
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);

      for (const work of index.works) {
        insertWork.run(
          work.id,
          work.sourceType,
          work.externalId,
          work.rjCode,
          work.workKind,
          work.language,
          work.creator,
          work.title,
          work.circle,
          work.rootPath,
          work.coverAssetId,
          JSON.stringify(work.metadataJson),
          index.scannedAt,
          comicAddedAt(work, previousComics.get(work.id), lastScan, index.scannedAt),
        );
        for (const file of work.files) {
          insertFile.run(file.id, work.id, file.type, file.absolutePath, file.relativePath, file.sizeBytes, file.modifiedAt, file.mediaVersion ?? null);
        }
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  listWorks(options: { limit?: number; cursor?: string; q?: string; type?: string } = {}): { items: ServerWork[]; nextCursor: string | null } {
    const limit = Math.trunc(Math.min(Math.max(options.limit ?? 50, 1), 200));
    if (Number.isNaN(limit)) return { items: [], nextCursor: null };
    const clauses: string[] = [];
    const params: string[] = [];
    if (options.cursor) {
      clauses.push("id > ?");
      params.push(options.cursor);
    }
    if (options.q) {
      clauses.push("instr(kuma_lower(COALESCE(title, '') || ' ' || COALESCE(rj_code, '') || ' ' || id), ?) > 0");
      params.push(options.q.toLowerCase());
    }
    if (options.type) {
      clauses.push(`EXISTS (SELECT 1 FROM media_files INDEXED BY idx_media_files_work_id
        WHERE work_id = works.id AND type = ?)`);
      params.push(options.type);
    }
    // The extra ID signals another page without loading its files or metadata.
    const where = clauses.length ? "WHERE " + clauses.join(" AND ") : "";
    const rows = this.db.prepare(`SELECT id FROM works ${where} ORDER BY id LIMIT ?`)
      .all(...params, limit + 1) as { id: string }[];
    const ids = rows.slice(0, limit).map(row => row.id);
    return { items: this.getWorksWithFiles(ids), nextCursor: rows.length > limit ? ids.at(-1)! : null };
  }

  getWork(id: string): ServerWork | null {
    return this.getWorksWithFiles([id])[0] ?? null;
  }

  getFile(id: string): ServerMediaFile | null {
    const row = this.db
      .prepare("SELECT id, work_id, type, absolute_path, relative_path, size_bytes, modified_at, media_version FROM media_files WHERE id = ?")
      .get(id) as MediaFileRow | undefined;
    return row ? fileFromRow(row) : null;
  }

  summary(): { workCount: number; fileCount: number; scannedAt: string | null } {
    const workCount = this.db.prepare("SELECT COUNT(*) AS count FROM works").get() as { count: number };
    const fileCount = this.db.prepare("SELECT COUNT(*) AS count FROM media_files").get() as { count: number };
    const scan = this.db.prepare("SELECT MAX(scanned_at) AS scanned_at FROM works").get() as { scanned_at: string | null };
    return {
      workCount: workCount.count,
      fileCount: fileCount.count,
      scannedAt: scan.scanned_at,
    };
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS works (
        id TEXT PRIMARY KEY,
        source_type TEXT NOT NULL,
        external_id TEXT,
        rj_code TEXT,
        work_kind TEXT NOT NULL,
        language TEXT NOT NULL,
        creator TEXT,
        title TEXT,
        circle TEXT,
        root_path TEXT NOT NULL,
        cover_asset_id TEXT,
        metadata_json TEXT,
        scanned_at TEXT NOT NULL,
        added_at TEXT
      );

      CREATE TABLE IF NOT EXISTS media_files (
        id TEXT PRIMARY KEY,
        work_id TEXT NOT NULL,
        type TEXT NOT NULL,
        absolute_path TEXT NOT NULL,
        relative_path TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        modified_at TEXT NOT NULL,
        media_version TEXT,
        FOREIGN KEY (work_id) REFERENCES works(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_media_files_work_id ON media_files(work_id);
      CREATE INDEX IF NOT EXISTS idx_media_files_type ON media_files(type);
    `);
    if (!this.db.prepare("PRAGMA table_info(media_files)").all().some((column) => column.name === "media_version")) {
      this.db.exec("ALTER TABLE media_files ADD COLUMN media_version TEXT");
    }
    if (!this.db.prepare("PRAGMA table_info(works)").all().some((column) => column.name === "added_at")) {
      this.db.exec("ALTER TABLE works ADD COLUMN added_at TEXT");
    }
  }

  private getWorksWithFiles(ids: string[]): ServerWork[] {
    if (!ids.length) return [];
    const placeholders = ids.map(() => "?").join(", ");
    const workRows = this.db
      .prepare(
        `
        SELECT id, source_type, external_id, rj_code, work_kind, language, creator, title,
          circle, root_path, cover_asset_id, metadata_json,
          CASE WHEN id GLOB 'voice-comic:*' THEN COALESCE(added_at, ${legacyComicAddedAt}) END AS comic_added_at
        FROM works WHERE id IN (${placeholders})
        ORDER BY id
      `,
      )
      .all(...ids) as unknown as WorkRow[];
    if (!workRows.length) return [];
    const fileRows = this.db
      .prepare(`SELECT id, work_id, type, absolute_path, relative_path, size_bytes, modified_at, media_version
        FROM media_files WHERE work_id IN (${placeholders}) ORDER BY relative_path`)
      .all(...ids) as unknown as MediaFileRow[];
    const filesByWorkId = new Map<string, ServerMediaFile[]>();
    for (const row of fileRows) {
      const files = filesByWorkId.get(row.work_id) ?? [];
      files.push(fileFromRow(row));
      filesByWorkId.set(row.work_id, files);
    }
    return workRows.map((row) => workFromRow(row, filesByWorkId.get(row.id) ?? []));
  }
}

export async function createIndexStore(dataDir: string): Promise<IndexStore> {
  await fs.mkdir(dataDir, { recursive: true });
  return new IndexStore(path.join(dataDir, "index.sqlite"));
}

interface WorkRow {
  id: string;
  source_type: ServerWork["sourceType"];
  external_id: string | null;
  rj_code: string | null;
  work_kind: ServerWork["workKind"];
  language: string;
  creator: string | null;
  title: string | null;
  circle: string | null;
  root_path: string;
  cover_asset_id: string | null;
  metadata_json: string | null;
  comic_added_at: string | null;
}

interface MediaFileRow {
  id: string;
  work_id: string;
  type: ServerMediaFile["type"];
  absolute_path: string;
  relative_path: string;
  size_bytes: number;
  modified_at: string;
  media_version: string | null;
}

function workFromRow(row: WorkRow, files: ServerMediaFile[]): ServerWork {
  const metadata = parseMetadata(row.metadata_json);
  return {
    id: row.id,
    sourceType: row.source_type,
    externalId: row.external_id,
    rjCode: row.rj_code,
    workKind: row.work_kind,
    language: row.language,
    creator: row.creator,
    title: row.title,
    circle: row.circle,
    rootPath: row.root_path,
    coverAssetId: row.cover_asset_id,
    files,
    metadataJson: row.comic_added_at ? { ...metadata, created_at: row.comic_added_at } : metadata,
  };
}

function fileFromRow(row: MediaFileRow): ServerMediaFile {
  return {
    id: row.id,
    workId: row.work_id,
    type: row.type,
    absolutePath: row.absolute_path,
    relativePath: row.relative_path,
    sizeBytes: row.size_bytes,
    modifiedAt: row.modified_at,
    ...(row.media_version ? { mediaVersion: row.media_version } : {}),
  };
}

function parseMetadata(metadataJson: string | null): Record<string, unknown> | null {
  if (!metadataJson) return null;
  try {
    return JSON.parse(metadataJson) as Record<string, unknown> | null;
  } catch {
    return null;
  }
}
