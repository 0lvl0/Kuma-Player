import { describe, expect, it } from "vitest";
import { createInMemoryDatabase } from "../../../src/main/db/database";
import { WorksRepository } from "../../../src/main/db/repositories/worksRepository";
import { LibraryRootsRepository } from "../../../src/main/db/repositories/libraryRootsRepository";
import { PlaybackRepository } from "../../../src/main/db/repositories/playbackRepository";
import { migrate } from "../../../src/main/db/schema";
import type { ScannedWork } from "../../../src/main/library/libraryScanner";
import { mapScannedWorksToSummaries } from "../../../src/main/library/workSummary";
import type { LibraryWorkSummary } from "../../../src/shared/types";
import { createPlayerHandlers } from "../../../src/main/ipc/playerHandlers";

const scannedWork: ScannedWork = {
  id: "local:folder:RJ01000001",
  sourceType: "local",
  externalId: null,
  rjCode: "RJ01000001",
  workKind: "folder",
  language: "ja",
  creator: null,
  title: "RJ01000001",
  rootPaths: ["/library/RJ01000001"],
  coverPath: "/library/RJ01000001/cover.jpg",
  files: [
    {
      type: "audio",
      path: "/library/RJ01000001/track.mp3",
      relativePath: "track.mp3",
      sizeBytes: 123,
      modifiedAt: "2026-06-05T00:00:00.000Z",
    },
    {
      type: "image",
      path: "/library/RJ01000001/cover.jpg",
      relativePath: "cover.jpg",
      sizeBytes: 456,
      modifiedAt: "2026-06-05T00:00:00.000Z",
    },
  ],
};

