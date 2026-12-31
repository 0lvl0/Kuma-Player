import { describe, expect, it } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createInMemoryDatabase } from "../../../src/main/db/database";
import { LibraryRootsRepository } from "../../../src/main/db/repositories/libraryRootsRepository";
import { CollectionsRepository } from "../../../src/main/db/repositories/collectionsRepository";
import { PlaybackRepository } from "../../../src/main/db/repositories/playbackRepository";
import { WorksRepository } from "../../../src/main/db/repositories/worksRepository";
import { migrate } from "../../../src/main/db/schema";
import type { ScannedWork } from "../../../src/main/library/libraryScanner";

const scannedWork: ScannedWork = {
  id: "generic_folder:Local Work",
  sourceType: "generic_folder",
  externalId: "Local Work",
  rjCode: null,
  workKind: "folder",
  language: "zh",
  creator: null,
  title: "Local Work",
  rootPaths: ["/missing/Local Work"],
  coverPath: null,
  files: [
    {
      type: "audio",
      path: "/missing/Local Work/track.mp3",
      relativePath: "track.mp3",
      sizeBytes: 1,
      modifiedAt: "2026-06-13T00:00:00.000Z",
    },
  ],
};

type TestDatabase = ReturnType<typeof createInMemoryDatabase>;

function persistTestWork(
  db: TestDatabase,
  works: WorksRepository,
  stableId: string,
  rootPaths: string[],
  mediaPath: string,
  libraryRootId: number | null,
): { workId: number; mediaId: number } {
  works.upsertScannedWork(
    {
      ...scannedWork,
      id: stableId,
      externalId: stableId,
      title: stableId,
      rootPaths,
      files: [{ ...scannedWork.files[0], path: mediaPath }],
    },
    libraryRootId,
  );
  const work = db.prepare("SELECT id FROM works WHERE stable_id = ?").get(stableId) as { id: number };
  const media = db.prepare("SELECT id FROM media_files WHERE work_id = ?").get(work.id) as { id: number };
  return { workId: work.id, mediaId: media.id };
}

function addPlaybackAndSubtitleState(
  db: TestDatabase,
  workId: number,
  mediaId: number,
  timestamp = "2026-07-17T00:00:00.000Z",
): void {
  db.prepare(
    `
    INSERT INTO playback_state (work_id, file_id, position_ms, duration_ms, updated_at)
    VALUES (?, ?, 1500, 5000, ?)
  `,
  ).run(workId, mediaId, timestamp);
  db.prepare(
    `
    INSERT INTO subtitle_cues (
      work_id, file_id, start_ms, end_ms, source_text, translated_text, edited_text, created_at, updated_at
    )
    VALUES (?, ?, 0, 1000, 'source', NULL, NULL, ?, ?)
  `,
  ).run(workId, mediaId, timestamp, timestamp);
}

