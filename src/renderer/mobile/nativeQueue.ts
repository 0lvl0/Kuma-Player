import { channels } from "../../main/ipc/channels";
import { mediaPlaybackUrl } from "../../shared/mediaCache";
import type { NativeAudioState, QueueEdit, QueueRow, QueueTrack } from "../../shared/nativeAudio";
import type { LibraryWorkSummary } from "../../shared/types";
import { api } from "../api/client";
import type { PlayableMediaItem, PlaybackSession } from "../hooks/usePlaybackSession";
import { loadPlayback, occurrence, playbackEntry, restorePlayback } from "../playbackHistory";
import { adjacentEdit } from "../queueEdit";
import { trackLabel } from "./trackLabel";

export function audioIdentity(session: PlaybackSession, index = session.queueIndex) {
  const item = session.queue[index];
  if (!item) return "";
  const owner = session.owners?.get(item) ?? session.work;
  return playbackEntry(owner, item);
}

function mediaFields(work: LibraryWorkSummary, item: PlayableMediaItem) {
  const duplicate = occurrence(work.mediaFiles, item);
  return {
    ...(duplicate ? { occurrence: duplicate } : {}),
    workId: work.id, mediaId: item.id, relativePath: item.relativePath, type: item.type,
    title: trackLabel(item.relativePath),
    url: mediaPlaybackUrl(item) ?? "", sizeBytes: item.sizeBytes,
  };
}

function queueTrack(session: PlaybackSession, item: PlayableMediaItem): QueueTrack {
  const work = session.owners?.get(item) ?? session.work;
  return { ...mediaFields(work, item), artist: work.creator ?? "", album: work.title ?? "", artwork: work.coverPath };
}

function sameWork(a: LibraryWorkSummary, b: LibraryWorkSummary) {
  return a === b || (a.id === b.id && a.coverPath === b.coverPath && a.title === b.title && a.creator === b.creator);
}

// The first row for each work owns its metadata. A fresh snapshot starts
// from scratch, and incremental edits always carry self-contained rows.
export function queueTracks(session: PlaybackSession): QueueRow[] {
  const { queue, owners, work } = session;
  if (!owners) {
    return queue.map((item, index) => index === 0 ? queueTrack(session, item)
      : { ...mediaFields(work, item), workRef: 0 });
  }
  const first = new Map<string | LibraryWorkSummary, number>();
  return queue.map((item, index) => {
    const owner = owners.get(item) ?? work;
    const ref = first.get(owner) ?? first.get(owner.id);
    if (ref !== undefined && sameWork(owner, owners.get(queue[ref]) ?? work)) {
      return { ...mediaFields(owner, item), workRef: ref };
    }
    first.set(owner, index);
    first.set(owner.id, index);
    return queueTrack(session, item);
  });
}

// Compare exactly the fields used by queueTrack without allocating identity
// strings, formatting labels or copying the unchanged part of a long queue.
function sameRow(a: PlaybackSession, i: number, b: PlaybackSession, j: number) {
  const item = a.queue[i], next = b.queue[j];
  const owner = a.owners?.get(item) ?? a.work, other = b.owners?.get(next) ?? b.work;
  return sameWork(owner, other) &&
    occurrence(owner.mediaFiles, item) === occurrence(other.mediaFiles, next) &&
    (item === next || (item.type === next.type && item.id === next.id && item.relativePath === next.relativePath &&
      item.sizeBytes === next.sizeBytes && mediaPlaybackUrl(item) === mediaPlaybackUrl(next)));
}

function permutation(a: PlaybackSession, b: PlaybackSession): QueueEdit | "update" {
  const positions = new Map<PlayableMediaItem, number>();
  a.queue.forEach((item, i) => positions.set(item, i));
  if (positions.size !== a.queue.length) return "update";
  const order: number[] = [];
  for (const item of b.queue) {
    const index = positions.get(item);
    if (index == null || !sameRow(a, index, b, order.length)) return "update";
    positions.delete(item);
    order.push(index);
  }
  return { order };
}

// Keep small edits bounded even when the directory contains tens of thousands
// of files. Compound changes and bulk refreshes use the existing full update.
const maxChangedRows = 64;
export function queueDifference(a: PlaybackSession, b: PlaybackSession): QueueEdit | "same" | "update" {
  if (a.queue === b.queue && a.owners === b.owners && a.work === b.work) return "same";
  const known = a.work === b.work && adjacentEdit(a.queue, b.queue);
  if (known) return known;
  const n = a.queue.length, m = b.queue.length;
  let first = 0;
  while (first < Math.min(n, m) && sameRow(a, first, b, first)) first++;
  if (n !== m) {
    const remove = Math.max(n - m, 0), add = Math.max(m - n, 0);
    if (add > maxChangedRows || (a.queueIndex >= first && a.queueIndex < first + remove)) return "update";
    for (let i = first + remove; i < n; i++) {
      if (!sameRow(a, i, b, i + m - n)) return "update";
    }
    const insert = b.queue.slice(first, first + add).map(item => queueTrack(b, item));
    return { splice: { at: first, remove, insert } };
  }
  if (first === n) return "same";
  let last = n - 1;
  while (last > first && sameRow(a, last, b, last)) last--;
  if (first < last) {
    let forward = sameRow(a, first, b, last), backward = sameRow(a, last, b, first);
    for (let i = first; i < last && (forward || backward); i++) {
      forward &&= sameRow(a, i + 1, b, i);
      backward &&= sameRow(a, i, b, i + 1);
    }
    if (forward || backward) return { move: forward ? [first, last] : [last, first] };
  }
  const refresh: [number, QueueTrack][] = [];
  for (let i = first; i <= last; i++) {
    if (sameRow(a, i, b, i)) continue;
    if (audioIdentity(a, i) !== audioIdentity(b, i)) return permutation(a, b);
    if (refresh.length >= maxChangedRows) return "update";
    refresh.push([i, queueTrack(b, b.queue[i])]);
  }
  // A URL moving between slots can be a directory reorder, not a renewal.
  // Only a full update lets the host remap a track reached in the background.
  if (refresh.length > 1) {
    const oldUrls = new Set(refresh.map(([i]) => mediaPlaybackUrl(a.queue[i])));
    if (refresh.some(([i, row]) => row.url !== mediaPlaybackUrl(a.queue[i]) && oldUrls.has(row.url))) return "update";
  }
  return { refresh };
}

