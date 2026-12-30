import { ArrowLeft, Playlist, SignIn, UserCircle } from "@phosphor-icons/react";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { DismissPane, MobilePage } from "../mobile/MobilePages";
import { macTrackpad } from "../hooks/reelGesture";
import { useContext, useEffect, useMemo, useRef, useState } from "react";
import { channels } from "../../main/ipc/channels";
import type { AsmrPlaylistsSnapshot } from "../../shared/asmrPlaylists";
import type { KikoeruWorksPage } from "../../shared/kikoeru";
import { isAsmrServerUrl } from "../../shared/kikoeruProvider";
import type { LibraryRootSummary } from "../../shared/types";
import { api } from "../api/client";
import connectionArt from "../assets/kuma-dusk.jpg";
import { useLibraryPageSize } from "../hooks/useLibraryPageSize";
import type { ScrollFeed } from "../hooks/useScrollFeed";
import { watchPageVisibility } from "../hooks/watchPageVisibility";
import { LibraryPageHeader, LibrarySearch, useLibraryRefresh } from "./LibraryPageHeader";
import { asmrPlaylistKey } from "./AsmrPlaylistEditor";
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
function readSelection(username: string): Selection {
  try {
    const value = JSON.parse(sessionStorage.getItem(`asmr.playlists.selection:${username}`) || "null");
    if (value && (typeof value.id === "string" || value.id === null)
      && Number.isSafeInteger(value.page) && value.page > 0
      && ["all", "owned", "liked"].includes(value.filter)) return value;
  } catch { /* A private browsing session may not support storage. */ }
  return { id: null, page: 1, filter: "all" };
}

function BackToCatalog({ onBack }: Pick<AsmrPlaylistsViewProps, "onBack">) {
  return <button type="button" className="library-header-action" onClick={onBack}>
    <ArrowLeft aria-hidden="true" size={16} />返回 ASMR.ONE
  </button>;
}

