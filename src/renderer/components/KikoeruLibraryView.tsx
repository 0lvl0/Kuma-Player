import {
  ArrowLeft,
  ArrowRight,
  ArrowsClockwise,
  ClosedCaptioning,
  MusicNotes,
  Play,
  Pause,
  Playlist,
  SlidersHorizontal,
  SpinnerGap,
  Tag,
  User,
  WarningCircle,
  WifiSlash,
  X,
} from "@phosphor-icons/react";
import type { ReactNode, RefObject } from "react";
import { memo, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useCoverConnection } from "../hooks/useCoverConnection";
import { useCompactMobileLayout, useHideCoverBadges } from "../hooks/useCompactMobileLayout";
import { useWorkAction } from "../hooks/useWorkAction";
import { ScrollFeedEnd } from "../hooks/useScrollFeed";
import type { KikoeruFeed } from "../hooks/useKikoeruFeed";
import { isAsmrServerUrl, kikoeruImageUrl } from "../../shared/kikoeruProvider";
import type { KikoeruTag } from "../../shared/kikoeru";
import type { LibraryRootSummary, LibraryWorkSummary } from "../../shared/types";
import { CardArtwork } from "./CardArtwork";
import { CatalogGrid } from "./CatalogGrid";
import { catalogSelection, remountPosition, revealCard, useCatalogSnapshot, type CatalogPosition } from "../hooks/useCatalogSnapshot";
import fallbackCover from "../../../build/icon-source.png";
import connectionArt from "../assets/kuma-cloud-library.webp";
import { LibraryPageHeader, LibrarySearch, useLibraryRefresh } from "./LibraryPageHeader";
import { KikoeruTagPicker } from "./KikoeruTagPicker";
import { PlayerNotice } from "./PlayerNotice";
import { AsmrPlaylistButton } from "./AsmrPlaylistEditor";
import { WorkCoverBadges } from "./WorkCoverBadges";
import { OfflineCardBadge, useOfflineCard } from "./OfflineCardBadge";
import { FavoriteButton } from "./WorkFavorites";
import "../focused-studio.css";

export type KikoeruConnectionStatus = "checking" | "online" | "offline";
export type KikoeruLibraryStatus = "idle" | "loading" | "ready" | "error";
export type KikoeruSortMode = "updated" | "release" | "rating";
export type KikoeruSubtitleFilter = "all" | "with";
export type KikoeruSourceScope = "recent" | "kikoeru" | "asmr" | "local";
const noTags: KikoeruTag[] = [];

export interface KikoeruLibraryViewProps {
  switcher?: ReactNode;
  title?: string;
  headerMeta?: ReactNode;
  headerActions?: ReactNode;
  headerNotice?: ReactNode;
  emptyState?: { title: string; description: string };
  hideLibraryFilters?: boolean;
  root: LibraryRootSummary | null;
  works: LibraryWorkSummary[];
  summarizeWork?: (work: LibraryWorkSummary) => LibraryWorkSummary;
  totalCount?: number;
  currentPage?: number;
  requestedPage?: number;
  totalPages?: number;
  scrollFeed?: KikoeruFeed;
  connectionStatus?: KikoeruConnectionStatus;
  authRequired?: boolean;
  status?: KikoeruLibraryStatus;
  error?: string | null;
  searchQuery: string;
  sortMode?: KikoeruSortMode;
  subtitleFilter?: KikoeruSubtitleFilter;
  sourceScope?: KikoeruSourceScope;
  activeTags?: KikoeruTag[];
  otherTagRoot?: LibraryRootSummary | null;
  returnPosition?: RefObject<CatalogPosition | null>;
  pendingPlayId?: string | null;
  playback?: { workId: string; playing: boolean; toggle: () => void };
  onSearchQueryChange?: (query: string) => void;
  onSortModeChange?: (mode: KikoeruSortMode) => void;
  onSubtitleFilterChange?: (filter: KikoeruSubtitleFilter) => void;
  onSourceScopeChange?: (scope: KikoeruSourceScope) => void;
  onTagFilterChange?: (tags: KikoeruTag[]) => void;
  onPageChange?: (page: number) => void;
  onContinuePlay?: (work: LibraryWorkSummary) => void;
  onOpenDetails: (work: LibraryWorkSummary) => void;
  onRetry?: () => void | Promise<boolean>;
  onConfigureServer?: () => void;
  onOpenAsmrAccount?: () => void;
  asmrUsername?: string | null;
  onOpenAsmrPlaylists?: () => void;
}

