import { describe, expect, it } from "vitest";
import { parseAss } from "../../../src/main/subtitles/parsers/assParser";

describe("parseAss", () => {
  it("parses dialogue rows and strips simple style tags", () => {
    expect(
      parseAss(`Dialogue: 0,0:00:01.00,0:00:03.50,Default,,0,0,0,,{\\i1}こんにちは`),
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
