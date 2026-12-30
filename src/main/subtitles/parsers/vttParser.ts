import { parseSrt } from "./srtParser.js";

export function parseVtt(input: string) {
  const withoutHeader = input.replace(/^\s*WEBVTT[^\n]*\n+/i, "");
  return parseSrt(withoutHeader);
}
