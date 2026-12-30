import type { MediaType } from "../../../shared/mediaTypes.js";
import type { LibraryRootType, LibraryWorkSummary, Work } from "../../../shared/types.js";
import type { ScannedFile, ScannedWork } from "../../library/libraryScanner.js";
import {
  createPersistedLocalWorkId,
  normalizeLocalRelativePath,
} from "../../library/workIdentity.js";
import { libraryCard, libraryFiles } from "../../library/workSummary.js";
import type { AppDatabase } from "../database.js";

interface WorkRow {
  id: number;
  stable_id: string;
  library_root_id: number | null;
  source_type: Work["sourceType"];
  external_id: string | null;
  work_kind: Work["workKind"];
  language: string;
  creator: string | null;
  rj_code: string | null;
  title: string | null;
  circle: string | null;
  cover_path: string | null;
  root_paths_json: string;
  last_played_at: string | null;
  last_played_relative_path?: string | null;
  metadata_json: string | null;
}

interface MediaFileRow {
  type: MediaType;
  path: string;
  relative_path: string;
  size_bytes: number | null;
  modified_at: string | null;
  duration_ms: number | null;
}

interface LocalLibraryRootRow {
  id: number;
  path: string;
}

interface ResolvedScannedIdentity {
  stableId: string;
  sourceType: Work["sourceType"];
  externalId: string | null;
  libraryRootPath: string | null;
  normalizedRelativePath: string | null;
}

interface CatalogMetadataUpdate {
  metadata: Record<string, unknown>;
  title: string | null;
  circle: string | null;
  coverPath: string | null;
}

const LEGACY_LOCAL_SOURCE_TYPES = new Set<Work["sourceType"]>([
  "local",
  "dlsite",
  "generic_folder",
  "single_file",
  "manual",
]);

export class WorksRepository {
  constructor(private readonly db: AppDatabase) {}

  list(): Work[] {
    const rows = this.db.prepare("SELECT * FROM works ORDER BY rj_code").all() as WorkRow[];
    return rows.map(workFromRow);
  }

  upsertScannedWork(work: ScannedWork, libraryRootId: number | null = null): string {
    const identity = this.resolveScannedIdentity(work, libraryRootId);
    const { stableId } = identity;
    const now = new Date().toISOString();

    const write = this.db.transaction(() => {
      if (
        libraryRootId !== null
        && identity.libraryRootPath !== null
        && identity.normalizedRelativePath !== null
      ) {
        this.migrateLegacyLocalWork(
          work,
          libraryRootId,
          identity.libraryRootPath,
          identity.normalizedRelativePath,
          stableId,
        );
      }

      this.db
        .prepare(
          `
          INSERT INTO works (
            stable_id,
            source_type,
            external_id,
            work_kind,
            language,
            creator,
            rj_code,
            title,
            circle,
            cover_path,
            library_root_id,
            root_paths_json,
            metadata_json,
            created_at,
            updated_at
          )
          VALUES (@stableId, @sourceType, @externalId, @workKind, @language, @creator, @rjCode, @title, NULL, @coverPath, @libraryRootId, @rootPathsJson, NULL, @now, @now)
          ON CONFLICT(stable_id) DO UPDATE SET
            source_type = excluded.source_type,
            external_id = excluded.external_id,
            work_kind = excluded.work_kind,
            language = excluded.language,
            creator = CASE
              WHEN works.metadata_json IS NOT NULL THEN works.creator
              ELSE excluded.creator
            END,
            rj_code = excluded.rj_code,
            title = CASE
              WHEN works.metadata_json IS NOT NULL THEN works.title
              ELSE excluded.title
            END,
            cover_path = CASE
              WHEN works.metadata_json IS NOT NULL THEN COALESCE(works.cover_path, excluded.cover_path)
              ELSE excluded.cover_path
            END,
            library_root_id = excluded.library_root_id,
            root_paths_json = excluded.root_paths_json,
            updated_at = excluded.updated_at
        `,
        )
        .run({
          stableId,
          sourceType: identity.sourceType,
          externalId: identity.externalId,
          workKind: work.workKind,
          language: work.language,
          creator: work.creator,
          rjCode: work.rjCode,
          title: work.title,
          coverPath: work.coverPath,
          libraryRootId,
          rootPathsJson: JSON.stringify(work.rootPaths),
          now,
        });

      const row = this.db.prepare("SELECT id FROM works WHERE stable_id = ?").get(stableId) as { id: number } | undefined;
      if (!row) {
        throw new Error(`Failed to persist scanned work: ${stableId}`);
      }

      this.db.prepare("DELETE FROM media_files WHERE work_id = ?").run(row.id);
      const insertMediaFile = this.db.prepare(`
        INSERT INTO media_files (
          work_id,
          type,
          path,
          relative_path,
          title,
          duration_ms,
          size_bytes,
          modified_at,
          sort_order
        )
        VALUES (?, ?, ?, ?, NULL, NULL, ?, ?, ?)
      `);

      work.files.forEach((file, index) => {
        insertMediaFile.run(row.id, file.type, file.path, file.relativePath, file.sizeBytes, file.modifiedAt, index);
      });
    });

    write();
    return stableId;
  }