const sortLabels: Record<KikoeruSortMode, string> = {
  updated: "最近添加",
  release: "发售日期",
  rating: "评分最高",
};

export function KikoeruLibraryView({
  switcher,
  title,
  headerMeta,
  headerActions,
  headerNotice,
  emptyState,
  hideLibraryFilters = false,
  root,
  works: pageWorks,
  summarizeWork,
  totalCount = root?.workCount ?? pageWorks.length,
  currentPage = 1,
  requestedPage,
  totalPages = 1,
  scrollFeed,
  connectionStatus,
  authRequired = false,
  status = "ready",
  error: serverError = null,
  searchQuery,
  sortMode,
  subtitleFilter = "all",
  sourceScope = "kikoeru",
  activeTags = noTags,
  otherTagRoot,
  returnPosition,
  playback,
  pendingPlayId,
  onSearchQueryChange,
  onSortModeChange,
  onSubtitleFilterChange,
  onSourceScopeChange,
  onTagFilterChange,
  onPageChange,
  onContinuePlay,
  onOpenDetails,
  onRetry,
  onConfigureServer,
  onOpenAsmrAccount,
  asmrUsername,
  onOpenAsmrPlaylists,
}: KikoeruLibraryViewProps) {
  const works = pageWorks;
  const compact = useCompactMobileLayout();
  const isAsmrLibrary = sourceScope === "asmr" || isAsmrServerUrl(root?.path ?? "");
  const error = scrollFeed && isAsmrLibrary && /HTTP 522\b/.test(serverError ?? "")
    ? `ASMR.ONE ${activeTags.length ? "标签筛选" : "作品列表"}请求超时（HTTP 522）。请稍后重试，或在顶部的「设置」中更换节点。`
    : serverError;
  const sourceName = isAsmrLibrary ? "ASMR.ONE" : "Kikoeru";
  const libraryTitle = title ?? sourceName;
  const needsConnection = !root && (isAsmrLibrary || Boolean(onConfigureServer));
  const capabilities = useMemo(() => ({
    subtitles: isAsmrLibrary || works.some(work => Object.hasOwn(work.metadataJson ?? {}, "lyric_status")),
    added: isAsmrLibrary || works.some(work => Object.hasOwn(work.metadataJson ?? {}, "created_at")),
  }), [isAsmrLibrary, works]);
  const subtitlesOnly = subtitleFilter === "with";
  const supportsSubtitleFilter = capabilities.subtitles || activeTags.length > 0 || subtitlesOnly;
  const supportsAddedDate = capabilities.added || activeTags.length > 0 || sortMode === "updated";
  const resolvedConnectionStatus = connectionStatus ?? inferConnectionStatus(root);
  const results = useRef<HTMLDivElement>(null);
  useCatalogSnapshot(results, ".fs-work-card-button", returnPosition);
  const [popupHidden, setPopupHidden] = useState(false);
  useLayoutEffect(() => setPopupHidden(false), [requestedPage, resolvedConnectionStatus, error]);
  // A scroll feed owns its committed filters. Raw keystrokes and a
  // first-page check must not reset the grid or its cover error tracking.
  const scrollReset = scrollFeed?.resetKey ?? JSON.stringify([currentPage, sortMode, searchQuery, subtitleFilter, activeTags]);
  const covers = useCoverConnection(results, JSON.stringify([root?.id, root?.path, scrollReset]));
  const position = scrollFeed?.position;
  const pending = scrollFeed?.pending;
  const replacing = Boolean(!authRequired && pending && pending !== "typing");
  useLayoutEffect(() => {
    if (results.current) results.current.scrollTop = position?.current?.top ?? 0;
  }, [scrollReset, position, sourceScope]);

  useLayoutEffect(() => {
    const list = results.current;
    if (!list || !position || replacing) return;
    const remember = () => {
      const top = list.scrollTop;
      const grid = list.firstElementChild as HTMLElement | null;
      const pitch = Number(grid?.dataset.rowPitch);
      const columns = Number(grid?.dataset.columns);
      const index = pitch && columns ? Math.floor(top / pitch) * columns : 0;
      const work = works[index];
      position.current = top > 0 && work ? { top, id: work.id } : null;
    };
    list.addEventListener("scroll", remember, { passive: true });
    return () => list.removeEventListener("scroll", remember);
  }, [position, works, replacing]);

  useLayoutEffect(() => {
    const position = remountPosition(results, returnPosition);
    if (!returnPosition || !position || !results.current || status !== "ready" || replacing) return;
    returnPosition.current = null;
    const card = Array.from(results.current.querySelectorAll<HTMLButtonElement>(".fs-work-card-button"))
      .find(button => button.dataset.workId === position.id);
    if (!card) return;
    results.current.scrollTop = position.top;
    card.focus({ preventScroll: true });
    revealCard(results.current, card.getBoundingClientRect());
  }, [returnPosition, status, works, replacing]);

  const canSearch = !needsConnection && !authRequired;
  const showBrowseControls = canSearch && !hideLibraryFilters;
  const showRefresh = showBrowseControls && root && scrollFeed && onRetry;
  // Refreshing replaces the scroll session. Keep feedback for the same
  // committed filters, but never carry its busy state into another search.
  const refreshScope = scrollFeed && JSON.stringify([
    sourceScope, root?.id, root?.path, scrollFeed.batchSize, scrollFeed.committedSearch,
    sortMode, subtitleFilter, activeTags.map(tag => tag.id).sort((a, b) => a - b),
  ]);
  const refresh = useLibraryRefresh("刷新", refreshScope);
  const showAccount = isAsmrLibrary && onOpenAsmrAccount;
  const showPlaylists = isAsmrLibrary && onOpenAsmrPlaylists && !authRequired;
  const showActions = headerActions || showRefresh || showAccount || showPlaylists || onConfigureServer;
  const checking = resolvedConnectionStatus === "checking";
  const showCachedPage = status === "ready" && !authRequired && !replacing
    && (scrollFeed ? error : requestedPage !== undefined && (checking || error));
  const pageMessage = checking ? `正在${error ? "重试" : "加载"}第 ${requestedPage} 页…` : error;
  const update = scrollFeed?.acceptUpdate;
  const transition = authRequired ? <span>需要登录</span> : replacing ? <span role="status" className="library-refresh-feedback">
    {pending === "offline" ? "等待网络恢复" : pending === "search" ? "正在搜索…" : "正在更新作品…"}
  </span> : update ? <span><button type="button" className="fs-connection media-reconnect library-refresh-feedback"
    onClick={update}><ArrowsClockwise size={16} aria-hidden="true" />查看更新</button></span> : null;

  return (
    <section className="fs-library-view catalog-page"
      data-asmr-catalog={requestedPage !== undefined || undefined} aria-label={`${libraryTitle} 作品库`}>
      <LibraryPageHeader
        switcher={switcher}
        title={libraryTitle}
        searchList={results}
        meta={<>
          {transition ?? refresh.feedback ?? (covers.failed && resolvedConnectionStatus === "online" && status === "ready" ?
            <span><button type="button" className="fs-connection fs-offline media-reconnect"
              onClick={covers.reconnect}><ArrowsClockwise size={16} aria-hidden="true" />封面加载失败，重试</button></span>
            : headerMeta ?? <ConnectionStatus
            root={root}
            error={error}
            status={resolvedConnectionStatus}
            fallbackName={sourceName}
          />)}
          {!needsConnection && !authRequired && status === "ready" && !replacing && <span>{formatInteger(totalCount)} 部作品</span>}
        </>}
        actions={showActions && <>
          {headerActions}
          {showRefresh && (
            <button className="library-header-action" type="button" title="刷新作品" aria-label="刷新作品"
              aria-busy={refresh.pending} disabled={status !== "ready" || checking || !!pending || refresh.pending}
              onClick={() => { covers.reconnect(); void refresh.run(onRetry); }}>
              {refresh.icon()}
            </button>
          )}
          {showAccount && (
            <button className="library-header-action asmr-user-action" type="button" onClick={onOpenAsmrAccount}>
              <User aria-hidden="true" size={16} />
              <span className="library-account-name" title={asmrUsername ?? undefined}>
                {asmrUsername ? `账号：${asmrUsername}` : "登录"}
              </span>
            </button>
          )}
          {showPlaylists && (
            <button className="library-header-action asmr-user-action" type="button" onClick={onOpenAsmrPlaylists}>
              <Playlist aria-hidden="true" size={16} />在线列表
            </button>
          )}
          {onConfigureServer && (
            <button className="library-header-action" type="button" onClick={onConfigureServer}>
              <SlidersHorizontal aria-hidden="true" size={16} />{isAsmrLibrary ? "设置" : "服务器设置"}
            </button>
          )}
        </>}
        search={canSearch && onSearchQueryChange && <>
          <LibrarySearch
            value={searchQuery}
            onChange={onSearchQueryChange}
            label={hideLibraryFilters ? "搜索此播放列表" : "搜索作品、社团、声优或标签"}
            shortPlaceholder={hideLibraryFilters ? "搜索列表作品" : "搜索作品"}
            placeholder={hideLibraryFilters ? "搜索列表内的作品、社团、声优或标签"
              : compact && supportsSubtitleFilter ? "搜索作品" : "搜索作品、社团、声优或标签"}
          />
          {showBrowseControls && supportsSubtitleFilter && <button
            className="library-header-action fs-subtitle-filter"
            type="button"
            aria-pressed={subtitlesOnly}
            onClick={() => onSubtitleFilterChange?.(subtitlesOnly ? "all" : "with")}
          >
            <ClosedCaptioning aria-hidden="true" size={17} weight={subtitlesOnly ? "fill" : "regular"} />
            仅看字幕
          </button>}
        </>}
        controls={showBrowseControls && <>
          {!isAsmrLibrary && onSourceScopeChange && (
            <div className="library-header-segments" aria-label="资料来源" role="group">
              {([
                ["recent", "最近播放"], ["kikoeru", "Kikoeru"], ["local", "本地"],
              ] as const).map(([scope, label]) => (
                <button
                  aria-pressed={sourceScope === scope}
                  key={scope}
                  onClick={() => onSourceScopeChange(scope)}
                  type="button"
                >
                  {label}
                </button>
              ))}
            </div>
          )}
          <select
            aria-label="排序"
            onChange={(event) => onSortModeChange?.(event.target.value as KikoeruSortMode)}
            value={sortMode ?? (isAsmrLibrary ? "updated" : "release")}
          >
            {Object.entries(sortLabels).filter(([value]) => value !== "updated" || supportsAddedDate).map(([value, label]) => (
              <option key={value} value={value}>{label}</option>
            ))}
          </select>
          {root && <KikoeruTagPicker key={`${root.id}:${root.path}`} root={root} activeTags={activeTags}
            otherRoot={otherTagRoot} onApply={tags => onTagFilterChange?.(tags)} />}
        </>}
        notice={headerNotice ?? (showBrowseControls && activeTags.length > 0 && (
          <div className="fs-active-filter" aria-label="当前标签筛选">
            <span><Tag aria-hidden="true" size={15} />{activeTags.length > 1 ? "同时包含" : "标签筛选"}</span>
            {activeTags.map(tag => (
              <button key={tag.id} aria-label={`清除标签筛选 ${tag.name}`} type="button"
                onClick={() => onTagFilterChange?.(activeTags.filter(item => item.id !== tag.id))}>
                {tag.name}<X aria-hidden="true" size={13} weight="bold" />
              </button>
            ))}
            {activeTags.length > 1 && <button type="button" onClick={() => onTagFilterChange?.([])}>全部清除</button>}
          </div>
        ))}
      />
      <div className="fs-library-results" ref={results} inert={replacing}
        aria-busy={replacing || undefined} style={replacing ? { opacity: 0.6 } : undefined}>
        {status === "loading" && scrollFeed?.loading && (
          <SlowCatalogRequest key={`slow-${scrollFeed.resetKey}`} sourceName={sourceName} />
        )}
        {authRequired ? <ResultState icon="warning" title={`请重新登录 ${sourceName}`}
          description="服务器要求验证账号，登录后可以继续浏览作品。"
          actionLabel="重新登录" onAction={isAsmrLibrary && onOpenAsmrAccount ? onOpenAsmrAccount : onConfigureServer} />
        : <LibraryResults
          key={scrollFeed?.resetKey}
          restore={remountPosition(results, returnPosition) ?? position?.current ?? undefined}
          totalCount={totalCount}
          hasTagFilter={activeTags.length > 0}
          subtitlesOnly={subtitlesOnly}
          onClearSubtitles={onSubtitleFilterChange && (() => onSubtitleFilterChange("all"))}
          error={error}
          needsConnection={needsConnection}
          onOpenDetails={(work) => {
            if (returnPosition) returnPosition.current = catalogSelection(results, work.id, works.findIndex(item => item.id === work.id));
            onOpenDetails(work);
          }}
          onRetry={onRetry}
          onQuickPlay={onContinuePlay && ((work) => {
            if (playback?.workId === work.id) playback.toggle();
            else onContinuePlay(work);
          })}
          pendingPlayId={pendingPlayId}
          playingId={playback?.playing ? playback.workId : undefined}
          searchQuery={scrollFeed?.committedSearch ?? searchQuery}
          sourceName={sourceName}
          emptyState={emptyState}
          status={status}
          works={works}
          summarizeWork={summarizeWork}
        />}

        {!authRequired && status === "ready" && works.length > 0 ? (
          update ? <div className="library-feed-end"><button type="button" className="library-header-action"
            onClick={update}>列表已变化，查看最新作品</button></div>
          : pending || scrollFeed?.refreshing ? <div className="library-feed-end" />
          : scrollFeed ? <ScrollFeedEnd loaded={works.length} feed={scrollFeed} /> : <FocusedPagination
            currentPage={currentPage}
            onPageChange={onPageChange}
            totalPages={totalPages}
          />
        ) : null}
      </div>

      {showCachedPage && !popupHidden && (
        <PlayerNotice className="app-notice fs-catalog-popup" role={checking ? "status" : "alert"}
          key={error} text={scrollFeed ? `${error} 已保留当前作品。` : `${pageMessage}显示第 ${currentPage} 页缓存`}
          onDismiss={() => setPopupHidden(true)}
          compactAfterDelay={Boolean(scrollFeed && !checking)}
          icon={checking ? <SpinnerGap className="fs-spin" size={16} aria-hidden="true" />
            : <WifiSlash size={16} weight="bold" aria-hidden="true" />}
          retry={!checking && onRetry && (
            <button className="notice-retry" type="button" onClick={onRetry}>
              {!scrollFeed && requestedPage !== currentPage ? `重试第 ${requestedPage} 页` : "重新连接"}
            </button>
          )}
        />
      )}
    </section>
  );
}

