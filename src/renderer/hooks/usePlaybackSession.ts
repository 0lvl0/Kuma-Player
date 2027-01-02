import { useCallback, useMemo, useState } from "react";

import type { LibraryMediaItem, LibraryWorkSummary } from "../../shared/types";
import { matchingPlaybackEntry, movedLocalFile, noteLocalRefresh, occurrence, pairNamesakes, playbackScope, restorePlayback } from "../playbackHistory";
import { queueRowKey } from "../queueRowKey";
import { noteQueueEdit } from "../queueEdit";
import { queueWorkLookup } from "../queueWork";
import { shuffleAudioQueue } from "../shuffleAudioQueue";
import { naturalPlayback } from "../trackOrder";

export type PlayableMediaItem = LibraryMediaItem & { type: "audio" | "video" };
export type RepeatMode = "off" | "all" | "one";

export interface PlaybackSession {
  work: LibraryWorkSummary;
  track: PlayableMediaItem;
  queue: PlayableMediaItem[];
  queueIndex: number;
  repeatMode: RepeatMode;
  queueMode?: "selection" | "manual";
  // File-tree selections are temporary. A click in the regular track list exits them.
  fromFileTree?: boolean;
  // Mixed queues are session-only. Keep ownership separate from media sent to native storage.
  owners?: Map<PlayableMediaItem, LibraryWorkSummary>;
  waitingForPlay?: boolean;
  beforeShuffle?: PlayableMediaItem[];
  // A WebView keeps its current media element on a signed URL rotation.
  // All later selections, including a return to this row, use the fresh URL.
  webSource?: PlayableMediaItem;
  // The live decoder can outlast a rename or ordinal change. Keep its identity
  // separate from the current directory rows used for ordering and history.
  retainedEntry?: string;
  retireOnSkip?: PlayableMediaItem;
  historyScope?: string | null;
}

export interface QueueActions {
  workFor?: ReturnType<typeof queueWorkLookup>;
  repeatMode?: RepeatMode;
  cycleRepeat?: () => void;
  shuffle?: () => void;
  restore?: () => void;
  move: (from: number, to: number) => void;
  remove?: (index: number) => void;
}

interface StartPlaybackOptions {
  saved?: import("../../shared/queueHistory").SavedQueue | null;
  work: LibraryWorkSummary;
  track: LibraryMediaItem;
  queue?: LibraryMediaItem[];
  fromFileTree?: boolean;
  webSource?: PlayableMediaItem;
  retainedEntry?: string;
}

// The local fallback also keeps skip buttons usable before the host plan arrives.
function adjacentIndex(session: PlaybackSession | null, step: -1 | 1): number | null {
  if (!session || session.queue.length < 2) return null;
  const index = session.queueIndex + step;
  if (index >= 0 && index < session.queue.length) return index;
  if (session.repeatMode === "off") return null;
  return step === 1 ? 0 : session.queue.length - 1;
}

