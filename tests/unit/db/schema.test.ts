import { describe, expect, it } from "vitest";
import { createInMemoryDatabase } from "../../../src/main/db/database";
import { migrate } from "../../../src/main/db/schema";

describe("database schema", () => {
  it("creates all MVP tables", () => {
    const db = createInMemoryDatabase();
    migrate(db);

    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all()
      .map((row: unknown) => (row as { name: string }).name);

    expect(tables).toContain("works");
    expect(tables).toContain("media_files");
    expect(tables).toContain("playback_state");
    expect(tables).toContain("playback_positions");
    expect(tables).toContain("subtitle_cues");
    expect(tables).toContain("settings");
    expect(tables).not.toContain("ai_providers");
    expect(tables).not.toContain("translation_cache");
    expect(tables).toContain("collections");
    expect(tables).toContain("collection_items");
    expect(tables).toContain("library_roots");
  });

  it("creates generic Work metadata columns", () => {
    const db = createInMemoryDatabase();
    migrate(db);

    const columns = db
      .prepare("PRAGMA table_info(works)")
      .all()
      .map((row: unknown) => (row as { name: string }).name);

    expect(columns).toEqual(expect.arrayContaining([
      "source_type",
      "external_id",
      "work_kind",
      "language",
      "creator",
      "rj_code",
      "library_root_id",
    ]));
  });

  it("creates typed library root columns", () => {
    const db = createInMemoryDatabase();
    migrate(db);

    const columns = db
      .prepare("PRAGMA table_info(library_roots)")
      .all()
      .map((row: unknown) => (row as { name: string }).name);

    expect(columns).toEqual(expect.arrayContaining([
      "type",
      "work_directory_depth",
      "network_mount_url",
      "network_mount_path",
      "network_relative_path",
      "status",
      "last_error",
    ]));
  });

  it("migrates existing databases before creating the library root index", () => {
    const db = createInMemoryDatabase();
    db.exec(`
      CREATE TABLE works (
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
        root_paths_json TEXT NOT NULL,
        last_played_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        metadata_json TEXT
      );
    `);

    migrate(db);

    const columns = db
      .prepare("PRAGMA table_info(works)")
      .all()
      .map((row: unknown) => (row as { name: string }).name);
    const indexes = db
      .prepare("PRAGMA index_list(works)")
      .all()
      .map((row: unknown) => (row as { name: string }).name);

    expect(columns).toContain("library_root_id");
    expect(indexes).toContain("idx_works_library_root_id");
  });

  it("migrates existing library roots to local type", () => {
    const db = createInMemoryDatabase();
    db.exec(`
      CREATE TABLE library_roots (
        id INTEGER PRIMARY KEY,
        path TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        status TEXT NOT NULL,
        last_scanned_at TEXT,
        last_seen_at TEXT,
        last_error TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO library_roots (
        path,
        name,
        status,
        created_at,
        updated_at
      )
      VALUES
        ('/old-root', 'old-root', 'available', '2026-06-13T00:00:00.000Z', '2026-06-13T00:00:00.000Z'),
        ('/library/[RJ01000007] old-work', 'old-work', 'available', '2026-06-13T00:00:00.000Z', '2026-06-13T00:00:00.000Z');
    `);

    migrate(db);

    const row = db.prepare("SELECT type, work_directory_depth FROM library_roots WHERE path = ?").get("/old-root") as
      | { type: string; work_directory_depth: number }
      | undefined;

    expect(row?.type).toBe("local");
    expect(row?.work_directory_depth).toBe(1);

    const legacySingleWork = db
      .prepare("SELECT type, work_directory_depth FROM library_roots WHERE path = ?")
      .get("/library/[RJ01000007] old-work") as { type: string; work_directory_depth: number } | undefined;
    expect(legacySingleWork?.type).toBe("local");
    expect(legacySingleWork?.work_directory_depth).toBe(0);
    expect(db.prepare("SELECT preserve_history FROM library_roots WHERE path = ?").pluck().get("/old-root")).toBe(0);
    db.prepare("UPDATE library_roots SET preserve_history = 1 WHERE path = ?").run("/old-root");
    migrate(db);
    expect(db.prepare("SELECT preserve_history FROM library_roots WHERE path = ?").pluck().get("/old-root")).toBe(1);
  });
});