describe("LibraryRootsRepository", () => {
  it("restores the same ASMR catalog after changing mirrors and switching through NAS", () => {
    const db = createInMemoryDatabase();
    migrate(db);
    const roots = new LibraryRootsRepository(db);
    const works = new WorksRepository(db);
    const nas = "http://nas.local:8080";
    const api200 = "https://api.asmr-200.com";
    const api300 = "https://api.asmr-300.com";
    const nasId = roots.upsertRoot(nas, "kikoeru");
    const asmrId = roots.switchKikoeruSource(api200);
    const workId = `kikoeru:root-${asmrId}:42`;
    const mediaPath = `${api200}/api/media/stream/42`;
    persistTestWork(db, works, workId, [api200], mediaPath, asmrId);
    db.prepare("INSERT INTO playback_positions (file_path, position_ms, updated_at) VALUES (?, 1500, 'now')").run(mediaPath);
    roots.updateKikoeruAddress(asmrId, api300);
    expect(roots.switchKikoeruSource(nas)).toBe(nasId);
    expect(roots.switchKikoeruSource(api200)).toBe(asmrId);
    expect(roots.getById(asmrId)).toMatchObject({ path: api200, status: "available", workCount: 1 });
    expect(works.resolveKikoeruPlaybackPath(workId, "track.mp3")).toBe(mediaPath);
    expect(db.prepare("SELECT position_ms FROM playback_positions WHERE file_path = ?").pluck().get(mediaPath)).toBe(1500);
    expect(roots.list()).toHaveLength(2);
    db.close();
  });

  it("prefers an exact saved ASMR root and never aliases an unrelated NAS", () => {
    const db = createInMemoryDatabase();
    migrate(db);
    const roots = new LibraryRootsRepository(db);
    const firstAsmr = roots.switchKikoeruSource("https://api.asmr-200.com");
    const exactAsmr = roots.upsertRoot("https://api.asmr-300.com", "kikoeru");
    const nas = roots.switchKikoeruSource("http://nas.local:8080");
    expect(roots.switchKikoeruSource("https://api.asmr-300.com")).toBe(exactAsmr);
    expect(roots.getById(firstAsmr)?.path).toBe("https://api.asmr-200.com");
    expect(roots.switchKikoeruSource("http://different-nas.local:8080")).not.toBe(nas);
    expect(roots.getById(nas)?.path).toBe("http://nas.local:8080");
    db.close();
  });

  it("keeps both catalogs and their history available after legacy cleanup", () => {
    const db = createInMemoryDatabase();
    migrate(db);
    const roots = new LibraryRootsRepository(db);
    const works = new WorksRepository(db);
    const nas = "http://nas.local:8080";
    const asmr = "https://api.asmr-200.com";
    const nasId = roots.upsertRoot(nas, "kikoeru", "My NAS");
    const nasWorkId = `kikoeru:root-${nasId}:42`;
    const nasMedia = `${nas}/api/media/stream/42`;
    const nasWork = persistTestWork(db, works, nasWorkId, [nas], nasMedia, nasId);
    addPlaybackAndSubtitleState(db, nasWork.workId, nasWork.mediaId);
    db.prepare("INSERT INTO collections (id, name, created_at, updated_at) VALUES (1, '收藏', 'now', 'now')").run();
    db.prepare("INSERT INTO collection_items (collection_id, work_stable_id, added_at) VALUES (1, ?, 'now')").run(nasWorkId);
    const insertPosition = db.prepare("INSERT INTO playback_positions (file_path, position_ms, updated_at) VALUES (?, 1500, 'now')");
    insertPosition.run(nasMedia);
    insertPosition.run(`${nas}/api/media/stream/unindexed`);

    const asmrId = roots.switchKikoeruSource(asmr, "ASMR.one");
    const asmrWorkId = `kikoeru:root-${asmrId}:42`;
    expect(asmrId).not.toBe(nasId);
    expect(roots.getById(nasId)).toMatchObject({ path: nas, status: "available", workCount: 1 });
    const asmrMedia = "https://raw.kiko-play-niptan.one/track.mp3";
    persistTestWork(db, works, asmrWorkId, [asmr], asmrMedia, asmrId);
    insertPosition.run(asmrMedia);
    expect(works.listScannedWorks().map((work) => work.id)).toEqual([nasWorkId, asmrWorkId]);

    const snapshot = () => ["works", "media_files", "playback_positions", "playback_state", "subtitle_cues", "collection_items"]
      .map((table) => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
    const beforeCleanup = snapshot();
    roots.upsertRoot("https://legacy-remote.test", "remote");
    roots.cleanupLegacySources();
    expect(snapshot()).toEqual(beforeCleanup);
    expect(roots.switchKikoeruSource(nas)).toBe(nasId);
    expect(roots.getById(nasId)).toMatchObject({ path: nas, status: "available", name: "My NAS" });
    expect(roots.getById(asmrId)).toMatchObject({ path: asmr, status: "available", workCount: 1 });
    expect(works.listScannedWorks().map((work) => work.id)).toEqual([nasWorkId, asmrWorkId]);
    expect(works.resolveKikoeruPlaybackPath(nasWorkId, "track.mp3")).toBe(nasMedia);
    roots.cleanupLegacySources();
    expect(snapshot()).toEqual(beforeCleanup);
    expect(roots.switchKikoeruSource(asmr)).toBe(asmrId);
    expect(works.resolveKikoeruPlaybackPath(asmrWorkId, "track.mp3")).toBe(asmrMedia);
    db.close();
  });

  it.each(["nas", "asmr"] as const)("restores the retained %s catalog once without changing its identity", (inactiveProvider) => {
    const db = createInMemoryDatabase();
    try {
      migrate(db);
      const roots = new LibraryRootsRepository(db);
      const nas = "http://nas.local:8080";
      const asmr = "https://api.asmr-200.com";
      const nasId = roots.upsertRoot(nas, "kikoeru");
      const asmrId = roots.upsertRoot(asmr, "kikoeru");
      const inactiveId = inactiveProvider === "nas" ? nasId : asmrId;
      const activeId = inactiveProvider === "nas" ? asmrId : nasId;
      const inactivePath = inactiveProvider === "nas" ? nas : asmr;
      const workStableId = `kikoeru:root-${inactiveId}:42`;
      const mediaPath = `${inactivePath}/api/media/stream/42`;
      const works = new WorksRepository(db);
      persistTestWork(db, works, workStableId, [inactivePath], mediaPath, inactiveId);
      db.prepare("UPDATE library_roots SET status = 'removed', preserve_history = 1 WHERE id = ?").run(inactiveId);
      db.prepare("DELETE FROM settings WHERE key = 'library.independentKikoeruSources'").run();

      expect(works.resolveKikoeruPlaybackPath(workStableId, "track.mp3")).toBeNull();
      migrate(db);
      roots.cleanupLegacySources();
      expect(roots.getById(activeId)?.status).toBe("available");
      expect(roots.getById(inactiveId)).toMatchObject({ path: inactivePath, status: "unreachable", workCount: 1 });
      expect(works.resolveKikoeruPlaybackPath(workStableId, "track.mp3")).toBe(mediaPath);

      roots.markAvailable(inactiveId);
      migrate(db);
      expect(roots.getById(inactiveId)?.status).toBe("available");
      roots.clearRootIndex(inactiveId);
      migrate(db);
      expect(roots.getById(inactiveId)?.status).toBe("removed");
    } finally {
      db.close();
    }
  });

  it("does not replace a different root type while switching Kikoeru catalogs", () => {
    const db = createInMemoryDatabase();
    migrate(db);
    const roots = new LibraryRootsRepository(db);
    roots.upsertRoot("https://another-source.test", "remote");
    roots.upsertRoot("http://nas.local:8080", "kikoeru");
    const before = db.prepare("SELECT * FROM library_roots ORDER BY id").all();
    expect(() => roots.switchKikoeruSource("https://another-source.test")).toThrow("其他类型");
    expect(db.prepare("SELECT * FROM library_roots ORDER BY id").all()).toEqual(before);
    db.close();
  });

  it("preserves ASMR CDN and mirror playback progress during legacy source cleanup", () => {
    const db = createInMemoryDatabase();
    migrate(db);
    const roots = new LibraryRootsRepository(db);
    roots.upsertRoot("https://api.asmr-300.com", "kikoeru");
    const rootId = roots.upsertRoot("https://api.asmr-200.com", "kikoeru");
    const works = new WorksRepository(db);
    const cdnPath = "https://raw.kiko-play-niptan.one/track.mp3";
    persistTestWork(db, works, `kikoeru:root-${rootId}:42`, ["https://api.asmr-200.com"], cdnPath, rootId);
    const mirrorPath = "https://api.asmr-300.com/api/media/stream/43";
    const insert = db.prepare("INSERT INTO playback_positions (file_path, position_ms, updated_at) VALUES (?, 1500, 'now')");
    insert.run(cdnPath);
    insert.run(mirrorPath);
    expect(roots.cleanupLegacySources().removedPlaybackPositionCount).toBe(0);
    expect(works.resolveKikoeruPlaybackPath(`kikoeru:root-${rootId}:42`, "track.mp3")).toBe(cdnPath);
    expect(db.prepare("SELECT COUNT(*) FROM playback_positions").pluck().get()).toBe(2);
    db.close();
  });

  it("changes a Kikoeru route without losing IDs, favorites, subtitles, or playback history", () => {
    const db = createInMemoryDatabase();
    migrate(db);
    const roots = new LibraryRootsRepository(db);
    const works = new WorksRepository(db);
    const oldUrl = "http://nas.local:8080";
    const newUrl = "http://100.64.0.8:8080";
    const retiredId = roots.upsertRoot(newUrl, "kikoeru");
    const rootId = roots.upsertRoot(oldUrl, "kikoeru");
    expect(roots.getById(retiredId)).toMatchObject({ status: "removed", workCount: 0 });
    const { workId, mediaId } = persistTestWork(db, works, `kikoeru:root-${rootId}:42`,
      [`kikoeru:${oldUrl}`], `${oldUrl}/api/media/stream/42`, rootId);
    db.prepare("UPDATE works SET cover_path = ? WHERE id = ?").run(`${oldUrl}/api/cover/42`, workId);
    addPlaybackAndSubtitleState(db, workId, mediaId);
    db.prepare("INSERT INTO collections (id, name, created_at, updated_at) VALUES (1, '收藏', 'now', 'now')").run();
    db.prepare("INSERT INTO collection_items (collection_id, work_stable_id, added_at) VALUES (1, ?, 'now')").run(`kikoeru:root-${rootId}:42`);
    const insertPosition = db.prepare("INSERT INTO playback_positions (file_path, position_ms, updated_at) VALUES (?, 1500, 'now')");
    insertPosition.run(`${oldUrl}/api/media/stream/42`);
    insertPosition.run(`${oldUrl}.unrelated/track.mp3`);
    roots.updateKikoeruAddress(rootId, newUrl);
    expect(roots.getById(retiredId)).toBeNull();
    expect(roots.getById(rootId)?.path).toBe(newUrl);
    expect(db.prepare("SELECT stable_id, cover_path, root_paths_json FROM works WHERE id = ?").get(workId)).toEqual({
      stable_id: `kikoeru:root-${rootId}:42`, cover_path: `${newUrl}/api/cover/42`, root_paths_json: JSON.stringify([`kikoeru:${newUrl}`]),
    });
    expect(db.prepare("SELECT path FROM media_files WHERE id = ?").pluck().get(mediaId)).toBe(`${newUrl}/api/media/stream/42`);
    expect(db.prepare("SELECT position_ms FROM playback_positions WHERE file_path = ?").pluck().get(`${newUrl}/api/media/stream/42`)).toBe(1500);
    expect(db.prepare("SELECT position_ms FROM playback_positions WHERE file_path = ?").pluck().get(`${oldUrl}.unrelated/track.mp3`)).toBe(1500);
    expect(db.prepare("SELECT position_ms FROM playback_state WHERE work_id = ?").pluck().get(workId)).toBe(1500);
    expect(db.prepare("SELECT COUNT(*) FROM subtitle_cues WHERE work_id = ?").pluck().get(workId)).toBe(1);
    expect(db.prepare("SELECT work_stable_id FROM collection_items").pluck().get()).toBe(`kikoeru:root-${rootId}:42`);
    roots.updateKikoeruAddress(rootId, oldUrl);
    expect(db.prepare("SELECT path FROM media_files WHERE id = ?").pluck().get(mediaId)).toBe(`${oldUrl}/api/media/stream/42`);
    db.close();
  });

  it("rolls back an address change if playback paths conflict", () => {
    const db = createInMemoryDatabase();
    migrate(db);
    const roots = new LibraryRootsRepository(db);
    const retiredId = roots.upsertRoot("http://100.64.0.8:8080", "kikoeru");
    const rootId = roots.upsertRoot("http://nas.local:8080", "kikoeru");
    const insertPosition = db.prepare("INSERT INTO playback_positions (file_path, position_ms, updated_at) VALUES (?, 1500, 'now')");
    insertPosition.run("http://nas.local:8080/track");
    insertPosition.run("http://100.64.0.8:8080/track");
    expect(() => roots.updateKikoeruAddress(rootId, "http://100.64.0.8:8080")).toThrow();
    expect(roots.getById(rootId)?.path).toBe("http://nas.local:8080");
    expect(roots.getById(retiredId)).toMatchObject({ path: "http://100.64.0.8:8080", status: "removed" });
    expect(db.prepare("SELECT COUNT(*) FROM playback_positions").pluck().get()).toBe(2);
    db.close();
  });

  it.each(["with-works", "active", "other-type"])("does not reclaim a duplicate source that is %s", (scenario) => {
    const db = createInMemoryDatabase();
    migrate(db);
    const roots = new LibraryRootsRepository(db);
    const works = new WorksRepository(db);
    const targetUrl = "http://100.64.0.8:8080";
    const duplicateId = roots.upsertRoot(targetUrl, "kikoeru");
    const rootId = roots.upsertRoot("http://nas.local:8080", "kikoeru");
    if (scenario === "with-works") {
      persistTestWork(db, works, "retired-work", [targetUrl], `${targetUrl}/track`, duplicateId);
    } else if (scenario === "active") {
      db.prepare("UPDATE library_roots SET status = 'available' WHERE id = ?").run(duplicateId);
    } else {
      db.prepare("UPDATE library_roots SET type = 'remote' WHERE id = ?").run(duplicateId);
    }
    const before = db.prepare("SELECT * FROM library_roots ORDER BY id").all();
    expect(() => roots.updateKikoeruAddress(rootId, targetUrl)).toThrow("未修改当前来源");
    expect(db.prepare("SELECT * FROM library_roots ORDER BY id").all()).toEqual(before);
    if (scenario === "with-works") expect(roots.getById(duplicateId)?.workCount).toBe(1);
    db.close();
  });

  it("keeps cached works visible while filtering them from online-only operations", () => {
    const db = createInMemoryDatabase();
    migrate(db);
    const roots = new LibraryRootsRepository(db);
    const works = new WorksRepository(db);

    const rootId = roots.upsertRoot("/missing");
    works.upsertScannedWork(scannedWork, rootId);

    expect(works.listAvailableScannedWorks()).toHaveLength(1);

    roots.markUnreachable(rootId, "ENOENT");

    expect(works.listAvailableScannedWorks()).toHaveLength(0);
    expect(works.listScannedWorks()).toHaveLength(1);
    expect(roots.list()).toEqual([
      expect.objectContaining({
        id: rootId,
        // upsertRoot 存储 path.resolve 的结果：按宿主平台构造期望
        path: path.resolve("/missing"),
        type: "local",
        status: "unreachable",
        workCount: 1,
      }),
    ]);
  });

  it("does not falsely mark an unreachable root available when a rescan starts", () => {
    const db = createInMemoryDatabase();
    migrate(db);
    const roots = new LibraryRootsRepository(db);

    const rootId = roots.upsertRoot("/Volumes/NAS/library", "local");
    roots.markUnreachable(rootId, "NAS offline");
    roots.upsertRoot("/Volumes/NAS/library", "local", undefined, 1);

    expect(roots.getById(rootId)).toEqual(expect.objectContaining({
      status: "unreachable",
      lastError: "NAS offline",
    }));
  });

  // macOS 挂载点语义（/Volumes/...）；Windows 上对应行为由
  // networkVolumeManager 的 UNC/映射盘测试覆盖。
  it.skipIf(process.platform !== "darwin")("stores a password-free NAS profile and rebinds cached paths when macOS changes the mount point", () => {
    const db = createInMemoryDatabase();
    migrate(db);
    const roots = new LibraryRootsRepository(db);
    const works = new WorksRepository(db);
    const oldRootPath = "/Volumes/示例共享/音声漫画";
    const nextRootPath = "/Volumes/示例共享 1/音声漫画";
    const rootId = roots.upsertRoot(oldRootPath, "local");
    const stableId = works.upsertScannedWork({
      ...scannedWork,
      id: "generic_folder:作品",
      externalId: "作品",
      rootPaths: [`${oldRootPath}/作品`],
      files: [{ ...scannedWork.files[0], path: `${oldRootPath}/作品/track.mp3` }],
    }, rootId);
    db.prepare(
      "INSERT INTO playback_positions (file_path, position_ms, duration_ms, updated_at) VALUES (?, 1000, 5000, ?)",
    ).run(`${oldRootPath}/作品/track.mp3`, "2026-07-20T00:00:00.000Z");
    db.prepare(
      "INSERT INTO playback_positions (file_path, position_ms, duration_ms, updated_at) VALUES (?, 3000, 5000, ?)",
    ).run(`${nextRootPath}/作品/track.mp3`, "2026-07-21T00:00:00.000Z");
    db.prepare(
      "INSERT INTO settings (key, value_json, updated_at) VALUES ('library.rootPath', ?, ?)",
    ).run(JSON.stringify(oldRootPath), "2026-07-20T00:00:00.000Z");
    db.prepare(
      "INSERT INTO scan_cache (directory_path, mtime_ms, file_count, updated_at) VALUES (?, 1, 1, ?)",
    ).run(`${oldRootPath}/作品`, "2026-07-20T00:00:00.000Z");
    roots.saveNetworkMountProfile(rootId, {
      mountUrl: "smb://nas.local/%E7%A4%BA%E4%BE%8B%E5%85%B1%E4%BA%AB",
      mountPath: "/Volumes/示例共享",
      relativePath: "音声漫画",
    });

    roots.rebindNetworkRoot(rootId, nextRootPath, {
      mountUrl: "smb://nas.local/%E7%A4%BA%E4%BE%8B%E5%85%B1%E4%BA%AB",
      mountPath: "/Volumes/示例共享 1",
      relativePath: "音声漫画",
    });

    expect(roots.getById(rootId)?.path).toBe(nextRootPath);
    expect(roots.getNetworkMountProfile(rootId)).toEqual({
      mountUrl: "smb://nas.local/%E7%A4%BA%E4%BE%8B%E5%85%B1%E4%BA%AB",
      mountPath: "/Volumes/示例共享 1",
      relativePath: "音声漫画",
    });
    const reboundWork = works.listScannedWorks().find((work) => work.id === stableId);
    expect(reboundWork?.rootPaths).toEqual([`${nextRootPath}/作品`]);
    expect(reboundWork?.files[0]?.path).toBe(`${nextRootPath}/作品/track.mp3`);
    expect(db.prepare("SELECT file_path, position_ms, updated_at FROM playback_positions").get()).toEqual({
      file_path: `${nextRootPath}/作品/track.mp3`,
      position_ms: 3000,
      updated_at: "2026-07-21T00:00:00.000Z",
    });
    expect(db.prepare("SELECT value_json FROM settings WHERE key = 'library.rootPath'").get()).toEqual({
      value_json: JSON.stringify(nextRootPath),
    });
    expect(db.prepare("SELECT COUNT(*) AS count FROM scan_cache").get()).toEqual({ count: 0 });
  });

  it("rejects password-bearing NAS profiles at the repository boundary", () => {
    const db = createInMemoryDatabase();
    migrate(db);
    const roots = new LibraryRootsRepository(db);
    const rootId = roots.upsertRoot("/Volumes/NAS/library", "local");

    expect(() => roots.saveNetworkMountProfile(rootId, {
      mountUrl: "smb://user:secret@nas.local/share",
      mountPath: "/Volumes/NAS",
      relativePath: "library",
    })).toThrow(/无密码/);
    expect(roots.getNetworkMountProfile(rootId)).toBeNull();
  });

  it.skipIf(process.platform !== "darwin")("keeps the old profile and paths when a removed root still owns the new mount path", () => {
    const db = createInMemoryDatabase();
    migrate(db);
    const roots = new LibraryRootsRepository(db);
    const oldRootPath = "/Volumes/NAS/library";
    const nextRootPath = "/Volumes/NAS 1/library";
    const rootId = roots.upsertRoot(oldRootPath, "local");
    const conflictingRootId = roots.upsertRoot(nextRootPath, "local");
    roots.clearRootIndex(conflictingRootId);
    const oldProfile = {
      mountUrl: "smb://nas.local/share",
      mountPath: "/Volumes/NAS",
      relativePath: "library",
    };
    roots.saveNetworkMountProfile(rootId, oldProfile);

    expect(() => roots.rebindNetworkRoot(rootId, nextRootPath, {
      ...oldProfile,
      mountPath: "/Volumes/NAS 1",
    })).toThrow(/另一个资料库来源/);
    expect(roots.getById(rootId)?.path).toBe(oldRootPath);
    expect(roots.getNetworkMountProfile(rootId)).toEqual(oldProfile);
  });

  it("保存并更新每个来源的文件夹类型", () => {
    const db = createInMemoryDatabase();
    migrate(db);
    const roots = new LibraryRootsRepository(db);

    const rootId = roots.upsertRoot("/master-library", "local", undefined, 0);
    expect(roots.getById(rootId)).toEqual(expect.objectContaining({ workDirectoryDepth: 0 }));

    roots.upsertRoot("/master-library", "local", undefined, 1);
    expect(roots.getById(rootId)).toEqual(expect.objectContaining({ workDirectoryDepth: 1 }));

    db.prepare("UPDATE library_roots SET work_directory_depth = 2 WHERE id = ?").run(rootId);
    expect(roots.getById(rootId)).toEqual(expect.objectContaining({ workDirectoryDepth: 1 }));
  });

  it("keeps DLsite as a single active root while allowing multiple local roots", () => {
    const db = createInMemoryDatabase();
    migrate(db);
    const roots = new LibraryRootsRepository(db);

    const firstLocalRootId = roots.upsertRoot("/local-a", "local");
    const secondLocalRootId = roots.upsertRoot("/local-b", "local");
    const firstDlsiteRootId = roots.upsertRoot("/dlsite-a", "dlsite");
    const secondDlsiteRootId = roots.upsertRoot("/dlsite-b", "dlsite");

    const listedRoots = roots.list();

    expect(listedRoots.filter((root) => root.type === "local").map((root) => root.id).sort()).toEqual([
      firstLocalRootId,
      secondLocalRootId,
    ]);
    expect(listedRoots.find((root) => root.id === firstDlsiteRootId)).toEqual(
      expect.objectContaining({ type: "dlsite", status: "removed" }),
    );
    expect(listedRoots.find((root) => root.id === secondDlsiteRootId)).toEqual(
      expect.objectContaining({ type: "dlsite", status: "available" }),
    );
  });

  it("loads one root by id without returning a different root", () => {
    const db = createInMemoryDatabase();
    migrate(db);
    const roots = new LibraryRootsRepository(db);

    const firstRootId = roots.upsertRoot("http://nas-a:8888", "kikoeru");
    const secondRootId = roots.upsertRoot("http://nas-b:8888", "kikoeru");

    expect(roots.getById(firstRootId)).toEqual(
      expect.objectContaining({ id: firstRootId, path: "http://nas-a:8888", name: "nas-a:8888", type: "kikoeru" }),
    );
    expect(roots.getById(secondRootId)).toEqual(
      expect.objectContaining({ id: secondRootId, path: "http://nas-b:8888", type: "kikoeru", status: "available" }),
    );
    expect(roots.getById(firstRootId)?.status).toBe("removed");
    expect(roots.getById(999_999)).toBeNull();

    roots.upsertRoot("http://nas-a:8888", "kikoeru", "书房 Kikoeru");
    expect(roots.getById(firstRootId)?.name).toBe("书房 Kikoeru");
    expect(roots.getById(firstRootId)?.status).toBe("available");
    expect(roots.getById(secondRootId)?.status).toBe("removed");
  });

  it("clears a library root index without touching other roots", () => {
    const db = createInMemoryDatabase();
    migrate(db);
    const roots = new LibraryRootsRepository(db);
    const works = new WorksRepository(db);

    const firstRootId = roots.upsertRoot("/first");
    const secondRootId = roots.upsertRoot("/second");
    works.upsertScannedWork(scannedWork, firstRootId);
    works.upsertScannedWork(
      {
        ...scannedWork,
        id: "generic_folder:Second Work",
        externalId: "Second Work",
        title: "Second Work",
        rootPaths: ["/second/Second Work"],
        files: [{ ...scannedWork.files[0], path: "/second/Second Work/track.mp3" }],
      },
      secondRootId,
    );

    roots.clearRootIndex(firstRootId);

    expect(works.listScannedWorks().map((work) => work.id)).toEqual(["generic_folder:Second Work"]);
    expect(roots.list().find((root) => root.id === firstRootId)).toEqual(
      expect.objectContaining({ status: "removed", workCount: 0 }),
    );
  });

  it.each(["来源", "待同步", "扫描缺失"])("清理%s索引后，原路径回归可找回列表和进度", (mode) => {
    const db = createInMemoryDatabase();
    migrate(db);
    const roots = new LibraryRootsRepository(db);
    const works = new WorksRepository(db);
    const lists = new CollectionsRepository(db);
    const playback = new PlaybackRepository(db);
    const rootId = roots.upsertRoot("/missing", "local");
    const work = { ...scannedWork, rjCode: "RJ01000001" };
    const filePath = work.files[0].path;
    works.upsertScannedWork(work, rootId);
    const list = lists.create("在听");
    lists.addWork(list.id, work.id);
    playback.save({ filePath, positionMs: 12500, durationMs: 50000 });
    db.prepare("INSERT INTO settings (key, value_json, updated_at) VALUES ('library.rootPath', ?, 'now')")
      .run(JSON.stringify("/missing"));
    if (mode === "来源") roots.clearRootIndex(rootId);
    else if (mode === "待同步") roots.clearPendingMetadataWorks([work.id]);
    else roots.reconcileRootIndex(rootId, []);
    roots.cleanupLegacySources();
    expect(db.prepare("SELECT COUNT(*) FROM settings WHERE key = 'library.rootPath'").pluck().get())
      .toBe(mode === "来源" ? 0 : 1);
    expect(works.listScannedWorks()).toEqual([]);
    works.upsertScannedWork(work, roots.upsertRoot("/missing", "local"));
    expect(lists.listWorkIds(list.id)).toEqual([works.listScannedWorks()[0].id]);
    expect(playback.get(filePath)?.positionMs).toBe(12500);
    db.close();
  });

  it("clears only a matching saved folder even if the user supplied non-native path separators or a trailing slash", () => {
    const db = createInMemoryDatabase();
    migrate(db);
    const roots = new LibraryRootsRepository(db);
    const parent = roots.upsertRoot("/library");
    const child = roots.upsertRoot("/library/audio");
    const saved = JSON.stringify("/library/audio/");
    db.prepare("INSERT INTO settings (key, value_json, updated_at) VALUES ('library.rootPath', ?, 'now')").run(saved);
    const current = db.prepare("SELECT value_json FROM settings WHERE key = 'library.rootPath'").pluck();
    roots.clearRootIndex(parent);
    expect(current.get()).toBe(saved);
    roots.clearRootIndex(child);
    expect(current.get()).toBeUndefined();
    db.close();
  });

  it("只清除可见索引中的待同步作品并保留原文件相关进度", () => {
    const db = createInMemoryDatabase();
    migrate(db);
    const roots = new LibraryRootsRepository(db);
    const works = new WorksRepository(db);
    const firstRootId = roots.upsertRoot("/first");
    const secondRootId = roots.upsertRoot("/second");
    const removedRootId = roots.upsertRoot("/removed");
    const kikoeruRootId = roots.upsertRoot("http://kikoeru.local:8888", "kikoeru");

    const firstPending = persistTestWork(
      db,
      works,
      "pending-first",
      ["/first/pending-first"],
      "/first/pending-first/track.mp3",
      firstRootId,
    );
    const secondPending = persistTestWork(
      db,
      works,
      "pending-second",
      ["/second/pending-second"],
      "/second/pending-second/track.mp3",
      secondRootId,
    );
    persistTestWork(db, works, "synced", ["/first/synced"], "/first/synced/track.mp3", firstRootId);
    persistTestWork(db, works, "without-rj", ["/first/plain"], "/first/plain/track.mp3", firstRootId);
    persistTestWork(
      db,
      works,
      "kikoeru-pending",
      ["kikoeru:http://kikoeru.local:8888"],
      "http://kikoeru.local:8888/api/media/track",
      kikoeruRootId,
    );
    persistTestWork(
      db,
      works,
      "removed-root-pending",
      ["/removed/pending"],
      "/removed/pending/track.mp3",
      removedRootId,
    );
    db.prepare(
      `
      UPDATE works
      SET rj_code = CASE stable_id
        WHEN 'pending-first' THEN 'RJ01000001'
        WHEN 'pending-second' THEN 'RJ01000002'
        WHEN 'synced' THEN 'RJ01000003'
        WHEN 'kikoeru-pending' THEN 'RJ01000004'
        WHEN 'removed-root-pending' THEN 'RJ01000005'
        ELSE rj_code
      END,
      source_type = CASE WHEN stable_id = 'kikoeru-pending' THEN 'kikoeru' ELSE source_type END,
      metadata_json = CASE WHEN stable_id = 'synced' THEN '{"provider":"dlsite"}' ELSE metadata_json END
    `,
    ).run();
    db.prepare("UPDATE library_roots SET status = 'removed' WHERE id = ?").run(removedRootId);
    addPlaybackAndSubtitleState(db, firstPending.workId, firstPending.mediaId);
    db.prepare(
      "INSERT INTO playback_positions (file_path, position_ms, duration_ms, updated_at) VALUES (?, 1500, 5000, ?)",
    ).run("/first/pending-first/track.mp3", "2026-07-17T00:00:00.000Z");
    db.prepare(
      "INSERT INTO collections (name, created_at, updated_at) VALUES ('稍后播放', ?, ?)",
    ).run("2026-07-17T00:00:00.000Z", "2026-07-17T00:00:00.000Z");
    const collectionId = Number(db.prepare("SELECT id FROM collections WHERE name = '稍后播放'").pluck().get());
    const insertCollectionItem = db.prepare(
      "INSERT INTO collection_items (collection_id, work_stable_id, added_at) VALUES (?, ?, ?)",
    );
    insertCollectionItem.run(collectionId, "pending-first", "2026-07-17T00:00:00.000Z");
    insertCollectionItem.run(collectionId, "synced", "2026-07-17T00:00:00.000Z");

    const cleanupScope = [
      "pending-first",
      "pending-second",
      "synced",
      "without-rj",
      "kikoeru-pending",
      "removed-root-pending",
    ];
    expect(roots.clearPendingMetadataWorks(cleanupScope)).toBe(2);

    expect(works.listScannedWorks().map((work) => work.id).sort()).toEqual([
      "kikoeru-pending",
      "synced",
      "without-rj",
    ]);
    expect(db.prepare("SELECT COUNT(*) FROM media_files WHERE work_id IN (?, ?)").pluck().get(
      firstPending.workId,
      secondPending.workId,
    )).toBe(0);
    expect(db.prepare("SELECT COUNT(*) FROM playback_state WHERE work_id = ?").pluck().get(firstPending.workId)).toBe(0);
    expect(db.prepare("SELECT COUNT(*) FROM subtitle_cues WHERE work_id = ?").pluck().get(firstPending.workId)).toBe(0);
    expect(db.prepare("SELECT work_stable_id FROM collection_items ORDER BY work_stable_id").pluck().all()).toEqual([
      "pending-first",
      "synced",
    ]);
    expect(db.prepare("SELECT position_ms FROM playback_positions WHERE file_path = ?").pluck().get(
      "/first/pending-first/track.mp3",
    )).toBe(1500);
    expect(roots.getById(firstRootId)).toEqual(expect.objectContaining({ status: "available", workCount: 2 }));
    expect(roots.getById(secondRootId)).toEqual(expect.objectContaining({ status: "available", workCount: 0 }));
    expect(db.prepare("SELECT COUNT(*) FROM works WHERE stable_id = 'removed-root-pending'").pluck().get()).toBe(1);
    expect(roots.clearPendingMetadataWorks(cleanupScope)).toBe(0);
  });

  it("清除待同步索引时不会删除磁盘上的媒体文件", () => {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pending-metadata-cleanup-"));
    const workPath = path.join(tempRoot, "RJ01000001");
    const mediaPath = path.join(workPath, "track.mp3");
    fs.mkdirSync(workPath);
    fs.writeFileSync(mediaPath, "media stays on disk");
    const db = createInMemoryDatabase();

    try {
      migrate(db);
      const roots = new LibraryRootsRepository(db);
      const works = new WorksRepository(db);
      const rootId = roots.upsertRoot(tempRoot);
      const stableId = works.upsertScannedWork({
        ...scannedWork,
        id: "local-media-file",
        externalId: "RJ01000001",
        rjCode: "RJ01000001",
        title: "待同步本地文件",
        rootPaths: [workPath],
        files: [{ ...scannedWork.files[0], path: mediaPath }],
      }, rootId);

      expect(roots.clearPendingMetadataWorks([stableId])).toBe(1);
      expect(fs.existsSync(mediaPath)).toBe(true);
    } finally {
      db.close();
      fs.rmSync(tempRoot, { recursive: true });
    }
  });

  it("扫描成功后只清理该来源本次未发现的旧作品", () => {
    const db = createInMemoryDatabase();
    migrate(db);
    const roots = new LibraryRootsRepository(db);
    const works = new WorksRepository(db);
    const firstRootId = roots.upsertRoot("/first");
    const secondRootId = roots.upsertRoot("/second");

    persistTestWork(db, works, "keep-work", ["/first/keep"], "/first/keep/track.mp3", firstRootId);
    persistTestWork(db, works, "stale-work", ["/first/stale"], "/first/stale/track.mp3", firstRootId);
    persistTestWork(db, works, "other-work", ["/second/other"], "/second/other/track.mp3", secondRootId);

    expect(roots.reconcileRootIndex(firstRootId, ["keep-work"])).toBe(1);
    expect(works.listScannedWorks().map((work) => work.id).sort()).toEqual(["keep-work", "other-work"]);
    expect(roots.getById(firstRootId)?.workCount).toBe(1);
    expect(roots.getById(secondRootId)?.workCount).toBe(1);
  });

  it("removes legacy roots and their complete indexes while preserving the current Kikoeru source", () => {
    const db = createInMemoryDatabase();
    migrate(db);
    const roots = new LibraryRootsRepository(db);
    const works = new WorksRepository(db);

    const remoteRootId = roots.upsertRoot("http://nas.local:8080", "remote");
    const staleKikoeruRootId = roots.upsertRoot("http://old-nas.local:8080", "kikoeru");
    const currentKikoeruRootId = roots.upsertRoot("http://nas.local:8080/kikoeru", "kikoeru");
    db.prepare("UPDATE library_roots SET status = 'unreachable', updated_at = ? WHERE id = ?").run(
      "2099-01-01T00:00:00.000Z",
      staleKikoeruRootId,
    );
    db.prepare("UPDATE library_roots SET status = 'available', updated_at = ? WHERE id = ?").run(
      "2025-01-01T00:00:00.000Z",
      currentKikoeruRootId,
    );

    const remoteWork = persistTestWork(
      db,
      works,
      "legacy-remote-work",
      ["http://nas.local:8080/legacy/work"],
      "http://nas.local:8080/api/media/legacy-track",
      remoteRootId,
    );
    const staleKikoeruWork = persistTestWork(
      db,
      works,
      "stale-kikoeru-work",
      ["kikoeru:http://old-nas.local:8080"],
      "http://old-nas.local:8080/api/media/stream/stale-track",
      staleKikoeruRootId,
    );
    const orphanByRootPath = persistTestWork(
      db,
      works,
      "orphan-by-root-path",
      ["kikoeru:http://old-nas.local:8080/works/42"],
      "https://cdn.example/orphan-by-root.mp3",
      null,
    );
    const orphanByMediaPath = persistTestWork(
      db,
      works,
      "orphan-by-media-path",
      ["/unrelated"],
      "http://nas.local:8080/legacy/orphan-track.mp3",
      null,
    );
    const currentWork = persistTestWork(
      db,
      works,
      "current-kikoeru-work",
      ["kikoeru:http://nas.local:8080/kikoeru"],
      "http://nas.local:8080/kikoeru/api/media/stream/current-track",
      currentKikoeruRootId,
    );
    const unrelatedOrphan = persistTestWork(
      db,
      works,
      "unrelated-orphan-work",
      ["/safe/library"],
      "/safe/library/track.mp3",
      null,
    );

    for (const entry of [remoteWork, staleKikoeruWork, orphanByRootPath, orphanByMediaPath, currentWork]) {
      addPlaybackAndSubtitleState(db, entry.workId, entry.mediaId);
    }
    db.prepare(
      "INSERT INTO collections (id, name, created_at, updated_at) VALUES (1, '收藏', '2026-07-17', '2026-07-17')",
    ).run();
    const insertCollectionItem = db.prepare(
      "INSERT INTO collection_items (collection_id, work_stable_id, added_at) VALUES (1, ?, '2026-07-17')",
    );
    for (const stableId of [
      "legacy-remote-work",
      "stale-kikoeru-work",
      "orphan-by-root-path",
      "orphan-by-media-path",
      "current-kikoeru-work",
    ]) {
      insertCollectionItem.run(stableId);
    }

    const insertPosition = db.prepare(
      `
      INSERT INTO playback_positions (file_path, position_ms, duration_ms, updated_at)
      VALUES (?, 1500, 5000, '2026-07-17T00:00:00.000Z')
    `,
    );
    for (const filePath of [
      "http://nas.local:8080/api/media/legacy-track",
      "http://old-nas.local:8080/api/media/stream/stale-track",
      "http://nas.local:8080/legacy/orphan-track.mp3",
      "http://nas.local:8080/kikoeru/api/media/stream/current-track",
      "http://nas.local:8080/kikoeru/api/media/stream/unlinked-but-valid",
      "https://unrelated.example/audio.mp3",
    ]) {
      insertPosition.run(filePath);
    }
    db.prepare(
      "INSERT INTO settings (key, value_json, updated_at) VALUES ('library.rootPath', ?, '2026-07-17')",
    ).run(JSON.stringify("http://old-nas.local:8080"));

    const result = roots.cleanupLegacySources();

    expect(result).toEqual({
      primaryKikoeruRootId: currentKikoeruRootId,
      removedRootCount: 2,
      removedWorkCount: 4,
      removedPlaybackPositionCount: 3,
    });
    expect(roots.getById(remoteRootId)).toEqual(expect.objectContaining({ status: "removed", workCount: 0 }));
    expect(roots.getById(staleKikoeruRootId)).toEqual(
      expect.objectContaining({ status: "removed", workCount: 0 }),
    );
    expect(roots.getById(currentKikoeruRootId)).toEqual(
      expect.objectContaining({ status: "available", workCount: 1 }),
    );
    expect(
      (db.prepare("SELECT stable_id FROM works ORDER BY stable_id").all() as Array<{ stable_id: string }>).map(
        (row) => row.stable_id,
      ),
    ).toEqual(["current-kikoeru-work", "unrelated-orphan-work"]);
    expect(
      (db.prepare("SELECT work_id FROM playback_state").all() as Array<{ work_id: number }>).map((row) => row.work_id),
    ).toEqual([currentWork.workId]);
    expect(
      (db.prepare("SELECT work_id FROM subtitle_cues").all() as Array<{ work_id: number }>).map((row) => row.work_id),
    ).toEqual([currentWork.workId]);
    expect(
      (db.prepare("SELECT work_stable_id FROM collection_items").all() as Array<{ work_stable_id: string }>).map(
        (row) => row.work_stable_id,
      ),
    ).toEqual(["current-kikoeru-work"]);
    expect(
      (db.prepare("SELECT file_path FROM playback_positions ORDER BY file_path").all() as Array<{ file_path: string }>).map(
        (row) => row.file_path,
      ),
    ).toEqual([
      "http://nas.local:8080/kikoeru/api/media/stream/current-track",
      "http://nas.local:8080/kikoeru/api/media/stream/unlinked-but-valid",
      "https://unrelated.example/audio.mp3",
    ]);
    expect(db.prepare("SELECT value_json FROM settings WHERE key = 'library.rootPath'").get()).toBeUndefined();

    expect(roots.cleanupLegacySources()).toEqual({
      primaryKikoeruRootId: currentKikoeruRootId,
      removedRootCount: 2,
      removedWorkCount: 0,
      removedPlaybackPositionCount: 0,
    });
    expect(works.listScannedWorks().map((work) => work.id).sort()).toEqual([
      "current-kikoeru-work",
      "unrelated-orphan-work",
    ]);
    expect(unrelatedOrphan.workId).toBeGreaterThan(0);
  });

  it("preserves playback paths covered by an active local root nested below a removed root", () => {
    const db = createInMemoryDatabase();
    migrate(db);
    const roots = new LibraryRootsRepository(db);
    const works = new WorksRepository(db);
    const removedParentId = roots.upsertRoot("/library", "local");
    roots.upsertRoot("/library/current", "local");
    db.prepare("UPDATE library_roots SET status = 'removed' WHERE id = ?").run(removedParentId);
    persistTestWork(
      db,
      works,
      "active-null-root-work",
      ["/library/current/work"],
      "/library/current/work/kept.mp3",
      null,
    );
    persistTestWork(
      db,
      works,
      "legacy-null-root-work",
      ["/library/legacy/work"],
      "/library/legacy/work/removed.mp3",
      null,
    );

    const insertPosition = db.prepare(
      `
      INSERT INTO playback_positions (file_path, position_ms, duration_ms, updated_at)
      VALUES (?, 1500, 5000, '2026-07-17T00:00:00.000Z')
    `,
    );
    insertPosition.run("/library/current/kept.mp3");
    insertPosition.run("/library/legacy/removed.mp3");

    expect(roots.cleanupLegacySources()).toEqual(expect.objectContaining({
      removedWorkCount: 1,
      removedPlaybackPositionCount: 1,
    }));
    expect(works.listScannedWorks().map((work) => work.id)).toEqual(["active-null-root-work"]);
    expect(
      (db.prepare("SELECT file_path FROM playback_positions").all() as Array<{ file_path: string }>).map(
        (row) => row.file_path,
      ),
    ).toEqual(["/library/current/kept.mp3"]);
  });

  it("chooses the newest Kikoeru root by updated time and id when availability is equal", () => {
    const db = createInMemoryDatabase();
    migrate(db);
    const roots = new LibraryRootsRepository(db);

    const firstRootId = roots.upsertRoot("http://nas-a:8080", "kikoeru");
    const secondRootId = roots.upsertRoot("http://nas-b:8080", "kikoeru");
    const thirdRootId = roots.upsertRoot("http://nas-c:8080", "kikoeru");
    db.prepare("UPDATE library_roots SET status = 'available'").run();
    db.prepare("UPDATE library_roots SET updated_at = ? WHERE id = ?").run("2025-01-01T00:00:00.000Z", firstRootId);
    db.prepare("UPDATE library_roots SET updated_at = ? WHERE id IN (?, ?)").run(
      "2026-01-01T00:00:00.000Z",
      secondRootId,
      thirdRootId,
    );

    expect(roots.cleanupLegacySources().primaryKikoeruRootId).toBe(thirdRootId);
    expect(roots.getById(firstRootId)?.status).toBe("removed");
    expect(roots.getById(secondRootId)?.status).toBe("removed");
    expect(roots.getById(thirdRootId)?.status).toBe("available");
  });
});
