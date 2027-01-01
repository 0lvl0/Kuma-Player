import { audioExtensions } from "../shared/mediaTypes";
import type { LibraryMediaItem } from "../shared/types";

const formats = audioExtensions.join("|");
const extension = new RegExp(`\\.(${formats})$`);
const formatLabel = new RegExp(`(?:^|[ ._【(\\[-])(?:${formats})(?:版|形式)?[】)\\]]?$`);

function withoutFormatLabel(part: string) {
  return part.trim().replace(formatLabel, "").trim();
}

export function audioVersion(item: LibraryMediaItem) {
  const parts = item.relativePath.normalize("NFKC").toLowerCase().split(/[\\/]/).filter(Boolean);
  const file = parts.pop() ?? "";
  const format = extension.exec(file)?.[1];
  const stem = file.replace(extension, "");
  // Only discard format labels. Different chapters often reuse the same filenames.
  const directories = parts.map(withoutFormatLabel).filter(Boolean);
  const key = [...directories, withoutFormatLabel(stem) || stem].join("/");
  return { key, format };
}

/** Shuffle once so next, previous and manual reordering share the same visible order. */
export function shuffleAudioQueue<T extends LibraryMediaItem>(items: T[], current: T, ownerNumber?: (item: T) => number): T[] {
  const preferred = audioVersion(current).format;
  const selected = new Map<string, string>();
  const audio = items.filter((item) => item.type === "audio").map((item) => {
    const { key, format } = audioVersion(item);
    return { item, format, key: ownerNumber ? `${ownerNumber(item)}/${key}` : key };
  });
  for (const { key, format } of audio) {
    if (format && (!selected.has(key) || format === preferred)) selected.set(key, format);
  }

  const rest = audio
    .filter(({ item, key, format }) => item !== current && (!format || selected.get(key) === format))
    .map(({ item }) => item);
  for (let i = rest.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [rest[i], rest[j]] = [rest[j], rest[i]];
  }
  return [current, ...rest];
}
