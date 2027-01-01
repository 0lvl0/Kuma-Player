-- Application-private index. Stable ids and path-based progress intentionally
-- survive discarding an index, even when its numeric work ids are recycled.
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS library_roots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL CHECK(type IN ('local','dlsite','kikoeru','remote')),
  path TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  depth INTEGER NOT NULL DEFAULT 1,
  asmr INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'available',
  preserve_history INTEGER NOT NULL DEFAULT 1,
  last_scanned_at TEXT,
  last_seen_at TEXT,
  last_error TEXT,
  updated_at TEXT NOT NULL,
  mount_url TEXT, mount_path TEXT
);
-- Private downloads are managed independently from user-picked scan roots.
CREATE TABLE IF NOT EXISTS offline_roots (
  root_id INTEGER PRIMARY KEY REFERENCES library_roots(id) ON DELETE CASCADE
);
-- Keep file counts, last track and progress on the work itself. Opening the
-- library never has to read the file, subtitle or position tables.
CREATE TABLE IF NOT EXISTS works (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  stable_id TEXT UNIQUE NOT NULL,
  root_id INTEGER NOT NULL REFERENCES library_roots(id),
  source_type TEXT NOT NULL,
  work_kind TEXT NOT NULL,
  work_path TEXT NOT NULL,
  language TEXT NOT NULL,
  external_id TEXT, rj_code TEXT, title TEXT, creator TEXT, cover_path TEXT,
  metadata_json TEXT,
  audio_count INTEGER NOT NULL, video_count INTEGER NOT NULL,
  image_count INTEGER NOT NULL, has_subtitles INTEGER NOT NULL,
  last_played_at TEXT, last_track TEXT, progress REAL NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS works_by_root ON works(root_id);
CREATE INDEX IF NOT EXISTS works_by_location ON works(root_id,work_path);
CREATE INDEX IF NOT EXISTS works_by_cover ON works(cover_path);
-- The offline thumbnail belongs to the album, not to the list of user-selected files.
CREATE TABLE IF NOT EXISTS offline_artwork (
  work_id INTEGER PRIMARY KEY REFERENCES works(id) ON DELETE CASCADE,
  name TEXT NOT NULL UNIQUE, size_bytes INTEGER NOT NULL
);
-- Older catalogs acquire these fingerprints on the first verified scan.
-- Leave path spelling and the public stable ids intact.
CREATE TABLE IF NOT EXISTS local_root_identity (
  root_id INTEGER PRIMARY KEY REFERENCES library_roots(id) ON DELETE CASCADE,
  token TEXT NOT NULL, scope TEXT NOT NULL DEFAULT '', cleared INTEGER NOT NULL DEFAULT 0
);
-- An ordinary timeout need not revoke existing playback. An identity
-- mismatch must also block URLs issued before the mount changed.
CREATE TABLE IF NOT EXISTS local_source_conflicts (
  root_id INTEGER PRIMARY KEY REFERENCES library_roots(id) ON DELETE CASCADE
);
CREATE VIEW IF NOT EXISTS readable_local_roots AS
  SELECT id FROM library_roots WHERE type IN ('local','dlsite') AND status!='removed'
    AND id NOT IN (SELECT root_id FROM local_source_conflicts);
CREATE TABLE IF NOT EXISTS local_work_identity (
  work_id INTEGER PRIMARY KEY REFERENCES works(id) ON DELETE CASCADE,
  token TEXT, tracks TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS local_work_by_token ON local_work_identity(token);
-- Only renamed works and collisions need an exception to path-derived IDs.
-- Keep these across index removal just like favorites and collection entries.
CREATE TABLE IF NOT EXISTS local_work_aliases (
  root_id INTEGER NOT NULL REFERENCES library_roots(id) ON DELETE CASCADE,
  location TEXT NOT NULL, stable_id TEXT UNIQUE NOT NULL,
  PRIMARY KEY(root_id,location)
);
CREATE TABLE IF NOT EXISTS media_files (
  work_id INTEGER NOT NULL REFERENCES works(id) ON DELETE CASCADE,
  sort_order INTEGER NOT NULL,
  type TEXT NOT NULL, path TEXT NOT NULL, relative_path TEXT NOT NULL,
  size_bytes INTEGER NOT NULL, duration_ms INTEGER, remote_id TEXT, stream_url TEXT,
  PRIMARY KEY(work_id,sort_order)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS files_by_path ON media_files(path);
CREATE TABLE IF NOT EXISTS playback_positions (
  file_path TEXT PRIMARY KEY, position_ms INTEGER NOT NULL,
  duration_ms INTEGER, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS work_favorites (
  work_stable_id TEXT PRIMARY KEY, remote_summary_json TEXT
);
CREATE TABLE IF NOT EXISTS collections (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS collection_items (
  collection_id INTEGER NOT NULL REFERENCES collections(id) ON DELETE CASCADE,
  work_stable_id TEXT NOT NULL,
  added_at TEXT NOT NULL,
  PRIMARY KEY(collection_id,work_stable_id)
);
CREATE TABLE IF NOT EXISTS directory_cache (
  path TEXT PRIMARY KEY, modified TEXT NOT NULL, files TEXT NOT NULL
);
-- Derived, disposable data. The authoritative file rows and positions are retained.
CREATE TABLE IF NOT EXISTS file_search (
  work_id INTEGER PRIMARY KEY REFERENCES works(id) ON DELETE CASCADE,
  names TEXT NOT NULL,
  digest BLOB
);
