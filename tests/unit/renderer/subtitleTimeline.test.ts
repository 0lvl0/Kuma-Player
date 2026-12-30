import { describe, expect, it } from "vitest";
import { cueSeekSeconds, currentSubtitleText, subtitleParagraphs, transcriptPosition } from "../../../src/renderer/subtitleTimeline";
import type { SubtitleCue } from "../../../src/shared/types";

const cues: SubtitleCue[] = [
  {
    workId: 1,
    fileId: 1,
    startMs: 1000,
    endMs: 2500,
    sourceText: "こんにちは",
    translatedText: null,
    editedText: null,
  },
  {
    workId: 1,
    fileId: 1,
    startMs: 3000,
    endMs: 4500,
    sourceText: "またね",
    translatedText: "再见",
    editedText: null,
  },
];

it("同一时间的断句自动接排，保留原译文、段落和对话的分隔", () => {
  const cue = { ...cues[1], sourceText: "一起去\r\n 看海吧。\n\n明天见。", editedText: "Let's go\n to the sea." };
  expect(subtitleParagraphs(cue)).toEqual(["一起去看海吧。\n\n明天见。", "Let's go to the sea."]);
  expect(cue.sourceText).toBe("一起去\r\n 看海吧。\n\n明天见。");
  expect(subtitleParagraphs({ ...cues[0], sourceText: "— 你好\n— 晚安" })).toEqual(["— 你好\n— 晚安"]);
  expect(subtitleParagraphs({ ...cues[0], sourceText: "こん\nにちは" })).toEqual(["こんにちは"]);
});

describe("currentSubtitleText", () => {
  it("延后、提前与点句跳转使用同一时钟，开头不泄露后文，向后拖动会重新隐藏", () => {
    expect(currentSubtitleText(cues, 1.1, 500)).toBe("");
    expect(transcriptPosition(cues, 1.1, 500, true)).toEqual({ active: -1, anchor: -1, count: 0, preview: cues[0] });
    expect(transcriptPosition(cues, 2.5, -500, true)).toEqual({ active: 1, anchor: 1, count: 2, preview: undefined });
    expect(currentSubtitleText(cues, 2.5, -500)).toBe("またね\n再见");
    expect(transcriptPosition(cues, 2.4, -500, true)).toEqual({ active: 0, anchor: 0, count: 1, preview: cues[1] });
    expect(cueSeekSeconds(cues[0], -1500)).toBe(0);
    const precise = { ...cues[0], startMs: 501 };
    const target = cueSeekSeconds(precise, 500);
    expect(target).toBe(1.001);
    expect(currentSubtitleText([precise], target, 500)).toBe("こんにちは");
  });

  it("只预热下一句会高亮的台词，跳过被完全覆盖的短句", () => {
    const overlap = { ...cues[0], startMs: 1200, endMs: 1500, sourceText: "短句" };
    expect(transcriptPosition([cues[0], overlap, cues[1]], 1.1, 0, true).preview).toBe(cues[1]);
    expect(transcriptPosition([cues[0], overlap], 1.1, 0, true).preview).toBeUndefined();
    expect(transcriptPosition(cues, 1.1).preview).toBeUndefined();
    expect(transcriptPosition([], 0, 0, true).preview).toBeUndefined();
  });

  it("holds the previous cue through a gap, including when seeking backwards", () => {
    expect(currentSubtitleText(cues, 0.9)).toBe("");
    expect(currentSubtitleText(cues, 2.5)).toBe("こんにちは");
    expect(currentSubtitleText(cues, 2.999)).toBe("こんにちは");
    expect(currentSubtitleText(cues, 3)).toBe("またね\n再见");
    expect(currentSubtitleText(cues, 2.75)).toBe("こんにちは");
    expect(currentSubtitleText([], 2.75)).toBe("");
  });

  it("returns active subtitle text for an audio position", () => {
    expect(currentSubtitleText(cues, 1.5)).toBe("こんにちは");
    expect(currentSubtitleText(cues, 3.2)).toBe("またね\n再见");
    expect(currentSubtitleText(cues, 5)).toBe("");
  });

  it("keeps an active line when a shorter cue overlaps it", () => {
    const overlapping = [{ ...cues[0], endMs: 6000 }, cues[1]];
    expect(currentSubtitleText(overlapping, 3.2)).toBe("こんにちは");
    expect(currentSubtitleText(overlapping, 5)).toBe("こんにちは");
    expect(currentSubtitleText(overlapping, 6)).toBe("");
  });
});
