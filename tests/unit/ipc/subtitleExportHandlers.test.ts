import { describe, expect, it, vi } from "vitest";
import { createSubtitleExportHandler } from "../../../src/main/ipc/subtitleExportHandlers";
import type { SubtitleCue } from "../../../src/shared/types";

const cues: SubtitleCue[] = [
  {
    workId: 1,
    fileId: 2,
    startMs: 1000,
    endMs: 2000,
    sourceText: "こんにちは",
    translatedText: "你好",
    editedText: null,
  },
];

describe("createSubtitleExportHandler", () => {
  it("writes exported SRT outside the read-only library root", async () => {
    const writeFile = vi.fn().mockResolvedValue(undefined);
    const selectSavePath = vi.fn().mockResolvedValue("/exports/track.zh.srt");
    const handler = createSubtitleExportHandler({ selectSavePath, writeFile });

    await expect(
      handler({
        cues,
        mode: "zh",
        libraryRoot: "/library",
        defaultFileName: "track.zh.srt",
      }),
    ).resolves.toEqual({ cancelled: false, path: "/exports/track.zh.srt" });

    expect(selectSavePath).toHaveBeenCalledWith("track.zh.srt");
    expect(writeFile).toHaveBeenCalledWith(
      "/exports/track.zh.srt",
      "1\n00:00:01,000 --> 00:00:02,000\n你好\n",
      "utf8",
    );
  });

  it("refuses to write exported subtitles inside the library root", async () => {
    const writeFile = vi.fn();
    const handler = createSubtitleExportHandler({
      selectSavePath: vi.fn().mockResolvedValue("/library/RJ01000001/track.zh.srt"),
      writeFile,
    });

    await expect(
      handler({
        cues,
        mode: "zh",
        libraryRoot: "/library",
        defaultFileName: "track.zh.srt",
      }),
    ).rejects.toThrow(/read-only library root/);
    expect(writeFile).not.toHaveBeenCalled();
  });
});
