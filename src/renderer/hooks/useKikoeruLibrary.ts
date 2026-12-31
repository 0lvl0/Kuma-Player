import { type QueryClient, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { channels } from "../../main/ipc/channels";
import type { KikoeruAccountSummary, KikoeruProbe, KikoeruTag, KikoeruTrackResult, KikoeruWorksPage, KikoeruWorksPageParams } from "../../shared/kikoeru";
import { isAsmrServerUrl } from "../../shared/kikoeruProvider";
import type { LibraryRootSummary, LibraryWorkSummary } from "../../shared/types";
import { api } from "../api/client";
import type { KikoeruSortMode, KikoeruSubtitleFilter } from "../components/KikoeruLibraryView";
import type { ScrollFeed } from "./useScrollFeed";
import { mobileManifestGc } from "../mobile/manifestCache";

interface KikoeruConnectResult {
  root: LibraryRootSummary;
  probe: KikoeruProbe;
}

interface UseKikoeruLibraryOptions {
  history?: ReadonlyMap<string, LibraryWorkSummary>;
  enabled?: boolean;
  /** Hiding the catalog still allows explicit playback from history and favorites. */
  catalogEnabled?: boolean;
  root: LibraryRootSummary | null;
  page: number;
  batchSize?: number;
  searchQuery: string;
  sortMode: KikoeruSortMode;
  subtitleFilter: KikoeruSubtitleFilter;
  activeTags: KikoeruTag[];
  selectedWork: LibraryWorkSummary | null;
}

const accountsQueryKey = ["kikoeru-accounts"] as const;

type WorksRequest = KikoeruWorksPageParams & { rootId: number; pageSize: number };
type CatalogPage = KikoeruWorksPage & {
  cursor?: { nextPage: number | null; overflow: LibraryWorkSummary[]; generation: number };
};

function batchRemaining(size: number, shown: number) {
  return size - shown % size;
}

function requestPage(request: WorksRequest, page: number) {
  return api.invoke<KikoeruWorksPage>(channels.kikoeruListWorks, { ...request, page });
}

// Some servers enforce their own page size. Keep the request size constant
// and advance by upstream page, splitting or combining pages for the grid.
async function readBatch(
  request: WorksRequest, generation: number, signal: AbortSignal, previous?: CatalogPage, singlePage = false,
  readPage = (page: number) => requestPage(request, page),
): Promise<CatalogPage> {
  const items = previous?.items ?? [];
  const remaining = batchRemaining(request.pageSize, items.length);
  // Servers may return more than requested. Show the saved rows immediately,
  // even when they cannot fill the next batch on their own.
  if (previous?.cursor?.overflow.length) {
    const { overflow } = previous.cursor;
    return {
      ...previous,
      items: items.concat(overflow.slice(0, remaining)),
      cursor: { ...previous.cursor, overflow: overflow.slice(remaining) },
    };
  }
  const pending: LibraryWorkSummary[] = [];
  const seen = new Set<string>();
  for (const work of items) seen.add(work.id);
  let nextPage = previous?.cursor ? previous.cursor.nextPage : 1;
  let page = previous;
  while (nextPage !== null && pending.length < remaining) {
    if (signal.aborted) throw new DOMException("已取消加载", "AbortError");
    page = await readPage(nextPage);
    if (signal.aborted) throw new DOMException("已取消加载", "AbortError");
    const before = seen.size;
    for (const work of page.items) {
      if (seen.has(work.id)) continue;
      seen.add(work.id);
      pending.push(work);
    }
    // Stop on a repeated page even if the server advertises more results.
    nextPage = seen.size > before && seen.size < page.totalCount && nextPage < page.totalPages
      ? nextPage + 1 : null;
    if (singlePage) break;
  }
  return {
    ...page!,
    items: items.concat(pending.splice(0, remaining)),
    cursor: { nextPage, overflow: pending, generation },
  };
}

export async function refreshKikoeruAccounts(client: QueryClient) {
  // Invalidation alone can reuse an unfinished startup request for the old node.
  await client.cancelQueries({ queryKey: accountsQueryKey });
  await client.invalidateQueries({ queryKey: accountsQueryKey });
}

export function useKikoeruLibrary({
  history,
  enabled = true,
  catalogEnabled = true,
  root,
  page,
  batchSize,
  searchQuery,
  sortMode,
  subtitleFilter,
  activeTags,
  selectedWork,
}: UseKikoeruLibraryOptions) {
  const queryClient = useQueryClient();
  const search = searchQuery.trim();
  const debouncedSearch = useDebouncedValue(search, 260);
  // In scroll mode retire the old feed immediately. Only the new request waits for typing to stop.
  const effectiveSearch = batchSize || !search ? search : debouncedSearch;
  const waitingForSearch = Boolean(batchSize && effectiveSearch && effectiveSearch !== debouncedSearch);
  const isAsmr = isAsmrServerUrl(root?.path ?? "");
  const effectiveSubtitleFilter = subtitleFilter === "without" && isAsmr ? "all" : subtitleFilter;
  const tags = [...activeTags].sort((a, b) => a.id - b.id);
  const tagFilter = !tags.length ? undefined
    : tags.length === 1 && !effectiveSearch ? { tagId: tags[0].id }
    : isAsmr ? { asmrTagNames: tags.map(tag => tag.searchName ?? tag.name) }
    : { tagIds: tags.map(tag => tag.id) };
  const sourceScope = `${root?.id ?? ""}:${root?.path ?? ""}`;
  const sourceScopeRef = useRef(sourceScope);
  sourceScopeRef.current = sourceScope;
  const accountGeneration = useRef(0);
  const currentAccount = accountGeneration.current;
  const [tracksTarget, setTracksTarget] = useState<{ workId: string; source: string } | null>(null);
  const selectedUpstreamId = selectedWork ? upstreamWorkId(selectedWork) : null;
  const mobile = !!window.dlsitePlayer?.isMobile;
  // A background quick-play already owns its files through the session.
  // Only the open detail needs a live query observer on mobile.
  const tracksWorkId = tracksTarget?.source === sourceScope && (!mobile || tracksTarget.workId === selectedUpstreamId)
    ? tracksTarget.workId : null;

  const accountsQuery = useQuery({
    queryKey: accountsQueryKey,
    enabled,
    staleTime: 30_000,
    queryFn: async () => {
      const accounts = await api.invoke<KikoeruAccountSummary[]>(channels.kikoeruAccounts);
      return Array.isArray(accounts) ? accounts : [];
    },
  });

  // A failed page must not replace the last readable page or borrow another search's results.
  const catalog = JSON.stringify([sourceScope, effectiveSearch, tagFilter, sortMode, effectiveSubtitleFilter]);
  const [lastPage, setLastPage] = useState<{ catalog: string; data: KikoeruWorksPage }>();
  const previousPage = !batchSize && isAsmr && lastPage?.catalog === catalog && lastPage.data.currentPage !== page
    ? lastPage.data : undefined;
  const scrollKey = useMemo(() => batchSize
    ? ["kikoeru", root?.id, root?.path, "works", "scroll", batchSize, catalog] as const
    : undefined, [root?.id, root?.path, batchSize, catalog]);
  const queryKey = scrollKey ??
    ["kikoeru", root?.id, root?.path, "works", page, effectiveSearch, tagFilter, sortMode, effectiveSubtitleFilter];
  const request: WorksRequest = {
    rootId: root?.id ?? 0,
    pageSize: batchSize ?? 50,
    ...(effectiveSearch ? { query: effectiveSearch } : {}),
    ...tagFilter,
    sort: sortMode,
    order: "desc",
    subtitle: effectiveSubtitleFilter,
  };
  const canRead = enabled && catalogEnabled && Boolean(root && root.status !== "removed") && !waitingForSearch;
  const generation = useRef(0);
  const listQuery = useQuery<CatalogPage>({
    queryKey,
    enabled: canRead,
    placeholderData: batchSize ? undefined : isAsmr ? previousPage : (previous, previousQuery) => !tagFilter
      && previousQuery?.queryKey[1] === root?.id && previousQuery?.queryKey[2] === root?.path
      && !previousQuery?.queryKey[6] && previousQuery?.queryKey[8] === effectiveSubtitleFilter
      ? previous : undefined,
    staleTime: 30_000,
    // ASMR.ONE can take the full upstream timeout to report an unavailable origin.
    retry: batchSize && isAsmr ? false : 1,
    ...(batchSize ? { gcTime: 30_000, structuralSharing: false, refetchOnWindowFocus: false, refetchOnReconnect: false } : {}),
    queryFn: context => batchSize
      ? readBatch(request, ++generation.current, context.signal, undefined, isAsmr)
      : api.invoke<KikoeruWorksPage>(channels.kikoeruListWorks, { ...request, page }),
  });

  // Keep the current feed plus two recently visited filters. TanStack owns
  // the data and freshness timers. Count overflow too, and never pin a long
  // scrolling session or carry rows across a source or page-size change.
  const recentFilters = useRef<NonNullable<typeof scrollKey>[]>([]);
  useEffect(() => {
    const cache = queryClient.getQueryCache();
    const keep = scrollKey ? [scrollKey] : [];
    let remaining = mobile ? 120 : 240;
    for (const key of recentFilters.current) {
      const query = cache.find<CatalogPage>({ queryKey: key });
      if (!query || query.getObserversCount()) continue;
      const { data, isInvalidated, status } = query.state;
      const count = data ? data.items.length + (data.cursor?.overflow.length ?? 0) : 0;
      if (!scrollKey || key[1] !== scrollKey[1] || key[2] !== scrollKey[2] || key[5] !== scrollKey[5]
        || !data || isInvalidated || status !== "success" || count > remaining || keep.length >= 3) {
        cache.remove(query);
      } else {
        remaining -= count;
        keep.push(key);
      }
    }
    recentFilters.current = keep;
    if (!mobile || !scrollKey) return;
    const onPressure = (event: Event) => {
      if ((event as CustomEvent).detail !== "memory-warning") return;
      for (const key of recentFilters.current.slice(1)) {
        const query = cache.find({ queryKey: key });
        if (query && !query.getObserversCount()) cache.remove(query);
      }
      recentFilters.current = [scrollKey];
    };
    window.addEventListener("kuma:audio-session", onPressure);
    return () => window.removeEventListener("kuma:audio-session", onPressure);
  }, [queryClient, scrollKey, mobile]);

  // Reading an older page from the query cache says nothing about the current connection.
  const [lastCheck, setLastCheck] = useState<{ source: string; at: number; error: Error | null }>();
  const { data, dataUpdatedAt, error, errorUpdatedAt, isPlaceholderData } = listQuery;
  const checkedAt = error ? errorUpdatedAt : dataUpdatedAt;
  const hasNewerCheck = lastCheck?.source === sourceScope && lastCheck.at > checkedAt;
  useEffect(() => {
    if (!isAsmr || isPlaceholderData) return;
    if (data && !batchSize) setLastPage({ catalog, data });
    if (checkedAt && !hasNewerCheck) setLastCheck({ source: sourceScope, at: checkedAt, error });
  }, [batchSize, catalog, checkedAt, data, error, isAsmr, isPlaceholderData, sourceScope, hasNewerCheck]);

  const cursor = data?.cursor;
  const currentCursor = useRef(cursor);
  currentCursor.current = canRead ? cursor : undefined;
  const resetKey = JSON.stringify([catalog, batchSize, cursor?.generation]);
  const activeAppend = useRef<AbortController | null>(null);
  const [append, setAppend] = useState<{ key: string; loading: boolean; error: string | null }>();
  const hasMore = Boolean(cursor && (cursor.nextPage !== null || cursor.overflow.length));
  useEffect(() => {
    setAppend(undefined);
    return () => {
      activeAppend.current?.abort();
      activeAppend.current = null;
    };
  }, [resetKey, canRead, listQuery.isFetching]);

  // Scope speculative reads to one catalog generation. Only appendBatch
  // publishes them, in cursor order, even when the later page arrives first.
  const pages = useMemo(() => new Map<number, Promise<KikoeruWorksPage>>(),
    [resetKey, canRead, listQuery.isFetching]);
  function pageAt(number: number) {
    const cached = pages.get(number);
    if (cached) return cached;
    const pending = requestPage(request, number);
    pages.set(number, pending);
    // A speculative failure must not show an error above readable content.
    // Demand can try again without losing a later successful page.
    void pending.catch(() => pages.delete(number));
    return pending;
  }
  function prepare(depth: 1 | 2) {
    if (!data || !cursor || currentCursor.current !== cursor || cursor.nextPage === null
        || cursor.overflow.length >= request.pageSize) return;
    const state = queryClient.getQueryState<CatalogPage>(queryKey);
    if (state?.data !== data || state.fetchStatus !== "idle") return;
    // Public ASMR pages can contain just 20 works although the UI batch
    // is 40. Size the pipeline in works; keep the upstream offsets intact.
    const needed = depth * request.pageSize - cursor.overflow.length;
    const ahead = Math.min(4, Math.ceil(needed / (data.pageSize || request.pageSize)));
    for (let n = cursor.nextPage; n < cursor.nextPage + ahead && n <= data.totalPages; n++) {
      void pageAt(n);
    }
  }

  async function appendBatch() {
    if (!data || !hasMore || !cursor || currentCursor.current !== cursor || activeAppend.current) return;
    let displayed = data;
    // A refresh, filter change or second scroll event may have superseded this render.
    const current = () => {
      const state = queryClient.getQueryState<CatalogPage>(queryKey);
      return state?.data === displayed && state.fetchStatus === "idle";
    };
    if (!current()) return;
    const controller = new AbortController();
    activeAppend.current = controller;
    setAppend({ key: resetKey, loading: true, error: null });
    try {
      // Publish each upstream page as it arrives. If the next one fails,
      // retry from the last visible cursor, still targeting the same batch.
      const target = data.items.length + batchRemaining(request.pageSize, data.items.length);
      do {
        const buffered = displayed.cursor?.overflow.length;
        const next = await readBatch(request, cursor.generation, controller.signal, displayed, true, pageAt);
        if (controller.signal.aborted || !current()) break;
        if (!buffered && displayed.cursor?.nextPage != null) pages.delete(displayed.cursor.nextPage);
        if (next.cursor?.nextPage == null) pages.clear();
        queryClient.setQueryData(queryKey, next, buffered ? { updatedAt: dataUpdatedAt } : undefined);
        displayed = next;
      } while (displayed.items.length < target && displayed.cursor?.nextPage != null);
      if (!controller.signal.aborted) setAppend(undefined);
    } catch (cause) {
      if (!controller.signal.aborted && current()) {
        const message = isAsmr && /HTTP 522\b/.test(String(cause))
          ? "ASMR.ONE 服务器连接超时（HTTP 522），请稍后重试。"
          : "加载更多作品失败，请重试。";
        setAppend({ key: resetKey, loading: false, error: message });
      }
    } finally {
      if (activeAppend.current === controller) activeAppend.current = null;
    }
  }
  // Show the first public page immediately, then fill the configured batch
  // without losing its visible cards if the next upstream page is slow or fails.
  const fillFirstBatch = Boolean(batchSize && isAsmr && data && data.items.length < batchSize
    && canRead && hasMore && !append && !listQuery.isFetching && !error);
  useEffect(() => {
    if (fillFirstBatch) void appendBatch();
  }, [fillFirstBatch, data]);
  const scrollFeed: ScrollFeed | undefined = batchSize ? {
    resetKey,
    hasMore: canRead && hasMore,
    loading: listQuery.isFetching || (append?.key === resetKey && append.loading),
    error: append?.key === resetKey ? append.error : null,
    batchSize, prepare,
    loadMore: appendBatch,
  } : undefined;

  const detailQuery = useQuery({
    queryKey: ["kikoeru", root?.id, root?.path, "work", selectedUpstreamId],
    enabled: enabled && Boolean(root && selectedUpstreamId),
    staleTime: 5 * 60_000,
    ...(mobile && mobileManifestGc),
    retry: 1,
    queryFn: () => api.invoke<LibraryWorkSummary>(channels.kikoeruGetWork, {
      rootId: root!.id,
      workId: selectedUpstreamId!,
    }),
  });

  const tracksQuery = useQuery({
    queryKey: ["kikoeru", root?.id, root?.path, "tracks", tracksWorkId],
    enabled: enabled && Boolean(root && tracksWorkId),
    staleTime: 15 * 60_000,
    ...(mobile && mobileManifestGc),
    retry: 1,
    queryFn: () => api.invoke<KikoeruTrackResult>(channels.kikoeruGetTracks, {
      rootId: root!.id,
      workId: tracksWorkId!,
    }),
  });
  const tracksMatchSelectedWork = Boolean(selectedUpstreamId) && tracksWorkId === selectedUpstreamId;
  const selectedTracks = tracksMatchSelectedWork ? tracksQuery.data : undefined;

  const summarizeWork = useCallback((work: LibraryWorkSummary) => {
    if (!root || !isWorkFromKikoeruRoot(work, root)) return work;
    const saved = history?.get(work.id);
    const workId = upstreamWorkId(work);
    const tracks = workId === tracksWorkId ? tracksQuery.data
      : queryClient.getQueryData<KikoeruTrackResult>(["kikoeru", root.id, root.path, "tracks", workId]);
    const counts = tracks ?? (work.audioCount + work.videoCount === 0 && saved && (saved.audioCount || saved.videoCount || saved.imageCount) ? saved : null);
    if (!saved && !counts) return work;
    // Never project saved URLs onto a live server. Only the current track
    // request may supply playable media for that source.
    return {
      ...work, progress: saved?.progress ?? work.progress,
      ...(counts ? {
        audioCount: counts.audioCount, imageCount: counts.imageCount, videoCount: counts.videoCount,
        mediaCountsKnown: true, hasSubtitles: counts.hasSubtitles,
      } : {}),
    };
  }, [history, queryClient, root, tracksQuery.data, tracksWorkId]);

  const connectMutation = useMutation({
    // Take the identity before connecting, as the account list can reload during login.
    onMutate: () => accountsQuery.isSuccess ? accountsQuery.data : [],
    mutationFn: (connection: { serverUrl: string; username?: string; password?: string }) => {
      if (!enabled) return Promise.reject(new Error("远程资料库已关闭。"));
      return api.invoke<KikoeruConnectResult>(channels.kikoeruConnect, {
        ...connection,
        ...(root ? { rootId: root.id } : {}),
        ...(root && !isAsmr && root.path !== connection.serverUrl ? { switchSource: true } : {}),
      });
    },
    onSuccess: ({ root: connectedRoot }, { username }, previousAccounts) => {
      const previousUser = previousAccounts.find(account => account.serverUrl === connectedRoot.path)?.username;
      const source = { queryKey: ["kikoeru", connectedRoot.id] };
      if (username !== undefined && username.trim() !== previousUser) {
        // Invalidation keeps old rows during a refetch (even on failure) and can
        // reuse an in-flight first page. Reset hidden mobile observers as well.
        activeAppend.current?.abort();
        accountGeneration.current++;
        setLastPage(undefined);
        setLastCheck(undefined);
        setTracksTarget(null);
        void queryClient.resetQueries(source);
      } else {
        void queryClient.invalidateQueries(source);
      }
      return refreshKikoeruAccounts(queryClient);
    },
  });

  async function ensureTracks(work: LibraryWorkSummary, options: { force?: boolean } = {}): Promise<KikoeruTrackResult> {
    if (!enabled) throw new Error("远程资料库已关闭。");
    if (!root || root.status === "removed") throw new Error("Kikoeru 来源未连接。");
    if (!isWorkFromKikoeruRoot(work, root)) {
      throw new Error("这部作品来自其他 Kikoeru 来源，请先连接对应服务器。");
    }
    const workId = upstreamWorkId(work);
    const queryKey = ["kikoeru", root.id, root.path, "tracks", workId];
    // A cancelled fetch can adopt the replacement fetch for the same query key.
    const checkSource = () => {
      if (sourceScopeRef.current !== sourceScope || accountGeneration.current !== currentAccount) {
        throw new Error("Kikoeru 来源已切换，请重新打开作品。");
      }
    };
    // A refresh must supersede any older request for this exact work and source.
    checkSource();
    if (options.force) {
      await queryClient.cancelQueries({ queryKey, exact: true });
      checkSource();
    }
    setTracksTarget({ workId, source: sourceScope });
    const result = await queryClient.fetchQuery({
      queryKey,
      staleTime: options.force ? 0 : 15 * 60_000,
      ...(mobile && mobileManifestGc),
      retry: false,
      queryFn: () => api.invoke<KikoeruTrackResult>(channels.kikoeruGetTracks, { rootId: root.id, workId }),
    });
    checkSource();
    return result;
  }

  return {
    accounts: accountsQuery.data ?? [],
    summarizeWork,
    connect: connectMutation.mutateAsync,
    connectError: connectMutation.error,
    isConnecting: connectMutation.isPending,
    listQuery,
    scrollFeed,
    pageData: data ?? previousPage,
    lastListCheck: hasNewerCheck ? lastCheck : { at: checkedAt, error },
    detailQuery,
    tracksQuery,
    tracksWorkId,
    tracksMatchSelectedWork,
    selectedTracks,
    ensureTracks,
  };
}

export function isWorkFromKikoeruRoot(work: LibraryWorkSummary, root: LibraryRootSummary): boolean {
  const workRootId = /^kikoeru:root-(\d+):/.exec(work.id)?.[1];
  if (workRootId) return Number(workRootId) === root.id;
  const serverUrl = normalizeSourceUrl(root.path);
  return serverUrl !== null && (work.rootPaths ?? []).some((path) => normalizeSourceUrl(path) === serverUrl);
}

export function upstreamWorkId(work: LibraryWorkSummary): string {
  const metadataId = work.metadataJson?.kikoeruWorkId;
  if (typeof metadataId === "string" || typeof metadataId === "number") return String(metadataId);
  if (work.externalId) return work.externalId.replace(/^(?:RJ|BJ|VJ)0*/i, "");
  return work.id.split(":").pop() ?? work.id;
}

function useDebouncedValue<T>(value: T, delayMs: number): T {
  const [debounced, setDebounced] = useState(value);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(value), delayMs);
    return () => window.clearTimeout(timer);
  }, [delayMs, value]);

  return debounced;
}

function normalizeSourceUrl(value: string): string | null {
  try {
    const url = new URL(value.replace(/^kikoeru:/, ""));
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return `${url.origin}${url.pathname.replace(/\/works\/?$/, "").replace(/\/+$/, "")}`;
  } catch {
    return null;
  }
}
