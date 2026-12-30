import { describe, expect, it } from "vitest";
import { CollectionsRepository } from "../../../src/main/db/repositories/collectionsRepository";
import { createInMemoryDatabase } from "../../../src/main/db/database";
import { WorksRepository } from "../../../src/main/db/repositories/worksRepository";
import { migrate } from "../../../src/main/db/schema";
import type { ScannedWork } from "../../../src/main/library/libraryScanner";

const scannedWork: ScannedWork = {
  id: "generic_folder:work-one",
  sourceType: "generic_folder",
  externalId: null,
  rjCode: null,
  workKind: "folder",
  language: "zh",
  creator: null,
  title: "作品一",
  rootPaths: ["/library/work-one"],
  coverPath: null,
  files: [
    {
      type: "audio",
      path: "/library/work-one/track.mp3",
      relativePath: "track.mp3",
      sizeBytes: 123,
      modifiedAt: "2026-06-12T00:00:00.000Z",
    },
  ],
};

describe("CollectionsRepository", () => {
  it("收藏按加入顺序倒排，重复点击和同名自建列表不会覆盖收藏", () => {
    const db = createInMemoryDatabase();
    migrate(db);
    const repo = new CollectionsRepository(db);
    const list = repo.create("我喜欢的");
    const a = { id: "local:1", remote: null };
    const b = { id: "voice-comic:1", remote: null };
    repo.addWork(list.id, a.id);
    repo.setFavorite(a, true);
    repo.setFavorite(b, true);
    repo.setFavorite(a, true);
    migrate(db);
    expect(repo.listFavorites()).toEqual([b, a]);
    repo.setFavorite(a, false);
    expect(repo.listFavorites()).toEqual([b]);
    expect(repo.listWorkIds(list.id)).toEqual([a.id]);
    db.close();
  });

  it("stores custom lists and allows one work in multiple lists", () => {
    const db = createInMemoryDatabase();
    migrate(db);
    new WorksRepository(db).upsertScannedWork(scannedWork);
    const repo = new CollectionsRepository(db);

    const sleepList = repo.create("睡前听");
    const favoriteList = repo.create("最喜欢");
    repo.addWork(sleepList.id, scannedWork.id);
    expect(repo.addWork(favoriteList.id, scannedWork.id)).toBe(true);
    expect(repo.addWork(favoriteList.id, scannedWork.id)).toBe(false);
    expect(() => repo.addWork(123456789, scannedWork.id)).toThrow();

    expect(repo.list()).toEqual([
      expect.objectContaining({ id: sleepList.id, name: "睡前听", workIds: [scannedWork.id] }),
      expect.objectContaining({ id: favoriteList.id, name: "最喜欢", workIds: [scannedWork.id] }),
    ]);
    expect(repo.listWorkIds(favoriteList.id)).toEqual([scannedWork.id]);

    repo.removeWork(favoriteList.id, scannedWork.id);

    expect(repo.listWorkIds(sleepList.id)).toEqual([scannedWork.id]);
    expect(repo.listWorkIds(favoriteList.id)).toEqual([]);
  });

  it("renames and deletes custom lists", () => {
    const db = createInMemoryDatabase();
    migrate(db);
    new WorksRepository(db).upsertScannedWork(scannedWork);
    const repo = new CollectionsRepository(db);
    const list = repo.create("临时列表");
    repo.addWork(list.id, scannedWork.id);

    repo.rename(list.id, "私藏合集");
    expect(repo.list()).toEqual([
      expect.objectContaining({ id: list.id, name: "私藏合集", workIds: [scannedWork.id] }),
    ]);

    repo.delete(list.id);
    expect(repo.list()).toEqual([]);
    expect(repo.listWorkIds(list.id)).toEqual([]);
    expect(new WorksRepository(db).list()).toHaveLength(1);
    expect(() => repo.rename(list.id, "改名")).toThrow("已不存在");
    expect(() => repo.delete(list.id)).toThrow("已不存在");
  });
});
