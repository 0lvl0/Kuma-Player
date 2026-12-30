import { describe, expect, it } from "vitest";
import { displayTextForCue, findCueAt } from "../../../src/main/subtitles/subtitleEngine";
import type { SubtitleCue } from "../../../src/shared/types";

const cues: SubtitleCue[] = [
  {
    workId: 1,
    fileId: 2,
    startMs: 1000,
    endMs: 3000,
    sourceText: "こんにちは",
    translatedText: "你好",
    editedText: null,
  },
];

describe("subtitleEngine", () => {
  it("finds the cue active at a playback position", () => {
    expect(findCueAt(cues, 1500)).toBe(cues[0]);
    expect(findCueAt(cues, 3000)).toBeNull();
  });

  it("preserves line breaks in a subtitle file and any existing translation", () => {
    const multiline = { ...cues[0], sourceText: "一行目\n二行目", translatedText: null };
    expect(displayTextForCue(multiline)).toBe(multiline.sourceText);
    expect(displayTextForCue(cues[0])).toBe("こんにちは\n你好");
  });
});
