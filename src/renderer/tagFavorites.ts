import type { KikoeruTag } from "../shared/kikoeru";
import { isAsmrServerUrl } from "../shared/kikoeruProvider";

const storageKey = "library.favoriteTags.v2";

interface TagPreference {
  keys: string[];
  liked: boolean;
}

export interface TagFavorites {
  entries: TagPreference[];
  migrated: string[];
}

function normalize(name: string) {
  return name.normalize("NFKC").trim().toLowerCase().replace(/\s+/g, " ").replace(/\s*\/\s*/g, "/");
}

function keysFor(tag: KikoeruTag) {
  // A shared number alone isn't a match. A number plus the original name can
  // distinguish two ASMR.one tags that share the same translated label.
  return [
    ...[tag.name, ...(tag.aliases ?? [])].map(name => `name:${normalize(name)}`),
    `id:${tag.id}:${normalize(tag.originalName ?? tag.name)}`,
  ];
}

export function readTagFavorites(): TagFavorites {
  try {
    const data = JSON.parse(localStorage.getItem(storageKey) ?? "null");
    if (Array.isArray(data?.entries) && Array.isArray(data.migrated)
      && data.entries.every((item: TagPreference) => typeof item?.liked === "boolean"
        && Array.isArray(item.keys) && item.keys.every(key => typeof key === "string"))) return data;
  } catch { /* Keep the picker usable if local storage is unavailable. */ }
  return { entries: [], migrated: [] };
}

export function saveTagFavorites(favorites: TagFavorites) {
  localStorage.setItem(storageKey, JSON.stringify(favorites));
}

export function favoriteTagIds(favorites: TagFavorites, tags: KikoeruTag[]) {
  const liked = new Set(favorites.entries.flatMap(entry => entry.liked ? entry.keys : []));
  return new Set(tags.filter(tag => keysFor(tag).some(key => liked.has(key))).map(tag => tag.id));
}

export function setTagFavorite(favorites: TagFavorites, tag: KikoeruTag, liked: boolean): TagFavorites {
  const keys = new Set(keysFor(tag));
  const entries = favorites.entries.filter(entry => {
    if (!entry.keys.some(key => keys.has(key))) return true;
    for (const key of entry.keys) keys.add(key);
    return false;
  });
  // Keep an explicit removal so a server that comes back online later can't restore it.
  return { ...favorites, entries: [...entries, { keys: [...keys], liked }] };
}

export function legacyTagLikes(path: string, favorites: TagFavorites) {
  const key = isAsmrServerUrl(path) ? "asmr.favoriteTags.v1" : `kikoeru.favoriteTags.v1:${path}`;
  if (favorites.migrated.includes(key)) return;
  try {
    const stored = JSON.parse(localStorage.getItem(key) ?? "[]");
    const ids = new Set<number>(Array.isArray(stored) ? stored.filter(Number.isSafeInteger) : []);
    if (ids.size) return { key, ids };
  } catch { /* Leave unreadable legacy data intact. */ }
}

export function importTagLikes(favorites: TagFavorites, legacy: ReturnType<typeof legacyTagLikes>, tags?: KikoeruTag[]) {
  if (!legacy || !tags || favorites.migrated.includes(legacy.key)) return favorites;
  let next = favorites;
  const pending = new Set(legacy.ids);
  for (const tag of tags) {
    if (!pending.delete(tag.id)) continue;
    const keys = keysFor(tag);
    const existing = next.entries.find(entry => entry.keys.some(key => keys.includes(key)));
    if (!existing || keys.some(key => !existing.keys.includes(key))) {
      next = setTagFavorite(next, tag, existing?.liked ?? true);
    }
  }
  // Only resolve old IDs against their own directory. Retry missing ones on a later visit.
  return pending.size ? next : { ...next, migrated: [...next.migrated, legacy.key] };
}
