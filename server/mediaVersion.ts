import { createHash } from "node:crypto";
import type { BigIntStats } from "node:fs";

// Keep the playback ID stable while detecting replacements without reading the whole video.
export function mediaVersion(stat: BigIntStats): string {
  const stamp = [stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs, stat.birthtimeNs].join(":");
  return createHash("sha256").update(stamp).digest("hex").slice(0, 24);
}
