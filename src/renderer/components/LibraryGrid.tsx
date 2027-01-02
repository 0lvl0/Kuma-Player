import { useLibraryPageSize } from "../hooks/useLibraryPageSize";
import { useHideCoverBadges } from "../hooks/useCompactMobileLayout";
import { createLibraryPositions, useLibraryPositions } from "../hooks/useLibraryPositions";
import { librarySearchKey, type SearchMatches } from "../hooks/useLibrarySearch";
import { readPreference, rememberPreference } from "../uiPreferences";
import { type ReactNode, startTransition, useEffect, useMemo, useRef, useState, type RefObject } from "react";
import { useWorkAction } from "../hooks/useWorkAction";
import type { RecentManager } from "../hooks/useRecentPlayback";
import { catalogSelection, useCatalogSnapshot, type CatalogPosition } from "../hooks/useCatalogSnapshot";
import { ScrollFeedEnd } from "../hooks/useScrollFeed";
import libraryArt from "../assets/kuma-cloud-library.webp";
import { ArrowsClockwise, ClockCounterClockwise, FolderOpen, Heart, MagnifyingGlass, Playlist, Plus, X } from "@phosphor-icons/react";
import { LibraryPageHeader, LibrarySearch } from "./LibraryPageHeader";
import { LibraryPlaceholder } from "./LibraryPlaceholder";
import { CatalogGrid } from "./CatalogGrid";
import { Pagination } from "./Pagination";
import { WorkCard } from "./WorkCard";
import type { CollectionSummary, WorkSummary } from "./types";
import { isWorkMetadataPending, normalizeWorkMetadata } from "./workMetadata";
import type { LibraryRootSummary } from "../../shared/types";
import "./library-grid.css";

export { createLibraryPositions };

const emptyCollectionIds: number[] = [];
const emptyCollections: CollectionSummary[] = [];
const emptyRoots: LibraryRootSummary[] = [];

const metadataFilterStorageKey = "library.metadataFilter";
type SortMode = "title-asc" | "rj-desc" | "rj-asc" | "media-desc";
type MetadataFilter = "all" | "synced" | "missing";
type FacetKind = "tag" | "circle" | "voice";
type LibraryMode = "library" | "dlsite" | "kikoeru" | "recent" | "favorites" | "offline";

const pageTitles: Record<LibraryMode, string> = {
  library: "本地文件夹",
  dlsite: "DLsite",
  kikoeru: "Kikoeru",
  recent: "最近播放",
  favorites: "我喜欢的",
  offline: "本地缓存",
};

interface MetadataFacet {
  value: string;
  count: number;
}

interface MetadataFacets {
  tags: MetadataFacet[];
  circles: MetadataFacet[];
  voices: MetadataFacet[];
}

interface MetadataStatusCounts {
  all: number;
  synced: number;
  missing: number;
}

interface PathTreeNode {
  label: string;
  path: string;
  count: number;
  children: PathTreeNode[];
  workIds: Set<string>;
}

function sortModeStorageKey(mode: LibraryMode): string {
  return `library.sortMode.${mode}`;
}

function isValidSortMode(value: string | null, mode: LibraryMode): value is SortMode {
  if (value === "title-asc" || value === "media-desc") return true;
  return mode === "dlsite" && (value === "rj-desc" || value === "rj-asc");
}

function readSortMode(mode: LibraryMode): SortMode {
  const stored = readPreference(sortModeStorageKey(mode));
  return isValidSortMode(stored, mode) ? stored : "title-asc";
}

function readMetadataFilter(): MetadataFilter {
  const stored = readPreference(metadataFilterStorageKey);
  return stored === "all" || stored === "synced" || stored === "missing" ? stored : "all";
}

interface LibraryGridProps {
  switcher?: ReactNode;
  works: WorkSummary[];
  positions?: ReturnType<typeof createLibraryPositions>;
  onBack?: () => void;
  offline?: {
    summary: string;
    empty: ReactNode;
    status: ReactNode;
    footer: (work: WorkSummary, manage: () => void) => ReactNode;
    onManage: (work: WorkSummary) => void;
  };
  returnPosition?: RefObject<CatalogPosition | null>;
  mode?: LibraryMode;
  recentEmpty?: ReactNode;
  recentManager?: RecentManager;
  loading?: boolean;
  isScanning?: boolean;
  canControlScan?: boolean;
  isScanPaused?: boolean;
  libraryRoot?: string | null;
  libraryRoots?: LibraryRootSummary[];
  scanMessage?: string | null;
  collectionMessage?: string | null;
  refreshingCollection?: boolean;
  onAddLibrary?: () => void;
  onRescan?: () => void;
  onRescanRoot?: (root: LibraryRootSummary) => void;
  onReconnectRoot?: (root: LibraryRootSummary) => void;
  onClearRootIndex?: (root: LibraryRootSummary) => void;
  onClearPendingMetadataWorks?: (count: number) => void;
  pendingMetadataWorkCount?: number;
  isClearingPendingMetadata?: boolean;
  reconnectingRootId?: number | null;
  onScanPause?: () => void;
  onScanResume?: () => void;
  onScanStop?: () => void;
  onSelectWork: (work: WorkSummary) => void;
  collections?: CollectionSummary[];
  activeCollectionId?: number | null;
  onManageCollection?: (collection: CollectionSummary) => void;
  onAddToCollection?: (collectionId: number, work: WorkSummary) => void;
  onRemoveFromCollection?: (collectionId: number, work: WorkSummary) => void;
  onAddAllToCollection?: (collectionId: number, works: WorkSummary[]) => void | Promise<void>;
  searchQuery: string;
  searchMatches?: SearchMatches;
  searchingFiles?: boolean;
  searchFailed?: boolean;
  onSearchQueryChange: (query: string) => void;
}

