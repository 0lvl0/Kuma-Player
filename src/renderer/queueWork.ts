import { isAsmrServerUrl } from "../shared/kikoeruProvider";
import { isOfflineWorkId } from "../shared/offline";
import type { LibraryMediaItem, LibraryWorkSummary } from "../shared/types";
import { getWorkDisplayCode } from "./components/workMetadata";

// A shared Kikoeru link isn't enough to identify the row a menu opened on.
// Keep the ordinary path for unique files, and qualify only repeated URLs.
const menuKeys = new WeakMap<LibraryMediaItem[], Map<LibraryMediaItem, string>>();
export function queueMenuKeys(work: LibraryWorkSummary) {
  if (work.sourceType !== "kikoeru") return;
  const files = work.mediaFiles;
  let keys = menuKeys.get(files);
  if (!keys) {
    keys = new Map();
    const seen = new Set<string>();
    for (const [index, file] of files.entries()) {
      if (file.type === "image") continue;
      if (seen.has(file.path)) keys.set(file, JSON.stringify([file.path, file.relativePath, index]));
      seen.add(file.path);
    }
    menuKeys.set(files, keys);
  }
  return keys;
}

interface QueueWork {
  id: string;
  label: string;
}

function source(work: LibraryWorkSummary) {
  if (work.sourceType === "kikoeru") return work.rootPaths?.some(isAsmrServerUrl) ? "ASMR.ONE" : "Kikoeru";
  return isOfflineWorkId(work.id) ? "离线" : "本地";
}

function title(work: LibraryWorkSummary) {
  const name = work.title?.trim();
  if (name) return name;
  const code = getWorkDisplayCode(work);
  return code && /^(?:RJ|BJ|VJ)\d+$/i.test(code) ? code : "未命名作品";
}

// Index only visible works, since the owners map may also contain rows reserved
// for undoing a shuffle. Don't read the paths or format offscreen track names.
export function queueWorkLookup(queue?: LibraryMediaItem[], owners?: ReadonlyMap<LibraryMediaItem, LibraryWorkSummary>) {
  if (!owners || !queue || queue.length < 2) return;
  const works = new Map<string, QueueWork>();
  const titles = new Map<string, LibraryWorkSummary[]>();
  for (const item of queue) {
    const work = owners.get(item);
    if (!work || works.has(work.id)) continue;
    const label = title(work);
    works.set(work.id, { id: work.id, label });
    const key = label.normalize("NFKC").toLowerCase().replace(/\s+/g, " ");
    const group = titles.get(key);
    if (group) group.push(work);
    else titles.set(key, [work]);
  }
  if (works.size < 2) return;
  for (const group of titles.values()) {
    if (group.length < 2) continue;
    // Prefix the distinction so a narrow row cannot truncate it. Stable IDs
    // order ties without displaying server URLs or local paths.
    const sources = new Map<string, string[]>();
    for (const work of group) {
      const name = source(work);
      const ids = sources.get(name);
      if (ids) ids.push(work.id);
      else sources.set(name, [work.id]);
    }
    for (const [name, ids] of sources) {
      ids.sort().forEach((id, index) => {
        const work = works.get(id)!;
        const prefix = ids.length > 1 ? `${name} ${index + 1}` : name;
        work.label = `${prefix} · ${work.label}`;
      });
    }
  }
  return (item: LibraryMediaItem) => {
    const owner = owners.get(item);
    return owner && works.get(owner.id);
  };
}