  private resolveScannedIdentity(work: ScannedWork, libraryRootId: number | null): ResolvedScannedIdentity {
    if (work.sourceType !== "local") {
      return {
        stableId: work.id,
        sourceType: work.sourceType,
        externalId: work.externalId,
        libraryRootPath: null,
        normalizedRelativePath: null,
      };
    }

    if (libraryRootId === null) {
      return {
        stableId: work.id,
        sourceType: "local",
        externalId: null,
        libraryRootPath: null,
        normalizedRelativePath: null,
      };
    }

    const root = this.db
      .prepare("SELECT id, path FROM library_roots WHERE id = ?")
      .get(libraryRootId) as LocalLibraryRootRow | undefined;
    if (!root) {
      throw new Error(`资料库根目录不存在: ${libraryRootId}`);
    }

    const workPath = work.rootPaths[0];
    if (!workPath) {
      throw new Error(`本地作品缺少根路径: ${work.id}`);
    }

    const normalizedRelativePath = normalizeLocalRelativePath(root.path, workPath);
    return {
      stableId: createPersistedLocalWorkId(libraryRootId, work.workKind, normalizedRelativePath),
      sourceType: "local",
      externalId: null,
      libraryRootPath: root.path,
      normalizedRelativePath,
    };
  }

  /**
   * A rescan is also the compatibility migration for legacy local identities.
   * A uniquely path-matched row is renamed in place so numeric foreign keys,
   * metadata and collection membership survive the identity change.
   */
  private migrateLegacyLocalWork(
    work: ScannedWork,
    libraryRootId: number,
    libraryRootPath: string,
    normalizedRelativePath: string,
    stableId: string,
  ): void {
    const canonical = this.db.prepare("SELECT id FROM works WHERE stable_id = ?").get(stableId);
    if (canonical) return;

    const rows = this.db
      .prepare(
        `
        SELECT *
        FROM works
        WHERE stable_id != @stableId
          AND (library_root_id = @libraryRootId OR library_root_id IS NULL)
        `,
      )
      .all({ stableId, libraryRootId }) as WorkRow[];

    const candidates = rows.filter((row) => {
      if (!LEGACY_LOCAL_SOURCE_TYPES.has(row.source_type) || row.work_kind !== work.workKind) return false;
      const rootPaths = parseRootPaths(row.root_paths_json);
      if (rootPaths.length !== 1) return false;
      try {
        return normalizeLocalRelativePath(libraryRootPath, rootPaths[0]) === normalizedRelativePath;
      } catch {
        return false;
      }
    });

    if (candidates.length !== 1) return;
    const legacy = candidates[0];
    this.moveCollectionItems(legacy.stable_id, stableId);
    this.db.prepare("UPDATE OR REPLACE work_favorites SET work_stable_id = ? WHERE work_stable_id = ?")
      .run(stableId, legacy.stable_id);
    this.db
      .prepare(
        `
        UPDATE works
        SET stable_id = @stableId,
            source_type = 'local',
            external_id = NULL,
            library_root_id = @libraryRootId
        WHERE id = @id
        `,
      )
      .run({ id: legacy.id, stableId, libraryRootId });
  }

  private moveCollectionItems(previousStableId: string, nextStableId: string): void {
    if (previousStableId === nextStableId) return;
    this.db
      .prepare(
        `
        INSERT OR IGNORE INTO collection_items (collection_id, work_stable_id, added_at)
        SELECT collection_id, @nextStableId, added_at
        FROM collection_items
        WHERE work_stable_id = @previousStableId
        `,
      )
      .run({ previousStableId, nextStableId });
    this.db
      .prepare("DELETE FROM collection_items WHERE work_stable_id = ?")
      .run(previousStableId);
  }