export function LibraryGrid({
  switcher,
  works,
  positions: sharedPositions,
  onBack,
  offline,
  mode = "library",
  recentEmpty,
  recentManager,
  loading = false,
  isScanning = false,
  canControlScan = isScanning,
  isScanPaused = false,
  libraryRoot = null,
  libraryRoots = emptyRoots,
  scanMessage = null,
  collectionMessage = null,
  refreshingCollection = false,
  onAddLibrary,
  onRescan,
  onRescanRoot,
  onReconnectRoot,
  onClearRootIndex,
  onClearPendingMetadataWorks,
  pendingMetadataWorkCount,
  isClearingPendingMetadata = false,
  reconnectingRootId = null,
  onScanPause,
  onScanResume,
  onScanStop,
  onSelectWork,
  collections = emptyCollections,
  activeCollectionId = null,
  onManageCollection,
  onAddToCollection,
  onRemoveFromCollection,
  onAddAllToCollection,
  searchQuery,
  searchMatches,
  searchingFiles,
  searchFailed,
  onSearchQueryChange,
  returnPosition,
}: LibraryGridProps) {
  const [positions] = useState(() => sharedPositions ?? createLibraryPositions());
  const pageSize = useLibraryPageSize();
  const continuous = !!window.dlsitePlayer?.isTauri;
  // Read the right mode's preference before restoring its page. Waiting for
  // an effect would briefly mount (and measure) the previous mode's order.
  const [sortModes, setSortModes] = useState<Partial<Record<LibraryMode, SortMode>>>({});
  const sortMode = useMemo(() => sortModes[mode] ?? readSortMode(mode), [sortModes, mode]);
  // A search-specific override must not replace the saved library order.
  const [searchSort, setSearchSort] = useState<SortMode | "relevance">("relevance");
  const order = searchMatches ? searchSort : sortMode;
  useEffect(() => setSearchSort("relevance"), [mode, activeCollectionId, !!searchMatches]);
  const mobile = !!window.dlsitePlayer?.isMobile;
  const isDlsiteMode = mode === "dlsite" || mode === "kikoeru";
  const [savedMetadataFilter, setMetadataFilter] = useState(readMetadataFilter);
  const metadataFilter = isDlsiteMode ? savedMetadataFilter : "all";
  const offlineRoots = useMemo(
    () => libraryRoots.filter((root) => root.status === "unreachable"),
    [libraryRoots],
  );
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const favorites = mode === "favorites";
  const isTimeline = mode === "recent" || favorites || mode === "offline";
  const source = useMemo(() => {
    if (isTimeline || activeCollectionId !== null) return null;
    const roots = libraryRoots.filter(root => root.status !== "removed")
      .map(root => [root.id, root.path] as const).sort((a, b) => a[0] - b[0]);
    return roots.length ? JSON.stringify(roots) : libraryRoot ?? "";
  }, [activeCollectionId, isTimeline, libraryRoot, libraryRoots]);
  const [folder, setFolder] = useState(() => source !== null && returnPosition?.current?.path
    ? { source, path: returnPosition.current.path } : positions.folder);
  // Timelines and collections span folders. Keep the library selection for
  // when the same sources are shown again, without filtering those views.
  const selectedPath = !mobile && !isDlsiteMode && folder && folder.source === source ? folder.path : null;
  const setSelectedPath = (path: string | null) => {
    if (source === null) return;
    const selection = path ? { source, path } : null;
    positions.folder = selection;
    setFolder(selection);
  };
  const localPathTree = useMemo(
    () => mobile || isDlsiteMode || isTimeline ? [] : buildPathTree(libraryRoots, works),
    [mobile, isDlsiteMode, isTimeline, libraryRoots, works],
  );

  const displayedWorks = useMemo(() => {
    if (isTimeline && !searchMatches) return works;
    const filtered = works.filter((work) => {
      if (isTimeline) return true;
      if (!isDlsiteMode) {
        return selectedPath ? workBelongsToPath(work, selectedPath) : true;
      }
      if (metadataFilter === "synced") return Boolean(work.metadataJson);
      if (metadataFilter === "missing") return work.sourceType !== "kikoeru" && Boolean(work.rjCode) && !work.metadataJson;
      return true;
    });

    return filtered.sort((a, b) => {
      if (order !== "relevance") return compareWorks(a, b, order);
      const left = searchMatches!.get(a.id)!;
      const right = searchMatches!.get(b.id)!;
      // Stable ties retain playback/favorite order, or the user's library sort.
      return Number(right.exactCode) - Number(left.exactCode) || right.score - left.score
        || (isTimeline ? 0 : compareWorks(a, b, sortMode));
    });
  }, [isDlsiteMode, isTimeline, metadataFilter, selectedPath, sortMode, order, searchMatches, works]);

  const metadataFacets = useMemo(() => buildMetadataFacets(isDlsiteMode ? works : []), [works, isDlsiteMode]);
  const clearablePendingCount = useMemo(() => pendingMetadataWorkCount
    ?? (onClearPendingMetadataWorks ? countMetadataStatuses(works).missing : 0),
    [works, pendingMetadataWorkCount, onClearPendingMetadataWorks]);
  const hasMetadataFacets = isDlsiteMode &&
    (metadataFacets.tags.length > 0 || metadataFacets.circles.length > 0 || metadataFacets.voices.length > 0);

  // collectionIds is rebuilt per card on every render otherwise, which defeats WorkCard's memo
  // and re-renders every card on each App-level state tick (e.g. playback time updates).
  const collectionIdsByWorkId = useMemo(() => {
    const map = new Map<string, number[]>();
    for (const collection of collections) {
      for (const workId of collection.workIds) {
        const ids = map.get(workId);
        if (ids) ids.push(collection.id);
        else map.set(workId, [collection.id]);
      }
    }
    return map;
  }, [collections]);

  const editing = recentManager?.editing;
  const [checked, setChecked] = useState(() => new Set<string>());
  useEffect(() => setChecked(current => current.size ? new Set() : current), [editing, searchQuery]);
  const selection = useMemo(() => {
    if (!editing) return undefined;
    if (!checked.size) return checked;
    return new Set(works.filter(work => checked.has(work.id)).map(work => work.id));
  }, [editing, checked, works]);
  const toggle = useWorkAction(work => {
    setChecked(current => {
      const next = new Set(current);
      if (!next.delete(work.id)) next.add(work.id);
      return next;
    });
  });
  const feedKey = useMemo(() => JSON.stringify([mode, source, activeCollectionId, selectedPath, metadataFilter,
    librarySearchKey(searchQuery), isTimeline ? null : order, pageSize]),
    [mode, source, activeCollectionId, selectedPath, metadataFilter, searchQuery, isTimeline, order, pageSize]);
  const { currentPage, totalPages, visibleWorks, gridKey, restore, setPage } = useLibraryPositions({
    positions, list: viewportRef, key: feedKey, items: displayedWorks, pageSize, continuous, mobile, returnPosition,
    pending: !!searchingFiles || loading || (source !== null ? isScanning : mode !== "recent" && refreshingCollection),
  });
  useCatalogSnapshot(viewportRef, ".work-card-main", returnPosition, visibleWorks, selectedPath);
  const savePosition = useWorkAction(work => {
    if (returnPosition) returnPosition.current = {
      ...catalogSelection(viewportRef, work.id, visibleWorks.findIndex(item => item.id === work.id)), path: selectedPath,
      loadedCount: continuous ? visibleWorks.length : undefined,
    };
  });
  const selectWork = useWorkAction(work => {
    savePosition(work);
    onSelectWork(work);
  });
  const manageOffline = useWorkAction(work => {
    savePosition(work);
    offline?.onManage(work);
  });
  const footer = offline?.footer;

  useEffect(() => {
    if (!loading && !isScanning && !searchMatches && selectedPath && !pathExistsInTree(localPathTree, selectedPath)) {
      setSelectedPath(null);
    }
  }, [localPathTree, selectedPath, searchMatches, loading, isScanning]);

  const compactTrack = useHideCoverBadges();
  // Playback ticks should not walk a long feed of already mounted cards.
  const grid = useMemo(() => {
    const repeated = new Map<string, boolean>();
    for (const work of visibleWorks) {
      const title = displayTitle(work).trim();
      repeated.set(title, repeated.has(title));
    }
    const renderCard = (work: WorkSummary, index: number) => {
      const card = <WorkCard
        keepCover={visibleWorks.length <= 24}
        eagerCover={index < 8}
        activeCollectionId={activeCollectionId}
        collectionIds={collectionIdsByWorkId.get(work.id) ?? emptyCollectionIds}
        collections={collections}
        key={work.id}
        onAddToCollection={onAddToCollection}
        onMetadataFilter={onSearchQueryChange}
        onRemoveFromCollection={onRemoveFromCollection}
        onSelect={selection ? toggle : selectWork}
        checked={selection?.has(work.id)}
        recent={mode === "recent"}
        showProgress={mode === "recent" || mode === "offline"}
        footer={footer?.(work, () => manageOffline(work))}
        matchedAudio={searchMatches?.get(work.id)?.audio}
        compactTrack={compactTrack}
        distinguishSource={repeated.get(displayTitle(work).trim())}
        work={work}
      />;
      // CatalogGrid measures its immediate child. Include both the cover
      // button and the metadata below it when calculating a mobile row.
      return continuous && mobile
        ? <div className="library-feed-item" data-work-index={index} key={work.id}>{card}</div>
        : card;
    };
    return continuous && mobile
      ? <CatalogGrid key={gridKey} className="work-grid" items={visibleWorks} restore={restore}>
          {renderCard}
        </CatalogGrid>
      : <div className="work-grid-viewport">
          <div className="work-grid">{visibleWorks.map(renderCard)}</div>
        </div>;
  }, [activeCollectionId, collectionIdsByWorkId, collections, compactTrack, continuous, gridKey, mobile, mode, onAddToCollection,
    onRemoveFromCollection, onSearchQueryChange, restore, selectWork, selection, toggle, visibleWorks, searchMatches, footer, manageOffline]);

  const handlePageChange = (page: number) => {
    setPage(page);
    if (viewportRef.current) viewportRef.current.scrollTop = 0;
  };

  const handleSortModeChange = (nextSortMode: SortMode | "relevance") => {
    if (searchMatches) return setSearchSort(nextSortMode);
    if (nextSortMode === "relevance") return;
    setSortModes(previous => ({ ...previous, [mode]: nextSortMode }));
    rememberPreference(sortModeStorageKey(mode), nextSortMode);
  };

  const handleMetadataFilterChange = (nextMetadataFilter: MetadataFilter) => {
    setMetadataFilter(nextMetadataFilter);
    rememberPreference(metadataFilterStorageKey, nextMetadataFilter);
  };

  const activeCollection = collections.find((collection) => collection.id === activeCollectionId);
  const title = activeCollection?.name ?? ((switcher || mobile) && mode === "library" ? "本机文件" : pageTitles[mode]);
  const hasFilter = Boolean(searchQuery.trim() || selectedPath || metadataFilter !== "all");
  const pending = (((mobile || offline) && loading) || searchingFiles) && !works.length;
  const firstImport = mode === "library" && !activeCollection && !hasFilter && !isScanning
    && !works.length && libraryRoots.length === 0;
  const EmptyIcon = hasFilter ? MagnifyingGlass : favorites ? Heart : isTimeline ? ClockCounterClockwise : Playlist;
  const showStart = mode === "recent" && !hasFilter && !works.length && !!recentEmpty;
  let emptyMessage = libraryRoot
    ? "未发现作品，请确认资料库目录内有音声文件。"
    : "添加本地音声资料库目录后，作品会自动识别并显示在这里。";
  if (mobile) emptyMessage = libraryRoots.some(r => r.imported && r.status === "removed")
    ? "在「来源」中恢复已隐藏的作品，或导入新文件。" : "从本机导入音频或视频，随时离线播放。";
  if (hasFilter) emptyMessage = "没有匹配的作品。";
  else if (favorites) emptyMessage = collectionMessage ?? "点击作品封面左上角的爱心，就能把作品收藏到这里。";
  else if (isTimeline) emptyMessage = "暂无最近播放。播放一部当前可用的作品后会出现在这里。";
  else if (activeCollection) emptyMessage = collectionMessage ?? "这个列表还没有作品。";

  return (
    <section aria-label={isTimeline ? title : "作品库"} className="local-library-page catalog-page" data-library-mode={mode}
      onKeyDown={event => {
        if (editing && event.key === "Escape" && !event.nativeEvent.isComposing && !event.defaultPrevented) {
          event.preventDefault();
          recentManager?.setEditing(false);
        }
      }}>
      <LibraryPageHeader
        switcher={switcher}
        key={`${mode}:${activeCollectionId}`}
        title={title}
        searchList={viewportRef}
        onBack={onBack}
        backLabel={activeCollection ? "返回自建列表" : undefined}
        meta={selection ? <span role="status">已选 {selection.size} 部</span> : !showStart && !pending && (
          <>
            <span>{displayedWorks.length} {hasFilter ? "部匹配作品" : "部作品"}{offline && !hasFilter && offline.summary}</span>
            {searchingFiles ? <span role="status">正在搜索文件…</span>
              : isTimeline && searchMatches ? <span>按相关度排列</span>
              : favorites ? <span>按收藏时间排列</span> : mode === "recent" ? <span>按最后播放时间排列</span> : null}
          </>
        )}
        notice={offline?.status}
        actions={mode === "recent" ? null : favorites || offline ? (
          <button className="library-header-action" disabled={refreshingCollection} onClick={onRescan} type="button">
            <ArrowsClockwise aria-hidden="true" className={refreshingCollection ? "fs-spin" : undefined} size={16} />
            刷新
          </button>
        ) : (
          <>
            {mobile && !activeCollection && !firstImport && <button type="button" className="library-header-action" aria-label="导入"
              onClick={onAddLibrary} disabled={isScanning || isClearingPendingMetadata || reconnectingRootId !== null}>
              <Plus aria-hidden="true" size={20} />导入
            </button>}
            {!activeCollection && (!mobile || libraryRoots.length > 0) && <LibrarySourcePanel
              isScanning={isScanning || isClearingPendingMetadata}
              onAddLibrary={onAddLibrary}
              onClearRootIndex={onClearRootIndex}
              onReconnectRoot={onReconnectRoot}
              onRescanRoot={onRescanRoot}
              reconnectingRootId={reconnectingRootId}
              roots={libraryRoots.filter((root) => root.status !== "removed" || (mobile && root.imported))}
            />}
            {activeCollection && onManageCollection ? (
              <button className="library-header-action" disabled={refreshingCollection}
                onClick={() => onManageCollection(activeCollection)} type="button">
                <Playlist aria-hidden="true" size={16} />
                管理列表
              </button>
            ) : null}
            {!firstImport && (!mobile || activeCollection) && <button
              className="library-header-action"
              disabled={isScanning || isClearingPendingMetadata || refreshingCollection}
              title={activeCollection ? "刷新列表及作品资料" : "重新扫描全部本地来源"}
              onClick={onRescan}
              type="button"
            >
              <ArrowsClockwise aria-hidden="true" size={16} />
              {refreshingCollection && activeCollection ? "刷新中…" : "刷新"}
            </button>}
            {canControlScan ? (
              <button className="library-header-action" onClick={isScanPaused ? onScanResume : onScanPause} type="button">
                {isScanPaused ? "继续" : "暂停"}
              </button>
            ) : null}
            {canControlScan && onScanStop ? (
              <button className="library-header-action" onClick={onScanStop} type="button">停止</button>
            ) : null}
            {collections.length > 0 && onAddAllToCollection && displayedWorks.length > 0 ? (
              <BatchAddToCollectionButton
                key={feedKey}
                collections={collections}
                displayedWorks={displayedWorks}
                onAddAllToCollection={onAddAllToCollection}
              />
            ) : null}
            {onClearPendingMetadataWorks && clearablePendingCount > 0 ? (
              <button
                aria-label={`清除待同步作品（${clearablePendingCount}）`}
                className="library-header-action clear-pending-metadata-button"
                disabled={isScanning || isClearingPendingMetadata}
                onClick={() => onClearPendingMetadataWorks(clearablePendingCount)}
                title="仅清除资料库索引，不删除磁盘或 NAS 上的文件"
                type="button"
              >
                {isClearingPendingMetadata ? "清除中..." : "清除待同步作品"}
                <span>{clearablePendingCount}</span>
              </button>
            ) : null}
          </>
        )}
        search={!firstImport && !showStart && (!offline || hasFilter || works.length > 0) && <>
          <LibrarySearch
            label="搜索作品"
            placeholder="搜作品、声优、标签或音轨，空格分词"
            value={searchQuery}
            onChange={onSearchQueryChange}
          />
          {recentManager && (editing || works.length > 0) &&
            <div className="library-header-actions recent-actions">
              {selection && <button type="button" className="library-header-action recent-remove"
                disabled={!selection.size} onClick={() => recentManager.remove(selection)}>移除</button>}
              <button type="button" className="library-header-action recent-manage"
                onClick={() => recentManager.setEditing(!editing)}>{editing ? "取消" : "管理"}</button>
            </div>}
        </>}
        controls={!firstImport && !isTimeline && (
          <select
            aria-label="排序"
            title="排序"
            onChange={(event) => handleSortModeChange(event.target.value as SortMode | "relevance")}
            value={order}
          >
            {searchMatches && <option value="relevance">相关度</option>}
            {isDlsiteMode ? <option value="rj-desc">RJ号降序</option> : null}
            {isDlsiteMode ? <option value="rj-asc">RJ号升序</option> : null}
            <option value="title-asc">标题升序</option>
            <option value="media-desc">媒体数量</option>
          </select>
        )}
      />
      <div className="local-library-body" ref={viewportRef}>
        {searchFailed && <div className="library-status" role="alert">无法搜索文件索引，部分作品可能未显示。</div>}
        {!isTimeline && offlineRoots.length > 0 ? (
          <div className="offline-source-notice" role="status">
            <span>
              {offlineRoots.length === 1
                ? `${offlineRoots[0].name} 当前离线，仍显示上次保存的 ${offlineRoots[0].workCount} 个作品。`
                : `${offlineRoots.length} 个来源当前离线，仍显示上次保存的作品索引。`}
            </span>
            <button
              disabled={reconnectingRootId !== null || isScanning}
              onClick={() => onReconnectRoot?.(offlineRoots[0])}
              type="button"
            >
              {reconnectingRootId === offlineRoots[0].id ? "正在连接..." : "连接 NAS"}
            </button>
          </div>
        ) : null}
        {!isDlsiteMode && !isTimeline && localPathTree.length > 0 ? (
          <PathTreeFilter
            nodes={localPathTree}
            selectedPath={selectedPath}
            totalCount={works.length}
            onSelect={setSelectedPath}
          />
        ) : null}
        {!isTimeline && scanMessage ? <div className="library-status"><span>{scanMessage}</span></div> : null}
        {collectionMessage && (displayedWorks.length > 0 || hasFilter) ? (
          <div className="library-status" role="status">{collectionMessage}</div>
        ) : null}
        {!isTimeline && isScanning ? (
          <div aria-label={mobile ? "本机文件处理进度" : "资料库扫描进度"} aria-valuetext={scanMessage ?? undefined}
            className="scan-progress" role="progressbar">
            <span style={isScanPaused ? { animationPlayState: "paused" } : undefined} />
          </div>
        ) : null}
        {hasMetadataFacets ? (
          <div aria-label="元数据快捷筛选" className="metadata-facets">
            <FacetGroup
              ariaPrefix="按热门标签筛选"
              facets={metadataFacets.tags}
              kind="tag"
              onSelect={onSearchQueryChange}
              title="热门标签"
            />
            <FacetGroup
              ariaPrefix="按社团筛选"
              facets={metadataFacets.circles}
              kind="circle"
              onSelect={onSearchQueryChange}
              title="社团"
            />
            <FacetGroup
              ariaPrefix="按声优筛选"
              facets={metadataFacets.voices}
              kind="voice"
              onSelect={onSearchQueryChange}
              title="声优"
            />
          </div>
        ) : null}
        {showStart ? recentEmpty : pending ? <LibraryPlaceholder label={searchingFiles ? "正在搜索文件…" : "正在读取作品…"} />
          : offline && !hasFilter && !displayedWorks.length ? offline.empty
          : displayedWorks.length === 0 && (!isScanning || isTimeline) ? (
          <div className="empty-state">
            {firstImport ? (
              <>
                <img alt="" src={libraryArt} />
                <h2>开始整理你的音声</h2>
              </>
            ) : <EmptyIcon aria-hidden="true" size={40} weight="duotone" />}
            <p>{emptyMessage}</p>
            {activeCollection && !hasFilter && !collectionMessage && <small>在{mobile ? "" : "本机文件或"}最近播放中，点击作品旁的列表图标即可添加。</small>}
            {!isTimeline && !activeCollection && !hasFilter && onAddLibrary && (
              <button type="button" onClick={onAddLibrary} disabled={isClearingPendingMetadata || reconnectingRootId !== null}>
                <FolderOpen aria-hidden="true" size={18} />{mobile ? "导入" : "添加文件夹"}
              </button>
            )}
            {hasFilter && <button type="button" onClick={() => {
              onSearchQueryChange("");
              setSelectedPath(null);
              if (isDlsiteMode) handleMetadataFilterChange("all");
            }}>清除筛选</button>}
          </div>
        ) : (
          <>
            {grid}
            {continuous ? visibleWorks.length > 0 && <ScrollFeedEnd loaded={visibleWorks.length} feed={{
              resetKey: feedKey,
              hasMore: currentPage < totalPages,
              loading: false,
              error: null,
              loadMore: () => startTransition(() => setPage(currentPage + 1)),
            }} /> : <Pagination
              currentPage={currentPage}
              totalPages={totalPages}
              onPageChange={handlePageChange}
            />}
          </>
        )}
      </div>
    </section>
  );
}

