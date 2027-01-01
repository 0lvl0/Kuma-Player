import type { LibraryMediaItem } from "../shared/types";

// A queue moves the original directory objects. Even the URL, relative name
// and media ID together can be identical for two different rows.
const keys = new WeakMap<LibraryMediaItem, string>();
let sequence = 0;

export function queueRowKey(item: LibraryMediaItem) {
  let key = keys.get(item);
  if (!key) {
    key = String(++sequence);
    keys.set(item, key);
  }
  return key;
}
