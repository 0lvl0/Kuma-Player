import path from "node:path";
import { isAllowedKikoeruResourceUrl, isAsmrServerUrl, normalizeAsmrServerUrl } from "../../../shared/kikoeruProvider.js";
import type {
  LibraryRootStatus,
  LibraryRootSummary,
  LibraryRootType,
  LibraryWorkDirectoryDepth,
} from "../../../shared/types.js";
import type { AppDatabase } from "../database.js";

interface LibraryRootRow {
  id: number;
  type: LibraryRootType;
  path: string;
  name: string;
  work_directory_depth: number;
  status: LibraryRootStatus;
  last_scanned_at: string | null;
  last_seen_at: string | null;
  last_error: string | null;
  work_count: number;
}

export interface NetworkMountProfile {
  mountUrl: string;
  mountPath: string;
  relativePath: string;
}

interface CleanupRootRow {
  id: number;
  path: string;
}

interface ActiveRootRow {
  type: LibraryRootType;
  path: string;
}

interface CleanupWorkRow {
  id: number;
  library_root_id: number | null;
  root_paths_json: string;
}

export interface LegacySourceCleanupResult {
  primaryKikoeruRootId: number | null;
  removedRootCount: number;
  removedWorkCount: number;
  removedPlaybackPositionCount: number;
}

const workDeleteBatchSize = 500;

export class LibraryRootsRepository {
  constructor(private readonly db: AppDatabase) {}

  /** Select a route for one catalog without changing the other provider. */
  switchKikoeruSource(serverUrl: string, displayName?: string): number {
    const nextPath = normalizeRemoteRoot(serverUrl);
    const isAsmr = isAsmrServerUrl(nextPath);
    return this.db.transaction(() => {
      let target = this.getByPath(nextPath, "kikoeru");
      if (!target && isAsmr) {
        const saved = (this.db.prepare(`
          SELECT id, path FROM library_roots
          WHERE type = 'kikoeru' AND (status != 'removed' OR preserve_history = 1)
          ORDER BY CASE WHEN status = 'removed' THEN 1 ELSE 0 END, updated_at DESC, id DESC
        `).all() as CleanupRootRow[]).find((root) => isAsmrServerUrl(root.path));
        if (saved) target = this.getById(saved.id);
      }
      if (target && target.type !== "kikoeru") throw new Error("该地址属于其他类型的资料来源，未修改当前来源。");
      const now = new Date().toISOString();
      const previous = this.activeKikoeruSources().filter((root) =>
        root.path !== (target?.path ?? nextPath) && isAsmrServerUrl(root.path) === isAsmr);
      this.retireKikoeruSources(previous, now, true);
      if (target && target.path !== nextPath) {
        this.db.prepare("UPDATE library_roots SET status = 'available' WHERE id = ?").run(target.id);
        this.updateKikoeruAddress(target.id, nextPath);
      }
      const name = normalizeRootName(displayName) ?? target?.name ?? defaultRootName(nextPath, "kikoeru");
      this.db.prepare(`
        INSERT INTO library_roots (type, path, name, status, preserve_history, last_seen_at, created_at, updated_at)
        VALUES ('kikoeru', @nextPath, @name, 'available', 1, @now, @now, @now)
        ON CONFLICT(path) DO UPDATE SET name = excluded.name, status = 'available', preserve_history = 1,
          last_seen_at = excluded.last_seen_at, last_error = NULL, updated_at = excluded.updated_at
      `).run({ nextPath, name, now });
      return this.getByPath(nextPath, "kikoeru")!.id;
    })();
  }

