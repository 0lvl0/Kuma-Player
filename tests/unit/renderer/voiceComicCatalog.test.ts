import { describe, expect, it } from "vitest";
import type { LibraryWorkSummary } from "../../../src/shared/types";
import type { VoiceComicVersion } from "../../../src/renderer/components/VoiceComicLibraryView";
import { voiceComicDisplayTitle, voiceComicWorkFromLibrary } from "../../../src/renderer/voiceComicCatalog";

function libraryWork(overrides: Partial<LibraryWorkSummary> = {}): LibraryWorkSummary {
  return {
    id: "kikoeru:root-17:1234567", sourceType: "kikoeru", externalId: "1234567", rjCode: "RJ01234567",
    workKind: "folder", language: "ja", creator: "原社团", title: "RJ01234567", coverPath: "/covers/work.jpg",
    rootPaths: ["/library/RJ01234567"], audioCount: 0, imageCount: 1, videoCount: 2,
    hasSubtitles: false, progress: 0, mediaFiles: [], subtitleFiles: [], metadataJson: null,
    ...overrides,
  };
}

const versions: VoiceComicVersion[] = [
  { id: "asset:original:unchanged", title: "日文原版", format: "MP4", edition: "original", durationMs: 600_000 },
  { id: "asset:translated:unchanged", title: "汉化版", format: "MP4", edition: "translated", durationMs: 600_000 },
];

describe("voiceComicDisplayTitle", () => {
  it.each([
    { title: "  海辺からの手紙  ", code: "RJ01234567", expected: "海辺からの手紙" },
    { title: "RJ01234567", code: "RJ01234567", expected: "作品名待获取" },
    { title: "  rj01234567  ", code: null, expected: "作品名待获取" },
    { title: "  ", code: "RJ01234567", expected: "作品名待获取" },
    { title: "  ", code: null, expected: "未命名作品" },
  ])("$title 显示为 $expected", ({ expected, ...work }) => {
    expect(voiceComicDisplayTitle(work)).toBe(expected);
  });
});

describe("voiceComicWorkFromLibrary", () => {
  it("无汇总时长时仅回退到唯一版本的有效时长，多个版本不相加", () => {
    const version = { ...versions[0], durationMs: 200_000 };
    expect(voiceComicWorkFromLibrary(libraryWork(), [version]).durationMs).toBe(200_000);
    expect(voiceComicWorkFromLibrary(libraryWork(), versions).durationMs).toBeNull();
    expect(voiceComicWorkFromLibrary(libraryWork(), []).durationMs).toBeNull();
    for (const durationMs of [null, 0, -1, NaN, Infinity]) {
      expect(voiceComicWorkFromLibrary(libraryWork(), [{ ...version, durationMs }]).durationMs).toBeNull();
    }
    const catalogWork = libraryWork({ metadataJson: { totalDurationMs: 190_000 } });
    expect(voiceComicWorkFromLibrary(catalogWork, [version]).durationMs).toBe(190_000);
  });

  it("文件夹只有 RJ 时显示元数据作品原名，同时保留编号和真实作品 ID", () => {
    const work = libraryWork({ metadataJson: {
      work_name: "  海辺からの手紙  ", title: "不应优先的另一名称", circle: "潮汐社", genres: ["日常", "旅行"],
      memo: { totalDuration: 600 }, created_at: " 2026-11-01T12:00:00Z ", updated_at: "2026-11-07T12:00:00Z",
    } });
    const result = voiceComicWorkFromLibrary(work, versions);
    expect(result).toMatchObject({
      id: work.id, title: "海辺からの手紙", code: "RJ01234567", coverUrl: "/covers/work.jpg", circle: "潮汐社",
      durationMs: 600_000, addedAt: "2026-11-01T12:00:00Z", tags: ["日常", "旅行"],
    });
  });

  it.each([
    { metadataJson: { work_name: "RJ01234567", title: " 元数据原名 " }, title: "文件夹名", expected: "元数据原名" },
    { metadataJson: { work_name: " ", title: "RJ01234567" }, title: " Kikoeru 已解析原名 ", expected: "Kikoeru 已解析原名" },
    { metadataJson: null, title: " Kikoeru 作品名 ", expected: "Kikoeru 作品名" },
    { metadataJson: { work_name: {}, title: "  rj01234567 " }, title: "RJ01234567", expected: "作品名待获取" },
  ])("沿用首个有效作品名：$expected", ({ expected, ...overrides }) => {
    expect(voiceComicWorkFromLibrary(libraryWork(overrides), versions).title).toBe(expected);
  });

  it("缺失名称显示待获取，并按 Kikoeru 规则补全展示编号，不改请求 ID", () => {
    const work = libraryWork({ title: " ", rjCode: null, metadataJson: { updated_at: "2026-11-07" } });
    const result = voiceComicWorkFromLibrary(work, versions);
    expect(result.title).toBe("作品名待获取");
    expect(result.code).toBe("RJ01234567");
    expect(result.id).toBe("kikoeru:root-17:1234567");
    expect(result.addedAt).toBe("2026-11-07");
    expect(voiceComicWorkFromLibrary(libraryWork({ metadataJson: null }), versions).addedAt).toBe("");
    expect(voiceComicWorkFromLibrary(libraryWork({ sourceType: "local", title: "", externalId: null, rjCode: null }), []).title)
      .toBe("未命名作品");
  });

  it.each([true, false])("不会根据字幕状态 %s 推断或修改调用者提供的版本分类", (hasSubtitles) => {
    const result = voiceComicWorkFromLibrary(libraryWork({ hasSubtitles, language: "zh" }), versions);
    expect(result.versions).toEqual(versions);
    expect(result.versions.map((version) => [version.id, version.edition])).toEqual([
      ["asset:original:unchanged", "original"], ["asset:translated:unchanged", "translated"],
    ]);
  });

  it("不修改来源文件夹路径、输入作品、元数据或版本 ID", () => {
    const work = libraryWork({ metadataJson: { work_name: "作品原名", genres: ["日常"] } });
    const snapshot = structuredClone(work);
    const inputVersions = structuredClone(versions);
    for (const version of inputVersions) Object.freeze(version);
    Object.freeze(inputVersions);
    Object.freeze(work.rootPaths);
    Object.freeze(work.metadataJson?.genres);
    Object.freeze(work.metadataJson);
    Object.freeze(work);
    const result = voiceComicWorkFromLibrary(work, inputVersions);
    expect(work).toEqual(snapshot);
    expect(result.id).toBe(snapshot.id);
    expect(result.versions).toEqual(versions);
    expect(work.title).toBe("RJ01234567");
    expect(work.rootPaths).toEqual(["/library/RJ01234567"]);
  });
});
