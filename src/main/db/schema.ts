import type { AppDatabase } from "./database.js";
import { isAsmrServerUrl } from "../../shared/kikoeruProvider.js";
import { SettingsRepository } from "./repositories/settingsRepository.js";

const independentKikoeruSourcesKey = "library.independentKikoeruSources";

export function migrate(db: AppDatabase): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS works (
      id INTEGER PRIMARY KEY,
      stable_id TEXT,
      source_type TEXT NOT NULL,
      external_id TEXT,
      work_kind TEXT NOT NULL,
      language TEXT NOT NULL,
      creator TEXT,
      rj_code TEXT,
      title TEXT,
      circle TEXT,
      cover_path TEXT,
      library_root_id INTEGER,
      root_paths_json TEXT NOT NULL,
      last_played_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (library_root_id) REFERENCES library_roots(id)
    );

    CREATE TABLE IF NOT EXISTS media_files (
      id INTEGER PRIMARY KEY,
      work_id INTEGER NOT NULL,
      type TEXT NOT NULL,
      path TEXT NOT NULL,
      relative_path TEXT NOT NULL,
      title TEXT,
      duration_ms INTEGER,
      size_bytes INTEGER,
      modified_at TEXT,
      sort_order INTEGER NOT NULL,
      FOREIGN KEY (work_id) REFERENCES works(id)
    );

    CREATE TABLE IF NOT EXISTS playback_state (
      id INTEGER PRIMARY KEY,
      work_id INTEGER NOT NULL,
      file_id INTEGER NOT NULL,
      position_ms INTEGER NOT NULL,
      duration_ms INTEGER,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (work_id) REFERENCES works(id),
      FOREIGN KEY (file_id) REFERENCES media_files(id)
    );

    CREATE TABLE IF NOT EXISTS playback_positions (
      file_path TEXT PRIMARY KEY,
      position_ms INTEGER NOT NULL,
      duration_ms INTEGER,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS subtitle_cues (
      id INTEGER PRIMARY KEY,
      work_id INTEGER NOT NULL,
      file_id INTEGER NOT NULL,
      start_ms INTEGER NOT NULL,
      end_ms INTEGER NOT NULL,
      source_text TEXT NOT NULL,
      translated_text TEXT,
      edited_text TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (work_id) REFERENCES works(id),
      FOREIGN KEY (file_id) REFERENCES media_files(id)
    );

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS library_roots (
      id INTEGER PRIMARY KEY,
      type TEXT NOT NULL DEFAULT 'local',
      path TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      work_directory_depth INTEGER NOT NULL DEFAULT 1,
      network_mount_url TEXT,
      network_mount_path TEXT,
      network_relative_path TEXT,
      status TEXT NOT NULL,
      preserve_history INTEGER NOT NULL DEFAULT 0,
      last_scanned_at TEXT,
      last_seen_at TEXT,
      last_error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS collections (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS work_favorites (
      work_stable_id TEXT PRIMARY KEY,
      remote_summary_json TEXT
    );

    CREATE TABLE IF NOT EXISTS collection_items (
      collection_id INTEGER NOT NULL,
      work_stable_id TEXT NOT NULL,
      added_at TEXT NOT NULL,
      PRIMARY KEY (collection_id, work_stable_id),
      FOREIGN KEY (collection_id) REFERENCES collections(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_works_source_external ON works(source_type, external_id);
    CREATE INDEX IF NOT EXISTS idx_works_rj_code ON works(rj_code);
    CREATE INDEX IF NOT EXISTS idx_media_files_work_id ON media_files(work_id);
    CREATE INDEX IF NOT EXISTS idx_playback_positions_updated_at ON playback_positions(updated_at);
    CREATE INDEX IF NOT EXISTS idx_subtitle_cues_file_time ON subtitle_cues(file_id, start_ms, end_ms);
    CREATE INDEX IF NOT EXISTS idx_collection_items_work ON collection_items(work_stable_id);
    CREATE TABLE IF NOT EXISTS scan_cache (
      directory_path TEXT PRIMARY KEY,
      mtime_ms INTEGER NOT NULL,
      file_count INTEGER NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS library_revision (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      revision INTEGER NOT NULL DEFAULT 0
    );
    INSERT OR IGNORE INTO library_revision (id, revision) VALUES (1, 0);
  `);

  // 触发器让任何来源的写入都自动递增修订号；读取方据此做全量快照缓存，
  // 避免每次 listWorks 都重新读取并 JSON.parse 全库。
  for (const table of ["works", "media_files", "playback_positions", "library_roots"] as const) {
    for (const operation of ["INSERT", "UPDATE", "DELETE"] as const) {
      db.exec(`
        CREATE TRIGGER IF NOT EXISTS trg_${table}_${operation.toLowerCase()}_revision
        AFTER ${operation} ON ${table}
        BEGIN
          UPDATE library_revision SET revision = revision + 1 WHERE id = 1;
        END;
      `);
    }
  }

  const scanCacheColumns = db.prepare("PRAGMA table_info(scan_cache)").all() as Array<{ name: string }>;
  if (!scanCacheColumns.some((column) => column.name === "files_json")) {
    db.exec("ALTER TABLE scan_cache ADD COLUMN files_json TEXT");
  }

  const workColumns = db.prepare("PRAGMA table_info(works)").all() as Array<{ name: string }>;
  const hasStableId = workColumns.some((column) => column.name === "stable_id");
  if (!hasStableId) {
    db.exec("ALTER TABLE works ADD COLUMN stable_id TEXT");
  }

  db.exec(`
    UPDATE works
    SET stable_id = CASE
      WHEN source_type = 'dlsite' AND COALESCE(external_id, rj_code) IS NOT NULL
        THEN 'dlsite:' || COALESCE(external_id, rj_code)
      WHEN external_id IS NOT NULL
        THEN source_type || ':' || external_id
      ELSE source_type || ':' || id
    END
    WHERE stable_id IS NULL OR stable_id = '';

    CREATE UNIQUE INDEX IF NOT EXISTS idx_works_stable_id ON works(stable_id);
  `);

  // 新增 metadata_json 列
  const workColumnsForMeta = db.prepare("PRAGMA table_info(works)").all() as Array<{ name: string }>;
  const hasMetadataJson = workColumnsForMeta.some((column) => column.name === "metadata_json");
  if (!hasMetadataJson) {
    db.exec("ALTER TABLE works ADD COLUMN metadata_json TEXT");
  }

  const workColumnsForRoot = db.prepare("PRAGMA table_info(works)").all() as Array<{ name: string }>;
  const hasLibraryRootId = workColumnsForRoot.some((column) => column.name === "library_root_id");
  if (!hasLibraryRootId) {
    db.exec("ALTER TABLE works ADD COLUMN library_root_id INTEGER REFERENCES library_roots(id)");
  }

  db.exec("CREATE INDEX IF NOT EXISTS idx_works_library_root_id ON works(library_root_id)");

  const libraryRootColumns = db.prepare("PRAGMA table_info(library_roots)").all() as Array<{ name: string }>;
  const hasLibraryRootType = libraryRootColumns.some((column) => column.name === "type");
  if (!hasLibraryRootType) {
    db.exec("ALTER TABLE library_roots ADD COLUMN type TEXT NOT NULL DEFAULT 'local'");
  }
  if (!libraryRootColumns.some((column) => column.name === "preserve_history")) {
    db.exec("ALTER TABLE library_roots ADD COLUMN preserve_history INTEGER NOT NULL DEFAULT 0");
  }

  const hasWorkDirectoryDepth = libraryRootColumns.some((column) => column.name === "work_directory_depth");
  if (!hasWorkDirectoryDepth) {
    db.exec("ALTER TABLE library_roots ADD COLUMN work_directory_depth INTEGER NOT NULL DEFAULT 1");
    const legacyRoots = db.prepare("SELECT id, path FROM library_roots").all() as Array<{ id: number; path: string }>;
    const markSingleWorkRoot = db.prepare("UPDATE library_roots SET work_directory_depth = 0 WHERE id = ?");
    for (const root of legacyRoots) {
      if (legacyRootWasSingleWork(root.path)) markSingleWorkRoot.run(root.id);
    }
  }
  db.exec("UPDATE library_roots SET work_directory_depth = 1 WHERE work_directory_depth NOT IN (0, 1)");

  const hasNetworkMountUrl = libraryRootColumns.some((column) => column.name === "network_mount_url");
  if (!hasNetworkMountUrl) {
    db.exec("ALTER TABLE library_roots ADD COLUMN network_mount_url TEXT");
  }
  const hasNetworkMountPath = libraryRootColumns.some((column) => column.name === "network_mount_path");
  if (!hasNetworkMountPath) {
    db.exec("ALTER TABLE library_roots ADD COLUMN network_mount_path TEXT");
  }
  const hasNetworkRelativePath = libraryRootColumns.some((column) => column.name === "network_relative_path");
  if (!hasNetworkRelativePath) {
    db.exec("ALTER TABLE library_roots ADD COLUMN network_relative_path TEXT");
  }

  db.exec(`
    CREATE INDEX IF NOT EXISTS idx_library_roots_type_status ON library_roots(type, status);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_library_roots_single_active_dlsite
      ON library_roots(type)
      WHERE type = 'dlsite' AND status != 'removed';
  `);

  restoreIndependentKikoeruSources(db);
}

/** Older versions retired one provider while browsing the other. Restore only the last retained route. */
function restoreIndependentKikoeruSources(db: AppDatabase): void {
  const settings = new SettingsRepository(db);
  if (settings.get(independentKikoeruSourcesKey) === true) return;

  db.transaction(() => {
    const roots = db.prepare(`
      SELECT id, path, status, preserve_history FROM library_roots
      WHERE type = 'kikoeru'
      ORDER BY updated_at DESC, id DESC
    `).all() as Array<{ id: number; path: string; status: string; preserve_history: number }>;
    const restore = db.prepare("UPDATE library_roots SET status = 'unreachable', last_error = NULL WHERE id = ?");
    for (const isAsmr of [false, true]) {
      const matching = roots.filter((root) => isAsmrServerUrl(root.path) === isAsmr);
      if (matching.some((root) => root.status !== "removed")) continue;
      const mostRecent = matching[0];
      if (mostRecent?.preserve_history === 1) restore.run(mostRecent.id);
    }
    settings.set(independentKikoeruSourcesKey, true);
  })();
}

function legacyRootWasSingleWork(rootPath: string): boolean {
  const rootName = rootPath.split(/[\\/]/).filter(Boolean).at(-1) ?? "";
  return /(?:^|[^A-Z0-9])RJ\d{6,}(?:[^0-9]|$)/i.test(rootName);
}