type Files = Pick<LibraryWorkSummary, "mediaFiles" | "subtitleFiles">;
type Directory = Record<QueueTrack["type"], Map<string, PlayableMediaItem | PlayableMediaItem[]>>;
type CatalogRow = NonNullable<NativeAudioState["catalog"]>[number];
export type LiveSession = PlaybackSession & { retained?: number[] };

// Occurrence is counted by type and name in the original directory, never
// by playback order. Older hosts can only identify unambiguous rows.
function catalogEntry(entries: Directory, [, name, type, mediaId, ordinal]: CatalogRow) {
  let candidates = entries[type ?? "audio"].get(name);
  if (!type) {
    const video = entries.video.get(name);
    if (candidates && video) return;
    candidates ??= video;
  }
  const matches = (item: PlayableMediaItem) => !mediaId || item.id === mediaId;
  if (!Array.isArray(candidates)) return candidates && !ordinal && matches(candidates) ? candidates : undefined;
  if (ordinal !== undefined) {
    const item = candidates[ordinal];
    return item && matches(item) ? item : undefined;
  }
  const items = candidates.filter(matches);
  return items.length === 1 ? items[0] : undefined;
}

// Recover a UI around a live process. Resolve only the works in its queue
// against the current library. Never serialize a signed URL into localStorage.
export async function liveSession(state: NativeAudioState, recheckIndex?: () => Promise<number | undefined>): Promise<LiveSession | null> {
  const catalog = state.catalog;
  if (!catalog?.length || !catalog[state.index]) return null;
  // Keep just one directory lookup index alive, even for a large mix.
  // The Rust batch already includes the work files for the requested IDs.
  const slots = new Map<string, number[]>();
  catalog.forEach(([id], i) => {
    const order = slots.get(id);
    if (order) order.push(i);
    else slots.set(id, [i]);
  });
  const ids = [...slots.keys()];
  const owners = ids.length > 1 || state.temporary ? new Map<PlayableMediaItem, LibraryWorkSummary>() : undefined;
  let queue = new Array<PlayableMediaItem>(catalog.length);
  let resolved = 0;
  let singleWork: LibraryWorkSummary | undefined;
  for (let i = 0; i < ids.length; i += 32) {
    const queueWorkIds = ids.slice(i, i + 32);
    const works = await api.invoke<LibraryWorkSummary[]>(channels.libraryListWorks, { queueWorkIds });
    const found = new Map(works.map(work => [work.id, work]));
    for (const id of queueWorkIds) {
      let work = found.get(id);
      if (!work) continue;
      if (work.filesDeferred ?? !work.mediaFiles.length) {
        const contents = await api.invoke<Files>(channels.libraryWorkFiles, id);
        work = { ...work, ...contents, filesDeferred: false };
      }
      const entries: Directory = { audio: new Map(), video: new Map() };
      for (const file of work.mediaFiles) {
        if (file.type !== "audio" && file.type !== "video") continue;
        const item = file as PlayableMediaItem;
        const directory = entries[file.type];
        const existing = directory.get(file.relativePath);
        if (Array.isArray(existing)) existing.push(item);
        else directory.set(file.relativePath, existing ? [existing, item] : item);
      }
      for (const index of slots.get(id)!) {
        // The background decoder keeps stable indices while skipping a
        // one-off resume. Compact that row when the WebView comes back.
        if (index === state.oneOffIndex && index !== state.index) continue;
        const item = catalogEntry(entries, catalog[index]);
        if (!item) continue;
        queue[index] = item;
        resolved++;
        owners?.set(item, work);
        if (!owners) singleWork = work;
      }
      slots.delete(id);
    }
  }
  // The item reported before the directory lookup may have finished while
  // we were reading. Never substitute a neighbour for a missing playhead.
  if (!resolved) return null;
  const index = queue[state.index] ? state.index : await recheckIndex?.();
  if (index === undefined || !queue[index]) return null;
  const track = queue[index];
  const current = owners?.get(track) ?? singleWork;
  if (!current) return null;
  const retained = resolved === queue.length ? undefined : Array.from(queue.keys()).filter(i => queue[i]);
  if (retained) queue = retained.map(i => queue[i]);
  const previous = !owners ? restorePlayback(current, track, await loadPlayback(current)) : null;
  const sameOrder = previous?.queue.length === queue.length && previous.queue.every((item, i) => item === queue[i]);
  return {
    work: current, track, queue, queueIndex: retained?.indexOf(index) ?? index, repeatMode: state.repeatMode ?? "off",
    ...(retained ? { retained } : {}),
    ...(index === state.oneOffIndex ? { retireOnSkip: track } : {}),
    ...(owners && state.fromFileTree ? { fromFileTree: true } : {}),
    ...(owners ? { owners, queueMode: "selection" } :
      sameOrder ? { beforeShuffle: previous.beforeShuffle, queueMode: previous.queueMode } : { queueMode: "manual" }),
  };
}
