import { expect, it } from "vitest";
import { findMatchingSubtitle } from "../../../src/main/library/subtitleMatcher";

it("同目录部分匹配排除冲突轨号，仍优先同轨号，其次跨目录严格同名", () => {
  const files = ["CD/Track10.srt", "字幕/Track1.lrc", "CD/1.srt", "字幕/11.zh.srt"]
    .map(relativePath => ({ relativePath, path: relativePath, url: relativePath }));
  expect(findMatchingSubtitle("CD/11.mp3", files)).toBeUndefined();
  expect(findMatchingSubtitle("CD/Track1.wav", files)).toBe(files[2]);
  expect(findMatchingSubtitle("CD/Track10.wav", files)).toBe(files[0]);
  expect(findMatchingSubtitle("CD\\Track1.wav", files.slice(0, 2))).toBe(files[1]);
});
