import { describe, expect, it } from "vitest";
import { parseSubtitleTextByPath } from "../../../src/main/subtitles/subtitleFileParser";

describe("parseSubtitleTextByPath", () => {
  it("parses supported subtitle formats by file extension", () => {
    expect(parseSubtitleTextByPath("track.srt", "1\n00:00:01,000 --> 00:00:02,000\nこんにちは")).toEqual([
      {
        startMs: 1000,
        endMs: 2000,
        sourceText: "こんにちは",
        translatedText: null,
        editedText: null,
      },
    ]);

    expect(parseSubtitleTextByPath("track.lrc", "[00:01.00]hello")[0]).toEqual(
      expect.objectContaining({
        startMs: 1000,
        sourceText: "hello",
      }),
    );
  });

  it("rejects unsupported subtitle extensions", () => {
    expect(() => parseSubtitleTextByPath("track.txt", "hello")).toThrow(/Unsupported subtitle extension/);
  });
});