function PathTreeFilter({
  nodes,
  selectedPath,
  totalCount,
  onSelect,
}: {
  nodes: PathTreeNode[];
  selectedPath: string | null;
  totalCount: number;
  onSelect: (path: string | null) => void;
}) {
  return (
    <div aria-label="本地路径筛选" className="path-tree-filter" role="tree">
      <button
        aria-label="显示全部本地路径"
        aria-pressed={selectedPath === null}
        className={selectedPath === null ? "active" : ""}
        onClick={() => onSelect(null)}
        type="button"
      >
        全部
        {" "}
        <strong>{totalCount}</strong>
      </button>
      {nodes.map((node) => (
        <PathTreeNodeButton
          key={node.path}
          node={node}
          selectedPath={selectedPath}
          onSelect={onSelect}
        />
      ))}
    </div>
  );
}

function PathTreeNodeButton({
  node,
  selectedPath,
  onSelect,
  depth = 0,
}: {
  node: PathTreeNode;
  selectedPath: string | null;
  onSelect: (path: string) => void;
  depth?: number;
}) {
  return (
    <>
      <button
        aria-label={`筛选目录 ${node.label}`}
        aria-pressed={selectedPath === node.path}
        className={selectedPath === node.path ? "active" : ""}
        onClick={() => onSelect(node.path)}
        style={{ paddingLeft: `${8 + depth * 18}px` }}
        type="button"
      >
        <span>{node.label}</span>
        {" "}
        <strong>{node.count}</strong>
      </button>
      {node.children.map((child) => (
        <PathTreeNodeButton
          depth={depth + 1}
          key={child.path}
          node={child}
          selectedPath={selectedPath}
          onSelect={onSelect}
        />
      ))}
    </>
  );
}

