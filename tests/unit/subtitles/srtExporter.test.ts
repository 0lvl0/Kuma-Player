import { describe, expect, it } from "vitest";
import { exportCuesToSrt } from "../../../src/main/subtitles/srtExporter";
import type { SubtitleCue } from "../../../src/shared/types";

const cues: SubtitleCue[] = [
  {
    workId: 1,
    fileId: 2,
    startMs: 1000,
    endMs: 2500,
    sourceText: "こんにちは",
    translatedText: "你好",
    editedText: "您好",
  },
  {
    workId: 1,
    fileId: 2,
    startMs: 61000,
    endMs: 62500,
    sourceText: "またね",
    translatedText: "回头见",
    editedText: null,
  },
];

describe("exportCuesToSrt", () => {
  it("exports translated text as zh-only SRT and prefers manual edits", () => {
    expect(exportCuesToSrt(cues, "zh")).toBe(
      [
        "1",
        "00:00:01,000 --> 00:00:02,500",
        "您好",
        "",
        "2",
        "00:01:01,000 --> 00:01:02,500",
        "回头见",
        "",
      ].join("\n"),
    );
  });

  it("exports source and translated text as bilingual SRT", () => {
    expect(exportCuesToSrt(cues, "bilingual")).toContain("こんにちは\n您好");
  });
});
