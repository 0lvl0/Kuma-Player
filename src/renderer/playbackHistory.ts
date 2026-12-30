import type { LibraryMediaItem, LibraryWorkSummary } from "../shared/types";
import type { PlaybackSession, PlayableMediaItem } from "./hooks/usePlaybackSession";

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
export function occurrence(files: LibraryMediaItem[], item: LibraryMediaItem) {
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
  return duplicates.get(item) ?? 0;
}

function fileKey(work: LibraryWorkSummary, item: PlayableMediaItem) {
  return occurrence(work.mediaFiles, item) + ":" + item.type + ":" + item.relativePath;
}

function layout(session: PlaybackSession) {
  const order = (items: PlayableMediaItem[]) => items.map(item => fileKey(session.work, item));
  return {
    ...(session.queueMode === "manual" ? { manual: order(session.beforeShuffle ?? session.queue) } : {}),
    ...(session.beforeShuffle ? { shuffled: order(session.queue) } : {}),
  };
}

export function nativeHistory(session: PlaybackSession, cursorOnly: boolean): NativeHistory {
  if (session.fromFileTree) return { kind: "fileTree" };
  if (session.queueMode === "selection" || session.owners || session.historyScope === null ||
      unreadable.has(session.work.mediaFiles)) return { kind: "selection" };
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
  if (!bridge || session.queueMode === "selection" || session.owners || session.retireOnSkip || session.historyScope === null ||
      unreadable.has(session.work.mediaFiles)) return;
  const {work, repeatMode} = session;
  const scope = session.historyScope ?? scopes.get(work.mediaFiles) ?? (await bridge.read(work.id, true)).scope;
  if (session.historyScope === undefined) scopes.set(work.mediaFiles, scope);
  await bridge.save(work.id, scope, {track:fileKey(work, session.track),repeatMode},
    cursorOnly ? undefined : layout(session));
}

// Older non-Tauri renderers keep their existing on-disk format.
export function rememberPlayback(session: PlaybackSession) {
  if (session.queueMode === "selection" || !session.work.mediaFiles.includes(session.track)) return;
  const saved: SavedPlayback = { track: fileKey(session.work, session.track), repeatMode: session.repeatMode, ...layout(session) };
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
    track = files.find(file => file === active || file.path === active.path)
      ?? files.find(file => file.type === active.type && file.relativePath === active.relativePath);
  } else {
    const saved = history === undefined && !window.dlsitePlayer?.queueHistory ? readPlayback(work.id) : history;
    track = saved ? findSaved(files, saved.track) : files.find(file => file.relativePath === lastPath);
  }
  if (!track || track.type === "image") return null;
  let number = 0;
  for (const file of files) {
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
    const queue = work.mediaFiles.filter((f): f is PlayableMediaItem => f.type === "audio" || f.type === "video");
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
  const original = saved.manual ? resolve(saved.manual) : [...items.values()];
  // A shuffle may omit alternate formats, but it must never reintroduce
  // a row that was removed from the manual order.
  const allowed = saved.manual && saved.shuffled ? new Set(original) : null;
  const queue = saved.shuffled ? resolve(saved.shuffled).filter(item => !allowed || allowed.has(item)) : original;
  const queueIndex = queue.indexOf(selected);
  if (queueIndex < 0 || !original.includes(selected)) return null;
  return {
    work, track: selected, queue, queueIndex,
    beforeShuffle: saved.shuffled ? original : undefined,
    queueMode: saved.manual ? "manual" : undefined,
    repeatMode,
  };
}