  /**
   * Persists the fully-resolved Kikoeru work at playback time. Remote media
   * URLs deliberately remain the media-file paths so playback_positions can
   * join them without translating between an upstream URL and a local key.
   */
  rememberKikoeruWork(work: LibraryWorkSummary, libraryRootId: number): string {
    if (work.sourceType !== "kikoeru") {
      throw new Error("只能记录 Kikoeru 作品。");
    }

    const root = this.db
      .prepare("SELECT type, path, status FROM library_roots WHERE id = ?")
      .get(libraryRootId) as { type: LibraryRootType; path: string; status: string } | undefined;
    if (!root || root.type !== "kikoeru" || root.status === "removed") {
      throw new Error("Kikoeru 来源不存在、类型不匹配或已被移除。");
    }

    const now = new Date().toISOString();
    const write = this.db.transaction(() => {
      this.db
        .prepare(
          `
          INSERT INTO works (
            stable_id,
            source_type,
            external_id,
            work_kind,
            language,
            creator,
            rj_code,
            title,
            circle,
            cover_path,
            library_root_id,
            root_paths_json,
            last_played_at,
            metadata_json,
            created_at,
            updated_at
          )
          VALUES (
            @stableId,
            'kikoeru',
            @externalId,
            @workKind,
            @language,
            @creator,
            @rjCode,
            @title,
            @circle,
            @coverPath,
            @libraryRootId,
            @rootPathsJson,
            @now,
            @metadataJson,
            @now,
            @now
          )
          ON CONFLICT(stable_id) DO UPDATE SET
            source_type = 'kikoeru',
            external_id = excluded.external_id,
            work_kind = excluded.work_kind,
            language = excluded.language,
            creator = excluded.creator,
            rj_code = excluded.rj_code,
            title = excluded.title,
            circle = excluded.circle,
            cover_path = excluded.cover_path,
            library_root_id = excluded.library_root_id,
            root_paths_json = excluded.root_paths_json,
            last_played_at = excluded.last_played_at,
            metadata_json = excluded.metadata_json,
            updated_at = excluded.updated_at
        `,
        )
        .run({
          stableId: work.id,
          externalId: work.externalId,
          workKind: work.workKind,
          language: work.language,
          creator: work.creator,
          rjCode: work.rjCode,
          title: work.title,
          circle: readMetadataString(work.metadataJson, "circle") ?? work.creator,
          coverPath: work.coverPath,
          libraryRootId,
          rootPathsJson: JSON.stringify([root.path]),
          metadataJson: work.metadataJson ? JSON.stringify(work.metadataJson) : null,
          now,
        });

      const row = this.db.prepare("SELECT id FROM works WHERE stable_id = ?").get(work.id) as { id: number } | undefined;
      if (!row) {
        throw new Error(`Failed to persist Kikoeru work: ${work.id}`);
      }

      this.db.prepare("DELETE FROM subtitle_cues WHERE work_id = ?").run(row.id);
      this.db.prepare("DELETE FROM playback_state WHERE work_id = ?").run(row.id);
      this.db.prepare("DELETE FROM media_files WHERE work_id = ?").run(row.id);
      const insertMediaFile = this.db.prepare(`
        INSERT INTO media_files (
          work_id,
          type,
          path,
          relative_path,
          title,
          duration_ms,
          size_bytes,
          modified_at,
          sort_order
        )
        VALUES (?, ?, ?, ?, NULL, ?, ?, NULL, ?)
      `);

      let sortOrder = 0;
      for (const file of work.mediaFiles) {
        insertMediaFile.run(
          row.id,
          file.type,
          file.path,
          file.relativePath,
          file.durationMs ?? null,
          file.sizeBytes ?? 0,
          sortOrder,
        );
        sortOrder += 1;
      }
      for (const file of work.subtitleFiles) {
        insertMediaFile.run(row.id, "subtitle", file.path, file.relativePath, null, 0, sortOrder);
        sortOrder += 1;
      }
    });

    write();
    return now;
  }

  listScannedWorks(): ScannedWork[] {
    return this.listScannedWorksByAvailability(false);
  }

  listAvailableScannedWorks(): ScannedWork[] {
    return this.listScannedWorksByAvailability(true);
  }

  listAvailableScannedWorksByRootType(rootType: LibraryRootType): ScannedWork[] {
    return this.listScannedWorksByAvailability(true, rootType);
  }

