import type { ParsedCue } from "../types.js";
import { parseTimestampToMs } from "../time.js";

export function parseAss(input: string): ParsedCue[] {
  return input
    .replace(/\r/g, "")
    .split("\n")
    .flatMap((line) => {
      if (!line.startsWith("Dialogue:")) return [];

      const payload = line.slice("Dialogue:".length).trim();
      const fields = payload.split(",");
      if (fields.length < 10) return [];

      const start = fields[1];
      const end = fields[2];
      const text = fields
        .slice(9)
        .join(",")
        .replace(/\{[^}]*\}/g, "")
        .replace(/\\N/g, "\n")
        .trim();
      if (!text) return [];

      return [
        {
          startMs: parseTimestampToMs(start),
          endMs: parseTimestampToMs(end),
          sourceText: text,
          translatedText: null,
          editedText: null,
        },
      ];
    });
}
