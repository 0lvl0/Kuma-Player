import type { LibraryMediaItem, LibraryWorkSummary } from "../shared/types";
import type { PlaybackSession, PlayableMediaItem } from "./hooks/usePlaybackSession";
import { audioVersion } from "./shuffleAudioQueue";
import { naturalPlayback } from "./trackOrder";

import type { NativeHistory, SavedQueue as SavedPlayback } from "../shared/queueHistory";

const storageKey = (workId: string) => `playback.queue.v1:${workId}`;

// A mount, signed URL or mobile gateway may change between visits. Only keep
// relative names, disambiguating repeated names by their occurrence in the work.
function catalog(files: LibraryMediaItem[]) {
  const occurrences = new Map<string, number>();
  const items = new Map<string, PlayableMediaItem>();
  for (const item of files) {
    if (item.type !== "audio" && item.type !== "video") continue;
    const name = `${item.type}:${item.relativePath}`;
    const occurrence = occurrences.get(name) ?? 0;
    occurrences.set(name, occurrence + 1);
    items.set(`${occurrence}:${name}`, item as PlayableMediaItem);
  }
  return items;
}

function readPlayback(workId: string): SavedPlayback | null {
  try {
    const saved = JSON.parse(localStorage.getItem(storageKey(workId)) ?? "null");
    if (typeof saved?.track !== "string") return null;
    if (saved.manual !== undefined && !Array.isArray(saved.manual)) return null;
    if (saved.shuffled !== undefined && !Array.isArray(saved.shuffled)) return null;
    return saved;
  } catch {
    return null;
  }
}

const duplicateIndexes = new WeakMap<LibraryMediaItem[], Map<LibraryMediaItem, number>>();
const scopes = new WeakMap<LibraryMediaItem[], string>();
// A failed read is not an empty layout. Leave disk history alone until a
// subsequent full read succeeds, including during a WebView fallback.
const unreadable = new WeakSet<LibraryMediaItem[]>();

// A renewed directory is not a new login. Keep the scope that actually
// opened this queue, including the decision not to overwrite unreadable data.
export function playbackScope(work: LibraryWorkSummary) {
  return unreadable.has(work.mediaFiles) ? null : scopes.get(work.mediaFiles);
}

// Index duplicates once per immutable directory, before any ordering edits.
// A directory without duplicate names only keeps an empty map.
function duplicateOrdinals(files: LibraryMediaItem[]) {
  let duplicates = duplicateIndexes.get(files);
  if (!duplicates) {
    duplicates = new Map();
    const counts = new Map<string, number>();
    for (const f of files) {
      if (f.type === "image") continue;
      const k = f.type + ":" + f.relativePath;
      const n = counts.get(k) ?? 0;
      if (n) duplicates.set(f, n);
      counts.set(k, n + 1);
    }
    duplicateIndexes.set(files, duplicates);
  }
  return duplicates;
}

export function occurrence(files: LibraryMediaItem[], item: LibraryMediaItem) {
  return duplicateOrdinals(files).get(item) ?? 0;
}

// One recording can appear in several branches, even twice under the same
// name. A playback entry survives URL renewal and queue reordering.
export function playbackEntry(work: LibraryWorkSummary, item: LibraryMediaItem) {
  return [work.id, item.type, item.relativePath, item.id, occurrence(work.mediaFiles, item)].join("\0");
}

type Pairing = Map<LibraryMediaItem, LibraryMediaItem | undefined>;

function uniquePaths(rows: LibraryMediaItem[]) {
  const paths = new Map<string, LibraryMediaItem | null>();
  for (const row of rows) paths.set(row.path, paths.has(row.path) ? null : row);
  return paths;
}

// Pair only repeated names. Reserve every unchanged, unique path before
// assigning the remaining rows in directory order: [A,B] -> [B',A].
export function pairNamesakes(from: LibraryMediaItem[], to: LibraryMediaItem[]): Pairing {
  const groups = new Map<string, { before: LibraryMediaItem[]; after: LibraryMediaItem[] }>();
  const key = (row: LibraryMediaItem) => [row.type, row.relativePath, row.id].join("\0");
  for (const files of [from, to]) {
    for (const row of duplicateOrdinals(files).keys()) {
      const name = key(row);
      if (!groups.has(name)) groups.set(name, { before: [], after: [] });
    }
  }
  const paired: Pairing = new Map();
  if (!groups.size) return paired;
  for (const row of from) groups.get(key(row))?.before.push(row);
  for (const row of to) groups.get(key(row))?.after.push(row);
  for (const { before, after } of groups.values()) {
    if (!before.length || !after.length) continue;
    const old = uniquePaths(before);
    const fresh = uniquePaths(after);
    const remaining = after.filter(row => !old.get(row.path) || !fresh.get(row.path));
    let i = 0;
    for (const row of before) {
      const exact = old.get(row.path) && fresh.get(row.path);
      paired.set(row, exact ?? remaining[i++]);
    }
  }
  return paired;
}

