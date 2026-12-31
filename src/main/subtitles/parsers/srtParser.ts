import type { ParsedCue } from "../types.js";
import { parseTimestampToMs } from "../time.js";

export function parseSrt(input: string): ParsedCue[] {
  return input
    .replace(/\r/g, "")
    .split(/\n\s*\n/)
    .flatMap((block) => {
      const lines = block
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);
      const timingIndex = lines.findIndex((line) => line.includes("-->"));
      if (timingIndex < 0) return [];

      const [start, end] = lines[timingIndex].split("-->").map((part) => part.trim().split(/\s+/)[0]);
      const sourceText = lines.slice(timingIndex + 1).join("\n").trim();
      if (!sourceText) return [];

      return [
        {
          startMs: parseTimestampToMs(start),
          endMs: parseTimestampToMs(end),
          sourceText,
          translatedText: null,
          editedText: null,
        },
      ];
    });
}
