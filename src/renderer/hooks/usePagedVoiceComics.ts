import { type InfiniteData, useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useState } from "react";
import { channels } from "../../main/ipc/channels";
import type { LibraryWorkSummary } from "../../shared/types";
import type { VoiceComicDlsiteTag, VoiceComicPublicConfig } from "../../shared/voiceComics";
import { api } from "../api/client";
import { mapServerWorks } from "../voiceComicAppCatalog";
import { tauriDefaultPageSize } from "./useLibraryPageSize";
import type { ScrollFeed } from "./useScrollFeed";

type Work = LibraryWorkSummary;
type Page = { items: Work[]; nextCursor: string | null; totalCount?: number | null };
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
function usePageWindow(queryKey: readonly unknown[], batch?: number) {
  const key = JSON.stringify(queryKey);
  const [bounds, setBounds] = useState({ key, visible: 1, target: 1 });
  if (bounds.key !== key) setBounds({ key, visible: 1, target: 1 });
  const { visible, target } = bounds;
  // React Query retains the visible array identity when only the buffer grows.
  const select = useCallback(({ pages }: InfiniteData<Page>) => {
    if (!batch) return { pages: pages.slice(0, visible), fetched: pages.length };
    // The NAS cursor is serial. A read can span two display batches.
    // Keep the surplus in the query without mounting any extra covers.
    let count = 0;
    const shown: Page[] = [];
    for (const page of pages) {
      const left = visible * batch - count;
      if (left > 0) shown.push(left >= page.items.length ? page : { ...page, items: page.items.slice(0, left) });
      count += page.items.length;
    }
    const fetched = pages.at(-1)?.nextCursor ? Math.floor(count / batch) : Math.ceil(count / batch);
    return { pages: shown, fetched };
  }, [visible, batch]);
  function extend(show: number, read = show) {
    setBounds(old => old.key !== key || (old.visible >= show && old.target >= read) ? old : {
      key, visible: Math.max(old.visible, show), target: Math.max(old.target, read),
    });
  }
  return { select, visible, target, extend };
}