export function matchingPlaybackEntry(from: LibraryWorkSummary, item: LibraryMediaItem, to: LibraryWorkSummary) {
  if (from.id !== to.id) return;
  if (from.mediaFiles === to.mediaFiles) return item;
  if (to.sourceType === "kikoeru") {
    const paired = pairNamesakes(from.mediaFiles, to.mediaFiles);
    if (paired.has(item)) return paired.get(item);
  }
  const ordinal = occurrence(from.mediaFiles, item);
  return to.mediaFiles.find(row => row.type === item.type && row.relativePath === item.relativePath &&
    row.id === item.id && occurrence(to.mediaFiles, row) === ordinal);
}

// A rescan can finish while the renderer still holds the preceding
// directory. Follow proven moves only for objects in that directory.
type LocalMove = { name: string; path: string };
const localMoves = new WeakMap<LibraryMediaItem[], Map<LibraryMediaItem, LocalMove>>();
// A scan has already updated history. A passive directory refresh must
// not save a partially loaded order over a newer selection. User edits
// create a new session, so they do not inherit the scan's marker.
const localSelections = new WeakMap<PlaybackSession, symbol>();
export function noteLocalRefresh(before: PlaybackSession, after: PlaybackSession) {
  const previous = localSelections.get(before);
  if (!previous && !localMoves.has(before.work.mediaFiles)) return;
  // A cache can return an earlier directory object on an A → B → A
  // round trip. Its former move has already completed.
  if (before.work.mediaFiles !== after.work.mediaFiles) localMoves.delete(after.work.mediaFiles);
  const selection = previous ?? Symbol();
  localSelections.set(before, selection);
  localSelections.set(after, selection);
}
export function sameLocalSelection(before: PlaybackSession, after: PlaybackSession) {
  const selection = localSelections.get(before);
  return selection !== undefined && selection === localSelections.get(after);
}

export function noteLocalMoves(work: LibraryWorkSummary, changes: unknown) {
  if (work.sourceType !== "local" || !work.id.startsWith("local:root-") || !changes || typeof changes !== "object") return;
  const names = localMoves.get(work.mediaFiles) ?? new Map<LibraryMediaItem, LocalMove>();
  const paths = new Set(work.mediaFiles.map(row => row.path));
  for (const item of work.mediaFiles) {
    if (item.type === "image" || occurrence(work.mediaFiles, item)) continue;
    const prefix = "0:" + item.type + ":";
    const mapped = (changes as Record<string, unknown>)[prefix + (names.get(item)?.name ?? item.relativePath)];
    if (!Array.isArray(mapped)) continue;
    const [key, path] = mapped;
    if (typeof key === "string" && key.startsWith(prefix) && typeof path === "string" && path) {
      // A batched event can arrive after a fresh directory and a new
      // selection. A visible destination is ambiguous unless it too moved.
      if (!names.has(item) && paths.has(path) && (item.path === path || !Object.hasOwn(changes, key))) continue;
      names.set(item, { name: key.slice(prefix.length), path });
    }
  }
  localMoves.set(work.mediaFiles, names);
}

export function movedLocalFile(work: LibraryWorkSummary, item: LibraryMediaItem) {
  return localMoves.get(work.mediaFiles)?.get(item);
}

function fileKey(work: LibraryWorkSummary, item: PlayableMediaItem) {
  return occurrence(work.mediaFiles, item) + ":" + item.type + ":" + (movedLocalFile(work, item)?.name ?? item.relativePath);
}

function layout(session: PlaybackSession) {
  const order = (items: PlayableMediaItem[]) => items.map(item => fileKey(session.work, item));
  return {
    ...(session.queueMode === "manual" ? { manual: order(session.beforeShuffle ?? session.queue) } : {}),
    ...(session.beforeShuffle ? { shuffled: order(session.queue) } : {}),
  };
}