  /** Changing the route to the same NAS must preserve source/work IDs and listening history. */
  updateKikoeruAddress(rootId: number, serverUrl: string): void {
    const nextPath = normalizeRemoteRoot(serverUrl);
    this.db.transaction(() => {
      const root = this.getById(rootId);
      if (!root || root.type !== "kikoeru" || root.status === "removed") throw new Error("Kikoeru 来源不存在。");
      if (root.path === nextPath) return;
      const duplicate = this.getByPath(nextPath, "kikoeru");
      if (duplicate && duplicate.id !== rootId) {
        // Legacy source switching retained removed rows under their UNIQUE path.
        // Reclaim only an unused Kikoeru tombstone; never delete another source's works.
        if (duplicate.type !== "kikoeru" || duplicate.status !== "removed" || duplicate.workCount !== 0) {
          throw new Error("该地址对应的另一资料来源仍在使用或保留有作品，未修改当前来源。");
        }
        this.db.prepare("DELETE FROM library_roots WHERE id = ?").run(duplicate.id);
      }
      const replacePath = (value: string): string => {
        for (const prefix of [root.path, `kikoeru:${root.path}`]) {
          if (value === prefix || value.startsWith(`${prefix}/`) || value.startsWith(`${prefix}?`)) {
            return `${prefix.startsWith("kikoeru:") ? "kikoeru:" : ""}${nextPath}${value.slice(prefix.length)}`;
          }
        }
        return value;
      };
      const workRows = this.db.prepare("SELECT id, cover_path, root_paths_json FROM works WHERE library_root_id = ?").all(rootId) as Array<{
        id: number; cover_path: string | null; root_paths_json: string;
      }>;
      const updateWork = this.db.prepare("UPDATE works SET cover_path = ?, root_paths_json = ? WHERE id = ?");
      for (const work of workRows) {
        updateWork.run(work.cover_path ? replacePath(work.cover_path) : null,
          JSON.stringify(parseRootPaths(work.root_paths_json).map(replacePath)), work.id);
      }
      const mediaRows = this.db.prepare("SELECT id, path FROM media_files WHERE work_id IN (SELECT id FROM works WHERE library_root_id = ?)").all(rootId) as Array<{ id: number; path: string }>;
      const updateMedia = this.db.prepare("UPDATE media_files SET path = ? WHERE id = ?");
      for (const media of mediaRows) updateMedia.run(replacePath(media.path), media.id);
      const positions = this.db.prepare("SELECT file_path FROM playback_positions").all() as Array<{ file_path: string }>;
      const updatePosition = this.db.prepare("UPDATE playback_positions SET file_path = ? WHERE file_path = ?");
      for (const position of positions) {
        const next = replacePath(position.file_path);
        if (next !== position.file_path) updatePosition.run(next, position.file_path);
      }
      this.db.prepare("UPDATE settings SET value_json = ? WHERE key = 'library.rootPath' AND value_json = ?")
        .run(JSON.stringify(nextPath), JSON.stringify(root.path));
      this.db.prepare("UPDATE library_roots SET path = ?, name = ?, updated_at = ? WHERE id = ?")
        .run(nextPath, root.name === new URL(root.path).host ? new URL(nextPath).host : root.name, new Date().toISOString(), rootId);
    })();
  }

  upsertRoot(
    rootPath: string,
    type: LibraryRootType = "local",
    displayName?: string,
    workDirectoryDepth: LibraryWorkDirectoryDepth = 1,
  ): number {
    const resolvedPath = type === "remote" || type === "kikoeru" ? normalizeRemoteRoot(rootPath) : path.resolve(rootPath);
    const now = new Date().toISOString();
    const name = normalizeRootName(displayName) ?? defaultRootName(resolvedPath, type);
    const normalizedWorkDirectoryDepth = normalizeWorkDirectoryDepth(workDirectoryDepth);

    const write = this.db.transaction(() => {
      if (type === "kikoeru") {
        const isAsmr = isAsmrServerUrl(resolvedPath);
        const previous = this.activeKikoeruSources().filter((root) =>
          root.path !== resolvedPath && isAsmrServerUrl(root.path) === isAsmr);
        this.retireKikoeruSources(previous, now);
      } else if (type === "dlsite") {
        this.db
          .prepare(
            `
            UPDATE library_roots
            SET status = 'removed',
                updated_at = @now
            WHERE type = @type
              AND path != @path
              AND status != 'removed'
          `,
          )
          .run({ type, path: resolvedPath, now });
      }

      this.db
        .prepare(
          `
          INSERT INTO library_roots (
            type,
            path,
            name,
            work_directory_depth,
            status,
            last_scanned_at,
            last_seen_at,
            last_error,
            created_at,
            updated_at
          )
          VALUES (@type, @path, @name, @workDirectoryDepth, 'available', @now, @now, NULL, @now, @now)
          ON CONFLICT(path) DO UPDATE SET
            type = excluded.type,
            name = excluded.name,
            preserve_history = CASE WHEN excluded.type IN ('local', 'dlsite') THEN 0 ELSE library_roots.preserve_history END,
            work_directory_depth = excluded.work_directory_depth,
            status = CASE
              WHEN library_roots.status = 'removed' THEN 'available'
              ELSE library_roots.status
            END,
            last_seen_at = CASE
              WHEN library_roots.status = 'removed' THEN excluded.last_seen_at
              ELSE library_roots.last_seen_at
            END,
            last_error = CASE
              WHEN library_roots.status = 'removed' THEN NULL
              ELSE library_roots.last_error
            END,
            updated_at = excluded.updated_at
        `,
        )
        .run({ type, path: resolvedPath, name, workDirectoryDepth: normalizedWorkDirectoryDepth, now });
    });

    write();
    // 新增 remote/kikoeru 来源时清理遗留来源（启动时改为版本门控，见 main.ts）。
    if (type === "kikoeru" || type === "remote") this.cleanupLegacySources();

    const row = this.db.prepare("SELECT id FROM library_roots WHERE path = ?").get(resolvedPath) as
      | { id: number }
      | undefined;
    if (!row) throw new Error(`Failed to upsert library root: ${resolvedPath}`);
    return row.id;
  }