export function usePagedVoiceComics(enabled: boolean, batchSize: number | undefined, collection: string[], readCatalog = true) {
  const client = useQueryClient();
  const size = batchSize ?? tauriDefaultPageSize;
  const [generation, setGeneration] = useState(0);
  const [filters, setFilters] = useState(defaults);
  const [tagsOpen, setTagsOpen] = useState(false);
  const [official, setOfficial] = useState(() => new Map<string, VoiceComicDlsiteTag[]>());
  // A translation arriving in an open detail may add matches on earlier pages.
  // Apply it at the next filter interaction, never underneath the open dialog.
  const [searchTags, setSearchTags] = useState(official);
  const refresh = useCallback(() => setGeneration(n => n + 1), []);
  const reset = useCallback(() => {
    setTagsOpen(false);
    setFilters(defaults);
    setOfficial(new Map());
    setSearchTags(new Map());
    refresh();
  }, [refresh]);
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
  const ready = active && readCatalog && Boolean(sourceId);
  const key = ["voice-comic", "paged", generation, sourceId] as const;
  const pageKey = [...key, size];
  const browseWindow = usePageWindow(pageKey, size);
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
  const [search, setSearch] = useState("");
  const query = fold(filters.query);
  useEffect(() => {
    if (!query) { setSearch(""); return; }
    const timer = window.setTimeout(() => setSearch(query), 220);
    return () => window.clearTimeout(timer);
  }, [query]);
  const typing = query !== search;
  const filtering = Boolean(query || filters.tag || filters.edition !== "all" || filters.sort !== "catalog");
  const missing = useMemo(() => {
    if (!collection.length || !sourceId || catalog.isPending) return [];
    const loaded = new Set(browsing.map(w => w.id));
    return collection.filter(id => !loaded.has(id) && id.startsWith(`voice-comic:${sourceId}:work:`));
  }, [collection, browsing, sourceId, catalog.isPending]);

  // The existing NAS exposes cursor reads but no global tag, edition or sort
  // endpoint. Request a compact index once, only when these features are used.
  const index = useQuery({
    ...policy, queryKey: [...key, "index"],
    enabled: ready && (tagsOpen || (filtering && !typing) || missing.length > 0),
    queryFn: async () => {
      const rows = await api.invoke<Work[]>(channels.voiceComicListWorks, { mode: "index", sourceId });
      if (!Array.isArray(rows)) throw new Error(invalid);
      return mapServerWorks(rows).displayWorks;
    },
  });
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
  const { tag, sort, edition } = filters;
  const ids = useMemo(() => {
    const terms = search.split(/\s+/).filter(Boolean);
    const matches = entries.filter(row => (!tag || row.tags.has(fold(tag)))
      && (edition === "all" || row.work.versions.some(v => v.edition === edition))
      && terms.every(term => row.text.includes(term)));
    if (sort !== "catalog") {
      const collator = new Intl.Collator("zh-CN", { numeric: true });
      matches.sort(({work: a}, {work: b}) => (sort === "added" && (Date.parse(b.addedAt) || 0) - (Date.parse(a.addedAt) || 0))
        || collator.compare(a.title, b.title));
    }
    return matches.map(row => row.work.id);
  }, [entries, search, tag, sort, edition]);

  async function select(keys: string[]) {
    if (!keys.length) return empty;
    return checked(await api.invoke<Work[]>(channels.voiceComicListWorks, { mode: "selection", sourceId, ids: keys }));
  }
  const matchesKey = [...pageKey, "matches", search, tag, sort, edition, index.dataUpdatedAt, ids.length];
  const matchesWindow = usePageWindow(matchesKey);
  const results = useInfiniteQuery({
    ...policy, enabled: ready && filtering && !typing && Boolean(index.data),
    queryKey: matchesKey, select: matchesWindow.select,
    initialPageParam: 0,
    queryFn: async ({pageParam}) => ({ items: await select(ids.slice(pageParam, pageParam + size)), nextCursor: null }),
    getNextPageParam: (_, pages) => pages.length * size < ids.length ? pages.length * size : undefined,
  });
  const collectionQuery = (ids: string[], updated: number) => ({
    ...policy, queryKey: [...key, "collection", ids, size, updated],
    queryFn: async ({ signal }: {signal: AbortSignal}) => {
      const items: Work[] = [];
      for (let i = 0; i < ids.length && !signal.aborted; i += size) {
        items.push(...await select(ids.slice(i, i + size)));
      }
      return items;
    },
  });
  const extras = useQuery({
    ...collectionQuery(missing, index.dataUpdatedAt),
    enabled: ready && Boolean(index.data && missing.length),
  });
  async function refreshCollection(memberIds: string[]) {
    if (!ready) throw new Error("音声漫画资料库尚未配置。");
    const updated = await index.refetch({cancelRefetch: false, throwOnError: true});
    const localIds = memberIds.filter(id => id.startsWith(`voice-comic:${sourceId}:work:`));
    await client.fetchQuery(collectionQuery(localIds, updated.dataUpdatedAt));
  }
  const feed = filtering ? results : catalog;
  const selected = useMemo(() => unique(results.data?.pages), [results.data?.pages]);
  const shown = filtering ? (typing ? empty : selected) : browsing;
  const mapped = useMemo(() => ({
    displayWorks: mapServerWorks(shown).displayWorks,
    libraryWorks: unique([{items: browsing, nextCursor:null}, {items: extras.data ?? empty, nextCursor:null}, {items: shown, nextCursor:null}]),
  }), [browsing, shown, extras.data]);
  const failed = config.isError || (filtering && index.isError) || (feed.isError && !feed.isFetchNextPageError);
  const pending = !failed && (config.isPending || (ready && (typing || feed.isPending)));
  const { visible, target, extend } = filtering ? matchesWindow : browseWindow;
  const fetched = feed.data?.fetched ?? 0;
  const { hasNextPage, isFetching, isError, fetchNextPage } = feed;
  const canRead = ready && !typing && hasNextPage;
  const waiting = canRead && visible > fetched;
  // A second read must wait for the first one's cursor. If scrolling overtakes
  // this loop, extending the visible range consumes the same in-flight request.
  useEffect(() => {
    if (canRead && fetched < target && !isFetching && !isError) {
      void fetchNextPage({ cancelRefetch: false });
    }
  }, [canRead, fetched, target, isFetching, isError, fetchNextPage, feed.dataUpdatedAt]);
  const scrollFeed: ScrollFeed = {
    batchSize: size,
    resetKey: JSON.stringify([pageKey, query, tag, sort, edition]),
    hasMore: Boolean(canRead || (ready && !typing && fetched > visible)),
    loading: waiting && !feed.isFetchNextPageError,
    error: waiting && feed.isFetchNextPageError ? "更多作品加载失败。" : null,
    prepare: depth => { if (canRead) extend(visible, Math.min(visible, fetched) + depth); },
    loadMore: () => {
      if (!ready || typing || (!hasNextPage && fetched <= visible)) return;
      // A speculative failure stays silent. Retry on demand, never in a loop.
      if (feed.isFetchNextPageError && visible >= fetched) void fetchNextPage({ cancelRefetch: false });
      extend(Math.min(visible, fetched) + 1);
    },
  };
  return {
    ...mapped, refresh, refreshCollection, reset, pending, failed, unconfigured: config.data === null,
    available: Boolean(catalog.data), resolving: extras.isFetching || (missing.length > 0 && index.isFetching),
    collectionError: extras.isError || (missing.length > 0 && index.isError),
    paging: {
      filters, change: (patch: Partial<Filters>) => {
        setSearchTags(official);
        setFilters(old => ({ ...old, ...patch }));
      },
      tagsOpen, setTagsOpen: (open: boolean) => {
        if (open) setSearchTags(official);
        setTagsOpen(open);
      }, tags, official, setOfficial,
      tagsLoading: index.isPending, tagsError: index.isError, retryTags: () => void index.refetch(),
      total: filtering ? (index.data && !typing ? ids.length : null) : catalog.data?.pages[0]?.totalCount ?? null,
      available: Boolean(catalog.data || index.data || filtering), pending, scrollFeed,
    },
  };
}

export type ComicPaging = ReturnType<typeof usePagedVoiceComics>["paging"];