function canRemember(session: PlaybackSession) {
  if (session.historyScope === null || unreadable.has(session.work.mediaFiles)) return false;
  if (session.retireOnSkip && (session.retireOnSkip !== session.track || !session.work.mediaFiles.includes(session.track))) return false;
  if (!session.fromFileTree) return session.queueMode !== "selection" && !session.owners;
  // A reattached folder has an owner map even for a single work. Enqueuing
  // another work turns it into a mix, which must never change either cursor.
  if (session.owners) {
    for (const owner of session.owners.values()) if (owner.id !== session.work.id) return false;
  }
  return true;
}

export function nativeHistory(session: PlaybackSession, cursorOnly: boolean): NativeHistory {
  if (!canRemember(session)) return { kind: "selection" };
  if (session.fromFileTree) return { kind: "fileTree" };
  if (session.retireOnSkip) return { kind: "oneOff", index: session.queueIndex };
  if (cursorOnly) return { kind: "cursor" };
  if (session.beforeShuffle) {
    return { kind: "shuffled", ...(session.queueMode === "manual"
      ? { manual: session.beforeShuffle.map(item => fileKey(session.work, item)) } : {}) };
  }
  return { kind: session.queueMode === "manual" ? "manual" : "natural" };
}

export async function loadPlayback(work: LibraryWorkSummary, headOnly = false): Promise<SavedPlayback | null> {
  const bridge = window.dlsitePlayer?.queueHistory;
  if (!bridge) return readPlayback(work.id);
  try {
    const { scope, saved } = await bridge.read(work.id, headOnly);
    scopes.set(work.mediaFiles, scope);
    if (!headOnly) unreadable.delete(work.mediaFiles);
    if (saved) return saved;
    // Import on first use. A concurrent native selection always wins.
    const old = readPlayback(work.id);
    if (!old) return null;
    const { track, repeatMode, manual, shuffled } = old;
    const inserted = await bridge.save(work.id, scope, { track, repeatMode }, { manual, shuffled }, true);
    if (!inserted) return (await bridge.read(work.id, headOnly)).saved;
    try { localStorage.removeItem(storageKey(work.id)); } catch { /* Rust now owns the saved order. */ }
    return headOnly ? { track, repeatMode } : old;
  } catch {
    if (!headOnly) unreadable.add(work.mediaFiles);
    return work.sourceType === "kikoeru" ? null : readPlayback(work.id);
  }
}

export function forgetPlayback(workId: string) {
  const bridge = window.dlsitePlayer?.queueHistory;
  if (bridge) void bridge.read(workId, true).then(({ scope }) => bridge.forget(workId, scope)).catch(() => {});
  try { localStorage.removeItem(storageKey(workId)); } catch { /* Storage may be unavailable. */ }
}

export async function rememberWebPlayback(session: PlaybackSession, cursorOnly: boolean) {
  const bridge = window.dlsitePlayer?.queueHistory;
  if (!bridge || !canRemember(session) || session.retireOnSkip) return;
  const {work, repeatMode} = session;
  const scope = session.historyScope ?? scopes.get(work.mediaFiles) ?? (await bridge.read(work.id, true)).scope;
  if (session.historyScope === undefined) scopes.set(work.mediaFiles, scope);
  const track = fileKey(work, session.track);
  await bridge.save(work.id, scope, session.fromFileTree ? { track, repeatMode, trackOnly: true } : { track, repeatMode },
    cursorOnly || session.fromFileTree ? undefined : layout(session));
}

// Older non-Tauri renderers keep their existing on-disk format.
export function rememberPlayback(session: PlaybackSession) {
  if (!canRemember(session) || session.retireOnSkip || !session.work.mediaFiles.includes(session.track)) return;
  const track = fileKey(session.work, session.track);
  const saved: SavedPlayback = session.fromFileTree
    ? { ...(readPlayback(session.work.id) ?? { repeatMode: "off" }), track }
    : { track, repeatMode: session.repeatMode, ...layout(session) };
  try {
    localStorage.setItem(storageKey(session.work.id), JSON.stringify(saved));
  } catch {
    // A storage failure must not interrupt playback or file-position checkpoints.
  }
}

