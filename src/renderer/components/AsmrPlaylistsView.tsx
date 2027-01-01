import { ArrowLeft, Playlist, SignIn, UserCircle } from "@phosphor-icons/react";
import { useInfiniteQuery, useQuery, useQueryClient } from "@tanstack/react-query";
import { DismissPane, keepDesktopCatalog, MobilePage } from "../mobile/MobilePages";
import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { channels } from "../../main/ipc/channels";
import type { AsmrPlaylistsSnapshot } from "../../shared/asmrPlaylists";
import type { KikoeruWorksPage } from "../../shared/kikoeru";
import { isAsmrServerUrl } from "../../shared/kikoeruProvider";
import type { LibraryRootSummary } from "../../shared/types";
import { api } from "../api/client";
import connectionArt from "../assets/kuma-cloud-library.webp";
import { useLibraryPageSize } from "../hooks/useLibraryPageSize";
import { useLibrarySearch } from "../hooks/useLibrarySearch";
import type { KikoeruFeed } from "../hooks/useKikoeruFeed";
import { useDebouncedSearch } from "../hooks/useKikoeruLibrary";
import { watchPageVisibility } from "../hooks/watchPageVisibility";
import { LibraryPageHeader, LibrarySearch, useLibraryRefresh } from "./LibraryPageHeader";
import { asmrPlaylistKey, refreshPlaylistReads } from "./AsmrPlaylistEditor";
import { KikoeruLibraryView, type KikoeruLibraryViewProps } from "./KikoeruLibraryView";
import "./asmr-playlists.css";

type PlaylistLibraryProps = Omit<KikoeruLibraryViewProps,
  "root" | "works" | "searchQuery" | "onSearchQueryChange" | "onPageChange" | "currentPage"
  | "totalPages" | "totalCount" | "status" | "error" | "onRetry" | "scrollFeed">;

export interface AsmrPlaylistsViewProps {
  root: LibraryRootSummary | null;
  username: string | null;
  onBack: () => void;
  onLogin: () => void;
  onConnectAsmr: () => void;
  libraryProps: PlaylistLibraryProps;
}

export function AsmrPlaylistsView(props: AsmrPlaylistsViewProps) {
  if (!props.root || props.root.status === "removed" || !isAsmrServerUrl(props.root.path)) {
    return <PlaylistGate description="连接 ASMR.ONE 后，可同步你的个人播放列表。"
      action="连接 ASMR.ONE" onAction={props.onConnectAsmr} onBack={props.onBack} />;
  }
  if (!props.username) {
    return <PlaylistGate description="登录你的网站账号，查看创建和收藏的播放列表。"
      action="登录 ASMR.ONE" onAction={props.onLogin} onBack={props.onBack} />;
  }
  return <ConnectedPlaylists key={`${props.root.id}:${props.root.path}:${props.username}`}
    {...props} root={props.root} username={props.username} />;
}

type Selection = { id: string | null; page: number; filter: "all" | "owned" | "liked" };
// Keep search and scroll private to the live queries. Releasing a query also
// releases its bookmark, including on logout or a change of server.
type DirectoryVisit = { selection: Selection; query: string; top: number };
type PlaylistPage = { page: number; position: NonNullable<KikoeruFeed["position"]> };
type PlaylistFilter = PlaylistPage & { query: string };
type PlaylistVisit = PlaylistPage & { lastVisit: number; filter?: PlaylistFilter };
const directories = new WeakMap<object, DirectoryVisit>();
const bookmarks = new WeakMap<object, PlaylistVisit>();

function readSelection(key: string, username: string): Selection {
  try {
    const value = JSON.parse(sessionStorage.getItem(key) ?? sessionStorage.getItem(`asmr.playlists.selection:${username}`) ?? "null");
    if (value && (typeof value.id === "string" || value.id === null)
      && Number.isSafeInteger(value.page) && value.page > 0
      && ["all", "owned", "liked"].includes(value.filter)) return value;
  } catch { /* A private browsing session may not support storage. */ }
  return { id: null, page: 1, filter: "all" };
}