function refreshSession(current: PlaybackSession, work: LibraryWorkSummary, selected = current.track,
  webTrack?: LibraryMediaItem | null): PlaybackSession | null {
  const active = current.work.id === work.id;
  if (!active && !current.owners) return null;
  const available = naturalPlayback(work.mediaFiles);
  // Remote playback updates recent works on every track change. Refresh URLs
  // without replacing either the visible order or the one saved for restore.
  const uniqueIndex = (key: (item: PlayableMediaItem) => string) => {
    const map = new Map<string, PlayableMediaItem | null>();
    for (const item of available) {
      const id = key(item);
      map.set(id, map.has(id) ? null : item);
    }
    return map;
  };
  const byPath = uniqueIndex(item => item.path);
  // A link refresh normally keeps every path. Build fallback indexes only
  // when a directory or media identifier actually changed.
  let byRelative: ReturnType<typeof uniqueIndex> | undefined;
  let byOccurrence: ReturnType<typeof uniqueIndex> | undefined;
  let byKey: ReturnType<typeof uniqueIndex> | undefined;
  // Local rescans may regenerate file IDs. Kikoeru supplies stable content
  // identifiers that disambiguate siblings sharing the same relative name.
  const relativeKey = (item: PlayableMediaItem) =>
    [item.type, item.relativePath, work.sourceType === "kikoeru" ? item.id : undefined].join("\0");
  // Only this refresh owns the old-to-new mapping, never an open decoder.
  const pairs = new Map<LibraryMediaItem[], ReturnType<typeof pairNamesakes>>();
  let incomplete = false;
  const lookup = (item: PlayableMediaItem, owner: LibraryWorkSummary) => {
    if (owner.mediaFiles !== work.mediaFiles && work.sourceType === "local") {
      const renamed = movedLocalFile(owner, item);
      if (renamed) {
        const target = byPath.get(renamed.path);
        if (target?.type === item.type && target.relativePath === renamed.name) return target;
        incomplete = true;
        return;
      }
    }
    if (item === selected && available.includes(item)) return item;
    if (work.sourceType === "kikoeru" && owner.mediaFiles !== work.mediaFiles) {
      let paired = pairs.get(owner.mediaFiles);
      if (!paired) {
        paired = pairNamesakes(owner.mediaFiles, work.mediaFiles);
        pairs.set(owner.mediaFiles, paired);
      }
      if (paired.has(item)) {
        const next = paired.get(item);
        return next && isPlayableMediaItem(next) ? next : undefined;
      }
    }
    const exact = byPath.get(item.path);
    if (exact && exact.type === item.type && exact.id === item.id) return exact;
    byRelative ??= uniqueIndex(relativeKey);
    const relative = byRelative.get(relativeKey(item));
    if (relative) return relative;
    if (relative === null) {
      // Some Kikoeru folders repeat both basename and hash. Resolve that
      // tie by the original directory ordinal, never by the shuffle order.
      const key = (album: LibraryWorkSummary, row: PlayableMediaItem) =>
        relativeKey(row) + "\0" + occurrence(album.mediaFiles, row);
      byOccurrence ??= uniqueIndex(row => key(work, row));
      return byOccurrence.get(key(owner, item)) ?? undefined;
    }
    if (!item.id) return;
    byKey ??= uniqueIndex(playbackItemKey);
    const renamed = byKey.get(item.id);
    return renamed?.type === item.type ? renamed : undefined;
  };
  const owners = current.owners && new Map<PlayableMediaItem, LibraryWorkSummary>();
  let touched = active;
  const refresh = (item: PlayableMediaItem) => {
    const owner = current.owners?.get(item) ?? current.work;
    if (owner.id !== work.id) {
      owners?.set(item, owner);
      return item;
    }
    touched = true;
    const updated = lookup(item, owner);
    if (updated) owners?.set(updated, work);
    return updated;
  };
  const found = refresh(selected);
  // A refresh can remove the currently playing file. Leave its decoder in
  // place, but renew the remaining rows instead of discarding the whole page.
  const retiring = !found && selected === current.track && work.sourceType === "kikoeru";
  if (!found && !retiring) return null;
  const track = found ?? selected;
  // A one-off resume outside the edited order still exists in the directory.
  // Renew its URL without making it a permanent member of that order.
  const oneOff = current.retireOnSkip && current.work.mediaFiles.includes(current.retireOnSkip);
  if (retiring) owners?.set(track, current.work);
  const refreshOrder = (items: PlayableMediaItem[]) => {
    // Old and new signed paths may converge onto one entry. Distinct
    // directory entries still have distinct objects, even for identical IDs.
    const order = new Set<PlayableMediaItem>();
    for (const item of items) {
      if (oneOff && items === current.queue && item === current.retireOnSkip && item !== selected) continue;
      const next = item === selected ? track : refresh(item);
      if (next) order.add(next);
    }
    return [...order];
  };
  const queue = current.queueMode || current.beforeShuffle || owners || retiring ? refreshOrder(current.queue) : available;
  const queueIndex = queue.indexOf(track);
  if (queueIndex < 0) return null;
  const beforeShuffle = current.beforeShuffle && (current.queueMode || owners || retiring ? refreshOrder(current.beforeShuffle) : available);
  if (!touched || incomplete) return null;
  const webSource = !active ? current.webSource
    : webTrack === current.track && selected === current.track ? current.webSource ?? selected : undefined;
  const historyScope = current.historyScope === undefined ? playbackScope(current.work) : current.historyScope;
  const retireOnSkip = active ? (retiring || (oneOff && selected === current.track) ? track : undefined) : current.retireOnSkip;
  return { ...current, work: active ? work : current.work, track, queue, queueIndex, beforeShuffle,
    owners, webSource, historyScope, retireOnSkip,
    retainedEntry: selected === current.track ? current.retainedEntry : undefined };
}