// A detail header needs one key, not an index of the entire directory.
function findSaved(files: LibraryMediaItem[], key: string) {
  const match = /^(\d+):(audio|video):([\s\S]+)$/.exec(key);
  if (!match) return;
  let index = Number(match[1]);
  return files.find(file => file.type === match[2] && file.relativePath === match[3] && index-- === 0);
}

export function resumeTarget(work: LibraryWorkSummary, active?: LibraryMediaItem | null, lastPath = work.lastPlayedRelativePath, history?: SavedPlayback | null) {
  const files = work.mediaFiles;
  let track: LibraryMediaItem | undefined;
  if (active) {
    track = files.includes(active) ? active
      : files.find(file => file.type === active.type && file.relativePath === active.relativePath && file.path === active.path && file.id === active.id)
      ?? files.find(file => file.type === active.type && file.relativePath === active.relativePath && file.id === active.id)
      ?? files.find(file => file.type === active.type && file.path === active.path)
      ?? files.find(file => file.type === active.type && file.relativePath === active.relativePath);
  } else {
    const saved = history === undefined && !window.dlsitePlayer?.queueHistory ? readPlayback(work.id) : history;
    track = saved ? findSaved(files, saved.track) : files.find(file => file.relativePath === lastPath);
  }
  if (!track || track.type === "image") return null;
  let number = 0;
  for (const file of naturalPlayback(files)) {
    if (file.type === track.type) number++;
    if (file === track) break;
  }
  const label = track.type === "audio" ? `从第 ${number} 轨继续` : `从第 ${number} 个视频继续`;
  return { track, label };
}

export function restorePlayback(work: LibraryWorkSummary, selected: PlayableMediaItem, history?: SavedPlayback | null): PlaybackSession | null {
  const saved = history === undefined && !window.dlsitePlayer?.queueHistory ? readPlayback(work.id) : history;
  if (!saved) return null;
  const repeatMode = saved.repeatMode === "all" || saved.repeatMode === "one" ? saved.repeatMode : "off";
  if (!saved.manual && !saved.shuffled) {
    if (!findSaved(work.mediaFiles, saved.track)) return null;
    const queue = naturalPlayback(work.mediaFiles);
    const queueIndex = queue.indexOf(selected);
    return queueIndex < 0 ? null : {work,track:selected,queue,queueIndex,repeatMode};
  }
  const items = catalog(work.mediaFiles);
  if (!items.has(saved.track)) return null;
  const resolve = (keys: string[]) => {
    const seen = new Set<PlayableMediaItem>();
    for (const key of keys) {
      const item = items.get(key);
      if (item) seen.add(item);
    }
    return [...seen];
  };
  const original = saved.manual ? resolve(saved.manual) : naturalPlayback(work.mediaFiles);
  // A shuffle may omit alternate formats, but it must never reintroduce
  // a row that was removed from the manual order.
  const allowed = saved.manual && saved.shuffled ? new Set(original) : null;
  const queue = saved.shuffled ? resolve(saved.shuffled).filter(item => !allowed || allowed.has(item)) : original;
  let queueIndex = queue.indexOf(selected);
  if (queueIndex < 0 && items.get(saved.track) === selected) {
    // Shuffle collapses alternate formats. Resume the requested version in
    // that same slot while retaining chapter boundaries and the restore list.
    if (saved.shuffled && original.includes(selected) && selected.type === "audio") {
      const version = audioVersion(selected);
      const ordinal = occurrence(work.mediaFiles, selected);
      if (version.format) queueIndex = queue.findIndex(row => {
        if (row.type !== "audio") return false;
        const other = audioVersion(row);
        return !!other.format && other.format !== version.format && other.key === version.key &&
          occurrence(work.mediaFiles, row) === ordinal;
      });
      if (queueIndex >= 0) queue[queueIndex] = selected;
    }
    // A user can also audition a track excluded from a manual order. Play
    // that one entry first, without permanently inserting it into the order.
    if (queueIndex < 0) return {
      work, track: selected, queue: [selected, ...queue], queueIndex: 0, repeatMode, retireOnSkip: selected,
      beforeShuffle: saved.shuffled ? original : undefined,
      queueMode: saved.manual ? "manual" : undefined,
    };
  }
  if (queueIndex < 0) return null;
  return {
    work, track: selected, queue, queueIndex,
    beforeShuffle: saved.shuffled ? original : undefined,
    queueMode: saved.manual ? "manual" : undefined,
    repeatMode,
  };
}