  listLibraryCards(): LibraryWorkSummary[] {
    const stats = this.db.prepare(`
      SELECT work_id, SUM(type = 'audio') AS audioCount, SUM(type = 'video') AS videoCount,
        SUM(type = 'image') AS imageCount, MAX(type = 'subtitle') AS subtitles,
        MAX(type != 'subtitle' AND (path LIKE 'http://%' OR path LIKE 'https://%')) AS remote
      FROM media_files GROUP BY work_id
    `).all() as Array<{ work_id: number; audioCount: number; videoCount: number; imageCount: number;
      subtitles: number; remote: number }>;
    const counts = new Map(stats.map(row => [row.work_id, row]));
    const progress = this.getPlaybackProgressMap();
    return this.workRows(false).map(row =>
      libraryCard(scannedWorkFromRow(row, []), progress.get(row.stable_id), counts.get(row.id)));
  }

  workFiles(stableId: string) {
    const row = this.db.prepare(`
      SELECT w.id FROM works w LEFT JOIN library_roots lr ON lr.id = w.library_root_id
      WHERE w.stable_id = ? AND (w.library_root_id IS NULL OR lr.status != 'removed')
    `).get(stableId) as { id: number } | undefined;
    if (!row) return null;
    return libraryFiles(this.mediaFilesByWorkId([row.id]).get(row.id) ?? []);
  }

  searchMedia(term: string): string[] {
    // SQLite lower() only folds ASCII. Match Unicode and literal %/_ like the renderer.
    const rows = this.db.prepare(`
      SELECT w.stable_id AS id, group_concat(m.relative_path, ' ' ORDER BY m.sort_order, m.relative_path) AS names
      FROM works w JOIN media_files m ON m.work_id = w.id
      LEFT JOIN library_roots lr ON lr.id = w.library_root_id
      WHERE w.stable_id != '' AND (w.library_root_id IS NULL OR lr.status != 'removed')
        AND m.type IN ('audio', 'video', 'image')
      GROUP BY w.id
    `).iterate() as Iterable<{ id: string; names: string }>;
    const ids: string[] = [];
    for (const row of rows) if (row.names.toLowerCase().includes(term)) ids.push(row.id);
    return ids;
  }

  private workRows(onlyAvailableRoots: boolean, rootType?: LibraryRootType): WorkRow[] {
    const statement = this.db.prepare(
      `
        SELECT w.*, (
          SELECT mf.relative_path
          FROM media_files mf JOIN playback_positions pp ON pp.file_path = mf.path
          WHERE mf.work_id = w.id AND mf.type IN ('audio', 'video') AND pp.position_ms > 0
          ORDER BY pp.updated_at DESC, pp.rowid DESC LIMIT 1
        ) AS last_played_relative_path
        FROM works w
        LEFT JOIN library_roots lr ON lr.id = w.library_root_id
        WHERE stable_id IS NOT NULL AND stable_id != ''
          ${onlyAvailableRoots
            ? "AND (w.library_root_id IS NULL OR lr.status = 'available')"
            : "AND (w.library_root_id IS NULL OR lr.status != 'removed')"}
          ${rootType ? "AND (lr.type = @rootType OR (@rootType = 'local' AND w.library_root_id IS NULL))" : ""}
        ORDER BY COALESCE(w.rj_code, w.title, w.stable_id)
      `,
    );
    return (rootType ? statement.all({ rootType }) : statement.all()) as WorkRow[];
  }

  private listScannedWorksByAvailability(onlyAvailableRoots: boolean, rootType?: LibraryRootType): ScannedWork[] {
    const rows = this.workRows(onlyAvailableRoots, rootType);
    const mediaFilesByWorkId = this.mediaFilesByWorkId(rows.map((row) => row.id));
    return rows.map((row) => scannedWorkFromRow(row, mediaFilesByWorkId.get(row.id) ?? []));
  }

  updateMetadataByRjCode(
    rjCode: string,
    data: CatalogMetadataUpdate,
  ): void {
    this.db.prepare(`
      UPDATE works
      SET metadata_json = @metadataJson,
          title = @title,
          circle = @circle,
          cover_path = COALESCE(@coverPath, cover_path),
          updated_at = @now
      WHERE rj_code = @rjCode
    `).run({
      rjCode,
      metadataJson: JSON.stringify(data.metadata),
      title: data.title,
      circle: data.circle,
      coverPath: data.coverPath,
      now: new Date().toISOString(),
    });
  }

