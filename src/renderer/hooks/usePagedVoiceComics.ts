import { type InfiniteData, type QueryClient, onlineManager, skipToken, useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { channels } from "../../main/ipc/channels";
import type { LibraryWorkSummary } from "../../shared/types";
import type { VoiceComicDlsiteTag, VoiceComicPublicConfig } from "../../shared/voiceComics";
import { api } from "../api/client";
import { mapServerWorks } from "../voiceComicAppCatalog";
import { tauriDefaultPageSize } from "./useLibraryPageSize";
import type { ScrollFeed } from "./useScrollFeed";

type Work = LibraryWorkSummary;
type Page = { items: Work[]; nextCursor: string | null; totalCount?: number | null; revision: number };
type Snapshot = {
  key: readonly unknown[];
  revision: number;
  ids: Set<string>;
  selection?: Work[];
  matches?: InfiniteData<Page>;
  updates: Map<string, { work: Work; revision: number }>;
};
type Filters = {
  query: string;
  tag: string | null;
  edition: "all" | "translated" | "original";
  sort: "catalog" | "added" | "name";
};

const defaults: Filters = { query: "", tag: null, edition: "all", sort: "catalog" };
const empty: Work[] = [];
const invalid = "漫画资料库返回的分页数据无效，请刷新重试。";
const fold = (s: string) => s.trim().toLocaleLowerCase("zh-CN");
const policy = { retry: false, staleTime: Infinity, gcTime: 0, refetchOnWindowFocus: false } as const;
const offlinePolicy = { ...policy, networkMode: "always" } as const;
const noSubscription = () => () => {};

function checked(items: Work[]) {
  if (!Array.isArray(items)) throw new Error(invalid);
  return mapServerWorks(items).libraryWorks;
}

function unique(pages?: Page[]) {
  const saved = new Map<string, Work>();
  for (const page of pages ?? []) for (const item of page.items) saved.set(item.id, item);
  return Array.from(saved.values());
}

// Project refreshed rows onto the cached pages. Do not rewrite an infinite
// query during fetchNextPage: the in-flight read still owns its original pages.
function reconcile(rows: Work[], revision: number, snapshot?: Snapshot, newer?: Map<string, Work>) {
  const index = snapshot && revision < snapshot.revision ? snapshot : undefined;
  if (!index && !newer) return rows;
  let changed: Work[] | undefined;
  for (let i = 0; i < rows.length; i++) {
    const work = rows[i];
    let next = newer?.get(work.id);
    if (!next && (!index || index.ids.has(work.id))) {
      const update = index?.updates.get(work.id);
      next = update && update.revision > revision ? update.work : work;
    }
    if (work !== next && !changed) changed = rows.slice(0, i);
    if (next && changed) changed.push(next);
  }
  return changed ?? rows;
}

// When leaving a list or filter, retain replacements only for older rows
// still in the page cache, including pages prepared but not yet displayed.
function mergeSnapshot(client: QueryClient, prior: Snapshot | undefined, next: Omit<Snapshot, "updates">): Snapshot {
  const { revision, ids, matches, selection } = next;
  const updates: Snapshot["updates"] = new Map();
  if (prior?.updates.size) {
    for (const [, data] of client.getQueriesData<InfiniteData<Page>>({ queryKey: next.key })) {
      for (const page of data?.pages ?? []) {
        if (page.revision >= revision) continue;
        for (const work of page.items) {
          const update = prior.updates.get(work.id);
          if (update && update.revision > page.revision && ids.has(work.id)) updates.set(work.id, update);
        }
      }
    }
  }
  for (const page of matches?.pages ?? []) {
    if (page.revision === revision) for (const work of page.items) updates.set(work.id, { work, revision });
  }
  for (const work of selection ?? empty) updates.set(work.id, { work, revision });
  return { ...next, updates };
}

// The NAS accepts only its most recent cursor. Let the same infinite query
// own both speculative and visible pages, including during a separate search.
function usePageWindow(queryKey: readonly unknown[], { batch, initial = 1, detailId, snapshot }: {
  batch?: number; initial?: number; detailId?: string; snapshot?: Snapshot;
}) {
  const key = JSON.stringify(queryKey);
  const [bounds, setBounds] = useState({ key, visible: initial, target: initial });
  if (bounds.key !== key) setBounds({ key, visible: initial, target: initial });
  const { visible, target } = bounds;
  // React Query retains the visible array identity when only the buffer grows.
  const select = useCallback(({ pages }: InfiniteData<Page>) => {
    if (!batch) return { pages: pages.slice(0, visible), fetched: pages.length, buffered: undefined, count: 0 };
    // The NAS cursor is serial. A read can span two display batches.
    // Keep the surplus in the query without mounting any extra covers.
    let count = 0;
    let buffered: Work | undefined;
    const shown: Page[] = [];
    for (const page of pages) {
      const items = reconcile(page.items, page.revision, snapshot);
      const left = visible * batch - count;
      if (left > 0) {
        const visible = left >= items.length ? items : items.slice(0, left);
        shown.push(visible === page.items ? page : { ...page, items: visible });
      }
      // A new row can move the open work just beyond the visible boundary.
      // Consult the already loaded buffer before asking for a full index.
      if (detailId && left < items.length && !buffered) {
        buffered = items.find((item, i) => i >= left && item.id === detailId);
      }
      count += items.length;
    }
    const fetched = pages.at(-1)?.nextCursor ? Math.floor(count / batch) : Math.ceil(count / batch);
    return { pages: shown, fetched, buffered, count };
  }, [visible, batch, detailId, snapshot]);
  function extend(show: number, read = show) {
    setBounds(old => old.key !== key || (old.visible >= show && old.target >= read) ? old : {
      key, visible: Math.max(old.visible, show), target: Math.max(old.target, read),
    });
  }
  return { select, visible, target, extend };
}

export function usePagedVoiceComics(enabled: boolean, batchSize: number | undefined, collection: string[], readCatalog = true,
  selectedWork?: Work | null, showCatalog = true, unresolved = collection, local = false) {
  const client = useQueryClient();
  const active = enabled && Boolean(batchSize);
  const online = useSyncExternalStore(active && !local ? onlineManager.subscribe : noSubscription,
    () => !active || local || onlineManager.isOnline());
  const list = local ? channels.voiceComicLocalList : channels.voiceComicListWorks;
  const listPolicy = local ? offlinePolicy : policy;
  const size = batchSize ?? tauriDefaultPageSize;
  const [generation, setGeneration] = useState(0);
  const [filters, setFilters] = useState(defaults);
  const [tagsOpen, setTagsOpen] = useState(false);
  const [official, setOfficial] = useState(() => new Map<string, VoiceComicDlsiteTag[]>());
  // A translation arriving in an open detail may add matches on earlier pages.
  // Apply it at the next filter interaction, never underneath the open dialog.
  const [{ tags: searchTags, revision: tagRevision }, setSearchTags] = useState({ tags: official, revision: 0 });
  const applyTranslations = () => setSearchTags(current => current.tags === official ? current
    : { tags: official, revision: current.revision + 1 });
  const [refreshRequested, requestRefresh] = useState(false);
  const reset = useCallback(() => {
    setTagsOpen(false);
    setFilters(defaults);
    const tags = new Map<string, VoiceComicDlsiteTag[]>();
    setOfficial(tags);
    setSearchTags({ tags, revision: 0 });
    requestRefresh(false);
    setGeneration(n => n + 1);
  }, []);
  const config = useQuery({
    ...offlinePolicy, queryKey: ["voice-comic", local ? "local-paged-config" : "paged-config", generation, active],
    enabled: active && !local,
    queryFn: local ? skipToken : async () => {
      const saved = await api.invoke<VoiceComicPublicConfig>(channels.voiceComicGetConfig);
      if (saved?.configured === false) return null;
      if (!saved?.sourceId) throw new Error(invalid);
      let serverName: string | undefined;
      try { serverName = new URL(saved.serviceUrl).host; } catch { /* A saved source can lack a display address. */ }
      return { id: saved.sourceId, serverName };
    },
  });
  const sourceId = !active ? undefined : local ? "local" : config.data === null ? null : config.data?.id;
  const refresh = useCallback(() => { if (active) requestRefresh(true); }, [active]);
  const reconnect = useCallback(async () => {
    if (!active) return;
    if (local) return refresh();
    const checked = await config.refetch({ cancelRefetch: false });
    if (checked.data && checked.data.id === sourceId && !checked.isError) refresh();
  }, [active, local, sourceId, config.refetch, refresh]);
  const current = active && sourceId && selectedWork?.id.startsWith(`voice-comic:${sourceId}:`) ? selectedWork : null;
  const ready = active && readCatalog && Boolean(sourceId);
  const key = useMemo(() => ["voice-comic", local ? "local-paged" : "paged", generation, sourceId] as const,
    [local, generation, sourceId]);
  const pageKey = useMemo(() => [...key, size], [key, size]);
  // Compare request order, like the native catalog. Completion timestamps can
  // tie or arrive out of order when the page and full index refresh together.
  const sequence = useRef(0);
  const [saved, setSaved] = useState<Snapshot>();
  const snapshot = saved?.key === pageKey ? saved : undefined;
  const browseWindow = usePageWindow(pageKey, { batch: size, detailId: current?.id, snapshot });
  const positions = useMemo(() => new Map<string, { id: string; top: number }>(), [pageKey]);
  // Keep the browsing cursor alive while a separate search is displayed.
  const catalogKey = [...pageKey, "catalog"];
  const catalog = useInfiniteQuery({
    ...listPolicy, queryKey: catalogKey, enabled: ready, select: browseWindow.select,
    initialPageParam: null as string | null,
    queryFn: async ({ pageParam, signal }): Promise<Page> => {
      const revision = ++sequence.current;
      const page = await api.invoke<Omit<Page, "revision">>(list, {
        mode: "page", sourceId, cursor: pageParam,
        // Keep the first page small. For subsequent cursors combine reads
        // within the existing 12/20/40/60 API, without changing the UI batch.
        limit: pageParam === null ? size : size === 12 ? 20 : Math.min(2 * size, 60),
      });
      if (signal.aborted || !page || (page.nextCursor !== null && (typeof page.nextCursor !== "string"
        || !page.nextCursor || page.nextCursor === pageParam || !page.items?.length))) throw new Error(invalid);
      return { ...page, items: checked(page.items), revision };
    },
    getNextPageParam: last => last.nextCursor,
  });
  const browsing = useMemo(() => unique(catalog.data?.pages), [catalog.data?.pages]);
  const first = catalog.data?.pages[0];
  const total = snapshot && first && first.revision < snapshot.revision ? snapshot.ids.size : first?.totalCount;
  const wholeCatalog = catalog.isSuccess && !catalog.isFetching && !catalog.hasNextPage
    && (total == null || catalog.data.count >= total);
  const buffered = catalog.data?.buffered;
  const outsideCatalog = current && !buffered && !browsing.some(work => work.id === current.id);
  const [search, setSearch] = useState("");
  const query = fold(filters.query);
  useEffect(() => {
    if (!active || !query) { setSearch(""); return; }
    const timer = window.setTimeout(() => setSearch(query), 220);
    return () => window.clearTimeout(timer);
  }, [active, query]);
  const filtering = Boolean(query || filters.tag || filters.edition !== "all" || filters.sort !== "catalog");
  const { tag, sort, edition } = filters;
  const translation = tag || query ? tagRevision : 0;
  const matchesKey = useMemo(() => [...pageKey, "matches", query, tag, sort, edition, translation],
    [pageKey, query, tag, sort, edition, translation]);
  const retained = client.getQueryData<InfiniteData<Page>>(matchesKey);
  const typing = Boolean(query && query !== search && !retained);
  const members = useMemo(() => sourceId
    ? collection.filter(id => id.startsWith(`voice-comic:${sourceId}:work:`)) : [], [collection, sourceId]);
  const missing = useMemo(() => {
    // A paused first page is not evidence that an offline member was removed.
    if (!sourceId || !unresolved.length || (catalog.isPending && online)) return false;
    const loaded = new Set(browsing.map(w => w.id));
    return unresolved.some(id => id.startsWith(`voice-comic:${sourceId}:work:`) && !loaded.has(id));
  }, [unresolved, sourceId, browsing, catalog.isPending, online]);

  // The existing NAS exposes cursor reads but no global tag, edition or sort
  // endpoint. Request a compact index once, only when these features are used.
  // Do not enqueue a paused query. It would resume on reconnect even if the
  // filter was cleared or the picker closed. Cached selections are local.
  const searchActive = showCatalog && filtering && !typing;
  const needsIndex = searchActive || (showCatalog && tagsOpen) || missing
    || Boolean(outsideCatalog && !wholeCatalog && catalog.isSuccess && !catalog.isFetching);
  const index = useQuery({
    ...listPolicy, queryKey: [...key, "index"],
    enabled: ready && online && needsIndex,
    queryFn: async () => {
      const revision = ++sequence.current;
      const rows = await api.invoke<Work[]>(list, { mode: "index", sourceId });
      if (!Array.isArray(rows)) throw new Error(invalid);
      return { revision, rows: mapServerWorks(rows).displayWorks };
    },
  });
  // A local metadata batch can finish while scrolling, or with the catalog
  // hidden. Refresh only existing reads, keeping the window and its anchors.
  const refreshMetadata = useCallback(async () => {
    if (!active || !local) return;
    async function reload(queryKey: readonly unknown[], refetch: () => Promise<unknown>) {
      const query = client.getQueryCache().find({ queryKey, exact: true });
      if (query?.state.fetchStatus === "fetching") await query.promise?.catch(() => undefined);
      if (query?.getObserversCount() && query.state.data) await refetch();
    }
    await Promise.all([reload([...pageKey, "catalog"], catalog.refetch), reload([...key, "index"], index.refetch)]);
  }, [active, local, client, pageKey, key, catalog.refetch, index.refetch]);
  const indexRevision = index.data?.revision ?? 0;
  const indexedIds = useMemo(() => new Set(index.data?.rows.map(work => work.id)), [index.data?.rows]);
  const indexOffline = ready && !online && !index.data;
  const labels = useMemo(() => {
    const out = new Map<string, string>();
    for (const tags of searchTags.values()) for (const tag of tags) out.set(fold(tag.original), tag.label);
    return out;
  }, [searchTags]);
  const entries = useMemo(() => (index.data?.rows ?? []).map(work => {
    const tags = new Set(work.tags.map(fold));
    for (const extra of searchTags.get(work.code?.toUpperCase() ?? "") ?? []) tags.add(fold(extra.original));
    return { work, tags, text: fold([work.title, work.code, work.circle, ...tags, ...Array.from(tags, tag => labels.get(tag))].join(" ")) };
  }), [index.data?.rows, searchTags, labels]);
  const tags = useMemo(() => {
    const counts = new Map<string, number>();
    for (const entry of entries) for (const tag of entry.tags) counts.set(tag, (counts.get(tag) ?? 0) + 1);
    return [...counts].map(([name, count]) => ({ name, label: labels.get(name) ?? name, count }))
      .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label, "zh-CN"));
  }, [entries, labels]);
  const ids = useMemo(() => {
    if (typing) return [];
    const terms = query.split(/\s+/).filter(Boolean);
    const matches = entries.filter(row => (!tag || row.tags.has(fold(tag)))
      && (edition === "all" || row.work.versions.some(v => v.edition === edition))
      && terms.every(term => row.text.includes(term)));
    if (sort !== "catalog") {
      const collator = new Intl.Collator("zh-CN", { numeric: true });
      matches.sort(({work: a}, {work: b}) => (sort === "added" && (Date.parse(b.addedAt) || 0) - (Date.parse(a.addedAt) || 0))
        || collator.compare(a.title, b.title));
    }
    return matches.map(row => row.work.id);
  }, [entries, query, typing, tag, sort, edition]);

  async function select(keys: string[]) {
    if (!keys.length) return empty;
    return checked(await api.invoke<Work[]>(list, { mode: "selection", sourceId, ids: keys }));
  }
  const matchesWindow = usePageWindow(matchesKey, { initial: retained?.pages.length || 1 });
  const results = useInfiniteQuery({
    ...offlinePolicy, gcTime: active && filtering && !typing ? Infinity : 0,
    enabled: ready && searchActive && Boolean(index.data),
    queryKey: matchesKey, select: matchesWindow.select,
    initialPageParam: 0,
    queryFn: async ({pageParam}) => ({
      items: await select(ids.slice(pageParam, pageParam + size)), nextCursor: null, revision: indexRevision,
    }),
    getNextPageParam: (_, pages) => pages.length * size < ids.length ? pages.length * size : undefined,
  });
  // Only selections are independently reusable. Replaying an old browsing
  // query would send a cursor the native connector has already consumed.
  const previousPageKey = useRef(pageKey);
  const recentFilters = useRef<(typeof matchesKey)[]>([]);
  useEffect(() => {
    const cache = client.getQueryCache();
    // gcTime: 0 still uses a timer. A quick size round trip can otherwise
    // revive a cursor superseded by the intervening first page.
    if (previousPageKey.current !== pageKey) {
      const old = cache.find({ queryKey: [...previousPageKey.current, "catalog"], exact: true });
      if (old && !old.getObserversCount()) cache.remove(old);
      previousPageKey.current = pageKey;
    }
    const keep = [matchesKey];
    let remaining = window.dlsitePlayer?.isMobile ? 120 : 240;
    for (const previous of recentFilters.current) {
      const prior = cache.find<InfiniteData<Page>>({ queryKey: previous, exact: true });
      if (!prior || prior.getObserversCount()) continue;
      const count = prior.state.data?.pages.reduce((sum, page) => sum + page.items.length, 0)
        ?? (prior.state.fetchStatus === "fetching" ? size : 0);
      if (!active || !sourceId || !pageKey.every((part, i) => part === previous[i])
        || !count || count > remaining || keep.length >= 3 || prior.state.status === "error") {
        cache.remove(prior);
      } else {
        remaining -= count;
        keep.push(previous);
      }
    }
    recentFilters.current = keep;
    if (!active) return;
    const onPressure = (event: Event) => {
      if ((event as CustomEvent).detail !== "memory-warning") return;
      for (const previous of keep.slice(1)) {
        const prior = cache.find({ queryKey: previous, exact: true });
        if (prior && !prior.getObserversCount()) cache.remove(prior);
      }
      recentFilters.current = [matchesKey];
    };
    window.addEventListener("kuma:audio-session", onPressure);
    return () => window.removeEventListener("kuma:audio-session", onPressure);
  }, [active, client, matchesKey, pageKey, sourceId, size]);

  const selected = useMemo(() => unique(results.data?.pages), [results.data?.pages]);
  // Leave the last readable grid mounted, with its own scroll key, until the
  // requested selection is ready. Never carry rows across sources or resets.
  const resetKey = JSON.stringify([pageKey, query, tag, sort, edition]);
  const previous = useRef<{ page: typeof pageKey; works: Work[]; filters: Filters; resetKey: string; revision: number } | null>(null);
  const retainedGrid = filtering && !results.data && previous.current?.page === pageKey ? previous.current : null;
  const gridRevision = filtering ? retainedGrid?.revision ?? results.data?.pages[0]?.revision ?? indexRevision : indexRevision;
  // A page (even a buffered one) can be newer than the displayed selection.
  // Only resolve rows already needed by a filter, a list or an open detail.
  const loaded = indexRevision && (filtering || members.length || current)
    ? client.getQueryData<InfiniteData<Page>>(catalogKey) : undefined;
  const newer = useMemo(() => {
    if (!loaded) return;
    const rows = new Map<string, Work>();
    for (const page of loaded.pages) {
      if (page.revision <= gridRevision) continue;
      for (const work of reconcile(page.items, page.revision, snapshot)) rows.set(work.id, work);
    }
    return rows.size ? rows : undefined;
  }, [loaded, gridRevision, snapshot]);
  const shown = useMemo(() => filtering
    ? reconcile(retainedGrid?.works ?? selected, gridRevision, snapshot, newer)
    : browsing, [filtering, retainedGrid, selected, gridRevision, snapshot, newer, browsing]);
  useLayoutEffect(() => {
    if (!retainedGrid) previous.current = shown.length ? { page: pageKey, works: shown, filters, resetKey, revision: gridRevision } : null;
  }, [retainedGrid, pageKey, shown, filters, resetKey, gridRevision]);
  const absent = Boolean(current && outsideCatalog && !shown.some(w => w.id === current.id));
  // A partial page is never evidence of removal. When a scan moved the open
  // work past the last loaded page, verify its ID against the independent index.
  const indexed = current && absent && indexedIds.has(current.id);
  const detailRemoved = absent && !refreshRequested && !catalog.isFetching && !index.isFetching
    && (wholeCatalog || (index.isSuccess && !indexed));
  // Missing rows trigger an index read. Once indexed, observe the same selection
  // as refreshCollection so refreshed members supersede older browsing pages.
  const extraIds = current && indexed && !detailRemoved && !members.includes(current.id)
    ? [...members, current.id] : members;
  const collectionQuery = (ids: string[], updated: number) => ({
    ...offlinePolicy, queryKey: [...key, "collection", ids, size, updated],
    queryFn: async ({ signal }: {signal: AbortSignal}) => {
      const items: Work[] = [];
      for (let i = 0; i < ids.length && !signal.aborted; i += size) {
        items.push(...await select(ids.slice(i, i + size)));
      }
      return items;
    },
  });
  const extras = useQuery({
    ...collectionQuery(extraIds, indexRevision),
    // A manual list refresh can supply a local selection on mobile without
    // starting a separate browsing cursor for works already in history.
    enabled: active && Boolean(index.data && extraIds.length),
  });
  if (!index.data && saved) setSaved(undefined);
  else if (index.data && (indexRevision !== snapshot?.revision || snapshot.selection !== extras.data
    || snapshot.matches !== retained)) {
    setSaved(mergeSnapshot(client, snapshot, {
      key: pageKey, ids: indexedIds, revision: indexRevision, selection: extras.data, matches: retained,
    }));
  }
  async function refreshCollection(memberIds: string[]) {
    if (!active) return;
    if (!sourceId) throw new Error("音声漫画资料库尚未配置。");
    const localIds = memberIds.filter(id => id.startsWith(`voice-comic:${sourceId}:work:`));
    if (!localIds.length) return;
    if (!local && !onlineManager.isOnline()) throw new Error("网络已断开，恢复后请重新刷新列表。");
    const updated = await index.refetch({cancelRefetch: false, throwOnError: true});
    if (!updated.data) throw new Error(invalid);
    await client.fetchQuery(collectionQuery(localIds, updated.data.revision));
  }
  const feed = filtering ? results : catalog;
  // Capture an out-of-window work once. The app overlays recent playback on
  // libraryWorks and reconciles the selected card from that merged list.
  const fallback = useMemo(() => absent && !detailRemoved ? current : null, [current?.id, absent, detailRemoved]);
  const extraDetail = buffered ?? fallback;
  const displayWorks = useMemo(() => mapServerWorks(shown).displayWorks, [shown]);
  const libraryWorks = useMemo(() => {
    const works = new Map<string, Work>();
    if (extraDetail) works.set(extraDetail.id, extraDetail);
    for (const work of browsing) works.set(work.id, work);
    for (const work of shown) works.set(work.id, work);
    for (const work of extras.data ?? empty) {
      if (!works.has(work.id) || works.get(work.id) === fallback) works.set(work.id, newer?.get(work.id) ?? work);
    }
    return Array.from(works.values());
  }, [browsing, shown, extras.data, extraDetail, fallback, newer]);
  const removedMembers = useMemo(() => {
    if (!indexRevision || !members.length) return;
    const removed = new Set(members.filter(id => !indexedIds.has(id)));
    if (removed.size) for (const work of libraryWorks) removed.delete(work.id);
    return removed.size ? removed : undefined;
  }, [members, indexRevision, indexedIds, libraryWorks]);
  const detail = useMemo(() => {
    if (!current) return;
    const work = libraryWorks.find(work => work.id === current.id) ?? current;
    return mapServerWorks([work]).displayWorks[0];
  }, [current, libraryWorks]);
  // If a newer index removes every cached row, even a next-page read now fills the empty view.
  const replacing = showCatalog && !filtering && !displayWorks.length && !!first
    && first.revision < indexRevision && indexedIds.size > 0;
  const waitingForNetwork = filtering ? indexOffline : ready && !online && (catalog.isPending || replacing);
  const failed = config.isError || (filtering && !indexOffline && index.isError)
    || (feed.isError && (replacing ? online && !feed.isFetching : !feed.isFetchNextPageError));
  const pending = active && !failed && !waitingForNetwork && !retainedGrid
    && ((!local && config.isPending) || (ready && (typing || feed.isPending || replacing)));
  const { visible, target, extend } = filtering ? matchesWindow : browseWindow;
  const fetched = feed.data?.fetched ?? 0;
  const { hasNextPage, isFetching, isError, fetchNextPage } = feed;
  const canRead = ready && (!filtering || searchActive) && hasNextPage;
  const waiting = canRead && visible > fetched;
  const updatingMatches = filtering && !!results.data && results.data.pages[0]?.revision !== indexRevision;
  // Only an exhausted cursor cannot reach additions behind the old end.
  // Once re-read, the newer first page prevents repeated retries.
  const missingTail = catalog.isSuccess && !catalog.hasNextPage && first && first.revision < indexRevision
    && catalog.data.count < indexedIds.size;
  useEffect(() => {
    if (missingTail && showCatalog && ready && online && !refreshRequested && !catalog.isFetching && !index.isFetching) {
      void catalog.refetch({ cancelRefetch: false });
    }
  }, [missingTail, showCatalog, ready, online, refreshRequested, catalog.isFetching, catalog.refetch, index.isFetching]);
  // Refresh in place. TanStack keeps all visible rows during the serial
  // read and publishes the new pages together, including on a deep return.
  // Let a requested next page finish first so neither request steals its cursor.
  useEffect(() => {
    if (!refreshRequested || !ready || !online || catalog.isFetching || index.isFetching || results.isFetching
      || (waiting && !isError)) return;
    requestRefresh(false);
    void catalog.refetch({ cancelRefetch: false });
    if (index.data || (needsIndex && index.isError)) void index.refetch({ cancelRefetch: false });
    if (searchActive && results.isError && index.data) void results.refetch({ cancelRefetch: false });
  }, [ready, online, needsIndex, refreshRequested, catalog.isFetching, catalog.refetch, index.isFetching, index.data,
    index.isError, index.refetch, results.isFetching, results.isError, results.refetch, searchActive, waiting, isError]);
  useEffect(() => {
    if (ready && searchActive && updatingMatches && !results.isFetching && !results.isRefetchError) {
      void results.refetch({ cancelRefetch: false });
    }
  }, [ready, searchActive, updatingMatches, results.isFetching, results.isRefetchError, results.refetch]);
  // A second read must wait for the first one's cursor. If scrolling overtakes
  // this loop, extending the visible range consumes the same in-flight request.
  // Several short pages can share a timestamp without completing a display batch.
  useEffect(() => {
    if (canRead && fetched < target && !isFetching && !isError && !updatingMatches && (!refreshRequested || waiting)) {
      void fetchNextPage({ cancelRefetch: false });
    }
  }, [canRead, fetched, target, isFetching, isError, fetchNextPage, feed.dataUpdatedAt, feed.data?.count,
    updatingMatches, refreshRequested, waiting]);
  const scrollFeed: ScrollFeed = {
    batchSize: size,
    resetKey: retainedGrid?.resetKey ?? resetKey,
    hasMore: Boolean(canRead || (ready && !typing && fetched > visible)),
    loading: waiting && !feed.isError,
    error: waiting && feed.isError ? "更多作品加载失败。" : null,
    prepare: depth => { if (canRead) extend(visible, Math.min(visible, fetched) + depth); },
    loadMore: () => {
      if (!ready || typing || (!hasNextPage && fetched <= visible)) return;
      // A speculative failure stays silent. Retry on demand, never in a loop.
      if (feed.isRefetchError && visible >= fetched) void feed.refetch({ cancelRefetch: false });
      else if (feed.isFetchNextPageError && visible >= fetched) void fetchNextPage({ cancelRefetch: false });
      extend(Math.min(visible, fetched) + 1);
    },
  };
  return {
    sourceId, serverName: config.data?.serverName, displayWorks, libraryWorks, detail, refresh, refreshMetadata, reconnect, refreshCollection, removedMembers,
    reset, pending, failed, unconfigured: sourceId === null,
    updating: refreshRequested || catalog.isRefetching || index.isRefetching || results.isRefetching,
    available: Boolean(catalog.data), resolving: extras.isFetching || (missing && index.isFetching),
    collectionError: extras.isError || (missing && (index.isError || indexOffline)),
    paging: {
      filters, positions, detailRemoved, change: (patch: Partial<Filters>) => {
        applyTranslations();
        setFilters(old => ({ ...old, ...patch }));
      },
      tagsOpen, setTagsOpen: (open: boolean) => {
        if (open) applyTranslations();
        setTagsOpen(open);
      }, tags, official, setOfficial,
      tagsOffline: indexOffline, tagsLoading: index.isPending, tagsError: !index.data && index.isError,
      retryTags: () => { if (active && sourceId && (local || onlineManager.isOnline())) void index.refetch(); },
      waitingForNetwork, retainingGrid: Boolean(retainedGrid),
      cancelFilter: () => setFilters(retainedGrid?.filters ?? defaults),
      total: filtering ? (index.data && !typing && !retainedGrid ? ids.length : null) : total ?? null,
      available: Boolean(catalog.data || index.data || filtering), pending, scrollFeed,
    },
  };
}

export type ComicPaging = ReturnType<typeof usePagedVoiceComics>["paging"];
