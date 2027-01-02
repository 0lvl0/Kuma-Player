import type { LibraryMediaItem } from "../shared/types";
import type { PlayableMediaItem } from "./hooks/usePlaybackSession";

const names = new Intl.Collator("zh-CN", { numeric: true });
const orders = new WeakMap<LibraryMediaItem[], PlayableMediaItem[]>();

function compareFolders(a: string[], b: string[]) {
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (a[i] === b[i]) continue;
    // Distinct folders such as CD1 and CD01 must never interleave.
    return names.compare(a[i], b[i]) || (a[i] < b[i] ? -1 : 1);
  }
  return a.length - b.length;
}

// Keep the catalog and duplicate ordinals intact. Only reorder audio slots
// in the default queue, leaving video order and explicit selections alone.
export function naturalPlayback(files: LibraryMediaItem[]) {
  const cached = orders.get(files);
  if (cached) return cached;
  const queue = files.filter((file): file is PlayableMediaItem => file.type === "audio" || file.type === "video");
  const audio = queue.filter(file => file.type === "audio").map(file => {
    const folder = file.relativePath.split(/[/\\]/).filter(Boolean);
    return { file, folder, name: folder.pop() ?? "" };
  });
  audio.sort((a, b) => compareFolders(a.folder, b.folder) || names.compare(a.name, b.name));
  let index = 0;
  for (let i = 0; i < queue.length; i++) {
    if (queue[i].type === "audio") queue[i] = audio[index++].file;
  }
  orders.set(files, queue);
  return queue;
}