  getLocalCatalogTarget(stableId: string, rjCode: string) {
    const row = this.db.prepare(`
      SELECT w.id, w.created_at, w.title, w.metadata_json
      FROM works w LEFT JOIN library_roots lr ON lr.id = w.library_root_id
      WHERE w.stable_id = ? AND w.rj_code = ? AND w.source_type != 'kikoeru'
        AND (w.library_root_id IS NULL OR (lr.type IN ('local', 'dlsite') AND lr.status != 'removed'))
    `).get(stableId, rjCode) as Pick<WorkRow, "id" | "title" | "metadata_json"> & { created_at: string } | undefined;
    if (!row) return null;
    return {
      id: row.id, createdAt: row.created_at, title: row.title,
      metadata: row.metadata_json?.trim() ? JSON.parse(row.metadata_json) as Record<string, unknown> : null,
    };
  }

  updateMetadataByStableId(stableId: string, data: CatalogMetadataUpdate): boolean {
    const result = this.db.prepare(`
      UPDATE works
      SET metadata_json = @metadataJson,
          title = @title,
          circle = @circle,
          cover_path = COALESCE(@coverPath, cover_path),
          updated_at = @now
      WHERE stable_id = @stableId AND source_type != 'kikoeru'
    `).run({
      stableId,
      metadataJson: JSON.stringify(data.metadata),
      title: data.title,
      circle: data.circle,
      coverPath: data.coverPath,
      now: new Date().toISOString(),
    });
    return result.changes === 1;
  }

  getMetadataByRjCode(rjCode: string): Record<string, unknown> | null {
    const row = this.db.prepare("SELECT metadata_json FROM works WHERE rj_code = ?").get(rjCode) as
      | { metadata_json: string | null }
      | undefined;
    if (!row?.metadata_json) return null;
    try {
      return JSON.parse(row.metadata_json) as Record<string, unknown>;
    } catch {
      return null;
    }
  }

  getMetadataByStableId(stableId: string): Record<string, unknown> | null {
    const row = this.db.prepare("SELECT metadata_json FROM works WHERE stable_id = ?").get(stableId) as
      | { metadata_json: string | null }
      | undefined;
    if (!row?.metadata_json) return null;
    try {
      return JSON.parse(row.metadata_json) as Record<string, unknown>;
    } catch {
      return null;
    }
  }

  private mediaFilesByWorkId(workIds: number[]): Map<number, ScannedFile[]> {
    if (workIds.length === 0) return new Map();

    const filesByWorkId = new Map<number, ScannedFile[]>();
    // 分批查询：SQLite 变量数上限为 32766，超大库一次性拼接 IN(...) 会直接报错。
    const batchSize = 500;
    for (let start = 0; start < workIds.length; start += batchSize) {
      const batch = workIds.slice(start, start + batchSize);
      const placeholders = batch.map(() => "?").join(",");
      const rows = this.db
        .prepare(
          `
          SELECT work_id, type, path, relative_path, size_bytes, modified_at, duration_ms
          FROM media_files
          WHERE work_id IN (${placeholders})
          ORDER BY work_id, sort_order, relative_path
        `,
        )
        .all(...batch) as Array<MediaFileRow & { work_id: number }>;

      for (const row of rows) {
        const files = filesByWorkId.get(row.work_id) ?? [];
        files.push(mediaFileFromRow(row));
        filesByWorkId.set(row.work_id, files);
      }
    }
    return filesByWorkId;
  }

  /** 获取每个 work 的播放进度（0-1 百分比，基于 playback_positions 表） */
  getPlaybackProgressMap(stableId?: string): Map<string, number> {
    const result = new Map<string, number>();
    const rows = this.db
      .prepare(
        `
        SELECT
          w.stable_id,
          SUM(MIN(COALESCE(pp.position_ms, 0), COALESCE(NULLIF(pp.duration_ms, 0), mf.duration_ms))) AS total_position,
          SUM(COALESCE(NULLIF(pp.duration_ms, 0), mf.duration_ms)) AS total_duration
        FROM works w
        INNER JOIN media_files mf ON mf.work_id = w.id
        LEFT JOIN playback_positions pp ON pp.file_path = mf.path
        WHERE mf.type IN ('audio', 'video') AND COALESCE(NULLIF(pp.duration_ms, 0), mf.duration_ms) > 0
          AND (w.source_type = 'kikoeru' OR pp.position_ms > 0)
          ${stableId === undefined ? "" : "AND w.stable_id = ?"}
        GROUP BY w.stable_id
        HAVING SUM(pp.position_ms) > 0
      `,
      )
      .all(...(stableId === undefined ? [] : [stableId])) as Array<{ stable_id: string; total_position: number; total_duration: number }>;

    for (const row of rows) {
      result.set(row.stable_id, Math.min(1, row.total_position / row.total_duration));
    }
    return result;
  }