  markScanned(rootId: number): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `
        UPDATE library_roots
        SET status = 'available',
            last_scanned_at = @now,
            last_seen_at = @now,
            last_error = NULL,
            updated_at = @now
        WHERE id = @rootId
      `,
      )
      .run({ rootId, now });
  }

  markAvailable(rootId: number): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `
        UPDATE library_roots
        SET status = 'available',
            last_seen_at = @now,
            last_error = NULL,
            updated_at = @now
        WHERE id = @rootId AND status != 'removed'
      `,
      )
      .run({ rootId, now });
  }

  markUnreachable(rootId: number, reason: string): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `
        UPDATE library_roots
        SET status = 'unreachable',
            last_error = @reason,
            updated_at = @now
        WHERE id = @rootId AND status != 'removed'
      `,
      )
      .run({ rootId, reason, now });
  }

  list(): LibraryRootSummary[] {
    const rows = this.db
      .prepare(
        `
        SELECT
          lr.*,
          COUNT(w.id) AS work_count
        FROM library_roots lr
        LEFT JOIN works w ON w.library_root_id = lr.id
        GROUP BY lr.id
        ORDER BY lr.updated_at DESC, lr.path ASC
      `,
      )
      .all() as LibraryRootRow[];
    return rows.map(rootFromRow);
  }

  listByType(type: LibraryRootType): LibraryRootSummary[] {
    return this.list().filter((root) => root.type === type);
  }

  /** Include retained NAS routes when checking inventory. */
  listNasInventoryRoots(): LibraryRootSummary[] {
    const rows = this.db.prepare(`
      SELECT lr.*, COUNT(w.id) AS work_count FROM library_roots lr
      LEFT JOIN works w ON w.library_root_id = lr.id
      WHERE lr.type IN ('kikoeru', 'remote')
        AND (lr.status != 'removed' OR lr.preserve_history = 1)
      GROUP BY lr.id ORDER BY lr.updated_at DESC, lr.id DESC
    `).all() as LibraryRootRow[];
    return rows.map(rootFromRow).filter((root) => {
      try { return !isAsmrServerUrl(normalizeAsmrServerUrl(root.path)); }
      catch { return false; }
    });
  }

  getById(rootId: number): LibraryRootSummary | null {
    const row = this.db
      .prepare(
        `
        SELECT
          lr.*,
          COUNT(w.id) AS work_count
        FROM library_roots lr
        LEFT JOIN works w ON w.library_root_id = lr.id
        WHERE lr.id = ?
        GROUP BY lr.id
      `,
      )
      .get(rootId) as LibraryRootRow | undefined;
    return row ? rootFromRow(row) : null;
  }

  getByPath(rootPath: string, type: LibraryRootType = "local"): LibraryRootSummary | null {
    const resolvedPath = type === "remote" || type === "kikoeru" ? normalizeRemoteRoot(rootPath) : path.resolve(rootPath);
    const row = this.db
      .prepare(
        `
        SELECT
          lr.*,
          COUNT(w.id) AS work_count
        FROM library_roots lr
        LEFT JOIN works w ON w.library_root_id = lr.id
        WHERE lr.path = ?
        GROUP BY lr.id
      `,
      )
      .get(resolvedPath) as LibraryRootRow | undefined;
    return row ? rootFromRow(row) : null;
  }

  getNetworkMountProfile(rootId: number): NetworkMountProfile | null {
    const row = this.db
      .prepare(
        `
        SELECT network_mount_url, network_mount_path, network_relative_path
        FROM library_roots
        WHERE id = ? AND status != 'removed'
      `,
      )
      .get(rootId) as {
        network_mount_url: string | null;
        network_mount_path: string | null;
        network_relative_path: string | null;
      } | undefined;
    if (!row?.network_mount_url || !row.network_mount_path || row.network_relative_path === null) return null;
    return {
      mountUrl: row.network_mount_url,
      mountPath: row.network_mount_path,
      relativePath: row.network_relative_path,
    };
  }

  saveNetworkMountProfile(rootId: number, profile: NetworkMountProfile): void {
    validateNetworkMountProfile(profile);
    const now = new Date().toISOString();
    this.db
      .prepare(
        `
        UPDATE library_roots
        SET network_mount_url = @mountUrl,
            network_mount_path = @mountPath,
            network_relative_path = @relativePath,
            updated_at = @now
        WHERE id = @rootId AND status != 'removed'
      `,
      )
      .run({ rootId, ...profile, now });
  }

  rebindNetworkRoot(rootId: number, nextRootPath: string, profile: NetworkMountProfile): void {
    validateNetworkMountProfile(profile);
    const root = this.getById(rootId);
    if (!root) throw new Error("资料库来源不存在或已移除。");
    const oldRootPath = path.resolve(root.path);
    const resolvedNextRootPath = path.resolve(nextRootPath);
    if (oldRootPath === resolvedNextRootPath) {
      this.saveNetworkMountProfile(rootId, profile);
      return;
    }

    const conflict = this.db
      .prepare("SELECT id FROM library_roots WHERE path = ? AND id != ?")
      .get(resolvedNextRootPath, rootId) as { id: number } | undefined;
    if (conflict) throw new Error("NAS 重连后的目录已属于另一个资料库来源，未自动合并。");

    this.db.transaction(() => {
      const workRows = this.db
        .prepare("SELECT id, root_paths_json, cover_path FROM works WHERE library_root_id = ?")
        .all(rootId) as Array<{ id: number; root_paths_json: string; cover_path: string | null }>;
      const updateWork = this.db.prepare("UPDATE works SET root_paths_json = ?, cover_path = ? WHERE id = ?");
      for (const work of workRows) {
        const rootPaths = parseRootPaths(work.root_paths_json).map((value) => replacePathPrefix(value, oldRootPath, resolvedNextRootPath));
        const coverPath = work.cover_path
          ? replacePathPrefix(work.cover_path, oldRootPath, resolvedNextRootPath)
          : null;
        updateWork.run(JSON.stringify(rootPaths), coverPath, work.id);
      }

      const mediaRows = this.db
        .prepare(
          `
          SELECT mf.id, mf.path
          FROM media_files mf
          INNER JOIN works w ON w.id = mf.work_id
          WHERE w.library_root_id = ?
        `,
        )
        .all(rootId) as Array<{ id: number; path: string }>;
      const updateMedia = this.db.prepare("UPDATE media_files SET path = ? WHERE id = ?");
      for (const media of mediaRows) {
        updateMedia.run(replacePathPrefix(media.path, oldRootPath, resolvedNextRootPath), media.id);
      }

      const playbackRows = this.db
        .prepare("SELECT file_path, position_ms, duration_ms, updated_at FROM playback_positions")
        .all() as Array<{ file_path: string; position_ms: number; duration_ms: number | null; updated_at: string }>;
      const mergePlayback = this.db.prepare(`
        INSERT INTO playback_positions (file_path, position_ms, duration_ms, updated_at)
        VALUES (@filePath, @positionMs, @durationMs, @updatedAt)
        ON CONFLICT(file_path) DO UPDATE SET
          position_ms = excluded.position_ms,
          duration_ms = excluded.duration_ms,
          updated_at = excluded.updated_at
        WHERE excluded.updated_at > playback_positions.updated_at
      `);
      const deletePlayback = this.db.prepare("DELETE FROM playback_positions WHERE file_path = ?");
      for (const playback of playbackRows) {
        const nextPath = replacePathPrefix(playback.file_path, oldRootPath, resolvedNextRootPath);
        if (nextPath === playback.file_path) continue;
        mergePlayback.run({
          filePath: nextPath,
          positionMs: playback.position_ms,
          durationMs: playback.duration_ms,
          updatedAt: playback.updated_at,
        });
        deletePlayback.run(playback.file_path);
      }

      const scanCacheRows = this.db
        .prepare("SELECT directory_path FROM scan_cache")
        .all() as Array<{ directory_path: string }>;
      const deleteScanCache = this.db.prepare("DELETE FROM scan_cache WHERE directory_path = ?");
      for (const cache of scanCacheRows) {
        if (replacePathPrefix(cache.directory_path, oldRootPath, resolvedNextRootPath) !== cache.directory_path) {
          deleteScanCache.run(cache.directory_path);
        }
      }

      const libraryRootSetting = this.db
        .prepare("SELECT value_json FROM settings WHERE key = 'library.rootPath'")
        .get() as { value_json: string } | undefined;
      const savedRootPath = parseJsonString(libraryRootSetting?.value_json);
      if (savedRootPath) {
        const nextSavedRootPath = replacePathPrefix(savedRootPath, oldRootPath, resolvedNextRootPath);
        if (nextSavedRootPath !== savedRootPath) {
          this.db
            .prepare("UPDATE settings SET value_json = ?, updated_at = ? WHERE key = 'library.rootPath'")
            .run(JSON.stringify(nextSavedRootPath), new Date().toISOString());
        }
      }

      this.db
        .prepare(
          `
          UPDATE library_roots
          SET path = ?,
              network_mount_url = ?,
              network_mount_path = ?,
              network_relative_path = ?,
              updated_at = ?
          WHERE id = ?
        `,
        )
        .run(
          resolvedNextRootPath,
          profile.mountUrl,
          profile.mountPath,
          profile.relativePath,
          new Date().toISOString(),
          rootId,
        );
    })();
  }

  cleanupLegacySources(): LegacySourceCleanupResult {
    const cleanup = this.db.transaction((): LegacySourceCleanupResult => {
      const now = new Date().toISOString();

      this.db
        .prepare(
          `
          UPDATE library_roots
          SET status = 'removed',
              updated_at = @now
          WHERE type = 'remote'
            AND status != 'removed'
        `,
        )
        .run({ now });

      const activeKikoeruRoots = this.activeKikoeruSources();
      const nasRoot = activeKikoeruRoots.find((root) => !isAsmrServerUrl(root.path));
      const asmrRoot = activeKikoeruRoots.find((root) => isAsmrServerUrl(root.path));
      const duplicateKikoeruRoots = activeKikoeruRoots.filter((root) => root.id !== nasRoot?.id && root.id !== asmrRoot?.id);
      this.retireKikoeruSources(duplicateKikoeruRoots, now);

      const removedRoots = this.db
        .prepare("SELECT id, path FROM library_roots WHERE status = 'removed' AND preserve_history = 0")
        .all() as CleanupRootRow[];
      const removedRootIds = new Set(removedRoots.map((root) => root.id));
      const removedRootPaths = removedRoots.map((root) => root.path);
      const retainedRoots = this.db
        .prepare("SELECT type, path FROM library_roots WHERE status != 'removed' OR preserve_history = 1")
        .all() as ActiveRootRow[];

      const libraryRootSetting = this.db
        .prepare("SELECT value_json FROM settings WHERE key = 'library.rootPath'")
        .get() as { value_json: string } | undefined;
      const savedLibraryRoot = parseJsonString(libraryRootSetting?.value_json);
      if (
        savedLibraryRoot &&
        removedRootPaths.some((rootPath) => isSameRoot(savedLibraryRoot, rootPath)) &&
        !retainedRoots.some((root) => isSameRoot(savedLibraryRoot, root.path))
      ) {
        this.db.prepare("DELETE FROM settings WHERE key = 'library.rootPath'").run();
      }

      const workRows = this.db
        .prepare("SELECT id, library_root_id, root_paths_json FROM works")
        .all() as CleanupWorkRow[];
      const orphanMediaRows = this.db
        .prepare(
          `
          SELECT mf.work_id, mf.path
          FROM media_files mf
          INNER JOIN works w ON w.id = mf.work_id
          WHERE w.library_root_id IS NULL
        `,
        )
        .all() as Array<{ work_id: number; path: string }>;
      const orphanMediaPathsByWork = new Map<number, string[]>();
      for (const media of orphanMediaRows) {
        const mediaPaths = orphanMediaPathsByWork.get(media.work_id) ?? [];
        mediaPaths.push(media.path);
        orphanMediaPathsByWork.set(media.work_id, mediaPaths);
      }

      const workIdsToRemove = workRows
        .filter((work) => {
          if (work.library_root_id !== null) {
            return removedRootIds.has(work.library_root_id);
          }

          const rootPaths = parseRootPaths(work.root_paths_json);
          const mediaPaths = orphanMediaPathsByWork.get(work.id) ?? [];
          const candidatePaths = [...rootPaths, ...mediaPaths];
          const belongsToRemovedRoot = candidatePaths.some((candidate) =>
            removedRootPaths.some((rootPath) => isPathWithinRoot(candidate, rootPath)),
          );
          const belongsToActiveRoot = candidatePaths.some((candidate) =>
            retainedRoots.some((root) => isWorkPathWithinActiveRoot(candidate, root)),
          );
          return belongsToRemovedRoot && !belongsToActiveRoot;
        })
        .map((work) => work.id);
      const removedMediaPaths = new Set<string>();

      if (workIdsToRemove.length > 0) {
        this.db.exec(`
          CREATE TEMP TABLE legacy_cleanup_work_ids (
            id INTEGER PRIMARY KEY
          ) WITHOUT ROWID
        `);
        const insertWorkId = this.db.prepare("INSERT INTO legacy_cleanup_work_ids (id) VALUES (?)");
        for (const workId of workIdsToRemove) insertWorkId.run(workId);
        for (const row of this.db
          .prepare("SELECT path FROM media_files WHERE work_id IN (SELECT id FROM legacy_cleanup_work_ids)")
          .all() as Array<{ path: string }>) {
          removedMediaPaths.add(row.path);
        }

        this.db
          .prepare("DELETE FROM subtitle_cues WHERE work_id IN (SELECT id FROM legacy_cleanup_work_ids)")
          .run();
        this.db
          .prepare("DELETE FROM playback_state WHERE work_id IN (SELECT id FROM legacy_cleanup_work_ids)")
          .run();
        this.db
          .prepare(
            `
            DELETE FROM collection_items
            WHERE work_stable_id IN (
              SELECT stable_id
              FROM works
              WHERE id IN (SELECT id FROM legacy_cleanup_work_ids)
            )
          `,
          )
          .run();
        this.db
          .prepare("DELETE FROM media_files WHERE work_id IN (SELECT id FROM legacy_cleanup_work_ids)")
          .run();
        this.db.prepare("DELETE FROM works WHERE id IN (SELECT id FROM legacy_cleanup_work_ids)").run();
        this.db.exec("DROP TABLE legacy_cleanup_work_ids");
      }

      let removedPlaybackPositionCount = 0;
      if (removedRootPaths.length > 0) {
        const retainedMediaPaths = new Set(
          (this.db.prepare("SELECT path FROM media_files").all() as Array<{ path: string }>).map((row) => row.path),
        );
        const playbackPositions = this.db
          .prepare("SELECT file_path FROM playback_positions")
          .all() as Array<{ file_path: string }>;
        const deletePlaybackPosition = this.db.prepare("DELETE FROM playback_positions WHERE file_path = ?");

        for (const position of playbackPositions) {
          const belongsToRemovedRoot = removedRootPaths.some((rootPath) =>
            isPathWithinRoot(position.file_path, rootPath),
          );
          const belongsToActiveSource =
            retainedMediaPaths.has(position.file_path) ||
            retainedRoots.some((root) => isPlaybackPathWithinActiveRoot(position.file_path, root));
          const isKnownRemovedMedia = removedMediaPaths.has(position.file_path);
          if (
            belongsToRemovedRoot &&
            !retainedMediaPaths.has(position.file_path) &&
            (isKnownRemovedMedia || !belongsToActiveSource)
          ) {
            removedPlaybackPositionCount += deletePlaybackPosition.run(position.file_path).changes;
          }
        }
      }

      return {
        primaryKikoeruRootId: activeKikoeruRoots[0]?.id ?? null,
        removedRootCount: removedRoots.length,
        removedWorkCount: workIdsToRemove.length,
        removedPlaybackPositionCount,
      };
    });

    return cleanup();
  }

  private activeKikoeruSources(): CleanupRootRow[] {
    return this.db.prepare(`
      SELECT id, path FROM library_roots
      WHERE type = 'kikoeru' AND status != 'removed'
      ORDER BY CASE WHEN status = 'available' THEN 0 ELSE 1 END, updated_at DESC, id DESC
    `).all() as CleanupRootRow[];
  }

  private retireKikoeruSources(roots: CleanupRootRow[], now: string, preserveHistory = false): void {
    if (roots.length === 0) return;
    const retire = this.db.prepare(`
      UPDATE library_roots SET status = 'removed',
        preserve_history = CASE WHEN @preserveHistory = 1 THEN 1 ELSE preserve_history END,
        updated_at = @now
      WHERE id = @id
    `);
    for (const { id } of roots) retire.run({ id, now, preserveHistory: Number(preserveHistory) });
  }

  reconcileRootIndex(rootId: number, scannedStableIds: string[]): number {
    const keepStableIds = new Set(scannedStableIds);
    return this.db.transaction(() => this.removeRootWorks(rootId, keepStableIds))();
  }

  clearRootIndex(rootId: number): void {
    const now = new Date().toISOString();
    const clear = this.db.transaction(() => {
      this.removeRootWorks(rootId);
      this.db
        .prepare(
          `
          UPDATE library_roots
          SET status = 'removed',
              preserve_history = CASE WHEN type IN ('local', 'dlsite') THEN 1 ELSE 0 END,
              updated_at = @now
          WHERE id = @rootId
        `,
        )
        .run({ rootId, now });
      // The local setting retains the user's spelling while upsertRoot resolves
      // the path (including the drive and native separators on Windows).
      const root = this.db.prepare(`
        SELECT r.type, r.path, s.value_json FROM library_roots r
        JOIN settings s ON s.key = 'library.rootPath' WHERE r.id = ?
      `).get(rootId) as (ActiveRootRow & { value_json: string }) | undefined;
      const saved = parseJsonString(root?.value_json);
      if (root && saved && (saved === root.path ||
        ((root.type === "local" || root.type === "dlsite") && path.resolve(saved) === root.path))) {
        this.db.prepare("DELETE FROM settings WHERE key = 'library.rootPath'").run();
      }
    });

    clear();
  }

  clearPendingMetadataWorks(stableIds: string[]): number {
    const uniqueStableIds = Array.from(new Set(stableIds));
    if (uniqueStableIds.length === 0) return 0;

    const clear = this.db.transaction(() => {
      const rowsToRemove: Array<{ id: number; stable_id: string }> = [];
      for (const stableIdBatch of chunkValues(uniqueStableIds, workDeleteBatchSize)) {
        const placeholders = stableIdBatch.map(() => "?").join(",");
        rowsToRemove.push(...this.db
          .prepare(
          `
          SELECT w.id, w.stable_id
          FROM works w
          LEFT JOIN library_roots lr ON lr.id = w.library_root_id
          WHERE w.stable_id IS NOT NULL
            AND w.stable_id != ''
            AND w.source_type != 'kikoeru'
            AND (w.metadata_json IS NULL OR TRIM(w.metadata_json) = '')
            AND TRIM(COALESCE(w.rj_code, '')) != ''
            AND (w.library_root_id IS NULL OR lr.status != 'removed')
            AND w.stable_id IN (${placeholders})
        `,
          )
          .all(...stableIdBatch) as Array<{ id: number; stable_id: string }>);
      }

      return this.removeWorks(rowsToRemove);
    });

    return clear();
  }

  private removeRootWorks(rootId: number, keepStableIds?: Set<string>): number {
    const workRows = this.db.prepare("SELECT id, stable_id FROM works WHERE library_root_id = ?").all(rootId) as Array<{
      id: number;
      stable_id: string;
    }>;
    const rowsToRemove = keepStableIds
      ? workRows.filter((row) => !keepStableIds.has(row.stable_id))
      : workRows;

    return this.removeWorks(rowsToRemove);
  }

  private removeWorks(rowsToRemove: Array<{ id: number; stable_id: string }>): number {
    // The index is disposable. Keep stable collection memberships and path-based
    // playback positions so re-indexing the same source restores both.
    const workIds = rowsToRemove.map((row) => row.id);

    for (const workIdBatch of chunkValues(workIds, workDeleteBatchSize)) {
      const placeholders = workIdBatch.map(() => "?").join(",");
      this.db.prepare(`DELETE FROM subtitle_cues WHERE work_id IN (${placeholders})`).run(...workIdBatch);
      this.db.prepare(`DELETE FROM playback_state WHERE work_id IN (${placeholders})`).run(...workIdBatch);
      this.db.prepare(`DELETE FROM media_files WHERE work_id IN (${placeholders})`).run(...workIdBatch);
      this.db.prepare(`DELETE FROM works WHERE id IN (${placeholders})`).run(...workIdBatch);
    }

    return rowsToRemove.length;
  }
}