function ConnectedPlaylists({ root, username, onLogin, onBack, libraryProps }: AsmrPlaylistsViewProps & {
  root: LibraryRootSummary; username: string;
}) {
  const queryClient = useQueryClient();
  const cacheKey = asmrPlaylistKey(root, username);
  const size = useLibraryPageSize();
  const continuous = !!window.dlsitePlayer?.isTauri;
  const feedKey = (id?: string | null) => [...cacheKey, "works", id, "scroll", size];
  const autoSynced = useRef(continuous && !!libraryProps.returnPosition?.current
    && !!queryClient.getQueryData([...cacheKey, "snapshot"]));
  // On desktop the catalog unmounts for details. Restore the visible batches
  // from its live query, but never replay an old session's pages on startup.
  const [selection, setSelection] = useState(() => {
    const saved = readSelection(username);
    if (continuous && !(autoSynced.current && queryClient.getQueryData(feedKey(saved.id)))) saved.page = 1;
    return saved;
  });
  const [query, setQuery] = useState("");
  const refresh = useLibraryRefresh("同步");
  const payload = { rootId: root.id, username };
  const cached = useQuery({
    queryKey: [...cacheKey, "snapshot"], retry: false, networkMode: "always",
    queryFn: () => api.invoke<AsmrPlaylistsSnapshot>(channels.asmrPlaylistsGet, payload),
  });
  const sync = useMutation({
    networkMode: "always", retry: false,
    mutationFn: () => api.invoke<AsmrPlaylistsSnapshot>(channels.asmrPlaylistsSync, payload),
    onSuccess: (snapshot) => {
      queryClient.setQueryData([...cacheKey, "snapshot"], snapshot);
      return queryClient.invalidateQueries({ queryKey: [...cacheKey, "works"] });
    },
  });
  useEffect(() => {
    if (cached.isFetched && !autoSynced.current) {
      autoSynced.current = true;
      sync.mutate();
    }
  }, [cached.isFetched]);
  useEffect(() => {
    try { sessionStorage.setItem(`asmr.playlists.selection:${username}`, JSON.stringify(selection)); }
    catch { /* Keeping the selection is optional. */ }
  }, [selection, username]);
  const snapshot = cached.data?.username === username ? cached.data : undefined;
  const playlists = snapshot?.playlists ?? [];
  const selected = playlists.find((playlist) => playlist.id === selection.id) ?? null;
  const listRoot = useRef<HTMLElement>(null);
  const worksKey = continuous ? feedKey(selected?.id) : [...cacheKey, "works", selected?.id, selection.page];
  const workQuery = useInfiniteQuery({
    queryKey: worksKey,
    enabled: Boolean(selected), retry: false, staleTime: continuous ? Infinity : 30_000, networkMode: "always",
    initialPageParam: continuous ? 1 : selection.page,
    queryFn: async ({ pageParam, signal }) => {
      const result = await api.invoke<KikoeruWorksPage>(channels.asmrPlaylistsWorks, {
        ...payload, playlistId: selected!.id, page: pageParam, pageSize: continuous ? size : 48,
      });
      if (signal.aborted) throw new DOMException("已取消加载", "AbortError");
      return result;
    },
    getNextPageParam: (last, _, requested) => continuous && last.items.length &&
      last.currentPage === requested && requested < last.totalPages ? requested + 1 : undefined,
  });
  const page = workQuery.data?.pages.at(-1);
  const lastPage = !page ? selection.page : Math.max(1, continuous ? Math.ceil(page.totalCount / size) : page.totalPages);
  useEffect(() => {
    if (selection.page > lastPage) setSelection((current) => ({ ...current, page: lastPage }));
  }, [selection.page, lastPage]);
  // The server can enforce a different page size. Show each arrival immediately,
  // keep excess rows in the cache and stop if an upstream page repeats.
  const limit = size * selection.page;
  const { works, more, short } = useMemo(() => {
    if (!continuous || !workQuery.data || !page) return { works: page?.items ?? [], more: false, short: false };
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
    return { works: rows.slice(0, limit), more: upstream || rows.length > limit, short: upstream && rows.length < limit };
  }, [continuous, workQuery.data, workQuery.hasNextPage, page, limit]);
  const { fetchNextPage, isFetching, isError } = workQuery;
  const filling = short && !isFetching && !isError;
  useEffect(() => {
    if (!filling) return;
    const fill = () => {
      if (!visibility.hidden()) void fetchNextPage({ cancelRefetch: false });
    };
    const visibility = watchPageVisibility(listRoot.current, fill);
    fill();
    return visibility.dispose;
  }, [filling, fetchNextPage, workQuery.data]);
  const scrollFeed: ScrollFeed | undefined = continuous ? {
    resetKey: JSON.stringify(worksKey),
    hasMore: more,
    loading: isFetching || filling,
    error: workQuery.isFetchNextPageError ? errorText(workQuery.error)
      : workQuery.isRefetchError && more ? "作品列表刷新失败。" : null,
    loadMore: () => {
      if (isFetching || filling) return;
      if (workQuery.isFetchNextPageError) void fetchNextPage({ cancelRefetch: false });
      else if (workQuery.isRefetchError) void workQuery.refetch({ cancelRefetch: false });
      else setSelection(current => ({ ...current, page: current.page + 1 }));
    },
  } : undefined;
  const error = sync.error ?? cached.error;
  const staleWorks = workQuery.isRefetchError && workQuery.error;
  const authError = [error, workQuery.error].some((value) => /auth_required/.test(String(value ?? "")));
  const syncing = sync.isPending || cached.isPending || refresh.pending;
  const syncStatus = refresh.feedback ?? (sync.isPending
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
        await sync.mutateAsync();
        return !selected || queryClient.getQueryState(worksKey)?.status !== "error";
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
  const list = selected && <section ref={listRoot} className="asmr-playlists-view" aria-label="ASMR.ONE 播放列表">
      <KikoeruLibraryView {...libraryProps} root={root} title={selected.name} hideLibraryFilters
        onOpenAsmrAccount={undefined} onOpenAsmrPlaylists={undefined}
        onConfigureServer={undefined} activeTags={undefined} onTagFilterChange={undefined}
        headerMeta={<>{syncStatus ?? <span>ASMR.ONE 播放列表</span>}
          {selected.description ? <span className="asmr-playlist-description" title={selected.description}>{selected.description}</span> : null}
        </>}
        headerActions={<>
          <button type="button" className="library-header-action"
            data-playlist-back="" onClick={() => dismiss(() => setSelection((current) => ({ ...current, id: null, page: 1 })))}>
            <ArrowLeft aria-hidden="true" size={16} />全部播放列表
          </button>
          {actions}
        </>}
        headerNotice={notice}
        emptyState={{ title: "这个播放列表还是空的", description: selected.owned
          ? "点作品卡片上的列表加号，或在详情页右上角打开 ASMR.ONE 列表，再勾选这个列表。"
          : "这是你收藏的播放列表，作品由列表创建者管理。" }}
        works={works}
        scrollFeed={scrollFeed}
        totalCount={page?.totalCount ?? selected.workCount}
        currentPage={page?.currentPage ?? selection.page} totalPages={page?.totalPages ?? 1}
        onPageChange={(page) => setSelection((current) => ({ ...current, page }))}
        status={workQuery.isPending ? "loading" : workQuery.data ? "ready" : "error"}
        error={!page && workQuery.error ? errorText(workQuery.error) : null} onRetry={() => void workQuery.refetch()}
        searchQuery="" onSearchQueryChange={() => {}} />
    </section>;

  const directory = <section className="asmr-playlists-view catalog-page" aria-label="ASMR.ONE 播放列表">
    <LibraryPageHeader title="ASMR.ONE 播放列表"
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
    <div className="asmr-playlists-directory">
      {filteredPlaylists.length ? <div className="asmr-playlist-grid">
        {filteredPlaylists.map((playlist) => <button className="asmr-playlist-card" type="button" key={playlist.id}
          onClick={() => setSelection((current) => ({ ...current, id: playlist.id, page: 1 }))}>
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
  if (!window.dlsitePlayer?.isMobile && !macTrackpad()) return list || directory;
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
