-- Keep directory grants separate from the audio library and NAS accounts.
-- A numbered work may have one contribution from each selected root.
CREATE TABLE IF NOT EXISTS local_comic_roots (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    path TEXT NOT NULL UNIQUE,
    imported INTEGER NOT NULL DEFAULT 0,
    revision INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS local_comic_works (
    root_id INTEGER NOT NULL REFERENCES local_comic_roots(id) ON DELETE CASCADE,
    work_id TEXT NOT NULL,
    code TEXT,
    title TEXT NOT NULL,
    title_from_metadata INTEGER NOT NULL,
    circle TEXT,
    tags_json TEXT NOT NULL,
    cover TEXT,
    added_at TEXT NOT NULL,
    PRIMARY KEY (root_id,work_id)
);
CREATE INDEX IF NOT EXISTS local_comic_work_lookup ON local_comic_works(work_id);
CREATE INDEX IF NOT EXISTS local_comic_code_lookup ON local_comic_works(code,root_id) WHERE code IS NOT NULL;

-- A grant is valid only as long as this precise file remains indexed.
CREATE TABLE IF NOT EXISTS local_comic_files (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    root_id INTEGER NOT NULL,
    work_id TEXT NOT NULL,
    media_id TEXT NOT NULL,
    path TEXT NOT NULL,
    relative_path TEXT NOT NULL,
    kind TEXT NOT NULL,
    edition TEXT,
    size_bytes INTEGER NOT NULL,
    modified_ms INTEGER NOT NULL,
    revision INTEGER NOT NULL,
    sort_order INTEGER NOT NULL,
    UNIQUE (root_id,work_id,path),
    FOREIGN KEY (root_id,work_id) REFERENCES local_comic_works(root_id,work_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS local_comic_media_lookup ON local_comic_files(work_id,media_id);