function chunkValues<T>(values: T[], size: number): T[][] {
  const chunks: T[][] = [];
  for (let index = 0; index < values.length; index += size) {
    chunks.push(values.slice(index, index + size));
  }
  return chunks;
}

function normalizeRemoteRoot(rootPath: string): string {
  return new URL(rootPath.trim()).toString().replace(/\/$/, "");
}

function parseRootPaths(value: string): string[] {
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
  } catch {
    return [];
  }
}

function isPathWithinRoot(candidatePath: string, rootPath: string): boolean {
  const candidate = stripKikoeruPrefix(candidatePath.trim());
  const root = stripKikoeruPrefix(rootPath.trim());
  if (!candidate || !root) return false;

  const candidateUrl = parseUrl(candidate);
  const rootUrl = parseUrl(root);
  if (candidateUrl || rootUrl) {
    if (!candidateUrl || !rootUrl || candidateUrl.origin !== rootUrl.origin) return false;
    return isPathnameWithinRoot(candidateUrl.pathname, rootUrl.pathname);
  }

  const resolvedCandidate = path.resolve(candidate);
  const resolvedRoot = path.resolve(root);
  return resolvedCandidate === resolvedRoot || resolvedCandidate.startsWith(`${resolvedRoot}${path.sep}`);
}

