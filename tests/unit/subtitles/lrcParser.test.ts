import { describe, expect, it } from "vitest";
import { parseLrc } from "../../../src/main/subtitles/parsers/lrcParser";

describe("parseLrc", () => {
  it("uses the next cue as the current cue end time", () => {
    expect(parseLrc(`[00:01.00]こんにちは\n[00:03.50]またね`)).toEqual([
      {
        startMs: 1000,
        endMs: 3500,
        sourceText: "こんにちは",
        translatedText: null,
        editedText: null,
      },
      {
        startMs: 3500,
        endMs: 8500,
        sourceText: "またね",
        translatedText: null,
        editedText: null,
      },
    ]);
  });
});
