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

it.each([
  ["Track1", "[日文]Track10", "[日文]Track1.zh"],
  ["01", "【中文】101", "【中文】0001.zh"],
  ["【中文】101", "01", "101"],
  ["章节1", "章节11", "章节1.译文"],
  ["001", "【中文】1001", "Track 1.zh"],
  ["00", "[日文]001", "[日文]000"],
  ["Track0", "[译]Track01", "[译]Track00"],
])("部分匹配保留完整轨号，%s 不会误配 %s", (audio, wrong, local) => {
  const files = [`CD/${wrong}.srt`, `字幕/${audio}.lrc`, `CD/${local}.vtt`]
    .map(relativePath => ({ relativePath, path: relativePath, url: relativePath }));
  const path = `CD/${audio}.wav`;
  expect(findMatchingSubtitle(path, files.slice(0, 1))).toBeUndefined();
  expect(findMatchingSubtitle(path, files.slice(0, 2))).toBe(files[1]);
  expect(findMatchingSubtitle(path, files)).toBe(files[2]);
});
