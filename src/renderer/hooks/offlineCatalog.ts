import type { QueryClient } from "@tanstack/react-query";
import { channels } from "../../main/ipc/channels";
import { isOfflineWorkId, type OfflineAlbum, type OfflineStore, type OfflineTransferFile, type OfflineSummary } from "../../shared/offline";

export const offlineIndex = ["offline", "summary"] as const;
export const offlineDetails = ["offline", "files"] as const;
export const offlineFiles = (id: string) => [...offlineDetails, id] as const;
export const localRead = { networkMode: "always", retry: false } as const;

type Detail = { album?: OfflineAlbum; availableBytes: number | null };
type Work = OfflineAlbum["work"];

// Backfill can finish while the user is playing, managing or editing a work.
// Patch display fields only, including previously opened file pickers.
export async function repairMetadata(client: QueryClient, store: OfflineStore,
  onRepair?: (apply: (work: Work) => Work) => void) {
  const updates = new Map((await store.repairMetadata!()).map(item => [item.id, item]));
  if (!updates.size) return 0;
  const apply = (work: Work) => {
    const patch = updates.get(work.id);
    if (!patch || work.metadataJson?.offlineMetadata) return work;
    return { ...work, language: patch.language, metadataJson: {
      ...work.metadataJson, ...patch.metadataJson,
      ...(work.metadataJson?.localGenresOverride ? { genres: work.metadataJson.genres } : {}),
    } };
  };
  client.setQueriesData<Detail>({ queryKey: offlineDetails }, data => {
    if (!data?.album || !updates.has(data.album.work.id)) return data;
    return { ...data, album: { ...data.album, work: apply(data.album.work) } };
  });
  client.setQueryData<OfflineSummary[]>(offlineIndex, cards => cards?.map(card =>
    updates.has(card.work.id) ? { ...card, work: apply(card.work) } : card));
  onRepair?.(apply);
  return updates.size;
}

export function summarize({ work, files, coverBytes = 0 }: OfflineAlbum): OfflineSummary {
  return {
    work, fileCount: files.length,
    sizeBytes: files.reduce((sum, file) => sum + (file.missing ? 0 : file.sizeBytes), coverBytes),
    missing: files.some(file => file.missing),
  };
}

export function fileQuery(store: OfflineStore, id: string) {
  return {
    ...localRead, queryKey: offlineFiles(id),
    queryFn: async (): Promise<Detail> => {
      const { albums, availableBytes } = await store.list(id);
      const album = isOfflineWorkId(id) ? albums.find(a => a.work.id === id) : albums[0];
      return { album, availableBytes };
    },
    // A remote ID may map to another account on the next visit. Only a local
    // ID identifies a durable album. Always re-check space when opening the picker.
    staleTime: isOfflineWorkId(id) ? 30_000 : 0,
    gcTime: isOfflineWorkId(id) ? Infinity : 0,
  };
}

// Playback directories exclude missing files. Reset before publishing the
// verified cards so reopening a detail cannot briefly expose a broken track.
// Reset cancels older reads and only reloads directories still in use.
function verifyDirectories(client: QueryClient, cards: OfflineSummary[]) {
  const verified = new Map(cards.map(card => [card.work.id, card]));
  void client.resetQueries({
    queryKey: [channels.libraryWorkFiles],
    predicate: ({ queryKey, state }) => {
      const id = String(queryKey[1]);
      if (!isOfflineWorkId(id)) return false;
      const card = verified.get(id);
      // Different files can go missing without changing the counts.
      if (!card || card.missing) return true;
      const files = state.data as Pick<OfflineAlbum["work"], "mediaFiles" | "subtitleFiles"> | undefined;
      // A previously missing file may have returned before the first check.
      return !files || files.mediaFiles.length + files.subtitleFiles.length !== card.fileCount;
    },
  });
}

export async function readIndex(client: QueryClient, store: OfflineStore, verify: boolean, signal: AbortSignal) {
  if (!store.summary) {
    // Older bridges return complete albums. Keep the grid lightweight here too.
    const { albums, availableBytes } = await store.list();
    if (signal.aborted) return [];
    for (const album of albums) {
      client.setQueryData<Detail>(offlineFiles(album.work.id), { album, availableBytes });
    }
    const cards = albums.map(summarize);
    if (verify) verifyDirectories(client, cards);
    return cards;
  }
  const cards = await store.summary(verify);
  if (signal.aborted) return [];
  if (verify) {
    verifyDirectories(client, cards);
    return cards;
  }
  // An unchecked index cannot undo an earlier finding of missing files.
  const previous = client.getQueryData<OfflineSummary[]>(offlineIndex);
  const damaged = new Map(previous?.filter(card => card.missing).map(card => [card.work.id, card]));
  if (!damaged.size) return cards;
  return cards.map(card => {
    const old = damaged.get(card.work.id);
    if (!old || old.fileCount !== card.fileCount || card.missing !== undefined) return card;
    const { audioCount, videoCount, imageCount, hasSubtitles } = old.work;
    return { ...old, work: { ...card.work, audioCount, videoCount, imageCount, hasSubtitles } };
  });
}

