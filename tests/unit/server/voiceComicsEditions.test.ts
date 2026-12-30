import { describe, expect, it } from "vitest";
import { voiceComicEditionFromPath } from "../../../server/voiceComics/editions";

describe("voiceComicEditionFromPath", () => {
  it.each([
    "RJ99000002_chn/episode.mp4",
    "RJ99000002/episode_CHN.mkv",
    "[汉化]/作品/movie.mp4",
    "作品_漢化版/movie.mp4",
    "作品/episode_中国翻訳.mp4",
    "中國翻譯/episode.mp4",
    "作品/episode_中国翻译.mkv",
    "中文翻译/episode.mp4",
    "作品/episode_中文翻訳.mp4",
    "作品/[zh]/episode.mp4",
    "作品/movie-CN.mp4",
    "作品\\漢化\\episode.mp4",
  ])("recognizes an explicit translated edition in %s", (relativePath) => {
    expect(voiceComicEditionFromPath(relativePath)).toBe("translated");
  });

  it.each([
    "RJ99000002_jp/episode.mp4",
    "作品/episode_JP.mkv",
    "日文版/episode.mp4",
    "作品/episode_日语版.mp4",
    "作品/episode_日本語.mp4",
    "原版/episode.mp4",
    "作品/[ja]/episode.mp4",
    "作品/movie-JPN.mp4",
    "original/episode.mp4",
  ])("没有汉化标记时归为日文原版：%s", (relativePath) => {
    expect(voiceComicEditionFromPath(relativePath)).toBe("original");
  });

  it.each([
    "",
    "RJ99000002/movie.mp4",
    "作品/movie_2up_1080p.mp4",
    "作品/movie_双页_4K.mkv",
    "作品/中文字幕/movie.srt",
    "作品/日文字幕/movie.srt",
    "作品/中文配音/audio.mp3",
    "作品/日语音轨/audio.wav",
    "作品/未汉化/movie.mp4",
    "作品/無漢化/movie.mp4",
    "作品/subtitles/movie.srt",
    "作品/audio-Japanese.wav",
    "作品/jpeg/cover.jpg",
    "作品/JPEG/cover.JPEG",
    "作品/image.jpG",
    "作品/CHNvoice/movie.mp4",
    "作品/PROJECT/movie.mp4",
    "作品/CNversion/movie.mp4",
    "作品/简中/movie.mp4",
    "作品/中文版/movie.mp4",
    "作品/movie_CHS.mp4",
    "作品/RAW/movie.mp4",
    "作品/生肉/movie.mp4",
    "作品/無修正/movie.mp4",
    "作品/原文/movie.mp4",
  ])("未标记、无汉化或无关描述默认日文原版，不扩大汉化标签：%s", (relativePath) => {
    expect(voiceComicEditionFromPath(relativePath)).toBe("original");
  });

  it.each([
    "汉化/作品_jp/movie.mp4",
    "原版/作品_chn.mp4",
    "作品/[JP]/movie-CN.mkv",
    "中文翻译/日文版/movie.mp4",
  ])("同时存在原版标签时，明确汉化标记仍然优先：%s", (relativePath) => {
    expect(voiceComicEditionFromPath(relativePath)).toBe("translated");
  });

  it("inherits the directory edition regardless of layout, resolution and subtitle filenames", () => {
    for (const suffix of ["movie.mp4", "movie_2up_1080p.mp4", "movie_双页_4K.mkv", "movie.srt"]) {
      expect(voiceComicEditionFromPath(`作品_chn/${suffix}`)).toBe("translated");
      expect(voiceComicEditionFromPath(`作品_jp/${suffix}`)).toBe("original");
    }
  });

  it("does not discard a separate explicit edition marker beside a language description", () => {
    expect(voiceComicEditionFromPath("汉化/日文字幕/movie.mp4")).toBe("translated");
    expect(voiceComicEditionFromPath("原版/中文字幕/movie.mp4")).toBe("original");
  });
});