function replacePathPrefix(candidatePath: string, oldRootPath: string, nextRootPath: string): string {
  const resolvedCandidate = path.resolve(candidatePath);
  if (resolvedCandidate === oldRootPath) return nextRootPath;
  if (!resolvedCandidate.startsWith(`${oldRootPath}${path.sep}`)) return candidatePath;
  return path.join(nextRootPath, path.relative(oldRootPath, resolvedCandidate));
}

function isPlaybackPathWithinActiveRoot(candidatePath: string, root: ActiveRootRow): boolean {
  if (root.type !== "kikoeru") return isPathWithinRoot(candidatePath, root.path);

  return isAllowedKikoeruResourceUrl(root.path.trim(), stripKikoeruPrefix(candidatePath.trim()));
}

function isWorkPathWithinActiveRoot(candidatePath: string, root: ActiveRootRow): boolean {
  return isPathWithinRoot(candidatePath, root.path);
}

function isSameRoot(left: string, right: string): boolean {
  return isPathWithinRoot(left, right) && isPathWithinRoot(right, left);
}

function parseJsonString(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as unknown;
    return typeof parsed === "string" && parsed.trim() ? parsed : null;
  } catch {
    return null;
  }
}

function validateNetworkMountProfile(profile: NetworkMountProfile): void {
  let parsed: URL;
  try {
    parsed = new URL(profile.mountUrl);
  } catch {
    throw new Error("NAS 自动连接地址无效。");
  }
  if (parsed.protocol !== "smb:" || !parsed.hostname || parsed.password) {
    throw new Error("NAS 自动连接地址必须是无密码的 smb:// 共享地址。");
  }
  if (!path.isAbsolute(profile.mountPath)) throw new Error("NAS 挂载点无效。");
  if (
    path.isAbsolute(profile.relativePath)
    || profile.relativePath.split(/[\\/]+/u).some((segment) => segment === "..")
  ) {
    throw new Error("NAS 资料库相对路径无效。");
  }
}

