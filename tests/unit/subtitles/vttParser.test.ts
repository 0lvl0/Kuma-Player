import { describe, expect, it } from "vitest";
import { parseVtt } from "../../../src/main/subtitles/parsers/vttParser";

describe("parseVtt", () => {
  it("parses VTT cues with a WEBVTT header", () => {
    expect(
      parseVtt(`WEBVTT

00:00:02.000 --> 00:00:04.250
こんばんは`),
    ).toEqual([
      {
        startMs: 2000,
        endMs: 4250,
        sourceText: "こんばんは",
        translatedText: null,
        editedText: null,
      },
    ]);
  });
});
