import { describe, expect, it } from "vitest";
import { parseSrt } from "../../../src/main/subtitles/parsers/srtParser";

describe("parseSrt", () => {
  it("parses SRT cues into normalized milliseconds", () => {
    expect(
      parseSrt(`1
00:00:01,000 --> 00:00:03,500
こんにちは`),
    ).toEqual([
      {
        startMs: 1000,
        endMs: 3500,
        sourceText: "こんにちは",
        translatedText: null,
        editedText: null,
      },
    ]);
  });
});