function useLibraryMenu<T = boolean>() {
  const [open, setOpen] = useState<T | false>(false);
  const menu = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const outside = (event: Event) => {
      if (event.target instanceof Node && !menu.current?.contains(event.target)) setOpen(false);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      event.preventDefault();
      setOpen(false);
      menu.current?.querySelector("button")?.focus({ preventScroll: true });
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("focusin", outside);
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("focusin", outside);
      document.removeEventListener("keydown", escape);
    };
  }, [open]);
  return { open, setOpen, menu };
}

function LibrarySourcePanel({
  isScanning,
  onAddLibrary,
  onClearRootIndex,
  onReconnectRoot,
  onRescanRoot,
  reconnectingRootId,
  roots,
}: {
  isScanning: boolean;
  onAddLibrary?: () => void;
  onClearRootIndex?: (root: LibraryRootSummary) => void;
  onReconnectRoot?: (root: LibraryRootSummary) => void;
  onRescanRoot?: (root: LibraryRootSummary) => void;
  reconnectingRootId?: number | null;
  roots: LibraryRootSummary[];
}) {
  const { open, setOpen, menu } = useLibraryMenu();

  return (
    <div ref={menu} className="source-panel-wrapper">
      <button
        aria-expanded={open}
        className="library-header-action"
        onClick={() => setOpen(!open)}
        type="button"
      >
        <FolderOpen aria-hidden="true" size={16} />
        来源 ({roots.length})
      </button>
      {open ? (
        <div className="source-panel-popup" data-back-popover>
          <div className="source-panel-header">
            <strong>资料库来源</strong>
            <button
              aria-label="添加来源"
              disabled={isScanning || reconnectingRootId !== null}
              onClick={() => { onAddLibrary?.(); setOpen(false); }}
              type="button"
            >
              <Plus aria-hidden="true" size={16} />
            </button>
          </div>
          {roots.length === 0 ? (
            <p className="source-panel-empty">暂无来源</p>
          ) : (
            <ul className="source-panel-list">
              {roots.map((root) => root.status === "removed" ? (
                <li className="source-panel-item" key={root.id}>
                  <span className="source-panel-name">{root.name}</span>
                  <span className="source-panel-count">已隐藏</span>
                  <button type="button" disabled={isScanning || reconnectingRootId !== null}
                    aria-label={`管理副本 ${root.name}`}
                    onClick={() => { setOpen(false); onClearRootIndex?.(root); }}>管理</button>
                </li>
              ) : (
                <li className="source-panel-item" key={root.id}>
                  <span className={`status-dot ${root.status}`} title={root.status === "available" ? "可达" : "不可达"} />
                  <span className="source-panel-name" title={root.path}>{root.name}</span>
                  {root.type === "local" || root.type === "dlsite" ? (
                    <span
                      className="source-panel-depth"
                      title={root.workDirectoryDepth === 0
                        ? "所选文件夹本身是一部作品"
                        : "所选文件夹内的每个子文件夹是一部作品"}
                    >
                      {root.workDirectoryDepth === 0 ? "单作品" : "主目录"}
                    </span>
                  ) : null}
                  <span className="source-panel-count">{root.workCount}</span>
                  {root.status === "unreachable" ? (
                    <button
                      aria-label={`连接 ${root.name}`}
                      disabled={isScanning || reconnectingRootId !== null}
                      onClick={() => onReconnectRoot?.(root)}
                      title="重新连接 NAS 或网络磁盘"
                      type="button"
                    >
                      {reconnectingRootId === root.id ? "连接中" : "连接"}
                    </button>
                  ) : null}
                  <button
                    aria-label={`刷新 ${root.name}`}
                    disabled={isScanning || reconnectingRootId !== null}
                    onClick={() => onRescanRoot?.(root)}
                    title="刷新"
                    type="button"
                  >
                    <ArrowsClockwise aria-hidden="true" size={15} />
                  </button>
                  <button
                    aria-label={`${root.imported ? "隐藏" : "移除"} ${root.name}`}
                    disabled={isScanning || reconnectingRootId !== null}
                    onClick={() => { if (root.imported) setOpen(false); onClearRootIndex?.(root); }}
                    title={root.imported ? "隐藏" : "移除"}
                    type="button"
                  >
                    <X aria-hidden="true" size={15} />
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : null}
    </div>
  );
}

function buildPathTree(roots: LibraryRootSummary[], works: WorkSummary[]): PathTreeNode[] {
  const nodesByPath = new Map<string, PathTreeNode>();
  const rootNodes: PathTreeNode[] = [];
  const activeRoots = roots.filter((item) => item.status !== "removed");
  const showSourceRoots = activeRoots.length > 1;

  const ensureNode = (
    label: string,
    nodePath: string,
    parent?: PathTreeNode,
    visibleAtRoot = !parent,
  ): PathTreeNode => {
    const normalizedPath = normalizeLibraryPath(nodePath);
    const existing = nodesByPath.get(normalizedPath);
    if (existing) return existing;

    const node: PathTreeNode = {
      label,
      path: normalizedPath,
      count: 0,
      children: [],
      workIds: new Set<string>(),
    };
    nodesByPath.set(normalizedPath, node);
    if (parent) {
      parent.children.push(node);
    } else if (visibleAtRoot) {
      rootNodes.push(node);
    }
    return node;
  };

  const sourceNodes = activeRoots.map((root) => {
    const rootPath = normalizeLibraryPath(root.path);
    return ensureNode(
      root.name || lastPathSegment(rootPath),
      rootPath,
      undefined,
      showSourceRoots,
    );
  });

  for (const work of works) {
    const workPaths = work.rootPaths ?? [];
    for (const rawWorkPath of workPaths) {
      const workPath = normalizeLibraryPath(rawWorkPath);
      const root = findBestRoot(workPath, sourceNodes);
      if (!root) continue;

      if (showSourceRoots) root.workIds.add(work.id);
      let parent = showSourceRoots ? root : undefined;
      let currentPath = root.path;
      // rootPaths points at the work directory (or a standalone media file).
      // The final segment is therefore a work leaf, not a useful category.
      const categorySegments = relativeSegments(root.path, workPath).slice(0, -1);
      for (const segment of categorySegments) {
        currentPath = joinLibraryPath(currentPath, segment);
        parent = ensureNode(segment, currentPath, parent);
        parent.workIds.add(work.id);
      }
    }
  }

  for (const node of nodesByPath.values()) {
    node.count = node.workIds.size;
  }
  sortPathNodes(rootNodes);
  return rootNodes;
}

function sortPathNodes(nodes: PathTreeNode[]): void {
  nodes.sort((a, b) => a.label.localeCompare(b.label));
  for (const node of nodes) sortPathNodes(node.children);
}

function findBestRoot(workPath: string, roots: PathTreeNode[]): PathTreeNode | null {
  return roots
    .filter((root) => pathIncludes(workPath, root.path))
    .sort((a, b) => b.path.length - a.path.length)[0] ?? null;
}

function pathExistsInTree(nodes: PathTreeNode[], selectedPath: string): boolean {
  return nodes.some((node) => node.path === selectedPath || pathExistsInTree(node.children, selectedPath));
}

function workBelongsToPath(work: WorkSummary, selectedPath: string): boolean {
  return (work.rootPaths ?? []).some((workPath) => pathIncludes(normalizeLibraryPath(workPath), selectedPath));
}

function pathIncludes(candidatePath: string, parentPath: string): boolean {
  const candidate = normalizeLibraryPath(candidatePath);
  const parent = normalizeLibraryPath(parentPath);
  return candidate === parent || candidate.startsWith(`${parent}/`);
}

function normalizeLibraryPath(value: string): string {
  return value.normalize("NFC").replace(/\\/g, "/").replace(/\/+/g, "/").replace(/\/$/, "");
}

function relativeSegments(rootPath: string, workPath: string): string[] {
  const root = normalizeLibraryPath(rootPath);
  const work = normalizeLibraryPath(workPath);
  if (!pathIncludes(work, root) || work === root) return [];
  return work.slice(root.length + 1).split("/").filter(Boolean);
}

function joinLibraryPath(parent: string, segment: string): string {
  return `${normalizeLibraryPath(parent)}/${segment}`;
}

function lastPathSegment(value: string): string {
  return normalizeLibraryPath(value).split("/").filter(Boolean).pop() ?? value;
}

function FacetGroup({
  ariaPrefix,
  facets,
  kind,
  onSelect,
  title,
}: {
  ariaPrefix: string;
  facets: MetadataFacet[];
  kind: FacetKind;
  onSelect: (query: string) => void;
  title: string;
}) {
  if (facets.length === 0) return null;

  return (
    <div className="metadata-facet-group" data-kind={kind}>
      <span className="metadata-facet-title">{title}</span>
      <div className="metadata-facet-list">
        {facets.map((facet) => (
          <button
            aria-label={`${ariaPrefix} ${facet.value}`}
            className="metadata-facet-chip"
            key={facet.value}
            onClick={() => onSelect(facet.value)}
            type="button"
          >
            <span>{facet.value}</span>
            {" "}
            <span className="metadata-facet-count">{facet.count}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

const titleOrder = new Intl.Collator("zh-Hans");
const codeOrder = new Intl.Collator("en");

function compareWorks(a: WorkSummary, b: WorkSummary, sortMode: SortMode): number {
  if (sortMode === "title-asc") {
    return titleOrder.compare(displayTitle(a), displayTitle(b));
  }

  if (sortMode === "rj-asc") {
    return codeOrder.compare(displayCode(a), displayCode(b));
  }

  if (sortMode === "media-desc") {
    return mediaCount(b) - mediaCount(a) || titleOrder.compare(displayTitle(a), displayTitle(b));
  }

  return codeOrder.compare(displayCode(b), displayCode(a));
}

function displayTitle(work: WorkSummary): string {
  return work.title ?? work.rjCode ?? work.externalId ?? work.id;
}

function displayCode(work: WorkSummary): string {
  return work.rjCode ?? work.externalId ?? work.id;
}

function mediaCount(work: WorkSummary): number {
  return work.audioCount + work.imageCount + work.videoCount;
}

function buildMetadataFacets(works: WorkSummary[]): MetadataFacets {
  const tags = new Map<string, number>();
  const circles = new Map<string, number>();
  const voices = new Map<string, number>();

  for (const work of works) {
    const metadata = normalizeWorkMetadata(work);
    if (metadata.circle) {
      increment(circles, metadata.circle);
    }
    for (const voice of metadata.voiceActors) {
      increment(voices, voice);
    }
    for (const genre of metadata.genres) {
      increment(tags, genre);
    }
  }

  return {
    tags: rankFacets(tags, 8),
    circles: rankFacets(circles, 6),
    voices: rankFacets(voices, 6),
  };
}

function increment(map: Map<string, number>, value: string) {
  const normalized = value.trim();
  if (!normalized) return;
  map.set(normalized, (map.get(normalized) ?? 0) + 1);
}

function rankFacets(map: Map<string, number>, limit: number): MetadataFacet[] {
  return Array.from(map, ([value, count]) => ({ value, count }))
    .sort((a, b) => b.count - a.count || a.value.localeCompare(b.value, "zh-Hans"))
    .slice(0, limit);
}

function countMetadataStatuses(works: WorkSummary[]): MetadataStatusCounts {
  let synced = 0;
  let missing = 0;

  for (const work of works) {
    if (work.metadataJson) {
      synced += 1;
    } else if (isWorkMetadataPending(work)) {
      missing += 1;
    }
  }

  return {
    all: works.length,
    synced,
    missing,
  };
}

function BatchAddToCollectionButton({
  collections,
  displayedWorks,
  onAddAllToCollection,
}: {
  collections: CollectionSummary[];
  displayedWorks: WorkSummary[];
  onAddAllToCollection: NonNullable<LibraryGridProps["onAddAllToCollection"]>;
}) {
  // File matches can arrive while the user chooses a list. Keep the exact
  // result set they opened, including matches beyond the rendered page.
  const { open: batch, setOpen: setBatch, menu } = useLibraryMenu<WorkSummary[]>();
  const [pending, setPending] = useState(0);
  const [failed, setFailed] = useState(false);

  async function submit(collectionId: number) {
    if (!batch || pending) return;
    setBatch(false);
    setPending(batch.length);
    try {
      const result = onAddAllToCollection(collectionId, batch);
      if (result) await result;
    } catch {
      setFailed(true);
    } finally {
      setPending(0);
    }
  }

  return (
    <div ref={menu} className="batch-collection-dropdown">
      <button aria-expanded={!!batch} className="library-header-action" disabled={!!pending} aria-busy={!!pending}
        onClick={() => { setFailed(false); setBatch(batch ? false : displayedWorks); }} type="button">
        {pending ? `正在收藏 (${pending})` : `批量收藏 (${(batch || displayedWorks).length})`}
      </button>
      {failed && <span role="alert">未能完成批量收藏，请刷新列表后重试。</span>}
      {batch ? (
        <ul className="dropdown-menu" data-back-popover>
          <li className="batch-collection-scope">将 {batch.length} 部作品加入</li>
          {collections.map((col) => (
            <li key={col.id}>
              <button onClick={() => void submit(col.id)} type="button">
                {col.name}
              </button>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
