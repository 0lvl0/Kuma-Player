import path from "node:path";
import { parseAss } from "./parsers/assParser.js";
import { parseLrc } from "./parsers/lrcParser.js";
import { parseSrt } from "./parsers/srtParser.js";
import { parseVtt } from "./parsers/vttParser.js";
import type { ParsedCue } from "./types.js";

export function parseSubtitleTextByPath(filePath: string, text: string): ParsedCue[] {
  const ext = path.extname(filePath).toLowerCase();

  if (ext === ".srt") return parseSrt(text);
  if (ext === ".vtt") return parseVtt(text);
  if (ext === ".lrc") return parseLrc(text);
  if (ext === ".ass") return parseAss(text);

  throw new Error(`Unsupported subtitle extension: ${ext || "(none)"}`);
}
