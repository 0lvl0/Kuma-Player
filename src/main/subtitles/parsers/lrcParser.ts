import type { ParsedCue } from "../types.js";
import { parseTimestampToMs } from "../time.js";

const lrcLinePattern = /^\[(\d{1,2}:\d{2}(?:\.\d{1,3})?)\](.*)$/;

export function parseLrc(input: string): ParsedCue[] {
  const starts = input
    .replace(/\r/g, "")
    .split("\n")
    .flatMap((line) => {
      const match = line.match(lrcLinePattern);
      if (!match) return [];
      const sourceText = match[2].trim();
      if (!sourceText) return [];
      return [{ startMs: parseTimestampToMs(match[1]), sourceText }];
    })
    .sort((a, b) => a.startMs - b.startMs);

  return starts.map((cue, index) => ({
    startMs: cue.startMs,
    endMs: starts[index + 1]?.startMs ?? cue.startMs + 5000,
    sourceText: cue.sourceText,
    translatedText: null,
    editedText: null,
  }));
}
