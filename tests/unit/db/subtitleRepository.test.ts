import { describe, expect, it } from "vitest";
import { createInMemoryDatabase } from "../../../src/main/db/database";
import { SubtitleRepository } from "../../../src/main/db/repositories/subtitleRepository";
import { migrate } from "../../../src/main/db/schema";

function createDbWithMediaFile() {
  const db = createInMemoryDatabase();
  migrate(db);
  const now = "2026-06-05T00:00:00.000Z";
  db.prepare(
    `INSERT INTO works (
      id, source_type, external_id, work_kind, language, creator, rj_code,
      title, circle, cover_path, root_paths_json, last_played_at, created_at, updated_at
    ) VALUES (
      1, 'dlsite', 'RJ01000001', 'folder', 'ja', NULL, 'RJ01000001',
      'Work', NULL, NULL, '["/library/RJ01000001"]', NULL, ?, ?
    )`,
  ).run(now, now);
  db.prepare(
    `INSERT INTO media_files (
      id, work_id, type, path, relative_path, title, duration_ms, size_bytes,
      modified_at, sort_order
    ) VALUES (
      2, 1, 'audio', '/library/RJ01000001/track.mp3', 'track.mp3', NULL,
      NULL, 123, NULL, 0
    )`,
  ).run();
  return db;
}

describe("SubtitleRepository", () => {
  it("upserts translated cues without duplicating existing cue rows", () => {
    const db = createDbWithMediaFile();
    const repo = new SubtitleRepository(db);

    repo.upsertMany([
      {
        workId: 1,
        fileId: 2,
        startMs: 1000,
        endMs: 2000,
        sourceText: "こんにちは",
        translatedText: "你好",
        editedText: null,
      },
    ]);
    repo.upsertMany([
      {
        workId: 1,
        fileId: 2,
        startMs: 1000,
        endMs: 2000,
        sourceText: "こんにちは",
        translatedText: "您好",
        editedText: null,
      },
    ]);

    expect(repo.listForFile(2)).toEqual([
      expect.objectContaining({
        workId: 1,
        fileId: 2,
        startMs: 1000,
        endMs: 2000,
        sourceText: "こんにちは",
        translatedText: "您好",
        editedText: null,
      }),
    ]);
  });

  it("does not overwrite manual subtitle edits when refreshing machine translations", () => {
    const db = createDbWithMediaFile();
    const repo = new SubtitleRepository(db);

    repo.upsertMany([
      {
        workId: 1,
        fileId: 2,
        startMs: 1000,
        endMs: 2000,
        sourceText: "こんにちは",
        translatedText: "你好",
        editedText: "手动改译",
      },
    ]);
    repo.upsertMany([
      {
        workId: 1,
        fileId: 2,
        startMs: 1000,
        endMs: 2000,
        sourceText: "こんにちは",
        translatedText: "您好",
        editedText: null,
      },
    ]);

    expect(repo.listForFile(2)[0]).toEqual(
      expect.objectContaining({
        translatedText: "您好",
        editedText: "手动改译",
      }),
    );
  });
});