function BackToCatalog({ onBack }: Pick<AsmrPlaylistsViewProps, "onBack">) {
  return <button type="button" className="library-header-action" data-page-back onClick={onBack}>
    <ArrowLeft aria-hidden="true" size={16} />返回 ASMR.ONE
  </button>;
}

function ConnectedPlaylists({ root, username, onLogin, onBack, libraryProps }: AsmrPlaylistsViewProps & {
  root: LibraryRootSummary; username: string;
}) {
  const queryClient = useQueryClient();
  const cacheKey = asmrPlaylistKey(root, username);
  const snapshotKey = [...cacheKey, "snapshot"];
  const selectionKey = `asmr.playlists.selection:${JSON.stringify(cacheKey)}`;
  const size = useLibraryPageSize();
  const continuous = !!window.dlsitePlayer?.isTauri;
  const feedKey = (id?: string | null) => [...cacheKey, "works", id, "scroll", size];
  const payload = { rootId: root.id, username };
  const cached = useQuery({
    queryKey: snapshotKey, retry: false, networkMode: "always", staleTime: Infinity, gcTime: Infinity,
    queryFn: () => api.invoke<AsmrPlaylistsSnapshot>(channels.asmrPlaylistsGet, payload),
  });
  const cache = queryClient.getQueryCache();
  const [visit] = useState(() => {
    const owner = cache.find({ queryKey: snapshotKey })!;
    const saved = directories.get(owner);
    if (saved) return saved;
    const initial = { selection: readSelection(selectionKey, username), query: "", top: 0 };
    directories.set(owner, initial);
    return initial;
  });
  const savedPage = (id: string | null) => {
    const owner = id && cache.find({ queryKey: feedKey(id) });
    return owner && owner.state.data ? bookmarks.get(owner)?.page ?? 1 : 1;
  };
  const [selection, setSelection] = useState(() => continuous
    ? { ...visit.selection, page: savedPage(visit.selection.id) } : visit.selection);
  const [query, setQuery] = useState(visit.query);
  const directoryRoot = useRef<HTMLDivElement>(null);
  const requestedPlaylist = useRef<string | null>(null);
  // Share both a pending sync and a recent result across page transitions.
  // Only the manual target and lists whose contents changed need new pages.
  const sync = useQuery({
    queryKey: [...cacheKey, "sync"], enabled: cached.isFetched, staleTime: 30_000, gcTime: Infinity,
    networkMode: "always", retry: false, refetchOnWindowFocus: false,
    queryFn: async context => {
      const requested = requestedPlaylist.current;
      const previous = queryClient.getQueryData<AsmrPlaylistsSnapshot>(snapshotKey);
      const latest = await api.invoke<AsmrPlaylistsSnapshot>(channels.asmrPlaylistsSync, payload);
      if (context.signal.aborted) throw new DOMException("已取消同步", "AbortError");
      if (latest.username !== username) throw new Error("账号已变更，请重新登录。");
      const local = queryClient.getQueryState<AsmrPlaylistsSnapshot>(snapshotKey);
      const edited = local?.data !== previous;
      // Edits preserve syncedAt. A local read with this sync's stamp already
      // includes the commit and may contain later edits. Otherwise replace any
      // outstanding read with a fresh look at the committed local directory.
      if (local?.fetchStatus === "fetching" || (edited && local?.data?.syncedAt !== latest.syncedAt)) {
        await refreshPlaylistReads(queryClient, { queryKey: snapshotKey, type: "all" });
        if (context.signal.aborted) throw new DOMException("已取消同步", "AbortError");
      } else if (!edited) queryClient.setQueryData(snapshotKey, latest);
      const committed = queryClient.getQueryState<AsmrPlaylistsSnapshot>(snapshotKey);
      if (committed?.error) throw committed.error;
      const directory = committed?.data;
      if (directory?.username !== username) throw new Error("账号已变更，请重新登录。");
      const counts = new Map(previous?.playlists.map(row => [row.id, row.workCount]));
      const changed = new Set(directory.playlists.filter(row => row.id === requested || counts.get(row.id) !== row.workCount)
        .map(row => row.id));
      if (changed.size) await refreshPlaylistReads(queryClient, {
        queryKey: [...cacheKey, "works"],
        predicate: ({ queryKey }) => changed.has(String(queryKey[cacheKey.length + 1])),
      });
      return true;
    },
  });
  useLayoutEffect(() => {
    visit.selection = selection;
    try {
      sessionStorage.setItem(selectionKey, JSON.stringify(selection));
      sessionStorage.removeItem(`asmr.playlists.selection:${username}`);
    } catch { /* Keeping the selection is optional. */ }
  }, [selection, selectionKey, username, visit]);
  useLayoutEffect(() => { visit.query = query; }, [visit, query]);
  const snapshot = cached.data?.username === username ? cached.data : undefined;
  const playlists = snapshot?.playlists ?? [];
  const selected = playlists.find((playlist) => playlist.id === selection.id) ?? null;
  const listRoot = useRef<HTMLElement>(null);
  const worksKey = continuous ? feedKey(selected?.id) : [...cacheKey, "works", selected?.id, selection.page];
  const worksScope = JSON.stringify(worksKey);
  const refresh = useLibraryRefresh("同步", worksScope);
  useLayoutEffect(() => {
    if (!selected && directoryRoot.current) directoryRoot.current.scrollTop = visit.top;
  }, [selected, visit]);
  const workQuery = useInfiniteQuery({
    queryKey: worksKey,
    gcTime: continuous && selected ? Infinity : undefined,
    // A directory count cannot detect replacements or reordering. Revalidate
    // on a later visit without hiding the already loaded pages.
    enabled: Boolean(selected), retry: false, staleTime: continuous ? 5 * 60_000 : 30_000, networkMode: "always",
    initialPageParam: continuous ? 1 : selection.page,
    // IPC cannot cancel a page that's already in flight. Leave it attached
    // to its own query so a quick return can join it.
    queryFn: ({ pageParam }) => api.invoke<KikoeruWorksPage>(channels.asmrPlaylistsWorks, {
      ...payload, playlistId: selected!.id, page: pageParam, pageSize: continuous ? size : 48,
    }),
    getNextPageParam: (last, _, requested) => continuous && last.items.length &&
      last.currentPage === requested && requested < last.totalPages ? requested + 1 : undefined,
  });
  const bookmark = useMemo<PlaylistVisit>(() => {
    const owner = cache.find({ queryKey: worksKey })!;
    const existing = bookmarks.get(owner);
    if (existing) return existing;
    const initial = { page: 1, position: { current: null }, lastVisit: 0 };
    bookmarks.set(owner, initial);
    return initial;
  }, [cache, worksScope]);
  // Match the directory cache's device budget. Inactive lists can otherwise
  // keep thousands of rows alive even after the listener stops revisiting.
  useEffect(() => {
    if (!continuous) return;
    bookmark.lastVisit = performance.now();
    const limit = window.dlsitePlayer?.isMobile ? 8 : 16;
    const unused = cache.findAll({ queryKey: [...cacheKey, "works"],
      predicate: query => query.queryKey[cacheKey.length + 1] != null && !query.getObserversCount() });
    if (unused.length <= limit) return;
    const lastVisit = (owner: object) => bookmarks.get(owner)?.lastVisit ?? 0;
    unused.sort((a, b) => lastVisit(b) - lastVisit(a));
    for (const old of unused.slice(limit)) cache.remove(old);
  }, [cache, continuous, bookmark]);
  const [edit, setEdit] = useState<{ owner: PlaylistVisit; filter: PlaylistFilter }>();
  const filter = edit?.owner === bookmark ? edit.filter : bookmark.filter;
  const search = filter?.query.trim() ? filter : undefined;
  useLayoutEffect(() => {
    bookmark.page = selection.page;
    bookmark.filter = filter;
  }, [bookmark, selection.page, filter]);
  const page = workQuery.data?.pages.at(-1);
  const lastPage = !page ? selection.page : Math.max(1, continuous ? Math.ceil(page.totalCount / size) : page.totalPages);
  useEffect(() => {
    if (selection.page > lastPage) setSelection((current) => ({ ...current, page: lastPage }));
  }, [selection.page, lastPage]);
  // The server can enforce a different page size. Show each arrival immediately,
  // keep excess rows in the cache and stop if an upstream page repeats.
  const { rows, upstream } = useMemo(() => {
    if (!continuous || !workQuery.data || !page) return { rows: page?.items ?? [], upstream: false };
    const seen = new Set<string>();
    const rows = [];
    let advanced = false;
    for (const result of workQuery.data.pages) {
      advanced = false;
      for (const item of result.items) {
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        rows.push(item);
        advanced = true;
      }
    }
    const upstream = advanced && workQuery.hasNextPage && rows.length < page.totalCount;
    return { rows, upstream };
  }, [continuous, workQuery.data, workQuery.hasNextPage, page]);
  // The playlist endpoint has no search parameter. Match the cached summaries
  // first, fetching more from this same list only until the requested batch fills.
  const term = search?.query.trim() ?? "";
  const matches = useLibrarySearch(rows, term, 0).works;
  // Display cached matches immediately. Wait for stable input before
  // requesting the rest of a long playlist for a partial keyword.
  const typing = useDebouncedSearch(term) !== term;
  const limit = continuous ? size * (search?.page ?? selection.page) : matches.length;
  const works = useMemo(() => matches.length > limit ? matches.slice(0, limit) : matches, [matches, limit]);
  const more = upstream || matches.length > limit;
  const short = upstream && matches.length < limit;
  const { fetchNextPage, isFetching, isError } = workQuery;
  const filling = short && !isFetching && !isError;
  useEffect(() => {
    if (!filling || typing) return;
    const fill = () => {
      if (!visibility.hidden()) void fetchNextPage({ cancelRefetch: false });
    };
    const visibility = watchPageVisibility(listRoot.current, fill);
    fill();
    return visibility.dispose;
  }, [filling, typing, fetchNextPage, workQuery.data]);
  const scrollFeed: KikoeruFeed | undefined = continuous ? {
    resetKey: search ? JSON.stringify([worksScope, search.query]) : worksScope,
    position: search?.position ?? bookmark.position,
    hasMore: more,
    loading: isFetching || filling,
    error: workQuery.isFetchNextPageError ? errorText(workQuery.error)
      : workQuery.isRefetchError && more ? "作品列表刷新失败。" : null,
    loadMore: () => {
      if (isFetching || filling) return;
      if (workQuery.isFetchNextPageError) void fetchNextPage({ cancelRefetch: false });
      else if (workQuery.isRefetchError) void workQuery.refetch({ cancelRefetch: false });
      else if (search) setEdit({ owner: bookmark, filter: { ...search, page: search.page + 1 } });
      else setSelection(current => ({ ...current, page: current.page + 1 }));
    },
  } : undefined;
  const error = sync.error ?? cached.error;
  const staleWorks = workQuery.isRefetchError && workQuery.error;
  const authError = [error, workQuery.error].some((value) => /auth_required/.test(String(value ?? "")));
  const syncing = sync.isFetching || cached.isPending || refresh.pending;
  const syncStatus = refresh.feedback ?? (sync.isFetching
    ? <span className="library-refresh-feedback" role="status">正在同步…</span>
    : null);
  const lastSync = snapshot?.syncedAt ? `上次同步 ${formatSyncTime(snapshot.syncedAt)}` : undefined;
  const searchTerm = query.trim().toLocaleLowerCase();
  const filteredPlaylists = playlists.filter((playlist) =>
    (selection.filter === "all" || playlist[selection.filter]) && playlist.name.toLocaleLowerCase().includes(searchTerm));
  const searchHasNoMatch = Boolean(searchTerm && snapshot && filteredPlaylists.length === 0);

  const actions = <>
    <button type="button" className="library-header-action" onClick={onLogin}>
      <UserCircle aria-hidden="true" size={16} />账号设置
    </button>
    <button type="button" className="library-header-action" disabled={syncing}
      aria-busy={syncing} title={lastSync}
      onClick={() => void refresh.run(async () => {
        requestedPlaylist.current = selected?.id ?? null;
        try {
          const result = await sync.refetch({ cancelRefetch: false });
          // A manual sync can reveal edits from another device. Don't
          // reopen an idle dialog with its pre-sync checkbox values.
          if (result.isSuccess) queryClient.removeQueries({
            queryKey: [...cacheKey, "memberships"], type: "inactive",
            predicate: query => !queryClient.isMutating({ mutationKey: query.queryKey }),
          });
          return result.isSuccess && (!selected || queryClient.getQueryState(worksKey)?.status === "success");
        } finally {
          requestedPlaylist.current = null;
        }
      })}>
      {refresh.icon(syncing)}
      <span className="asmr-playlist-sync-label">
        <span aria-hidden={!syncing}>正在同步…</span>
        <span aria-hidden={syncing}>从 ASMR.ONE 同步</span>
      </span>
    </button>
  </>;
  const notice = error || staleWorks || authError ? <>
    {error ? <span role="alert">{errorText(error)}{snapshot?.syncedAt ? " 已保留上次同步的列表。" : ""}</span> : null}
    {!error && staleWorks ? <span role="alert">{errorText(staleWorks)} 已保留当前作品。</span> : null}
    {authError ? <button type="button" className="library-header-action" onClick={onLogin}>重新登录 ASMR.ONE</button> : null}
  </> : undefined;

  const dismiss = useContext(DismissPane);
  const seeking = search && upstream && !works.length;
  const list = selected && <section ref={listRoot} className="asmr-playlists-view" aria-label="ASMR.ONE 播放列表">
      <KikoeruLibraryView {...libraryProps} root={root} title={selected.name} hideLibraryFilters
        onOpenAsmrAccount={undefined} onOpenAsmrPlaylists={undefined}
        onConfigureServer={undefined} activeTags={undefined} onTagFilterChange={undefined}
        headerMeta={<>{syncStatus ?? (search && upstream && !isError
          ? <span role="status">{isFetching || filling ? "正在搜索…" : "向下浏览继续搜索"}</span> : <span>ASMR.ONE 播放列表</span>)}
          {selected.description ? <span className="asmr-playlist-description" title={selected.description}>{selected.description}</span> : null}
        </>}
        headerActions={<>
          <button type="button" className="library-header-action"
            data-page-back onClick={() => dismiss(() => setSelection((current) => ({ ...current, id: null, page: 1 })))}>
            <ArrowLeft aria-hidden="true" size={16} />全部播放列表
          </button>
          {actions}
        </>}
        headerNotice={notice}
        emptyState={search ? undefined : { title: "这个播放列表还是空的", description: selected.owned
          ? "点作品卡片上的列表加号，或在详情页右上角打开 ASMR.ONE 列表，再勾选这个列表。"
          : "这是你收藏的播放列表，作品由列表创建者管理。" }}
        works={works}
        scrollFeed={scrollFeed}
        totalCount={search ? matches.length : page?.totalCount ?? selected.workCount}
        currentPage={page?.currentPage ?? selection.page} totalPages={page?.totalPages ?? 1}
        onPageChange={(page) => setSelection((current) => ({ ...current, page }))}
        status={workQuery.isPending || (seeking && !isError) ? "loading" : !page || seeking ? "error" : "ready"}
        error={(!page || seeking) && workQuery.error ? errorText(workQuery.error) : null}
        onRetry={() => workQuery.isFetchNextPageError ? scrollFeed?.loadMore() : void workQuery.refetch()}
        searchQuery={filter?.query ?? ""}
        onSearchQueryChange={continuous ? query => setEdit({
          owner: bookmark, filter: { query, page: 1, position: { current: null } },
        }) : undefined} />
    </section>;

  const directory = <section className="asmr-playlists-view catalog-page" aria-label="ASMR.ONE 播放列表">
    <LibraryPageHeader title="ASMR.ONE 播放列表" searchList={directoryRoot}
      meta={<>
        {syncStatus ?? <span className="library-account-name" title={username}>{username}</span>}
        {snapshot ? <span className="asmr-playlist-count" aria-live="polite">
          {searchTerm || selection.filter !== "all" ? `显示 ${filteredPlaylists.length} / ` : ""}{playlists.length} 个列表
        </span> : null}
        {snapshot?.syncedAt ? <span><time dateTime={snapshot.syncedAt} title={lastSync}>{lastSync}</time></span> : null}
      </>}
      actions={<><BackToCatalog onBack={onBack} />{actions}</>}
      search={<LibrarySearch value={query} onChange={setQuery} label="搜索播放列表" placeholder="搜索播放列表名称" />}
      controls={<div className="library-header-segments" role="group" aria-label="播放列表分类">
        {([["all", "全部列表"], ["owned", "我创建的"], ["liked", "我收藏的"]] as const).map(([filter, label]) =>
          <button key={filter} type="button" aria-pressed={selection.filter === filter}
            onClick={() => setSelection((current) => ({ ...current, filter }))}>{label}</button>)}
      </div>}
      notice={notice}
    />
    <div className="asmr-playlists-directory" ref={directoryRoot} onScroll={event => { visit.top = event.currentTarget.scrollTop; }}>
      {filteredPlaylists.length ? <div className="asmr-playlist-grid">
        {filteredPlaylists.map((playlist) => <button className="asmr-playlist-card" type="button" key={playlist.id}
          onClick={() => setSelection(current => ({ ...current, id: playlist.id, page: savedPage(playlist.id) }))}>
          <Playlist aria-hidden="true" size={27} />
          <strong>{playlist.name}</strong>
          <span>{playlist.workCount} 部作品 · {[playlist.owned && "我创建的", playlist.liked && "我收藏的"].filter(Boolean).join(" / ")}</span>
          {playlist.description ? <p>{playlist.description}</p> : null}
        </button>)}
      </div> : <div className="asmr-playlists-empty" role="status">
        <Playlist aria-hidden="true" size={34} />
        <strong>{searchHasNoMatch ? "没有找到匹配的播放列表"
          : syncing ? "正在读取你的播放列表…" : error ? "暂时无法获取播放列表"
          : selection.filter === "liked" ? "还没有收藏的播放列表" : "还没有这类播放列表"}</strong>
        {searchHasNoMatch ? <button type="button" onClick={() => setQuery("")}>清除搜索</button>
          : !syncing && !error ? <p>{selection.filter === "liked"
            ? "在 ASMR.ONE 打开别人分享的播放列表，点爱心收藏后，回到这里同步。"
            : "在 ASMR.ONE 创建或收藏列表后，点击同步即可更新。"}</p> : null}
      </div>}
    </div>
  </section>;
  if (!window.dlsitePlayer?.isMobile && !keepDesktopCatalog()) return list || directory;
  return <>
    <MobilePage name="index" covered={!!selected}>{directory}</MobilePage>
    {list && <MobilePage name="playlist" covered={false}>{list}</MobilePage>}
  </>;
}

function PlaylistGate({ description, action, onAction, onBack }: {
  description: string; action: string; onAction: () => void; onBack: () => void;
}) {
  return <section className="asmr-playlists-view" aria-label="ASMR.ONE 播放列表">
    <LibraryPageHeader title="ASMR.ONE 播放列表" actions={<BackToCatalog onBack={onBack} />} />
    <div className="fs-result-state">
      <img className="library-connection-art" alt="" src={connectionArt} />
      <h2>{action}</h2>
      <p>{description}</p>
      <button type="button" onClick={onAction}>
        <SignIn aria-hidden="true" size={16} />{action}
      </button>
    </div>
  </section>;
}

function errorText(error: unknown): string {
  const message = error instanceof Error ? error.message : "同步失败，请稍后重试。";
  return message.replace(/^.*?KIKOERU_ERROR:(?:offline|auth_required|incompatible):\s*/, "");
}
function formatSyncTime(value: string): string {
  const timestamp = new Date(value);
  return Number.isNaN(timestamp.getTime()) ? value : timestamp.toLocaleString("zh-CN");
}
