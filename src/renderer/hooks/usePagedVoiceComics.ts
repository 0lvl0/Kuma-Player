import { type InfiniteData, onlineManager, useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { channels } from "../../main/ipc/channels";
import type { LibraryWorkSummary } from "../../shared/types";
import type { VoiceComicDlsiteTag, VoiceComicPublicConfig } from "../../shared/voiceComics";
import { api } from "../api/client";
import { mapServerWorks } from "../voiceComicAppCatalog";
import { tauriDefaultPageSize } from "./useLibraryPageSize";
import type { ScrollFeed } from "./useScrollFeed";

type Work = LibraryWorkSummary;
type Page = { items: Work[]; nextCursor: string | null; totalCount?: number | null; indexedAt?: number };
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

function checked(items: Work[]) {
  if (!Array.isArray(items)) throw new Error(invalid);
  return mapServerWorks(items).libraryWorks;
}

function unique(pages?: Page[]) {
  const saved = new Map<string, Work>();
  for (const page of pages ?? []) for (const item of page.items) saved.set(item.id, item);
  return Array.from(saved.values());
}

// The NAS accepts only its most recent cursor. Let the same infinite query
// own both speculative and visible pages, including during a separate search.
function usePageWindow(queryKey: readonly unknown[], { batch, initial = 1, detailId }: {
  batch?: number; initial?: number; detailId?: string;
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
      const left = visible * batch - count;
      if (left > 0) shown.push(left >= page.items.length ? page : { ...page, items: page.items.slice(0, left) });
      // A new row can move the open work just beyond the visible boundary.
      // Consult the already loaded buffer before asking for a full index.
      if (detailId && left < page.items.length && !buffered) {
        buffered = page.items.find((item, i) => i >= left && item.id === detailId);
      }
      count += page.items.length;
    }
    const fetched = pages.at(-1)?.nextCursor ? Math.floor(count / batch) : Math.ceil(count / batch);
    return { pages: shown, fetched, buffered, count };
  }, [visible, batch, detailId]);
  function extend(show: number, read = show) {
    setBounds(old => old.key !== key || (old.visible >= show && old.target >= read) ? old : {
      key, visible: Math.max(old.visible, show), target: Math.max(old.target, read),
    });
  }
  return { select, visible, target, extend };
}

