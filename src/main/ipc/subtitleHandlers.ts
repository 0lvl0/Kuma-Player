import type { readFile as nodeReadFile } from "node:fs/promises";
import { parseSubtitleTextByPath } from "../subtitles/subtitleFileParser.js";
import { parseAss } from "../subtitles/parsers/assParser.js";
import { parseLrc } from "../subtitles/parsers/lrcParser.js";
import { parseSrt } from "../subtitles/parsers/srtParser.js";
import { parseVtt } from "../subtitles/parsers/vttParser.js";

export interface SubtitleParsePayload {
  path: string;
}

interface CreateSubtitleParseHandlerOptions {
  readFile: typeof nodeReadFile;
  fetchText?: (url: string) => Promise<string>;
}

export function createSubtitleParseHandler({ readFile, fetchText = defaultFetchText }: CreateSubtitleParseHandlerOptions) {
  return async (payload: SubtitleParsePayload) => {
    if (!payload.path) throw new Error("Subtitle path is required");

    const text = isHttpUrl(payload.path) ? await fetchText(payload.path) : await readFile(payload.path, "utf8");
    try {
      return parseSubtitleTextByPath(payload.path, text);
    } catch (error) {
      if (!isUnsupportedExtensionError(error)) throw error;
      return parseSubtitleTextByContent(text);
    }
  };
}

function isHttpUrl(value: string): boolean {
  return /^https?:\/\//i.test(value);
}

async function defaultFetchText(url: string): Promise<string> {
  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`远程字幕下载失败：HTTP ${response.status}`);
  }
  return response.text();
}

function isUnsupportedExtensionError(error: unknown): boolean {
  return error instanceof Error && /Unsupported subtitle extension/.test(error.message);
}

function parseSubtitleTextByContent(text: string) {
  const normalized = text.trimStart();
  if (/^WEBVTT\b/i.test(normalized)) return parseVtt(text);
  if (/^\[Script Info\]/i.test(normalized) || /^Dialogue:/im.test(normalized)) return parseAss(text);
  if (/^\[\d{1,2}:\d{2}(?:\.\d+)?\]/m.test(normalized)) return parseLrc(text);
  if (/-->/m.test(normalized)) return parseSrt(text);
  throw new Error("无法识别远程字幕格式。");
}
