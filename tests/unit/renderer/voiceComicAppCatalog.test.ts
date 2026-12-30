import { describe, expect, it } from "vitest";
import type { LibraryWorkSummary } from "../../../src/shared/types";
import { mapServerWorks } from "../../../src/renderer/voiceComicAppCatalog";

function work(overrides: Partial<LibraryWorkSummary> = {}): LibraryWorkSummary {
  return {
    id: "voice-comic:test:work-1", sourceType: "manual", externalId: null, rjCode: "RJ01234567",
    workKind: "folder", language: "ja", creator: null, title: "RJ01234567", coverPath: "comic-media://test/cover-1",
    rootPaths: ["voice-comic:test"], audioCount: 0, imageCount: 1, videoCount: 2, hasSubtitles: false,
    progress: 0.2, lastPlayedAt: "2026-11-08T00:00:00.000Z", subtitleFiles: [],
    mediaFiles: [
      { id: "v1", type: "video", path: "voice-comic:test:v1", relativePath: "汉化/视频.mp4", url: "comic-media://test/v1", durationMs: 2000 },
      { id: "v2", type: "video", path: "voice-comic:test:v2", relativePath: "原版/视频.mkv", url: "comic-media://test/v2", durationMs: 3000 },
      { id: "image", type: "image", path: "voice-comic:test:image", relativePath: "封面.jpg", url: "comic-media://test/image" },
    ],
    metadataJson: { work_name: "海辺からの手紙", voiceComicEditions: { v1: "translated", v2: "unknown" }, voiceComicDurationsMs: { v1: 4000 } },
    ...overrides,
  };
}

describe("desktop voice-comic catalog", () => {
  it("uses the backend original title everywhere and retains full playback identity and history", () => {
    const source = work();
    const result = mapServerWorks([source]);
    expect(result.displayWorks[0]).toMatchObject({ id: source.id, title: "海辺からの手紙", code: "RJ01234567" });
    expect(result.libraryWorks[0]).toEqual({ ...source, title: "海辺からの手紙" });
    expect(result.libraryWorks[0].mediaFiles).toBe(source.mediaFiles);
    expect(result.displayWorks[0].versions).toEqual([
      { id: "v1", title: "汉化/视频.mp4", format: "MP4", edition: "translated", durationMs: 4000, mediaUrl: "comic-media://test/v1" },
      { id: "v2", title: "原版/视频.mkv", format: "MKV", edition: "original", durationMs: 3000, mediaUrl: "comic-media://test/v2" },
    ]);
    expect(source.title).toBe("RJ01234567");
  });

  it.each([undefined, "unknown", "invalid", null])("defaults legacy or missing edition %s to original", (edition) => {
    const source = work({ metadataJson: { voiceComicEditions: { v1: edition } } });
    expect(mapServerWorks([source]).displayWorks[0].versions.every((version) => version.edition === "original")).toBe(true);
  });

  it("rejects foreign works and duplicate or missing video identities", () => {
    expect(() => mapServerWorks([work({ id: "kikoeru:test:work-1" })])).toThrow(/身份无效/);
    expect(() => mapServerWorks([work(), work()])).toThrow(/身份无效/);
    const source = work();
    expect(() => mapServerWorks([work({ mediaFiles: [{ ...source.mediaFiles[0], id: undefined }] })])).toThrow(/版本身份无效/);
    expect(() => mapServerWorks([work({ mediaFiles: [source.mediaFiles[0], source.mediaFiles[0]] })])).toThrow(/版本身份无效/);
  });
});