export function usePagedVoiceComics(enabled: boolean, batchSize: number | undefined, collection: string[], readCatalog = true,
  selectedWork?: Work | null, showCatalog = true) {
  const client = useQueryClient();
  const online = useSyncExternalStore(onlineManager.subscribe, () => onlineManager.isOnline());
  const size = batchSize ?? tauriDefaultPageSize;
  const [generation, setGeneration] = useState(0);
  const [filters, setFilters] = useState(defaults);
  const [tagsOpen, setTagsOpen] = useState(false);
  const [official, setOfficial] = useState(() => new Map<string, VoiceComicDlsiteTag[]>());
  // A translation arriving in an open detail may add matches on earlier pages.
  // Apply it at the next filter interaction, never underneath the open dialog.
  const [{ tags: searchTags, revision }, setSearchTags] = useState({ tags: official, revision: 0 });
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
  const active = enabled && Boolean(batchSize);
  const config = useQuery({
    ...policy, networkMode: "always", queryKey: ["voice-comic", "paged-config", generation, active], enabled: active,
    queryFn: async () => {
      const saved = await api.invoke<VoiceComicPublicConfig>(channels.voiceComicGetConfig);
      if (saved?.configured === false) return null;
      if (!saved?.sourceId) throw new Error(invalid);
      return saved.sourceId;
    },
  });
  const sourceId = config.data;
  const refresh = useCallback(() => requestRefresh(true), []);
  const reconnect = useCallback(async () => {
    const checked = await config.refetch({ cancelRefetch: false });
    if (checked.data && checked.data === sourceId && !checked.isError) refresh();
  }, [sourceId, config.refetch, refresh]);
  const current = active && sourceId && selectedWork?.id.startsWith(`voice-comic:${sourceId}:`) ? selectedWork : null;
  const ready = active && readCatalog && Boolean(sourceId);
  const key = ["voice-comic", "paged", generation, sourceId] as const;
  const pageKey = useMemo(() => [...key, size], [generation, sourceId, size]);
  const browseWindow = usePageWindow(pageKey, { batch: size, detailId: current?.id });
  const positions = useMemo(() => new Map<string, { id: string; top: number }>(), [generation, sourceId, size]);
  // Keep the browsing cursor alive while a separate search is displayed.
  const catalog = useInfiniteQuery({
    ...policy, queryKey: [...pageKey, "catalog"], enabled: ready, select: browseWindow.select,
    initialPageParam: null as string | null,
    queryFn: async ({ pageParam, signal }): Promise<Page> => {
      const page = await api.invoke<Page>(channels.voiceComicListWorks, {
        mode: "page", sourceId, cursor: pageParam,
        // Keep the first page small. For subsequent cursors combine reads
        // within the existing 12/20/40/60 API, without changing the UI batch.
        limit: pageParam === null ? size : size === 12 ? 20 : Math.min(2 * size, 60),
      });
      if (signal.aborted || !page || (page.nextCursor !== null && (typeof page.nextCursor !== "string"
        || !page.nextCursor || page.nextCursor === pageParam || !page.items?.length))) throw new Error(invalid);
      return { ...page, items: checked(page.items) };
    },
    getNextPageParam: last => last.nextCursor,
  });
  const browsing = useMemo(() => unique(catalog.data?.pages), [catalog.data?.pages]);
  const total = catalog.data?.pages[0]?.totalCount;
  const wholeCatalog = catalog.isSuccess && !catalog.isFetching && !catalog.hasNextPage
    && (total == null || catalog.data.count >= total);
  const buffered = catalog.data?.buffered;
  const outsideCatalog = current && !buffered && !browsing.some(work => work.id === current.id);
  const [search, setSearch] = useState("");
  const query = fold(filters.query);
  useEffect(() => {
    if (!query) { setSearch(""); return; }
    const timer = window.setTimeout(() => setSearch(query), 220);
    return () => window.clearTimeout(timer);
  }, [query]);
  const filtering = Boolean(query || filters.tag || filters.edition !== "all" || filters.sort !== "catalog");
  const { tag, sort, edition } = filters;
  const translation = tag || query ? revision : 0;
  const matchesKey = useMemo(() => [...pageKey, "matches", query, tag, sort, edition, translation],
    [pageKey, query, tag, sort, edition, translation]);
  const retained = client.getQueryData<InfiniteData<Page>>(matchesKey);
  const typing = Boolean(query && query !== search && !retained);
  const missing = useMemo(() => {
    if (!collection.length || !sourceId || catalog.isPending) return [];
    const loaded = new Set(browsing.map(w => w.id));
    return collection.filter(id => !loaded.has(id) && id.startsWith(`voice-comic:${sourceId}:work:`));
  }, [collection, browsing, sourceId, catalog.isPending]);

  // The existing NAS exposes cursor reads but no global tag, edition or sort
  // endpoint. Request a compact index once, only when these features are used.
  // Do not enqueue a paused query. It would resume on reconnect even if the
  // filter was cleared or the picker closed. Cached selections are local.
  const searchActive = showCatalog && filtering && !typing;
  const needsIndex = searchActive || (showCatalog && tagsOpen) || missing.length > 0
    || Boolean(outsideCatalog && !wholeCatalog && catalog.isSuccess && !catalog.isFetching);
  const index = useQuery({
    ...policy, queryKey: [...key, "index"],
    enabled: ready && online && needsIndex,
    queryFn: async () => {
      const rows = await api.invoke<Work[]>(channels.voiceComicListWorks, { mode: "index", sourceId });
      if (!Array.isArray(rows)) throw new Error(invalid);
      return mapServerWorks(rows).displayWorks;
    },
  });
  const indexOffline = ready && !online && !index.data;
  const labels = useMemo(() => {
    const out = new Map<string, string>();
    for (const tags of searchTags.values()) for (const tag of tags) out.set(fold(tag.original), tag.label);
    return out;
  }, [searchTags]);
  const entries = useMemo(() => (index.data ?? []).map(work => {
    const tags = new Set(work.tags.map(fold));
    for (const extra of searchTags.get(work.code?.toUpperCase() ?? "") ?? []) tags.add(fold(extra.original));
    return { work, tags, text: fold([work.title, work.code, work.circle, ...tags, ...Array.from(tags, tag => labels.get(tag))].join(" ")) };
  }), [index.data, searchTags, labels]);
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
    return checked(await api.invoke<Work[]>(channels.voiceComicListWorks, { mode: "selection", sourceId, ids: keys }));
  }
  const matchesWindow = usePageWindow(matchesKey, { initial: retained?.pages.length || 1 });
  const results = useInfiniteQuery({
    ...policy, networkMode: "always", gcTime: filtering && !typing ? Infinity : 0,
    enabled: ready && searchActive && Boolean(index.data),
    queryKey: matchesKey, select: matchesWindow.select,
    initialPageParam: 0,
    queryFn: async ({pageParam}) => ({
      items: await select(ids.slice(pageParam, pageParam + size)), nextCursor: null, indexedAt: index.dataUpdatedAt,
    }),
    getNextPageParam: (_, pages) => pages.length * size < ids.length ? pages.length * size : undefined,
  });
  // Only selections are independently reusable. Replaying an old browsing
  // query would send a cursor the native connector has already consumed.
  const recentFilters = useRef<(typeof matchesKey)[]>([]);
  useEffect(() => {
    const cache = client.getQueryCache();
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
  const previous = useRef<{ page: typeof pageKey; works: Work[]; filters: Filters; resetKey: string } | null>(null);
  const retainedGrid = filtering && !results.data && previous.current?.page === pageKey ? previous.current : null;
  const shown = retainedGrid?.works ?? (filtering ? selected : browsing);
  useLayoutEffect(() => {
    if (!retainedGrid) previous.current = shown.length ? { page: pageKey, works: shown, filters, resetKey } : null;
  }, [retainedGrid, pageKey, shown, filters, resetKey]);
  const absent = Boolean(current && outsideCatalog && !shown.some(w => w.id === current.id));
  // A partial page is never evidence of removal. When a scan moved the open
  // work past the last loaded page, verify its ID against the independent index.
  const indexed = current && absent && index.data?.some(work => work.id === current.id);
  const detailRemoved = absent && !refreshRequested && !catalog.isFetching && !index.isFetching
    && (wholeCatalog || (index.isSuccess && !indexed));
  const extraIds = current && indexed && !detailRemoved && !missing.includes(current.id)
    ? [...missing, current.id] : missing;
  const collectionQuery = (ids: string[], updated: number) => ({
    ...policy, networkMode: "always" as const, queryKey: [...key, "collection", ids, size, updated],
    queryFn: async ({ signal }: {signal: AbortSignal}) => {
      const items: Work[] = [];
      for (let i = 0; i < ids.length && !signal.aborted; i += size) {
        items.push(...await select(ids.slice(i, i + size)));
      }
      return items;
    },
  });
  const extras = useQuery({
    ...collectionQuery(extraIds, index.dataUpdatedAt),
    enabled: ready && Boolean(index.data && extraIds.length),
  });
  async function refreshCollection(memberIds: string[]) {
    if (!ready) throw new Error("音声漫画资料库尚未配置。");
    if (!onlineManager.isOnline()) throw new Error("网络已断开，恢复后请重新刷新列表。");
    const updated = await index.refetch({cancelRefetch: false, throwOnError: true});
    const localIds = memberIds.filter(id => id.startsWith(`voice-comic:${sourceId}:work:`));
    await client.fetchQuery(collectionQuery(localIds, updated.dataUpdatedAt));
  }
  const feed = filtering ? results : catalog;
  // Capture an out-of-window work once. The app overlays recent playback on
  // libraryWorks and reconciles the selected card from that merged list.
  const snapshot = useMemo(() => absent && !detailRemoved ? current : null, [current?.id, absent, detailRemoved]);
  const extraDetail = buffered ?? snapshot;
  const mapped = useMemo(() => ({
    displayWorks: mapServerWorks(shown).displayWorks,
    libraryWorks: unique([{items: extraDetail ? [extraDetail] : empty, nextCursor:null},
      {items: browsing, nextCursor:null}, {items: extras.data ?? empty, nextCursor:null}, {items: shown, nextCursor:null}]),
  }), [browsing, shown, extras.data, extraDetail]);
  const detail = useMemo(() => {
    if (!current) return;
    const work = mapped.libraryWorks.find(work => work.id === current.id) ?? current;
    return mapServerWorks([work]).displayWorks[0];
  }, [current, mapped.libraryWorks]);
  const waitingForNetwork = filtering ? indexOffline : ready && !online && catalog.isPending;
  const failed = config.isError || (filtering && !indexOffline && index.isError) || (feed.isError && !feed.isFetchNextPageError);
  const pending = !failed && !waitingForNetwork && !retainedGrid && (config.isPending || (ready && (typing || feed.isPending)));
  const { visible, target, extend } = filtering ? matchesWindow : browseWindow;
  const fetched = feed.data?.fetched ?? 0;
  const { hasNextPage, isFetching, isError, fetchNextPage } = feed;
  const canRead = ready && (!filtering || searchActive) && hasNextPage;
  const waiting = canRead && visible > fetched;
  const updatingMatches = filtering && !!results.data && results.data.pages[0]?.indexedAt !== index.dataUpdatedAt;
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
  useEffect(() => {
    if (canRead && fetched < target && !isFetching && !isError && !updatingMatches && (!refreshRequested || waiting)) {
      void fetchNextPage({ cancelRefetch: false });
    }
  }, [canRead, fetched, target, isFetching, isError, fetchNextPage, feed.dataUpdatedAt, updatingMatches, refreshRequested, waiting]);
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
    ...mapped, detail, refresh, reconnect, refreshCollection, reset, pending, failed, unconfigured: config.data === null,
    updating: refreshRequested || catalog.isRefetching || index.isRefetching || results.isRefetching,
    available: Boolean(catalog.data), resolving: extras.isFetching || (missing.length > 0 && index.isFetching),
    collectionError: extras.isError || (missing.length > 0 && (index.isError || indexOffline)),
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
      retryTags: () => { if (onlineManager.isOnline()) void index.refetch(); },
      waitingForNetwork, retainingGrid: Boolean(retainedGrid),
      cancelFilter: () => setFilters(retainedGrid?.filters ?? defaults),
      total: filtering ? (index.data && !typing && !retainedGrid ? ids.length : null) : total ?? null,
      available: Boolean(catalog.data || index.data || filtering), pending, scrollFeed,
    },
  };
}

export type ComicPaging = ReturnType<typeof usePagedVoiceComics>["paging"];