function SlowCatalogRequest({ sourceName }: { sourceName: string }) {
  const [slow, setSlow] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setSlow(true), 5000);
    return () => window.clearTimeout(timer);
  }, []);
  return slow ? (
    <div className="library-feed-end" role="status">{sourceName} 响应较慢，正在等待服务器返回作品列表。</div>
  ) : null;
}

function ConnectionStatus({
  fallbackName,
  error,
  root,
  status,
}: {
  fallbackName: string;
  error: string | null;
  root: LibraryRootSummary | null;
  status: KikoeruConnectionStatus;
}) {
  const savedName = root?.name?.trim();
  const name = fallbackName === "ASMR.ONE" && savedName?.toUpperCase() === fallbackName
    ? fallbackName : savedName || fallbackName;
  const compact = window.dlsitePlayer?.isMobile;

  if (status === "checking") {
    return (
      <span className="fs-connection fs-checking" title={name} role="status">
        <SpinnerGap aria-hidden="true" className="fs-spin" size={15} weight="bold" />
        <span>正在连接{!compact && ` ${name}`}</span>
      </span>
    );
  }

  if (status === "offline") {
    return (
      <span className="fs-connection fs-offline" role="status" title={error ?? root?.lastError ?? undefined}>
        <WifiSlash aria-hidden="true" size={15} weight="bold" />
        <span>{compact ? root ? "离线" : "尚未连接" : root ? `${name} 离线` : `尚未连接 ${name}`}</span>
      </span>
    );
  }

  return (
    <span className="fs-connection fs-online" title={name} role="status">
      <i aria-hidden="true" />
      <span>{compact || fallbackName === "ASMR.ONE" ? "已连接" : `已连接到 ${name}`}</span>
    </span>
  );
}