describe("WorksRepository", () => {
  it("从本地作品旧的文件进度中取最近播放的轨道，忽略未开始的文件", () => {
    const db = createInMemoryDatabase();
    try {
      migrate(db);
      const repo = new WorksRepository(db);
      const files = ["01.wav", "02.wav", "03.wav"].map(name => ({
        ...scannedWork.files[0], path: "/library/RJ01000001/" + name, relativePath: name,
      }));
      repo.upsertScannedWork({ ...scannedWork, files }, new LibraryRootsRepository(db).upsertRoot("/library", "local"));
      const playback = new PlaybackRepository(db);
      files.forEach((file, i) => playback.save({ filePath: file.path, durationMs: 9000, positionMs: [6000, 500, 0][i] }));
      expect(mapScannedWorksToSummaries(repo.listScannedWorks())[0].lastPlayedRelativePath).toBe("02.wav");
    } finally {
      db.close();
    }
  });

  it("saves late playback state to the migrated route and can switch back without a path conflict", () => {
    const db = createInMemoryDatabase();
    try {
      migrate(db);
      const roots = new LibraryRootsRepository(db);
      const oldUrl = "http://original.test";
      const nextUrl = "https://current.test";
      const rootId = roots.upsertRoot(oldUrl, "kikoeru");
      const workId = `kikoeru:root-${rootId}:42`;
      const repo = new WorksRepository(db);
      const playback = new PlaybackRepository(db);
      repo.upsertScannedWork({
        ...scannedWork, id: workId, sourceType: "kikoeru", rootPaths: [oldUrl], coverPath: null,
        files: [{ ...scannedWork.files[0], path: `${oldUrl}/track.mp3`, relativePath: "track.mp3" }],
      }, rootId);
      playback.save({ filePath: `${oldUrl}/track.mp3`, positionMs: 12400, durationMs: 120000 });
      roots.updateKikoeruAddress(rootId, nextUrl);
      expect(repo.resolveKikoeruPlaybackPath(workId, "track.mp3")).toBe(`${nextUrl}/track.mp3`);
      const handlers = createPlayerHandlers({ repository: playback, worksRepository: repo });

      expect(handlers.savePlaybackState({
        filePath: `${oldUrl}/track.mp3`, workId, relativePath: "track.mp3", positionMs: 27400, durationMs: 120000,
      })).toEqual({ ok: true, progress: 27400 / 120000 });
      expect(playback.get(`${oldUrl}/track.mp3`)).toBeNull();
      expect(playback.get(`${nextUrl}/track.mp3`)?.positionMs).toBe(27400);
      expect(() => roots.updateKikoeruAddress(rootId, oldUrl)).not.toThrow();
      expect(playback.get(`${oldUrl}/track.mp3`)?.positionMs).toBe(27400);
      expect(playback.get(`${nextUrl}/track.mp3`)).toBeNull();

      expect(repo.resolveKikoeruPlaybackPath(workId, "unknown.mp3")).toBeNull();
      db.prepare("UPDATE library_roots SET status = 'removed' WHERE id = ?").run(rootId);
      expect(repo.resolveKikoeruPlaybackPath(workId, "track.mp3")).toBeNull();
      expect(handlers.savePlaybackState({
        filePath: `${nextUrl}/track.mp3`, workId, relativePath: "track.mp3", positionMs: 35000, durationMs: 120000,
      })).toEqual({ ok: false });
      expect(playback.get(`${nextUrl}/track.mp3`)).toBeNull();
    } finally {
      db.close();
    }
  });

  it("upserts scanned works and their media files for later reuse", () => {
    const db = createInMemoryDatabase();
    migrate(db);
    const rootId = new LibraryRootsRepository(db).upsertRoot("/library", "local");
    const repo = new WorksRepository(db);
    const stableId = `local:root-${rootId}:folder:RJ01000001`;

    repo.upsertScannedWork(scannedWork, rootId);
    repo.upsertScannedWork({
      ...scannedWork,
      title: "Updated RJ01000001",
      files: scannedWork.files.slice(0, 1),
    }, rootId);

    expect(repo.listScannedWorks()).toEqual([
      expect.objectContaining({
        id: stableId,
        sourceType: "local",
        externalId: null,
        title: "Updated RJ01000001",
        files: [
          expect.objectContaining({
            type: "audio",
            path: "/library/RJ01000001/track.mp3",
          }),
        ],
      }),
    ]);
  });

  it("相同作品 ID 出现在不同本地来源时分别保存", () => {
    const db = createInMemoryDatabase();
    migrate(db);
    const roots = new LibraryRootsRepository(db);
    const firstRootId = roots.upsertRoot("/library-a", "local");
    const secondRootId = roots.upsertRoot("/library-b", "local");
    const repo = new WorksRepository(db);
    const firstWork = moveScannedWork(scannedWork, "/library", "/library-a");
    const secondWork = moveScannedWork(scannedWork, "/library", "/library-b");

    const firstId = repo.upsertScannedWork(firstWork, firstRootId);
    const secondId = repo.upsertScannedWork({
      ...secondWork,
      title: "第二来源中的同 RJ 作品",
    }, secondRootId);

    expect(firstId).toBe(`local:root-${firstRootId}:folder:RJ01000001`);
    expect(secondId).toBe(`local:root-${secondRootId}:folder:RJ01000001`);
    expect(repo.listScannedWorks().map((work) => work.id).sort()).toEqual([firstId, secondId].sort());
  });

  it("同一根目录的同 RJ 文件夹按相对路径分别保存", () => {
    const db = createInMemoryDatabase();
    migrate(db);
    const rootId = new LibraryRootsRepository(db).upsertRoot("/library", "local");
    const repo = new WorksRepository(db);
    const first = renameScannedWork(scannedWork, "RJ01000007-中文版");
    const second = renameScannedWork(scannedWork, "[RJ01000007]日文版");

    const secondId = repo.upsertScannedWork(second, rootId);
    const firstId = repo.upsertScannedWork(first, rootId);

    expect(firstId).toBe(`local:root-${rootId}:folder:${encodeURIComponent("RJ01000007-中文版")}`);
    expect(secondId).toBe(`local:root-${rootId}:folder:${encodeURIComponent("[RJ01000007]日文版")}`);
    expect(repo.listScannedWorks()).toHaveLength(2);
  });

  it("重扫时原地迁移唯一路径匹配的旧作品并保留收藏和元数据", () => {
    const db = createInMemoryDatabase();
    migrate(db);
    const rootId = new LibraryRootsRepository(db).upsertRoot("/library", "local");
    const repo = new WorksRepository(db);
    const legacyStableId = "dlsite:RJ01000001";
    const legacyWork: ScannedWork = {
      ...scannedWork,
      id: legacyStableId,
      sourceType: "dlsite",
      externalId: "RJ01000001",
    };
    repo.upsertScannedWork(legacyWork, rootId);
    repo.updateMetadataByRjCode("RJ01000001", {
      metadata: { provider: "dlsite", productId: "RJ01000001" },
      title: "旧元数据标题",
      circle: "旧社团",
      coverPath: null,
    });
    db.prepare("INSERT INTO collections (id, name, created_at, updated_at) VALUES (1, '收藏', 'now', 'now')").run();
    db.prepare(
      "INSERT INTO collection_items (collection_id, work_stable_id, added_at) VALUES (1, ?, 'now')",
    ).run(legacyStableId);
    const before = db.prepare("SELECT id FROM works WHERE stable_id = ?").get(legacyStableId) as { id: number };

    const canonicalId = repo.upsertScannedWork(scannedWork, rootId);
    const after = db.prepare(
      "SELECT id, source_type, external_id FROM works WHERE stable_id = ?",
    ).get(canonicalId) as { id: number; source_type: string; external_id: string | null };
    const collectionItem = db.prepare(
      "SELECT work_stable_id FROM collection_items WHERE collection_id = 1",
    ).get() as { work_stable_id: string };

    expect(after).toEqual({ id: before.id, source_type: "local", external_id: null });
    expect(collectionItem.work_stable_id).toBe(canonicalId);
    expect(repo.getMetadataByStableId(canonicalId)).toEqual({ provider: "dlsite", productId: "RJ01000001" });
    expect(repo.list().find((work) => work.id === before.id)).toEqual(expect.objectContaining({
      title: "旧元数据标题",
      circle: "旧社团",
    }));
    expect(db.prepare("SELECT COUNT(*) AS count FROM works").get()).toEqual({ count: 1 });
  });

  it("按 stableId 只更新同 RJ 作品中的指定一部", () => {
    const db = createInMemoryDatabase();
    migrate(db);
    const rootId = new LibraryRootsRepository(db).upsertRoot("/library", "local");
    const repo = new WorksRepository(db);
    const firstId = repo.upsertScannedWork(renameScannedWork(scannedWork, "RJ01000007-中文版"), rootId);
    const secondId = repo.upsertScannedWork(renameScannedWork(scannedWork, "[RJ01000007]日文版"), rootId);

    repo.updateMetadataByStableId(firstId, {
      metadata: { provider: "dlsite", productId: "RJ01000007" },
      title: "仅更新第一部",
      circle: "测试社团",
      coverPath: null,
    });

    expect(repo.getMetadataByStableId(firstId)).toEqual({ provider: "dlsite", productId: "RJ01000007" });
    expect(repo.getMetadataByStableId(secondId)).toBeNull();
  });

  it("persists resolved Kikoeru URLs so playback progress joins into recent works", () => {
    const db = createInMemoryDatabase();
    migrate(db);
    const roots = new LibraryRootsRepository(db);
    const rootId = roots.upsertRoot("http://192.0.2.20:8080", "kikoeru", "Kikoeru");
    const repo = new WorksRepository(db);
    const mediaUrl = "http://192.0.2.20:8080/api/media/audio-hash?token=test";
    const subtitleUrl = "http://192.0.2.20:8080/api/media/subtitle-hash?token=test";
    const work: LibraryWorkSummary = {
      id: `kikoeru:root-${rootId}:1234567`,
      sourceType: "kikoeru",
      externalId: "1234567",
      rjCode: null,
      workKind: "folder",
      language: "ja",
      creator: "桜色ピアノ",
      title: "Kikoeru work",
      coverPath: "http://192.0.2.20:8080/api/cover/1234567?token=test",
      rootPaths: ["http://192.0.2.20:8080"],
      audioCount: 1,
      imageCount: 0,
      videoCount: 0,
      hasSubtitles: true,
      progress: 0,
      mediaFiles: [
        {
          type: "audio",
          path: mediaUrl,
          relativePath: "01_WAV/track.wav",
          url: mediaUrl,
          durationMs: 120_000,
          sizeBytes: 42,
        },
      ],
      subtitleFiles: [
        {
          path: subtitleUrl,
          relativePath: "01_WAV/track.srt",
          url: subtitleUrl,
        },
      ],
      metadataJson: {
        provider: "kikoeru",
        kikoeruWorkId: "1234567",
        circle: "桜色ピアノ",
        genres: ["テスト"],
      },
    };

    const lastPlayedAt = repo.rememberKikoeruWork(work, rootId);
    new PlaybackRepository(db).save({ filePath: mediaUrl, positionMs: 30_000, durationMs: 120_000 });

    const persisted = repo.listAvailableScannedWorksByRootType("kikoeru");
    expect(persisted).toEqual([
      expect.objectContaining({
        id: `kikoeru:root-${rootId}:1234567`,
        sourceType: "kikoeru",
        rootPaths: ["http://192.0.2.20:8080"],
        lastPlayedAt,
        metadataJson: expect.objectContaining({ provider: "kikoeru", kikoeruWorkId: "1234567" }),
        files: [
          expect.objectContaining({ type: "audio", path: mediaUrl, durationMs: 120_000 }),
          expect.objectContaining({ type: "subtitle", path: subtitleUrl }),
        ],
      }),
    ]);

    expect(repo.getPlaybackProgressMap().get(work.id)).toBe(0.25);
    expect(repo.getPlaybackProgressMap(work.id).get(work.id)).toBe(0.25);
    expect(repo.getPlaybackProgressMap("kikoeru:root-other:1234567").size).toBe(0);
    expect(mapScannedWorksToSummaries(persisted, repo.getPlaybackProgressMap())).toEqual([
      expect.objectContaining({
        id: work.id,
        progress: 0.25,
        lastPlayedRelativePath: "01_WAV/track.wav",
        lastPlayedAt,
        mediaFiles: [expect.objectContaining({ path: mediaUrl, url: mediaUrl, durationMs: 120_000 })],
      }),
    ]);
    const second = { ...work.mediaFiles[0], path: mediaUrl + "-2", url: mediaUrl + "-2", relativePath: "02_WAV/track.wav" };
    repo.rememberKikoeruWork({ ...work, mediaFiles: [...work.mediaFiles, second] }, rootId);
    expect(repo.getPlaybackProgressMap(work.id).get(work.id)).toBe(30_000 / 240_000);
    new PlaybackRepository(db).save({ filePath: second.path, positionMs: 40_000, durationMs: null });
    expect(repo.listScannedWorks()[0].lastPlayedRelativePath).toBe(second.relativePath);
    expect(repo.getPlaybackProgressMap(work.id).get(work.id)).toBe(70_000 / 240_000);
    db.close();
  });
});

function moveScannedWork(work: ScannedWork, fromRoot: string, toRoot: string): ScannedWork {
  return {
    ...work,
    rootPaths: work.rootPaths.map((rootPath) => rootPath.replace(fromRoot, toRoot)),
    coverPath: work.coverPath?.replace(fromRoot, toRoot) ?? null,
    files: work.files.map((file) => ({ ...file, path: file.path.replace(fromRoot, toRoot) })),
  };
}

function renameScannedWork(work: ScannedWork, folderName: string): ScannedWork {
  const previousFolder = work.rootPaths[0];
  const nextFolder = `/library/${folderName}`;
  return {
    ...work,
    id: `local:folder:${encodeURIComponent(folderName)}`,
    rjCode: "RJ01000007",
    title: folderName,
    rootPaths: [nextFolder],
    coverPath: work.coverPath?.replace(previousFolder, nextFolder) ?? null,
    files: work.files.map((file) => ({ ...file, path: file.path.replace(previousFolder, nextFolder) })),
  };
}