  resolveKikoeruPlaybackPath(workStableId: string, relativePath: string): string | null {
    const row = this.db.prepare(`
      SELECT mf.path FROM media_files mf
      INNER JOIN works w ON w.id = mf.work_id
      INNER JOIN library_roots lr ON lr.id = w.library_root_id
      WHERE w.stable_id = ? AND mf.relative_path = ?
        AND lr.type = 'kikoeru' AND lr.status != 'removed'
        AND mf.type IN ('audio', 'video')
      LIMIT 1
    `).get(workStableId, relativePath) as { path: string } | undefined;
    return row?.path ?? null;
  }

  updateMediaFileDuration(filePath: string, durationMs: number): void {
    this.db
      .prepare("UPDATE media_files SET duration_ms = ? WHERE path = ? AND (duration_ms IS NULL OR duration_ms = 0)")
      .run(durationMs, filePath);
  }

  updateLastPlayedAt(filePath: string): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `
        UPDATE works SET last_played_at = @now, updated_at = @now
        WHERE id = (SELECT work_id FROM media_files WHERE path = @filePath LIMIT 1)
        `,
      )
      .run({ filePath, now });
  }

  updateWorkMetadata(
    stableId: string,
    data: { title?: string; creator?: string; metadataJson?: Record<string, unknown> },
  ): void {
    const now = new Date().toISOString();
    const sets: string[] = ["updated_at = @now"];
    const params: Record<string, unknown> = { stableId, now };

    if (data.title !== undefined) {
      sets.push("title = @title");
      params.title = data.title;
    }
    if (data.creator !== undefined) {
      sets.push("creator = @creator");
      params.creator = data.creator;
    }
    if (data.metadataJson !== undefined) {
      sets.push("metadata_json = @metadataJson");
      params.metadataJson = JSON.stringify(data.metadataJson);
    }

    const result = this.db.prepare(`
      UPDATE works SET ${sets.join(", ")}
      WHERE stable_id = @stableId AND source_type != 'kikoeru'
        AND (library_root_id IS NULL OR library_root_id IN (
          SELECT id FROM library_roots WHERE type IN ('local', 'dlsite') AND status != 'removed'
        ))
    `).run(params);
    if (result.changes !== 1) throw new Error("本地作品不存在或来源已变更，请刷新资料库。");
  }
}

function workFromRow(row: WorkRow): Work {
  return {
    id: row.id,
    sourceType: row.source_type,
    externalId: row.external_id,
    workKind: row.work_kind,
    language: row.language,
    creator: row.creator,
    rjCode: row.rj_code,
    title: row.title,
    circle: row.circle,
    coverPath: row.cover_path,
    rootPaths: JSON.parse(row.root_paths_json) as string[],
    lastPlayedAt: row.last_played_at,
    metadataJson: row.metadata_json ? (JSON.parse(row.metadata_json) as Record<string, unknown>) : null,
  };
}

function scannedWorkFromRow(row: WorkRow, files: ScannedFile[]): ScannedWork {
  return {
    id: row.stable_id,
    sourceType: row.source_type,
    externalId: row.external_id,
    workKind: row.work_kind,
    language: row.language,
    creator: row.creator,
    rjCode: row.rj_code,
    title: row.title,
    rootPaths: JSON.parse(row.root_paths_json) as string[],
    files,
    coverPath: row.cover_path,
    lastPlayedAt: row.last_played_at,
    ...(row.last_played_relative_path ? { lastPlayedRelativePath: row.last_played_relative_path } : {}),
    metadataJson: row.metadata_json ? (JSON.parse(row.metadata_json) as Record<string, unknown>) : null,
  };
}

function readMetadataString(metadata: Record<string, unknown> | null, key: string): string | null {
  const value = metadata?.[key];
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function parseRootPaths(value: string): string[] {
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function mediaFileFromRow(row: MediaFileRow): ScannedFile {
  return {
    type: row.type,
    path: row.path,
    relativePath: row.relative_path,
    sizeBytes: row.size_bytes ?? 0,
    modifiedAt: row.modified_at ?? "",
    durationMs: row.duration_ms,
  };
}
