import { onlineManager, type QueryClient, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { channels } from "../../main/ipc/channels";
import type { KikoeruAccountSummary, KikoeruProbe, KikoeruTag, KikoeruTrackResult, KikoeruWorksPage, KikoeruWorksPageParams } from "../../shared/kikoeru";
import { isAsmrServerUrl } from "../../shared/kikoeruProvider";
import type { LibraryRootSummary, LibraryWorkSummary } from "../../shared/types";
import { api } from "../api/client";
import type { KikoeruSortMode, KikoeruSubtitleFilter } from "../components/KikoeruLibraryView";
import { useKikoeruFeed, firstPage, reconcilePage, type CatalogPage } from "./useKikoeruFeed";
import { manifestRetention } from "../mobile/manifestCache";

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
type AuthFailure = { source: string; at: number; error: Error };

export function isKikoeruAuthRequired(error: unknown) {
  return String(error).includes("KIKOERU_ERROR:auth_required:");
}

function retryRead(failures: number, error: unknown) {
  return failures < 1 && !isKikoeruAuthRequired(error);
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
  // Keep the current query (including a pending first page) until the input settles.
  const effectiveSearch = useDebouncedSearch(search);
  const waitingForSearch = Boolean(batchSize && search !== effectiveSearch);
  const isAsmr = isAsmrServerUrl(root?.path ?? "");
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
  const denied = useRef<AuthFailure | undefined>(undefined);
  const [failure, setFailure] = useState<AuthFailure>();
  const authFailure = failure?.source === sourceScope ? failure : undefined;
  const [tracksTarget, setTracksTarget] = useState<{ workId: string; source: string } | null>(null);
  const selectedUpstreamId = selectedWork ? upstreamWorkId(selectedWork) : null;
  const mobile = !!window.dlsitePlayer?.isMobile;
  // A background quick-play already owns its files through the session.
  // Only the open detail needs a live query observer on mobile.
  const tracksWorkId = tracksTarget?.source === sourceScope && (!mobile || tracksTarget.workId === selectedUpstreamId)
    ? tracksTarget.workId : null;

  const accountsQuery = useQuery({
    queryKey: accountsQueryKey,
    enabled, networkMode: "always",
    staleTime: 30_000,
    queryFn: async () => {
      const accounts = await api.invoke<KikoeruAccountSummary[]>(channels.kikoeruAccounts);
      return Array.isArray(accounts) ? accounts : [];
    },
  });

  // A failed page must not replace the last readable page or borrow another search's results.
  const catalog = JSON.stringify([sourceScope, effectiveSearch, tagFilter, sortMode, subtitleFilter]);
  const [lastPage, setLastPage] = useState<{ catalog: string; data: KikoeruWorksPage }>();
  const previousPage = !batchSize && isAsmr && lastPage?.catalog === catalog && lastPage.data.currentPage !== page
    ? lastPage.data : undefined;
  const scrollKey = useMemo(() => batchSize
    ? ["kikoeru", root?.id, root?.path, "works", "scroll", batchSize, catalog] as const
    : undefined, [root?.id, root?.path, batchSize, catalog]);
  const queryKey = scrollKey ??
    ["kikoeru", root?.id, root?.path, "works", page, effectiveSearch, tagFilter, sortMode, subtitleFilter];
  const request: WorksRequest = {
    rootId: root?.id ?? 0,
    pageSize: batchSize ?? 50,
    ...(effectiveSearch ? { query: effectiveSearch } : {}),
    ...tagFilter,
    sort: sortMode,
    order: "desc",
    subtitle: subtitleFilter,
  };
  const canRead = enabled && !authFailure && catalogEnabled && Boolean(root && root.status !== "removed");
  const listQuery = useQuery<CatalogPage>({
    queryKey,
    enabled: query => canRead && (!waitingForSearch || !!query.state.data || query.state.fetchStatus === "fetching"),
    placeholderData: authFailure ? undefined : batchSize ? (previous, previousQuery) =>
      canRead && previous?.items.length && previous.cursor?.session.account === currentAccount
        && previousQuery?.queryKey[1] === root?.id && previousQuery?.queryKey[2] === root?.path
        && previousQuery?.queryKey[5] === batchSize && !previousQuery.state.isInvalidated ? previous : undefined
      : isAsmr ? previousPage : (previous, previousQuery) => !tagFilter
      && previousQuery?.queryKey[1] === root?.id && previousQuery?.queryKey[2] === root?.path
      && !previousQuery?.queryKey[6] && previousQuery?.queryKey[8] === subtitleFilter
      ? previous : undefined,
    staleTime: 30_000,
    // ASMR.ONE can take the full upstream timeout to report an unavailable origin.
    retry: batchSize && isAsmr ? false : retryRead,
    ...(batchSize ? { gcTime: Infinity, structuralSharing: reconcilePage, refetchOnWindowFocus: false, refetchOnReconnect: false } : {}),
    // IPC has no abort transport. Let TanStack share a pending first page on
    // a round trip. Resetting the query on account changes still discards it.
    queryFn: async () => {
      const account = accountGeneration.current;
      const response = await api.invoke<KikoeruWorksPage>(channels.kikoeruListWorks, { ...request, page: batchSize ? 1 : page });
      return batchSize ? firstPage(response, batchSize, account) : response;
    },
  });

  // Freshness is independent of retention. Count buffered and pending pages
  // against the inactive budget, keeping the most recently visited filters first.
  const recentFilters = useRef<NonNullable<typeof scrollKey>[]>([]);
  useEffect(() => {
    const cache = queryClient.getQueryCache();
    const budget = mobile ? 1200 : 2400;
    const trim = (pressure = false) => {
      const keep = scrollKey ? [scrollKey] : [];
      let remaining = budget;
      const slots = mobile ? 6 : 10;
      for (const key of recentFilters.current) {
        const query = cache.find<CatalogPage>({ queryKey: key });
        if (!query || query.getObserversCount()) continue;
        const { data, fetchStatus, isInvalidated } = query.state;
        const count = data ? data.items.length + (data.cursor?.overflow.length ?? 0)
          + (data.cursor?.session.pages.size ?? 0) * data.pageSize + (data.update?.pageSize ?? 0) : key[5];
        if (pressure || !scrollKey || key[1] !== scrollKey[1] || key[2] !== scrollKey[2] || key[5] !== scrollKey[5]
          || (!data && fetchStatus !== "fetching") || isInvalidated || count > remaining || keep.length > slots) {
          cache.remove(query);
        } else {
          remaining -= count;
          keep.push(key);
        }
      }
      recentFilters.current = keep;
    };
    trim();
    if (!scrollKey) return;
    // An unobserved IPC request can still finish with a much larger page
    // than requested. Apply the real size even when the reader stays away.
    const unsubscribe = cache.subscribe(event => {
      if (event.type !== "updated" || event.action.type !== "success" || event.query.getObserversCount()) return;
      const key = event.query.queryKey;
      if (key[0] === "kikoeru" && key[1] === scrollKey[1] && key[2] === scrollKey[2] && key[4] === "scroll") trim();
    });
    const onPressure = (event: Event) => {
      if ((event as CustomEvent).detail !== "memory-warning") return;
      trim(true);
      // A hidden mobile tab still owns a disabled observer. Drop its
      // speculative reads first, retaining normal-sized visited lists.
      const hidden = cache.find<CatalogPage>({ queryKey: scrollKey });
      const data = hidden?.state.data;
      if (canRead || !hidden || hidden.isActive() || !data?.cursor) return;
      data.cursor.session.pages.clear();
      if (data.items.length + data.cursor.overflow.length > budget) hidden.reset();
    };
    window.addEventListener("kuma:audio-session", onPressure);
    return () => {
      unsubscribe();
      window.removeEventListener("kuma:audio-session", onPressure);
    };
  }, [queryClient, scrollKey, mobile, canRead]);

  // Reading an older page from the query cache says nothing about the current connection.
  const [lastCheck, setLastCheck] = useState<{ source: string; at: number; error: Error | null }>();
  const { data, dataUpdatedAt, error, errorUpdatedAt, isPlaceholderData } = listQuery;
  const checkedAt = error ? errorUpdatedAt : dataUpdatedAt;
  const hasNewerCheck = lastCheck?.source === sourceScope && lastCheck.at > checkedAt;
  useEffect(() => {
    if (!isAsmr || isPlaceholderData || authFailure) return;
    if (data && !batchSize) setLastPage({ catalog, data });
    if (checkedAt && !hasNewerCheck) setLastCheck({ source: sourceScope, at: checkedAt, error });
  }, [batchSize, catalog, checkedAt, data, error, isAsmr, isPlaceholderData, sourceScope, hasNewerCheck, authFailure]);

  // The host has already tried renewal before signaling auth_required.
  // Reset the source without the automatic refetch performed by resetQueries.
  const rootId = root?.id;
  const path = root?.path;
  const requireLogin = useCallback((cause: unknown, account: number) => {
    if (!isKikoeruAuthRequired(cause) || rootId == null || sourceScopeRef.current !== sourceScope
        || denied.current?.source === sourceScope || accountGeneration.current !== account) return;
    const problem = { source: sourceScope, at: Date.now(), error: cause instanceof Error ? cause : new Error(String(cause)) };
    denied.current = problem;
    accountGeneration.current++;
    setFailure(problem);
    setLastPage(undefined);
    setLastCheck(undefined);
    setTracksTarget(null);
    const cache = queryClient.getQueryCache();
    for (const query of cache.findAll({ queryKey: ["kikoeru", rootId, path] })) {
      query.reset();
      if (!query.getObserversCount()) cache.remove(query);
    }
  }, [queryClient, rootId, path, sourceScope]);
  useEffect(() => queryClient.getQueryCache().subscribe(event => {
    if (event.type !== "updated" || event.action.type !== "error") return;
    const [kind, id, url, endpoint] = event.query.queryKey;
    if (kind === "kikoeru" && id === rootId && url === path
        && (endpoint === "works" || endpoint === "work" || endpoint === "tracks")) {
      requireLogin(event.action.error, accountGeneration.current);
    }
  }), [queryClient, requireLogin, rootId, path]);

  const { scrollFeed, refetch, stopAppend } = useKikoeruFeed({
    queryKey, request, batchSize, listQuery, isAsmr, canRead, waitingForSearch, requireLogin,
  });

  const detailQuery = useQuery({
    queryKey: ["kikoeru", root?.id, root?.path, "work", selectedUpstreamId],
    enabled: enabled && !authFailure && Boolean(root && selectedUpstreamId),
    staleTime: 5 * 60_000,
    ...manifestRetention,
    retry: retryRead,
    queryFn: () => api.invoke<LibraryWorkSummary>(channels.kikoeruGetWork, {
      rootId: root!.id,
      workId: selectedUpstreamId!,
    }),
  });

  const tracksQuery = useQuery({
    queryKey: ["kikoeru", root?.id, root?.path, "tracks", tracksWorkId],
    enabled: enabled && !authFailure && Boolean(root && tracksWorkId),
    staleTime: 15 * 60_000,
    ...manifestRetention,
    retry: retryRead,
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
    networkMode: "always",
    // Take the identity before connecting, as the account list can reload during login.
    onMutate: () => accountsQuery.isSuccess ? accountsQuery.data : [],
    mutationFn: (connection: { serverUrl: string; username?: string; password?: string; manualAsmrNode?: boolean }) => {
      if (!onlineManager.isOnline()) return Promise.reject(new Error("网络已断开，恢复后请重新连接。"));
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
      const restored = denied.current?.source === `${connectedRoot.id}:${connectedRoot.path}`;
      if (restored) {
        denied.current = undefined;
        setFailure(undefined);
      }
      if (restored || (username !== undefined && username.trim() !== previousUser)) {
        // Invalidation keeps old rows during a refetch (even on failure) and can
        // reuse an in-flight first page. Reset hidden mobile observers as well.
        stopAppend();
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

  const removeMutation = useMutation({
    networkMode: "always",
    mutationFn: (serverUrl: string) => api.invoke<LibraryRootSummary[]>(channels.kikoeruRemoveConnection, { serverUrl }),
    onSuccess: async (_, serverUrl) => {
      // Don't let an older account read put a forgotten address back. Leave
      // the other service's accounts intact even if a subsequent read fails.
      await queryClient.cancelQueries({ queryKey: accountsQueryKey });
      queryClient.setQueryData<KikoeruAccountSummary[]>(accountsQueryKey,
        saved => saved?.filter(account => account.serverUrl !== serverUrl));
      void queryClient.invalidateQueries({ queryKey: accountsQueryKey });
      connectMutation.reset();
      if (root?.path === serverUrl) {
        stopAppend();
        accountGeneration.current++;
        denied.current = undefined;
        setFailure(undefined);
        setTracksTarget(null);
      }
      queryClient.removeQueries({ predicate: ({ queryKey }) =>
        queryKey[0] === "kikoeru" && queryKey[2] === serverUrl });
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
      if (denied.current?.source === sourceScope) throw denied.current.error;
      if (sourceScopeRef.current !== sourceScope || accountGeneration.current !== currentAccount) {
        throw new Error("Kikoeru 来源已切换，请重新打开作品。");
      }
    };
    // A refresh must supersede any older request for this exact work and source.
    checkSource();
    if (!onlineManager.isOnline()) {
      const cached = queryClient.getQueryData<KikoeruTrackResult>(queryKey);
      if (cached && !options.force) return cached;
      throw new Error("网络已断开，恢复后请刷新数据。");
    }
    if (options.force) {
      await queryClient.cancelQueries({ queryKey, exact: true });
      checkSource();
    }
    setTracksTarget({ workId, source: sourceScope });
    const result = await queryClient.fetchQuery({
      queryKey,
      networkMode: "always", staleTime: options.force ? 0 : 15 * 60_000,
      ...manifestRetention,
      retry: false,
      queryFn: () => api.invoke<KikoeruTrackResult>(channels.kikoeruGetTracks, { rootId: root.id, workId }),
    }).catch(cause => { checkSource(); throw cause; });
    checkSource();
    return result;
  }

  function forgetDeletedWork(workId: string, code: string) {
    if (!root || isAsmr || sourceScopeRef.current !== sourceScope || currentAccount !== accountGeneration.current) {
      return false;
    }
    const queryKey = ["kikoeru", root.id, root.path];
    // Do not refetch the just-deleted detail while its observer is unmounting.
    setTracksTarget(current => current?.workId === workId ? null : current);
    queryClient.removeQueries({ queryKey, predicate: ({ queryKey: key }) =>
      (key[3] === "tracks" || key[3] === "work") && key[4] === workId });
    // Reset every filter, including buffered feed pages. A plain refetch can
    // keep the old rows until the reader accepts a catalog update.
    stopAppend();
    void queryClient.resetQueries({ queryKey, predicate: ({ queryKey: key }) =>
      key[3] === "works" || key[3] === "tags" || (key[3] === "inventory" && key[4] === code) });
    return true;
  }

  return {
    accounts: accountsQuery.data ?? [],
    authRequired: Boolean(authFailure),
    summarizeWork,
    connect: connectMutation.mutateAsync,
    connectError: connectMutation.error,
    isConnecting: connectMutation.isPending || removeMutation.isPending,
    removeConnection: removeMutation.mutateAsync,
    // Pick the public fields instead of spreading the TanStack observer and
    // subscribing the application to every internal state transition.
    listQuery: {
      data, dataUpdatedAt, error: authFailure?.error ?? error, errorUpdatedAt: authFailure?.at ?? errorUpdatedAt,
      isPlaceholderData, refetch: authFailure ? async () => listQuery : refetch,
      isFetching: listQuery.isFetching, isPaused: listQuery.isPaused, isStale: listQuery.isStale,
      isPending: !authFailure && listQuery.isPending, isError: Boolean(authFailure) || listQuery.isError,
      isSuccess: !authFailure && listQuery.isSuccess, failureReason: authFailure?.error ?? listQuery.failureReason,
    },
    scrollFeed,
    pageData: authFailure ? undefined : data ?? previousPage,
    lastListCheck: authFailure ?? (hasNewerCheck ? lastCheck : { at: checkedAt, error }),
    detailQuery,
    tracksQuery,
    tracksWorkId,
    tracksMatchSelectedWork,
    selectedTracks,
    ensureTracks,
    forgetDeletedWork,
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

export function useDebouncedSearch(value: string) {
  const [debounced, setDebounced] = useState(value);

  useEffect(() => {
    if (!value) {
      setDebounced("");
      return;
    }
    if (value === debounced) return;
    const timer = window.setTimeout(() => setDebounced(value), 260);
    return () => window.clearTimeout(timer);
  }, [debounced, value]);

  return value ? debounced : "";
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
