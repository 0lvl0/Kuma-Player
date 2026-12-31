import { describe, expect, it } from "vitest";
import { parseSrt } from "../../../src/main/subtitles/parsers/srtParser";
import { parseVtt } from "../../../src/main/subtitles/parsers/vttParser";

it.each([" ", "\t"])("空白行 %j 分隔 SRT 和 VTT 中的独立台词", (separator) => {
  const text = `1\r\n00:00:01.000 --> 00:00:02.000\r\n第一句\r\n${separator}\r\n2\r\n00:00:12.000 --> 00:00:15.000\r\n下一句`;
  for (const cues of [parseSrt(text), parseVtt("WEBVTT\r\n\r\n" + text)]) {
    expect(cues.map(cue => [cue.startMs, cue.sourceText])).toEqual([[1000, "第一句"], [12000, "下一句"]]);
  }
});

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
