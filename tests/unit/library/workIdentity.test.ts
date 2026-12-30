import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  createDlsiteWorkIdentity,
  createGenericFolderWorkIdentity,
  createLocalFolderWorkIdentity,
  createPersistedLocalWorkId,
  createSingleFileWorkIdentity,
  normalizeLocalRelativePath,
} from "../../../src/main/library/workIdentity";

const root = path.resolve("/library");

describe("work identity", () => {
  it("把 RJ 只作为本地作品的可选目录编号", () => {
    expect(createDlsiteWorkIdentity(root, path.join(root, "RJ01000001", "track.wav"))).toEqual(
      expect.objectContaining({
        id: "local:folder:RJ01000001",
        sourceType: "local",
        externalId: null,
        rjCode: "RJ01000001",
        workKind: "folder",
        language: "unknown",
      }),
    );
  });

  it("非 RJ 目录也是完整的本地作品", () => {
    expect(createGenericFolderWorkIdentity(root, path.join(root, "中文音声文件夹", "track.mp3"))).toEqual(
      expect.objectContaining({
        id: `local:folder:${encodeURIComponent("中文音声文件夹")}`,
        sourceType: "local",
        externalId: null,
        rjCode: null,
        workKind: "folder",
        language: "zh",
        title: "中文音声文件夹",
      }),
    );
  });

  it("creates single-file identities for root audio files", () => {
    expect(createSingleFileWorkIdentity(root, path.join(root, "english-single.mp3"))).toEqual(
      expect.objectContaining({
        id: "local:single_file:english-single.mp3",
        sourceType: "local",
        externalId: null,
        rjCode: null,
        workKind: "single_file",
        language: "en",
        title: "english-single",
      }),
    );
  });

  it("用规范化相对路径区分同 RJ 目录，入库时再加根 ID", () => {
    const first = createLocalFolderWorkIdentity(path.join(root, "RJ01000007-中文版"), root);
    const second = createLocalFolderWorkIdentity(path.join(root, "[RJ01000007]日文版"), root);

    expect(first.id).not.toBe(second.id);
    expect(first.rjCode).toBe("RJ01000007");
    expect(second.rjCode).toBe("RJ01000007");
    expect(normalizeLocalRelativePath(root, first.rootPath)).toBe("RJ01000007-中文版");
    expect(createPersistedLocalWorkId(42, first.workKind, "RJ01000007-中文版")).toBe(
      `local:root-42:folder:${encodeURIComponent("RJ01000007-中文版")}`,
    );
  });
});
