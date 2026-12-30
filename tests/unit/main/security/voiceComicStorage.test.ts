// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createInMemoryDatabase, type AppDatabase } from "../../../../src/main/db/database";
import { migrate } from "../../../../src/main/db/schema";
import { PlaybackRepository } from "../../../../src/main/db/repositories/playbackRepository";
import { WorksRepository } from "../../../../src/main/db/repositories/worksRepository";
import { LibraryRootsRepository } from "../../../../src/main/db/repositories/libraryRootsRepository";
import { createPlayerHandlers } from "../../../../src/main/ipc/playerHandlers";
import { SqliteVoiceComicStorage, type SavedVoiceComicConfig } from "../../../../src/main/security/voiceComicStorage";
import type { LibraryWorkSummary } from "../../../../src/shared/types";

const sourceA = "source-a";
const sourceB = "source-b";
const timeA = "2026-11-08T01:00:00.000Z";
const timeB = "2026-11-08T02:00:00.000Z";
const timeC = "2026-11-08T03:00:00.000Z";
const config = (sourceId = sourceA): SavedVoiceComicConfig => ({ sourceId, serviceUrl: "http://127.0.0.1:8090", encryptedToken: "encrypted-fixture" });

function work(sourceId = sourceA, code = "RJ01000001"): LibraryWorkSummary {
  const prefix = `voice-comic:${sourceId}:`;
  return {
    id: `${prefix}work:${code}`, sourceType: "manual", externalId: code, rjCode: code,
    workKind: "folder", language: "unknown", creator: "示例社团", title: "示例漫画", coverPath: null,
    rootPaths: [], audioCount: 0, imageCount: 0, videoCount: 2, hasSubtitles: false, progress: 0,
    mediaFiles: ["translated", "original"].map((edition) => ({
      id: `${prefix}media:${code}-${edition}`, type: "video", path: `${prefix}file:${code}-${edition}`,
      relativePath: `${code}/${edition}.mp4`, url: `http://127.0.0.1:8091/media/${code}-${edition}`, durationMs: 100_000,
    })),
    subtitleFiles: [], metadataJson: { provider: "voice-comic", work_name: "示例漫画" },
  };
}

let db: AppDatabase;
let storage: SqliteVoiceComicStorage;
let playback: PlaybackRepository;
beforeEach(() => {
  db = createInMemoryDatabase();
  migrate(db);
  storage = new SqliteVoiceComicStorage(db);
  playback = new PlaybackRepository(db);
});
afterEach(() => db.close());

function savePosition(item: LibraryWorkSummary["mediaFiles"][number], positionMs: number, updatedAt: string, durationMs: number | null = 100_000) {
  playback.save({ filePath: item.path, positionMs, durationMs });
  db.prepare("UPDATE playback_positions SET updated_at = ? WHERE file_path = ?").run(updatedAt, item.path);
}

function oldTables() {
  return ["library_roots", "works", "media_files", "settings"].map((table) => db.prepare(`SELECT * FROM ${table}`).all());
}