function parseUrl(value: string): URL | null {
  if (!/^[a-z][a-z\d+.-]*:\/\//i.test(value)) return null;
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

function isPathnameWithinRoot(candidatePathname: string, rootPathname: string): boolean {
  const normalizedCandidate = normalizeUrlPathname(candidatePathname);
  const normalizedRoot = normalizeUrlPathname(rootPathname);
  return (
    normalizedRoot === "/" ||
    normalizedCandidate === normalizedRoot ||
    normalizedCandidate.startsWith(`${normalizedRoot}/`)
  );
}

function normalizeUrlPathname(value: string): string {
  const normalized = value.replace(/\/+$/, "");
  return normalized || "/";
}

function stripKikoeruPrefix(value: string): string {
  return value.startsWith("kikoeru:") ? value.slice("kikoeru:".length) : value;
}

function normalizeRootName(displayName: string | undefined): string | null {
  const normalized = displayName?.trim();
  return normalized ? normalized : null;
}

function defaultRootName(rootPath: string, type: LibraryRootType): string {
  if (type === "remote" || type === "kikoeru") {
    return new URL(rootPath).host;
  }
  return path.basename(rootPath) || rootPath;
}

function normalizeWorkDirectoryDepth(value: number): LibraryWorkDirectoryDepth {
  return value === 0 ? 0 : 1;
}

function rootFromRow(row: LibraryRootRow): LibraryRootSummary {
  return {
    id: row.id,
    type: row.type,
    path: row.path,
    name: row.name,
    workDirectoryDepth: normalizeWorkDirectoryDepth(row.work_directory_depth),
    status: row.status,
    lastScannedAt: row.last_scanned_at,
    lastSeenAt: row.last_seen_at,
    lastError: row.last_error,
    workCount: row.work_count,
  };
}