export type QueuePlacement = "next" | "end";
export type EnqueueFile = (file: string, placement: QueuePlacement) => void;

function selectIndex(current: PlaybackSession, queueIndex: number): PlaybackSession {
  const track = current.queue[queueIndex];
  const retired = current.retireOnSkip;
  if (retired && retired !== track) {
    const queue = current.queue.filter(row => row !== retired);
    const owners = current.owners && new Map(current.owners);
    owners?.delete(retired);
    current = { ...current, owners, queue, retireOnSkip:undefined,
      beforeShuffle:current.work.mediaFiles.includes(retired)
        ? current.beforeShuffle : current.beforeShuffle?.filter(row => row !== retired) };
    queueIndex = queue.indexOf(track);
  }
  const work = current.owners?.get(track) ?? current.work;
  const historyScope = current.work.id === work.id ? current.historyScope : playbackScope(work);
  return { ...current, queueIndex, track, work, historyScope,
    waitingForPlay: false, webSource: undefined,
    retainedEntry: track === current.track ? current.retainedEntry : undefined };
}

function matchesEntry(current: PlaybackSession, item: PlayableMediaItem, work: LibraryWorkSummary, track: PlayableMediaItem) {
  const owner = current.owners?.get(item) ?? current.work;
  if (owner.id !== work.id || item.type !== track.type) return false;
  if (item === track) return true;
  // Kikoeru can reuse the same media URL in different folders.
  if (work.sourceType !== "kikoeru" || !track.id) return item.path === track.path;
  return item.id === track.id && item.relativePath === track.relativePath &&
    occurrence(owner.mediaFiles, item) === occurrence(work.mediaFiles, track);
}

function queuedWork(session: PlaybackSession, id: string) {
  if (session.work.id === id) return session.work;
  if (!session.owners) return;
  for (const owner of session.owners.values()) if (owner.id === id) return owner;
}

function enqueueFile(current: PlaybackSession | null, work: LibraryWorkSummary, track: PlayableMediaItem,
  placement: QueuePlacement): PlaybackSession {
  if (!current) return { work, track, queue: [track], queueIndex: 0, repeatMode: "off",
    queueMode: "selection", waitingForPlay: true };
  // Don't mix ordinals from differently ordered copies of the same work.
  // Reuse a live row when moving it. Renewed links still need the fresh media.
  const owner = work.sourceType === "kikoeru" && queuedWork(current, work.id);
  if (owner && owner.mediaFiles !== work.mediaFiles) {
    const existing = current.owners && matchingPlaybackEntry(work, track, owner);
    if (existing === current.track) return current;
    if (existing && isPlayableMediaItem(existing) && existing.path === track.path &&
        existing.url === track.url && existing.streamUrl === track.streamUrl) {
      track = existing;
      work = owner;
    } else if (!current.owners || (existing && occurrence(owner.mediaFiles, existing) !== occurrence(work.mediaFiles, track))) {
      const refreshed = refreshSession(current, work, current.track, current.track);
      if (refreshed) current = { ...refreshed, retainedEntry: current.retainedEntry ?? queueRowKey(current.track) };
    }
  }
  const matches = (item: PlayableMediaItem) => matchesEntry(current, item, work, track);
  if (matches(current.track)) return current;
  const place = (items: PlayableMediaItem[]) => {
    const queue = items.filter(item => !matches(item));
    const index = placement === "next" ? queue.indexOf(current.track) + 1 : queue.length;
    queue.splice(index, 0, track);
    return queue;
  };
  const queue = place(current.queue);
  const beforeShuffle = current.beforeShuffle && place(current.beforeShuffle);
  let owners: PlaybackSession["owners"];
  if (current.owners || work.id !== current.work.id) {
    owners = new Map();
    for (const items of [queue, beforeShuffle ?? []]) {
      for (const item of items) owners.set(item, item === track ? work : current.owners?.get(item) ?? current.work);
    }
  }
  return { ...current, queue, beforeShuffle, owners, queueIndex: queue.indexOf(current.track),
    queueMode: owners || current.queueMode === "selection" ? "selection" : "manual" };
}