describe("SqliteVoiceComicStorage", () => {
  it("creates its own tables and saves one encrypted configuration without changing existing state", () => {
    const legacy = oldTables();
    expect(storage.getConfig()).toBeNull();
    storage.saveConfig(config());
    expect(storage.getConfig()).toEqual(config());
    storage.saveConfig({ ...config(), encryptedToken: "updated-encrypted-fixture" });
    expect(storage.getConfig()?.encryptedToken).toBe("updated-encrypted-fixture");
    expect(db.prepare("SELECT count(*) AS total FROM voice_comic_config").get()).toEqual({ total: 1 });
    expect(oldTables()).toEqual(legacy);
  });

  it("requires the configured source and a playable media in that exact work scope", () => {
    const item = work();
    expect(() => storage.remember(item, item.mediaFiles[0].id!)).toThrow(/尚未配置/);
    storage.saveConfig(config());
    expect(() => storage.remember(work(sourceB), work(sourceB).mediaFiles[0].id!)).toThrow(/不属于/);
    expect(() => storage.remember(item, `${item.id}:absent`)).toThrow(/不可播放/);
    const image = structuredClone(item);
    image.mediaFiles[0].type = "image";
    expect(() => storage.remember(image, image.mediaFiles[0].id!)).toThrow(/不可播放/);
    const foreign = structuredClone(item);
    foreign.mediaFiles[0].path = "kikoeru:root-7:media:old";
    expect(() => storage.remember(foreign, foreign.mediaFiles[0].id!)).toThrow(/不属于/);
    expect(db.prepare("SELECT count(*) AS total FROM voice_comic_history").get()).toEqual({ total: 0 });
  });

  it("isolates histories by source even when both sources have the same RJ", () => {
    storage.saveConfig(config(sourceA));
    const first = work(sourceA);
    storage.remember(first, first.mediaFiles[0].id!, timeA);
    storage.saveConfig(config(sourceB));
    const second = { ...work(sourceB), title: "另一个来源的漫画" };
    storage.remember(second, second.mediaFiles[1].id!, timeB);
    expect(storage.recent(sourceA)).toEqual([]);
    expect(storage.recent(sourceB).map((item) => item.title)).toEqual(["另一个来源的漫画"]);
    storage.saveConfig(config(sourceA));
    expect(storage.recent(sourceA).map((item) => item.title)).toEqual(["示例漫画"]);
    expect(storage.recent(sourceA)[0].metadataJson?.voiceComicLastPlayedMediaId).toBe(first.mediaFiles[0].id);
  });

  it("remembers the selected last edition and restores its earlier saved position", () => {
    storage.saveConfig(config());
    const item = work();
    savePosition(item.mediaFiles[0], 90_000, timeA);
    savePosition(item.mediaFiles[1], 30_000, timeA);
    storage.remember(item, item.mediaFiles[0].id!, timeA);
    expect(storage.remember(item, item.mediaFiles[1].id!, timeB)).toBe(timeB);
    const recent = storage.recent(sourceA)[0];
    expect(recent.progress).toBe(.3);
    expect(recent.lastPlayedAt).toBe(timeB);
    expect(recent.metadataJson).toMatchObject({ voiceComicLastPlayedMediaId: item.mediaFiles[1].id, voiceComicLastPositionMs: 30_000 });
    expect(db.prepare("SELECT count(*) AS total FROM voice_comic_history").get()).toEqual({ total: 1 });
  });

  it("uses newer saves of the selected edition to restore progress and sort recent works", () => {
    storage.saveConfig(config());
    const first = work();
    const second = work(sourceA, "RJ01000002");
    storage.remember(first, first.mediaFiles[0].id!, timeA);
    storage.remember(second, second.mediaFiles[0].id!, timeB);
    savePosition(first.mediaFiles[0], 40_000, timeC, 80_000);
    const recent = storage.recent(sourceA);
    expect(recent.map((item) => item.id)).toEqual([first.id, second.id]);
    expect(recent[0].lastPlayedAt).toBe(timeC);
    expect(recent[0].progress).toBe(.5);
    expect(recent[0].metadataJson).toMatchObject({ voiceComicLastPlayedMediaId: first.mediaFiles[0].id, voiceComicLastPositionMs: 40_000 });
  });

  it("does not switch back when the old edition publishes a late pause or unmount save", () => {
    storage.saveConfig(config());
    const item = work();
    storage.remember(item, item.mediaFiles[0].id!, timeA);
    savePosition(item.mediaFiles[1], 30_000, timeA);
    storage.remember(item, item.mediaFiles[1].id!, timeB);
    savePosition(item.mediaFiles[0], 90_000, timeC);
    const recent = storage.recent(sourceA)[0];
    expect(recent.progress).toBe(.3);
    expect(recent.lastPlayedAt).toBe(timeB);
    expect(recent.metadataJson).toMatchObject({ voiceComicLastPlayedMediaId: item.mediaFiles[1].id, voiceComicLastPositionMs: 30_000 });
  });

  it("falls back to an available edition only when the remembered edition is absent from the live catalog", () => {
    storage.saveConfig(config());
    const item = work();
    storage.remember(item, item.mediaFiles[1].id!, timeB);
    savePosition(item.mediaFiles[0], 20_000, timeC);
    const fresh = { ...item, mediaFiles: [item.mediaFiles[0]] };
    const merged = storage.mergeHistory([fresh], sourceA)[0];
    expect(merged.progress).toBe(.2);
    expect(merged.metadataJson?.voiceComicLastPlayedMediaId).toBe(item.mediaFiles[0].id);
  });

  it("reuses the existing player save handler with namespaced paths while leaving same-RJ old works untouched", () => {
    const roots = new LibraryRootsRepository(db);
    const rootId = roots.upsertRoot("/legacy/library", "local");
    const works = new WorksRepository(db);
    works.upsertScannedWork({
      id: "dlsite:RJ01000001", sourceType: "dlsite", externalId: "RJ01000001", rjCode: "RJ01000001",
      workKind: "folder", language: "ja", creator: "原音声社团", title: "原音声标题", rootPaths: ["/legacy/library/RJ01000001"],
      coverPath: null, files: [{ type: "audio", path: "/legacy/library/RJ01000001/audio.mp3", relativePath: "audio.mp3", sizeBytes: 1, modifiedAt: timeA }],
    }, rootId);
    const before = oldTables();
    storage.saveConfig(config());
    const item = work();
    storage.remember(item, item.mediaFiles[0].id!, "2020-01-01T00:00:00.000Z");
    const handler = createPlayerHandlers({ repository: playback, worksRepository: works, rootsRepository: roots });
    expect(handler.savePlaybackState({ filePath: item.mediaFiles[0].path, positionMs: 40_000, durationMs: 100_000 })).toEqual({ ok: true });
    expect(storage.recent(sourceA)[0].progress).toBe(.4);
    expect(oldTables()).toEqual(before);
  });

  it("merges history onto fresh works without mutating either the incoming snapshot or live catalog", () => {
    storage.saveConfig(config());
    const item = work();
    const beforeRemember = structuredClone(item);
    storage.remember(item, item.mediaFiles[1].id!, timeA);
    expect(item).toEqual(beforeRemember);
    savePosition(item.mediaFiles[1], 25_000, timeB);
    const fresh = { ...structuredClone(item), title: "实时更新的标题" };
    const unplayed = { ...work(sourceA, "RJ01000002"), progress: .8, lastPlayedAt: timeC };
    const input = [fresh, unplayed];
    const beforeMerge = structuredClone(input);
    const result = storage.mergeHistory(input, sourceA);
    expect(result[0]).toMatchObject({ title: "实时更新的标题", progress: .25, lastPlayedAt: timeB });
    expect(result[1]).toMatchObject({ progress: 0, lastPlayedAt: null });
    expect(input).toEqual(beforeMerge);
    result[0].mediaFiles[0].url = "changed-result-only";
    expect(input).toEqual(beforeMerge);
  });

  it("keeps credentials outside snapshots and rejects credential-bearing resource URLs", () => {
    storage.saveConfig(config());
    const item = work();
    item.metadataJson = { ...item.metadataJson, nested: { api_token: "snapshot-secret-fixture", caption: "keep" } };
    storage.remember(item, item.mediaFiles[0].id!, timeA);
    const row = db.prepare("SELECT snapshot_json FROM voice_comic_history").get() as { snapshot_json: string };
    expect(row.snapshot_json).not.toContain("snapshot-secret-fixture");
    expect(row.snapshot_json).not.toContain(config().encryptedToken);
    expect(item.metadataJson.nested).toEqual({ api_token: "snapshot-secret-fixture", caption: "keep" });
    const unsafe = work();
    unsafe.mediaFiles[0].url = "https://example.test/video?token=fixture";
    expect(() => storage.remember(unsafe, unsafe.mediaFiles[0].id!)).toThrow(/凭据/);
  });

  it("skips malformed stored snapshots without touching legacy data", () => {
    storage.saveConfig(config());
    const item = work();
    storage.remember(item, item.mediaFiles[0].id!, timeA);
    db.prepare("UPDATE voice_comic_history SET snapshot_json = ?").run("{broken");
    expect(storage.recent(sourceA)).toEqual([]);
  });
});