function LoadingGrid() {
  const gridRef = useRef<HTMLDivElement>(null);
  const [count, setCount] = useState(1);
  useLayoutEffect(() => {
    const grid = gridRef.current;
    const card = grid?.firstElementChild;
    if (!grid || !card) return;

    const measure = () => {
      const height = grid.getBoundingClientRect().height;
      const cardHeight = card.getBoundingClientRect().height;
      if (!height || !cardHeight) return;
      const { gridTemplateColumns, rowGap } = getComputedStyle(grid);
      const columns = gridTemplateColumns.split(" ").length;
      const rows = Math.ceil(height / (cardHeight + parseFloat(rowGap)));
      setCount(columns * rows);
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(grid);
    observer.observe(card);
    return () => observer.disconnect();
  }, []);

  return (
    <div className="fs-work-grid fs-grid fs-loading-grid" ref={gridRef} aria-label="正在加载作品" aria-live="polite">
      {Array.from({ length: count }, (_, index) => (
        <div className="fs-work-skeleton" data-testid="work-skeleton" key={index}>
          <span className="fs-skeleton-cover" />
          <span className="fs-skeleton-line fs-skeleton-line-strong" />
          <span className="fs-skeleton-line" />
        </div>
      ))}
    </div>
  );
}

function LibraryResults({
  restore,
  totalCount,
  summarizeWork,
  hasTagFilter,
  subtitlesOnly,
  onClearSubtitles,
  error,
  needsConnection,
  onOpenDetails,
  onRetry,
  onQuickPlay,
  playingId,
  pendingPlayId,
  searchQuery,
  sourceName,
  emptyState,
  status,
  works,
}: {
  restore?: { id: string; top: number };
  totalCount: number;
  summarizeWork?: KikoeruLibraryViewProps["summarizeWork"];
  hasTagFilter: boolean;
  subtitlesOnly: boolean;
  onClearSubtitles?: () => void;
  error: string | null;
  needsConnection: boolean;
  onOpenDetails: (work: LibraryWorkSummary) => void;
  onRetry?: () => void;
  onQuickPlay?: (work: LibraryWorkSummary) => void;
  playingId?: string;
  pendingPlayId?: string | null;
  searchQuery: string;
  sourceName: string;
  emptyState?: KikoeruLibraryViewProps["emptyState"];
  status: KikoeruLibraryStatus;
  works: LibraryWorkSummary[];
}) {
  const quickPlay = useWorkAction(onQuickPlay);
  const stableOpenDetails = useWorkAction(onOpenDetails);
  const hideBadges = useHideCoverBadges();

  if (status === "loading" || status === "idle") return <LoadingGrid />;

  if (needsConnection) {
    return (
      <ResultState
        actionLabel={`连接 ${sourceName}`}
        description={error || (sourceName === "ASMR.ONE" ? "连接后即可浏览作品，也可登录账号查看个人播放列表。" : "填写自建 Kikoeru 地址后即可浏览目录、查看封面和播放音声。")}
        icon={error ? "warning" : "connection"}
        onAction={onRetry}
        title={`连接 ${sourceName} 作品库`}
      />
    );
  }

  if (status === "error") {
    return (
      <ResultState
        actionLabel="重新加载"
        description={error || `无法从 ${sourceName} 获取作品，请检查连接后重试。`}
        icon="warning"
        onAction={onRetry}
        title="作品库加载失败"
      />
    );
  }

  if (works.length === 0) {
    if (emptyState) return <ResultState icon="empty" {...emptyState} />;
    if (subtitlesOnly) return <ResultState
      icon="empty" title="没有符合条件的带字幕作品"
      description={searchQuery.trim() || hasTagFilter
        ? "取消「仅看字幕」可保留其他筛选条件。" : "取消「仅看字幕」可查看全部作品。"}
      actionLabel="取消仅看字幕" onAction={onClearSubtitles}
    />;
    return (
      <ResultState
        description={searchQuery.trim() || hasTagFilter ? "换一个关键词或清除筛选条件后再试。" : `${sourceName} 暂时没有可显示的作品。`}
        icon="empty"
        title={searchQuery.trim() || hasTagFilter ? "没有找到匹配的作品" : "作品库还是空的"}
      />
    );
  }

  return (
    <CatalogGrid className="fs-work-grid fs-grid" items={works} restore={restore}>
      {(work, index, total) => (
        <WorkCard
          position={total ? index + 1 : undefined}
          total={total ? Math.max(total, totalCount) : undefined}
          eagerCover={index < 8}
          hideBadges={hideBadges}
          playing={playingId === work.id}
          preparing={pendingPlayId === work.id}
          onQuickPlay={onQuickPlay && quickPlay}
          key={work.id}
          onOpenDetails={stableOpenDetails}
          work={work}
          summarizeWork={summarizeWork}
        />
      )}
    </CatalogGrid>
  );
}

const WorkCard = memo(function WorkCard({
  position,
  total,
  eagerCover,
  hideBadges,
  playing,
  preparing,
  onQuickPlay,
  onOpenDetails,
  work: card,
  summarizeWork,
}: {
  position?: number;
  total?: number;
  eagerCover: boolean;
  hideBadges: boolean;
  playing: boolean;
  preparing: boolean;
  onQuickPlay?: (work: LibraryWorkSummary) => void;
  onOpenDetails: (work: LibraryWorkSummary) => void;
  work: LibraryWorkSummary;
  summarizeWork?: KikoeruLibraryViewProps["summarizeWork"];
}) {
  // History and file counts change during playback. Join them only for
  // mounted cards, without rebuilding a second copy of the entire feed.
  const work = useMemo(() => summarizeWork?.(card) ?? card, [card, summarizeWork]);
  const mediaSummaryId = useId();
  const cached = useOfflineCard(work.id);
  const title = work.title?.trim() || work.rjCode || work.externalId || "未命名作品";
  const circle = firstText(work.metadataJson?.circle, work.metadataJson?.maker, work.metadataJson?.brand, work.creator) ?? "未知社团";

  return (
    <article className="fs-work-card" aria-posinset={position} aria-setsize={total}
      data-context-menu="作品操作" data-context-copy={title} data-context-copy-label="复制标题">
      <button
        aria-label={`选择作品 ${title}`}
        aria-describedby={mediaSummaryId}
        className="fs-work-card-button" data-context-action="details"
        data-work-id={work.id}
        onClick={() => onOpenDetails(work)}
        title={window.dlsitePlayer?.isTauri ? undefined : "查看作品详情"}
        type="button"
      >
        <span className="fs-cover-frame">
          <CoverImage eager={eagerCover} className="fs-work-cover" title={title} url={kikoeruImageUrl(work.id, work.coverPath ?? "")} />
          {!hideBadges && <WorkCoverBadges work={work} />}
          {work.hasSubtitles ? (
            <span className="fs-caption-badge" title={window.dlsitePlayer?.isTauri ? undefined : "有字幕"}>
              <ClosedCaptioning aria-hidden="true" size={17} weight="fill" />
            </span>
          ) : null}
        </span>
        <span className="fs-work-card-copy">
          <strong title={title}>{cached && <OfflineCardBadge />}{title}</strong>
          <small title={circle}>{circle}</small>
          <span hidden id={mediaSummaryId}>
            {work.mediaCountsKnown === false ? "音轨数待加载" : `${work.audioCount} 音频`}
            {work.videoCount > 0 ? ` · ${work.videoCount} 视频` : ""}
            {work.hasSubtitles ? " · 有字幕" : " · 无字幕"}
            {cached && " · 有缓存"}
          </span>
        </span>
      </button>
      <FavoriteButton work={work} />
      <AsmrPlaylistButton placement="card" work={work} />
      {onQuickPlay && (
        <button type="button" className="fs-quick-play" data-context-action={playing ? "pause" : "play"} aria-busy={preparing || undefined}
          aria-label={`${preparing ? "取消准备播放" : playing ? "暂停作品" : "播放作品"} ${title}`}
          title={preparing ? "正在准备播放，点击取消" : window.dlsitePlayer?.isTauri ? undefined : playing ? "暂停" : "播放"} onClick={() => onQuickPlay(work)}>
          {preparing ? <SpinnerGap className="fs-spin" aria-hidden="true" size={18} /> : playing ? <Pause size={18} weight="fill" /> : <Play size={18} weight="fill" />}
        </button>
      )}
    </article>
  );
});

function CoverImage({ className, title, url, eager }: { eager: boolean; className: string; title: string; url: string | null }) {
  return <CardArtwork alt={`${title} 封面`} className={className} eager={eager} url={url || fallbackCover} />;
}

function ResultState({
  actionLabel,
  description,
  icon,
  onAction,
  title,
}: {
  actionLabel?: string;
  description: string;
  icon: "empty" | "warning" | "connection";
  onAction?: () => void;
  title: string;
}) {
  return (
    <div className="fs-result-state" role={icon === "warning" ? "alert" : "status"}>
      {icon === "connection" ? (
        <img className="library-connection-art" alt="" src={connectionArt} />
      ) : icon === "warning" ? (
        <WarningCircle aria-hidden="true" size={35} weight="duotone" />
      ) : (
        <MusicNotes aria-hidden="true" size={35} weight="duotone" />
      )}
      {icon === "connection" ? <h2>{title}</h2> : <strong>{title}</strong>}
      <p>{description}</p>
      {actionLabel && onAction ? (
        <button onClick={onAction} type="button">
          <ArrowsClockwise aria-hidden="true" size={16} weight="bold" />
          {actionLabel}
        </button>
      ) : null}
    </div>
  );
}

function FocusedPagination({
  currentPage,
  onPageChange,
  totalPages,
}: {
  currentPage: number;
  onPageChange?: (page: number) => void;
  totalPages: number;
}) {
  if (totalPages <= 1) return null;
  const pages = pageNumbers(currentPage, totalPages);

  return (
    <nav className="fs-pagination" aria-label="作品分页">
      <button
        aria-label="上一页"
        disabled={currentPage <= 1}
        onClick={() => onPageChange?.(currentPage - 1)}
        type="button"
      >
        <ArrowLeft aria-hidden="true" size={17} weight="bold" />
      </button>
      {pages.map((page, index) => page === "ellipsis" ? (
        <span aria-hidden="true" className="fs-page-ellipsis" key={`ellipsis-${index}`}>…</span>
      ) : (
        <button
          aria-current={page === currentPage ? "page" : undefined}
          className={page === currentPage ? "fs-active" : ""}
          key={page}
          onClick={() => onPageChange?.(page)}
          type="button"
        >
          {page}
        </button>
      ))}
      <button
        aria-label="下一页"
        disabled={currentPage >= totalPages}
        onClick={() => onPageChange?.(currentPage + 1)}
        type="button"
      >
        <ArrowRight aria-hidden="true" size={17} weight="bold" />
      </button>
    </nav>
  );
}

function inferConnectionStatus(root: LibraryRootSummary | null): KikoeruConnectionStatus {
  return root?.status === "available" ? "online" : "offline";
}

function firstText(...values: unknown[]): string | null {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
    if (isRecord(value)) {
      const nested = firstText(value.name, value.title, value.label);
      if (nested) return nested;
    }
  }
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function formatInteger(value: number): string {
  return new Intl.NumberFormat("zh-CN").format(Math.max(0, value));
}

function pageNumbers(currentPage: number, totalPages: number): Array<number | "ellipsis"> {
  if (totalPages <= 7) return Array.from({ length: totalPages }, (_, index) => index + 1);
  const pages: Array<number | "ellipsis"> = [1];
  if (currentPage > 3) pages.push("ellipsis");
  const start = Math.max(2, currentPage - 1);
  const end = Math.min(totalPages - 1, currentPage + 1);
  for (let page = start; page <= end; page += 1) pages.push(page);
  if (currentPage < totalPages - 2) pages.push("ellipsis");
  pages.push(totalPages);
  return pages;
}