export function usePlaybackSession() {
  const [session, setSession] = useState<PlaybackSession | null>(null);

  const start = useCallback(({ work, track, queue, saved, fromFileTree, webSource, retainedEntry }: StartPlaybackOptions) => {
    if (!isPlayableMediaItem(track)) return;

    const playableQueue = queue ? queue.filter(isPlayableMediaItem) : naturalPlayback(work.mediaFiles);
    let queueIndex = playableQueue.indexOf(track);
    // Cloned rows lose object identity. Prefer the actual file over a
    // media identifier that can be shared by multiple directory entries.
    if (queueIndex < 0) queueIndex = playableQueue.findIndex(item => item.type === track.type &&
      item.path === track.path && item.relativePath === track.relativePath && item.id === track.id);
    if (queueIndex < 0) queueIndex = playableQueue.findIndex(item =>
      item.type === track.type && playbackItemKey(item) === playbackItemKey(track));
    const selected = playableQueue[queueIndex] ?? track;
    const restored = !queue && queueIndex >= 0 ? restorePlayback(work, selected, saved) : null;
    const normalizedQueue = queueIndex >= 0 ? playableQueue : [track, ...playableQueue];

    setSession((current) => {
      if (!queue && current?.queueMode === "selection" && !current.fromFileTree) {
        // Quick play and NAS reconnect can supply a renewed directory without
        // a separate refresh. Resolve queued rows before selecting their URLs.
        const selection = refreshSession(current, work) ?? current;
        const index = selection.queue.findIndex(item => matchesEntry(selection, item, work, selected));
        if (index >= 0) return selectIndex(selection, index);
      }
      // Selecting another visible track from the same work keeps the edited order.
      if (!queue && current?.work.id === work.id && !current.fromFileTree && (current.beforeShuffle || current.queueMode === "manual")) {
        const refreshed = refreshSession(current, work, selected);
        if (refreshed) return refreshed;
      }
      const continuing = current?.work.id === work.id && current.queueMode !== "selection";
      if (restored && !continuing) return { ...restored, webSource, retainedEntry };
      const historyScope = continuing && current.historyScope !== undefined
        ? current.historyScope : playbackScope(continuing ? current.work : work);
      return {
        work,
        historyScope,
        webSource,
        retainedEntry,
        track: selected,
        queue: normalizedQueue,
        queueIndex: queueIndex >= 0 ? queueIndex : 0,
        repeatMode: current?.work.id === work.id ? current.repeatMode : "off",
        ...(queue ? { queueMode: "selection" as const, fromFileTree } : {}),
      };
    });
  }, []);

  const enqueue = useCallback((work: LibraryWorkSummary, track: LibraryMediaItem, placement: QueuePlacement) => {
    if (isPlayableMediaItem(track)) setSession(current => enqueueFile(current, work, track, placement));
  }, []);

  const markPlaying = useCallback(() => {
    setSession(current => current?.waitingForPlay ? { ...current, waitingForPlay: false } : current);
  }, []);

  const playAt = useCallback((index: number) => {
    setSession((current) => {
      if (!current || !Number.isInteger(index) || !current.queue[index]) return current;
      return selectIndex(current, index);
    });
  }, []);

  const stop = useCallback(() => {
    setSession(null);
  }, []);
  const reconnect = useCallback((live: PlaybackSession, expected: PlaybackSession | null = null) => {
    setSession(current => {
      if (current !== expected) return current;
      // The host may have left a one-off row between the directory lookup
      // and the final snapshot. Apply the same cleanup as a foreground skip.
      return live.retireOnSkip && live.retireOnSkip !== live.track ? selectIndex(live, live.queueIndex) : live;
    });
  }, []);

  const cycleRepeat = useCallback(() => {
    setSession((current) => {
      if (!current) return current;
      const repeatMode = current.repeatMode === "off" ? "all" : current.repeatMode === "all" ? "one" : "off";
      return { ...current, repeatMode };
    });
  }, []);

  const shuffle = useCallback(() => {
    if (!session || session.track.type !== "audio") return;
    const apply = (queue: PlayableMediaItem[]) => {
      setSession(current => {
        // A late answer must never revert a skip, another edit or a stop.
        if (!current || current.queue !== session.queue || current.track !== session.track) return current;
        const beforeShuffle = current.beforeShuffle ?? (current.retireOnSkip
          ? current.queue.filter(row => row !== current.retireOnSkip) : current.queue);
        return { ...current, beforeShuffle, queue, queueIndex: 0 };
      });
    };
    const owners = new Map<string, number>();
    const ownerNumber = (item: PlayableMediaItem) => {
      const id = (session.owners?.get(item) ?? session.work).id;
      if (!owners.has(id)) owners.set(id, owners.size);
      return owners.get(id)!;
    };
    const fallback = () => apply(shuffleAudioQueue(session.queue, session.track, session.owners ? ownerNumber : undefined));
    const host = window.dlsitePlayer?.shuffleQueue;
    if (!host) return fallback();
    const tracks = session.queue.map((item): [number, string] | null =>
      item.type === "audio" ? [ownerNumber(item), item.relativePath] : null);
    try {
      void host({ current: session.queueIndex, tracks }).then(order => {
        if (order[0] !== session.queueIndex || new Set(order).size !== order.length ||
            order.some(index => !Number.isInteger(index) || !tracks[index])) return fallback();
        apply(order.map(index => session.queue[index]));
      }).catch(fallback);
    } catch {
      fallback();
    }
  }, [session]);

  const restore = useCallback(() => {
    setSession((current) => {
      if (!current?.beforeShuffle) return current;
      const { beforeShuffle: queue, ...rest } = current;
      const queueIndex = queue.indexOf(current.track);
      if (current.retireOnSkip === current.track && current.work.mediaFiles.includes(current.track)) {
        // A row hidden only by shuffle belongs to the restored order. A
        // manually excluded row still retires after this one playback.
        return queueIndex < 0 ? { ...rest, queue: [current.track, ...queue], queueIndex: 0 }
          : { ...rest, queue, queueIndex, retireOnSkip: undefined };
      }
      // If a legacy session lost its restore row, keep the playable order.
      if (queueIndex < 0) return { ...rest, queueMode: current.queueMode ?? "manual" };
      return { ...rest, queue, queueIndex };
    });
  }, []);

  const move = useCallback((from: number, to: number) => {
    setSession((current) => {
      if (!current || from === to || !current.queue[from] || !current.queue[to]) return current;
      const queue = current.queue.slice();
      const [moved] = queue.splice(from, 1);
      queue.splice(to, 0, moved);
      noteQueueEdit(current.queue, queue, { move: [from, to] });
      const queueMode = current.beforeShuffle ? current.queueMode : current.queueMode ?? "manual";
      return { ...current, queueMode, queue, queueIndex: queue.indexOf(current.track) };
    });
  }, []);

  const remove = useCallback((index: number) => {
    setSession(current => {
      const item = current?.queue[index];
      if (!current || !item || item === current.track) return current;
      const queue = current.queue.slice();
      queue.splice(index, 1);
      noteQueueEdit(current.queue, queue, { splice: { at: index, remove: 1, insert: [] } });
      const beforeShuffle = current.beforeShuffle?.filter(row => row !== item);
      const owners = current.owners && new Map(current.owners);
      if (!queue.includes(item)) owners?.delete(item);
      return {
        ...current, queue, beforeShuffle, owners,
        queueMode: current.queueMode ?? "manual",
        queueIndex: current.queueIndex - (index < current.queueIndex ? 1 : 0),
      };
    });
  }, []);

  const reconcileWorks = useCallback((works: LibraryWorkSummary[], webTrack?: LibraryMediaItem | null) => {
    setSession((current) => {
      if (!current) return current;
      let next = current;
      for (const work of works) {
        next = refreshSession(next, work, next.track, webTrack) ?? next;
      }
      if (next.work !== current.work || next.track !== current.track) {
        const original = current.retainedEntry ?? queueRowKey(current.track);
        next = { ...next, retainedEntry: original };
        if (current.work.sourceType === "local") noteLocalRefresh(current, next);
      }
      return next;
    });
  }, []);

  const detachSource = useCallback((matches: (work: LibraryWorkSummary, track: PlayableMediaItem) => boolean) => {
    setSession(current => {
      if (!current) return null;
      const keep = (row: PlayableMediaItem) => !matches(current.owners?.get(row) ?? current.work, row);
      // Audio shuffling hides videos and alternate formats. If no visible
      // row survives, keep the remaining original order paused.
      const visible = current.queue.filter(keep);
      const original = current.beforeShuffle?.filter(keep);
      const queue = visible.length ? visible : original;
      if (!queue?.length) return null;
      const beforeShuffle = visible.length ? original : undefined;
      if (queue.length === current.queue.length && beforeShuffle?.length === current.beforeShuffle?.length) return current;
      const owners = current.owners && new Map([...current.owners].filter(([item]) => keep(item)));
      const queueIndex = queue.indexOf(current.track);
      if (queueIndex >= 0) return { ...current, owners, queue, queueIndex, beforeShuffle };
      // Losing a grant stops that source, not the rest of a mixed queue.
      // Select a surviving neighbour without triggering unexpected audio.
      const track = !visible.length ? queue[0]
        : current.queue.find((row, index) => index > current.queueIndex && keep(row)) ?? queue[queue.length - 1];
      const work = owners?.get(track) ?? current.work;
      return { ...current, work, track, owners, queue, queueIndex: queue.indexOf(track), beforeShuffle,
        historyScope: playbackScope(work), webSource: undefined, retireOnSkip: undefined, retainedEntry: undefined,
        queueMode: "selection", waitingForPlay: true };
    });
  }, []);

  const stepBy = useCallback((step: -1 | 1) => {
    setSession((current) => {
      const queueIndex = adjacentIndex(current, step);
      if (!current || queueIndex === null) return current;
      return selectIndex(current, queueIndex);
    });
  }, []);

  const previous = useCallback(() => stepBy(-1), [stepBy]);
  const next = useCallback(() => stepBy(1), [stepBy]);

  const workFor = useMemo(() => queueWorkLookup(session?.queue, session?.owners), [session?.queue, session?.owners]);
  const value = useMemo(
    () => ({
      session,
      start,
      enqueue,
      markPlaying,
      reconnect,
      stop,
      reconcileWorks,
      detachSource,
      playAt,
      queueActions: {
        workFor,
        repeatMode: session?.repeatMode ?? "off",
        cycleRepeat: session ? cycleRepeat : undefined,
        shuffle: session?.track.type === "audio" && session.queue.some((item) => item !== session.track && item.type === "audio")
          ? shuffle : undefined,
        restore: session?.beforeShuffle ? restore : undefined,
        move,
        remove,
      } satisfies QueueActions,
      previous,
      next,
      canPrevious: adjacentIndex(session, -1) !== null,
      canNext: adjacentIndex(session, 1) !== null,
    }),
    [cycleRepeat, detachSource, enqueue, markPlaying, move, remove, next, playAt, previous, reconnect, reconcileWorks, restore, session, shuffle, start, stop, workFor],
  );

  return value;
}

function playbackItemKey(item: LibraryMediaItem): string {
  return item.id ?? item.path ?? item.url;
}

function isPlayableMediaItem(item: LibraryMediaItem): item is PlayableMediaItem {
  return item.type === "audio" || item.type === "video";
}