export function updateCard(client: QueryClient, id: string, album?: OfflineAlbum) {
  // A single file lookup cannot stand in for a first load of the whole grid.
  client.setQueryData<OfflineSummary[]>(offlineIndex, previous => {
    if (!previous) return undefined;
    if (!album) return previous.filter(card => card.work.id !== id);
    const next = summarize(album);
    return previous.some(card => card.work.id === id)
      ? previous.map(card => card.work.id === id ? next : card)
      : [next, ...previous];
  });
}

// Keep frequently revisited local file managers within a shared budget. The
// visible manager and picker retain their observer, including during pressure.
export function watchOfflineFiles(client: QueryClient) {
  const cache = client.getQueryCache();
  const releaseWhenIdle = new WeakSet<object>();
  let timer: number | undefined;
  const trim = (pressure: boolean) => {
    const unused = cache.findAll({ queryKey: offlineDetails, predicate: q => !q.getObserversCount() });
    let slots = 12;
    let budget = 4 * 1024 ** 2;
    for (const query of unused.sort((a, b) => b.state.dataUpdatedAt - a.state.dataUpdatedAt)) {
      // A picker can close while the result of an explicit save is being
      // reconciled. Finish that read before discarding its unused details.
      if (query.state.fetchStatus !== "idle") {
        if (pressure) releaseWhenIdle.add(query);
        continue;
      }
      if (pressure || releaseWhenIdle.has(query)) { cache.remove(query); continue; }
      const album = (query.state.data as Detail | undefined)?.album;
      const cost = album?.files.reduce((n, f) => n + 128 + f.relativePath.length * 2, 0) ?? 0;
      if (!album || !slots || cost > budget) cache.remove(query);
      else { slots--; budget -= cost; }
    }
  };
  const unsubscribe = cache.subscribe(event => {
    if (event.type === "observerAdded") releaseWhenIdle.delete(event.query);
    if (timer !== undefined || (event.type !== "observerRemoved" && event.type !== "updated")) return;
    const { query } = event;
    if (query.queryKey[0] !== "offline" || query.queryKey[1] !== "files" || query.getObserversCount()) return;
    timer = window.setTimeout(() => { timer = undefined; trim(false); }, 0);
  });
  const warning = (event: Event) => {
    if ((event as CustomEvent).detail === "memory-warning") trim(true);
  };
  window.addEventListener("kuma:audio-session", warning);
  return () => {
    unsubscribe();
    window.clearTimeout(timer);
    window.removeEventListener("kuma:audio-session", warning);
  };
}

export type OfflineOperation = {
  download: Parameters<OfflineStore["download"]>[0];
  files?: OfflineTransferFile[];
  previous?: { id: string; missingCover: boolean };
} | { id: string; paths: string[] };

// An interrupted download may have committed some of its files. Reconcile just
// this album even if the picker was closed, without refreshing unrelated works.
export async function reconcileAlbum(client: QueryClient, store: OfflineStore, op: OfflineOperation, knownId?: string) {
  if (knownId && !isOfflineWorkId(knownId)) knownId = undefined;
  const source = "download" in op ? op.download.workId : op.id;
  const pickerOpen = client.getQueryCache().find({ queryKey: offlineFiles(source) })?.isActive();
  const target = knownId && !pickerOpen ? knownId : source;
  const read = async (key: string) => {
    const options = fileQuery(store, key);
    await client.cancelQueries({ queryKey: options.queryKey });
    return client.fetchQuery({ ...options, staleTime: 0 });
  };
  let current: Detail;
  try {
    current = await read(target);
    // The account may have changed while a completed transfer was settling.
    if (knownId && target !== knownId && current.album?.work.id !== knownId) current = await read(knownId);
  } catch {
    void client.invalidateQueries({ queryKey: offlineIndex });
    return { id: knownId };
  }
  const { album } = current;
  const id = knownId ?? ("download" in op ? album?.work.id : op.id);
  if (!id || !isOfflineWorkId(id)) return {};
  if (!album && "download" in op) {
    // An absent result after a successful save is inconclusive, not a removal.
    void client.invalidateQueries({ queryKey: offlineIndex });
    return { id };
  }
  if (!knownId) {
    // A failed append can still repair the artwork. The same remote ID and
    // paths may belong to a different account by the time the read finishes.
    const previous = "download" in op ? op.previous : undefined;
    if (previous && previous.id !== id) return {};
    const addedCover = previous?.missingCover && (album?.coverBytes ?? 0) > 0;
    const files = new Map(album?.files.map(file => [file.relativePath, file]));
    const changed = "download" in op
      ? addedCover || op.download.selected.some(file => files.has(file.relativePath) && !files.get(file.relativePath)?.missing)
      : op.paths.some(path => !files.has(path));
    if (!changed) return {};
  }
  if (target !== id) client.setQueryData<Detail>(offlineFiles(id), current);
  if (client.isFetching({ queryKey: offlineIndex })) {
    // A snapshot started before this write must not put old cards back.
    await client.cancelQueries({ queryKey: offlineIndex });
    if (!client.getQueryData(offlineIndex)) void client.invalidateQueries({ queryKey: offlineIndex });
  }
  updateCard(client, id, album);
  return { id, work: album?.work ?? null };
}
