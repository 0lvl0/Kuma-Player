import path from "node:path";
import {
  audioExtensions,
  imageExtensions,
  subtitleExtensions,
  videoExtensions,
  type MediaType,
} from "../../shared/mediaTypes.js";

export function classifyMediaFile(filePath: string): MediaType | null {
  const ext = path.extname(filePath).slice(1).toLowerCase();
  if ((audioExtensions as readonly string[]).includes(ext)) return "audio";
  if ((videoExtensions as readonly string[]).includes(ext)) return "video";
  if ((imageExtensions as readonly string[]).includes(ext)) return "image";
  if ((subtitleExtensions as readonly string[]).includes(ext)) return "subtitle";
  return null;
}
