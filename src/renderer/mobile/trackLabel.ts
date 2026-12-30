import { audioExtensions, videoExtensions } from "../../shared/mediaTypes";

const mediaSuffix = new RegExp(`\\.(?:${[...audioExtensions, ...videoExtensions, "aac", "opus", "m4b", "m4v", "mov"].join("|")})$`, "i");

/** File hierarchy and extensions stay in the file browser, not the transport. */
export function trackLabel(path: string | null, trackNumber?: number) {
  const filename = path?.split(/[\\/]/).pop() ?? "";
  const baseName = filename.replace(mediaSuffix, "");
  return baseName.replace(/^\s*(\d+)(?:[\s·_、–—-]+|\.(?!\d)\s*)(?=\S)/, (prefix, number) =>
    Number(number) === trackNumber ? "" : prefix) || filename;
}
