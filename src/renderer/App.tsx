import { flushSync } from "react-dom";
import { onlineManager, QueryClient, QueryClientProvider, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import { channels } from "../main/ipc/channels";
import { isOfflineWorkId } from "../shared/offline";
import { api } from "./api/client";
import connectionArt from "./assets/kuma-cloud-library.webp";
import { useImageLightbox } from "./hooks/useImageLightbox";
import { clearCoverPool, clearLocalCovers, imageChanged, prepareCatalogCovers } from "./hooks/coverPool";
import { imageKey } from "./hooks/imageUpdate";
import { cardPreview } from "./components/CardArtwork";
import { clearLocalSubtitles, clearRemoteSubtitles, clearSourceSubtitles } from "./hooks/remoteSubtitles";
import { useCachedMediaUrl } from "./hooks/useCachedMediaUrl";
import { usePlaybackPlan } from "./hooks/usePlaybackPlan";
import { useLibraryPageSize } from "./hooks/useLibraryPageSize";
import { CatalogSnapshot, revealRetainedCatalog, type CatalogPosition } from "./hooks/useCatalogSnapshot";
import { useLibrarySearch } from "./hooks/useLibrarySearch";
import { useRecentPlayback } from "./hooks/useRecentPlayback";
import { applyWorkEdit, keepsLocalTitle, useWorkEdits, type WorkEdit } from "./hooks/useWorkEdits";
import { readPreference, rememberPreference } from "./uiPreferences";
import { PlaybackScrubContext, type PlaybackScrubScope } from "./hooks/usePlaybackScrub";
import { useNowPlayingQueue } from "./hooks/useNowPlayingQueue";
import { usePlayerTransition } from "./hooks/usePlayerTransition";
import { useCompactMobileLayout } from "./hooks/useCompactMobileLayout";
import { LibrarySwitcher } from "./components/LibraryPageHeader";
import { AppShell } from "./components/AppShell";
import { OfflineDownloadPicker, OfflineEmpty, OfflineFileManager, useOfflineDownloads } from "./components/OfflineLibrary";
import { NasDownloadCenter } from "./components/NasDownloadCenter";
import { OfflineCardProvider } from "./components/OfflineCardBadge";
import { fileQuery, offlineDetails } from "./hooks/offlineCatalog";
import { offlineCoverage } from "./hooks/offlineCoverage";
import { WindowsTitleBar } from "./components/WindowsTitleBar";
import { RecentStart, type SetupService } from "./components/RecentStart";
import { createLibraryPositions, LibraryGrid } from "./components/LibraryGrid";
import { MediaViewer } from "./components/MediaViewer";
import { MobileImportDialog } from "./mobile/MobileImportDialog";
import { ClearPendingMetadataWorksDialog, ClearRootIndexDialog, LibraryDepthDialog, ManageCollectionDialog, ManageImportDialog, UrlInputDialog, type CollectionChange } from "./components/Dialogs";
import { NowPlayingView } from "./components/NowPlayingView";
import {
  PlayerBar,
  describePlayRejection,
  invalidatePlaybackSource,
  supersedeWebCheckpoint,
  type PlaybackTransportState,
} from "./components/PlayerBar";
import { SettingsView, type MobileSettingsSection } from "./components/SettingsView";
import { AsmrPlaylistEditor, asmrPlaylistKey } from "./components/AsmrPlaylistEditor";
import { AsmrPlaylistsView } from "./components/AsmrPlaylistsView";
import { VoiceComicLibraryView, type VoiceComicVersion, type VoiceComicWork } from "./components/VoiceComicLibraryView";
import { ComicRemoteDialog } from "./components/ComicRemoteDialog";
import { VoiceComicDetail } from "./components/VoiceComicDetail";
import { WorkDetail, type MediaSelection } from "./components/WorkDetail";
import type { KikoeruDeleteResult } from "./components/KikoeruDeleteButton";
import { useKikoeruSource } from "./components/KikoeruSourceHint";
import { FavoriteContext, remoteWorkSnapshot, resolveFavorites, useWorkFavorites } from "./components/WorkFavorites";
import { DetailCollectionButton, type CollectionTarget } from "./components/DetailCollectionButton";
import {
  KikoeruLibraryView,
  type KikoeruSortMode,
  type KikoeruSubtitleFilter,
} from "./components/KikoeruLibraryView";
import { currentSubtitleText } from "./subtitleTimeline";
import { isWorkMetadataPending, normalizeWorkMetadata } from "./components/workMetadata";
import type { CollectionSummary, WorkSummary } from "./components/types";
import type {
  ClearPendingMetadataWorksResult, LibraryCollectionSummary, LibraryMediaItem,
  LibraryRootReconnectResult, LibraryRootSummary, LibraryRootType, LibraryScanPayload,
  LibraryScanResponse, LibraryWorkSummary, ScanProgress, SubtitleFontScale,
} from "../shared/types";
import type { KikoeruTag, KikoeruTrackResult } from "../shared/kikoeru";
import { isAsmrServerUrl, kikoeruAccountKey, normalizeKikoeruBaseUrl } from "../shared/kikoeruProvider";
import { asmrAutoSelectSettingKey, asmrServers } from "../shared/asmrServers";
import { useAsmrServers } from "./hooks/useAsmrServers";
import { loadPlayback, matchingPlaybackEntry, movedLocalFile, noteLocalMoves, rememberPlayback, rememberWebPlayback, resumeTarget, sameLocalSelection } from "./playbackHistory";
import { queueMenuKeys } from "./queueWork";
import { naturalPlayback } from "./trackOrder";
import { queueRowKey } from "./queueRowKey";
import type { SavedQueue } from "../shared/queueHistory";
import { type EnqueueFile, usePlaybackSession } from "./hooks/usePlaybackSession";
import { usePlaybackSubtitles } from "./hooks/usePlaybackSubtitles";
import { SleepTimerContext, useSleepTimer } from "./hooks/useSleepTimer";
import { isWorkFromKikoeruRoot, refreshKikoeruAccounts, upstreamWorkId, useKikoeruLibrary } from "./hooks/useKikoeruLibrary";
import { readPlaybackSeekIntervals } from "./playbackPreferences";
import { isLocalComicId, voiceComicEnabledSettingKey, type VoiceComicSetupInput } from "../shared/voiceComics";
import { DismissPane, MobilePages, DesktopPages, keepDesktopCatalog, MobilePage } from "./mobile/MobilePages";
import { interruptsPlayback, isReconnecting, pauseStream, retryFailedStream } from "./tauri/mediaRecovery";
import { useNativeAudio } from "./mobile/useNativeAudio";
import { MobileMini } from "./mobile/MobileMini";
import { MobileLists } from "./mobile/MobileLists";
import { manifestRetention, watchManifestCache } from "./mobile/manifestCache";
import { useMobileBack } from "./mobile/useMobileBack";
import { useVoiceComicLibrary } from "./hooks/useVoiceComicLibrary";
import { isVoiceComicWork } from "./voiceComicAppCatalog";
import { samePlaybackMedia } from "./samePlaybackMedia";

const libraryRootSettingKey = "library.rootPath";
const subtitleFontScaleStorageKey = "subtitle.fontScale";
const showKikoeruStorageKey = "sidebar.showKikoeru";
const defaultAsmrServerUrl = "https://asmr.one";

type RemoteLibraryView = "kikoeru" | "asmr";
type StartMediaOptions = MediaSelection & { saved?: SavedQueue | null };

const initialRemoteFilters = {
  page: 1,
  searchQuery: "",
  subtitleFilter: "all" as KikoeruSubtitleFilter,
  activeTags: [] as KikoeruTag[],
};

const remoteSortKey = (view: RemoteLibraryView) => `library.remoteSort.${view}`;

function initialRemoteBrowse(view: RemoteLibraryView) {
  const saved = readPreference(remoteSortKey(view));
  const sortMode: KikoeruSortMode = saved === "updated" || saved === "release" || saved === "rating"
    ? saved : view === "asmr" ? "updated" : "release";
  return { ...initialRemoteFilters, sortMode };
}

function readShowKikoeru() {
  return readPreference(showKikoeruStorageKey) !== "false";
}

function remoteLibraryView(serverUrl: string): RemoteLibraryView {
  return isAsmrServerUrl(serverUrl) ? "asmr" : "kikoeru";
}

function activeRemoteRoot(roots: LibraryRootSummary[], view: RemoteLibraryView) {
  return roots.find((root) => root.type === "kikoeru" && root.status !== "removed"
    && remoteLibraryView(root.path) === view) ?? null;
}

function storeConnectedRoot(roots: LibraryRootSummary[], connected: LibraryRootSummary) {
  const view = remoteLibraryView(connected.path);
  return [connected, ...roots.filter((root) => root.id !== connected.id).map((root) =>
    root.type === "kikoeru" && remoteLibraryView(root.path) === view && root.status !== "removed"
      ? { ...root, status: "removed" as const } : root)];
}

function filterWorksByView(works: WorkSummary[], view: string): WorkSummary[] {
  // A missing collection must not expose the whole index while lists refresh.
  if (view === "collections" || view.startsWith("collection:")) return [];
  if (view === "kikoeru") return works.filter(isKikoeruWork);
  if (view === "recent") {
    return works
      .filter((work) => Boolean(work.lastPlayedAt?.trim()) || work.progress > 0)
      .sort((a, b) => lastPlayedTimestamp(b) - lastPlayedTimestamp(a));
  }
  return works.filter(isLocalWork);
}

function isLocalWork(work: WorkSummary) {
  return !isRemoteNasWork(work) && !isKikoeruWork(work) && !isVoiceComicWork(work);
}

function isImportedWork(work: WorkSummary) {
  return !isOfflineWorkId(work.id) && isLocalWork(work);
}

function lastPlayedTimestamp(work: WorkSummary): number {
  if (!work.lastPlayedAt) return 0;
  const timestamp = Date.parse(work.lastPlayedAt);
  return Number.isFinite(timestamp) ? timestamp : 0;
}

function isRemoteNasWork(work: WorkSummary): boolean {
  if (isKikoeruWork(work)) return false;
  return work.hasRemoteMedia === true || (work.rootPaths ?? []).some((rootPath) => /^https?:\/\//i.test(rootPath)) ||
    work.mediaFiles.some((file) => /^https?:\/\//i.test(file.url)
      && !/^http:\/\/127\.0\.0\.1:\d+\/kuma\//.test(file.url));
}

function isKikoeruWork(work: WorkSummary): boolean {
  return work.sourceType === "kikoeru" || work.id.startsWith("kikoeru:")
    || (work.rootPaths ?? []).some((rootPath) => rootPath.startsWith("kikoeru:"));
}

function readSubtitleFontScale(): SubtitleFontScale {
  const fontScale = readPreference(subtitleFontScaleStorageKey);
  return fontScale === "small" || fontScale === "medium" || fontScale === "large" ? fontScale : "medium";
}

function isScanProgress(payload: unknown): payload is ScanProgress {
  if (!payload || typeof payload !== "object") return false;
  const candidate = payload as Partial<ScanProgress>;
  return (
    (candidate.phase === "preparing" || candidate.phase === "copying" || candidate.phase === "started" ||
      candidate.phase === "scanning" || candidate.phase === "paused" || candidate.phase === "completed") &&
    (candidate.batch === undefined || Number.isSafeInteger(candidate.batch)) &&
    typeof candidate.visitedDirectories === "number" &&
    typeof candidate.visitedFiles === "number" &&
    typeof candidate.worksFound === "number" &&
    typeof candidate.unclassifiedPaths === "number"
  );
}

function isWorkSummary(payload: unknown): payload is LibraryWorkSummary {
  if (!payload || typeof payload !== "object") return false;
  const candidate = payload as Partial<LibraryWorkSummary>;
  return (
    typeof candidate.id === "string" &&
    typeof candidate.sourceType === "string" &&
    typeof candidate.workKind === "string" &&
    typeof candidate.language === "string" &&
    typeof candidate.audioCount === "number" &&
    typeof candidate.imageCount === "number" &&
    typeof candidate.videoCount === "number" &&
    Array.isArray(candidate.mediaFiles) &&
    Array.isArray(candidate.subtitleFiles)
  );
}

type CollectionEdit = (lists: CollectionSummary[]) => CollectionSummary[];

type PlaybackFields = Partial<Pick<WorkSummary, "progress" | "lastPlayedAt" | "lastPlayedRelativePath">>;
function startWorkRead() {
  return {
    additions: new Set<string>(), offlineChanges: new Set<string>(), edits: [] as WorkEdit[],
    playback: new Map<string, PlaybackFields>(),
  };
}

function isCollectionSummary(payload: unknown): payload is LibraryCollectionSummary {
  if (!payload || typeof payload !== "object") return false;
  const candidate = payload as Partial<LibraryCollectionSummary>;
  return (
    typeof candidate.id === "number" &&
    typeof candidate.name === "string" &&
    Array.isArray(candidate.workIds) &&
    candidate.workIds.every((workId) => typeof workId === "string")
  );
}

function isLibraryRootSummary(payload: unknown): payload is LibraryRootSummary {
  if (!payload || typeof payload !== "object") return false;
  const candidate = payload as Partial<LibraryRootSummary>;
  return (
    typeof candidate.id === "number" &&
    (candidate.type === "local" || candidate.type === "dlsite" || candidate.type === "remote" || candidate.type === "kikoeru") &&
    typeof candidate.path === "string" &&
    typeof candidate.name === "string" &&
    (candidate.workDirectoryDepth === 0 || candidate.workDirectoryDepth === 1) &&
    (candidate.status === "available" || candidate.status === "unreachable" || candidate.status === "removed") &&
    typeof candidate.workCount === "number"
  );
}

function upsertWorkSummary(works: WorkSummary[], work: WorkSummary): WorkSummary[] {
  const index = works.findIndex((item) => item.id === work.id);
  if (index === -1) {
    return [...works, work].sort((a, b) => a.id.localeCompare(b.id));
  }

  return works.map((item) => (item.id === work.id ? work : item));
}

function formatScanProgress(progress: ScanProgress, importing: boolean): string {
  if (progress.phase === "preparing") return "正在核对所选文件…";
  if (progress.phase === "copying" || (progress.phase === "paused" && progress.totalFiles !== undefined)) {
    if (!progress.totalFiles) return progress.phase === "paused" ? "导入已暂停。" : "正在复制文件…";
    const current = Math.min(progress.visitedFiles + 1, progress.totalFiles);
    const size = progress.copiedBytes ? `，已复制 ${(progress.copiedBytes / 1048576).toFixed(1)} MB` : "";
    const action = progress.phase === "paused" ? "复制已暂停" : "正在复制";
    return `${action} · 第 ${current} / ${progress.totalFiles} 个文件${size}`;
  }
  if (importing) {
    if (progress.phase === "paused") return "入库已暂停。";
    if (progress.phase === "completed") return "正在更新资料库…";
    return "正在为导入文件建立索引…";
  }
  if (progress.phase === "started") {
    return "正在准备扫描资料库...";
  }
  if (progress.phase === "paused") {
    return `扫描已暂停：已检查 ${progress.visitedDirectories} 个目录 / ${progress.visitedFiles} 个文件，发现 ${progress.worksFound} 个作品。`;
  }

  if (progress.phase === "completed") return "正在更新资料库…";
  return `正在扫描：已检查 ${progress.visitedDirectories} 个目录 / ${progress.visitedFiles} 个文件，发现 ${progress.worksFound} 个作品。`;
}

export default function App() {
  const desktop = window.dlsitePlayer;
  const [queryClient] = useState(() => new QueryClient({
    defaultOptions: { queries: { refetchOnWindowFocus: false } },
  }));
  useEffect(() => {
    return watchManifestCache(queryClient, !!desktop?.isMobile);
  }, [desktop?.isMobile, queryClient]);
  return (
    <QueryClientProvider client={queryClient}>
      {desktop?.platform === "win32" ? (
        <div className="windows-player-window">
          <WindowsTitleBar desktop={desktop} />
          <div className="windows-player-content"><AppContent /></div>
        </div>
      ) : <AppContent />}
    </QueryClientProvider>
  );
}

type WorkFiles = Pick<WorkSummary, "mediaFiles" | "subtitleFiles">;

function indexedFiles(id: string) {
  return {
    queryKey: [channels.libraryWorkFiles, id],
    queryFn: () => api.invoke<WorkFiles>(channels.libraryWorkFiles, id),
    networkMode: "always" as const,
    retry: false,
    staleTime: isOfflineWorkId(id) ? 30_000 : Infinity,
    ...manifestRetention,
  };
}

// A changed index must not reuse a pending read from before the edit.
// Unrelated albums, including the active decoder's directory, stay warm.
async function refreshDirectories(client: QueryClient, changed: (id: string) => boolean) {
  const filters = { queryKey: [channels.libraryWorkFiles],
    predicate: ({queryKey}: { queryKey: readonly unknown[] }) => Boolean(queryKey[1]) && changed(String(queryKey[1])) };
  await client.cancelQueries(filters);
  const images: string[] = [];
  for (const [key, directory] of client.getQueriesData<WorkFiles>(filters)) {
    clearLocalSubtitles(String(key[1]));
    for (const row of directory?.mediaFiles ?? []) if (row.type === "image") images.push(row.url);
  }
  if (images.length) clearLocalCovers(images);
  client.removeQueries({ ...filters, type: "inactive" });
  await client.invalidateQueries(filters);
}

// The open detail and the playing work can share one directory, even offline.
// A different card gets its own query, so a late reply cannot replace it.
function useIndexedFiles(card: WorkSummary | null) {
  const id = card?.filesDeferred ? card.id : "";
  const query = useQuery({ ...indexedFiles(id), enabled: Boolean(id) });
  const work = useMemo(() => card?.filesDeferred && query.data
    ? { ...card, ...query.data, filesDeferred: false }
    : card, [card, query.data]);
  return { work, query };
}

function AppContent() {
  const mobile = window.dlsitePlayer?.isMobile;
  const pageSize = useLibraryPageSize();
  const batchSize = window.dlsitePlayer?.isTauri ? pageSize : undefined;
  const supportsVoiceComics = window.dlsitePlayer?.supportsVoiceComics === true;
  const queryClient = useQueryClient();
  useEffect(() => window.dlsitePlayer?.routes?.onChange(service => {
    if (document.hidden || service === "nas") return;
    // A public proxy can hide the scan endpoint. Recheck it on a new
    // path, without rebuilding a working feed or moving its scroll position.
    void queryClient.refetchQueries({
      type: "active",
      predicate: ({ queryKey: [kind, action, base], state }) => {
        if (state.fetchStatus !== "idle") return false;
        if (kind === "voice-comic" && service !== "kikoeru") {
          return (action === "scan-status" && state.data === null)
            || (state.status === "error" && ["paged", "desktop-catalog", "scan-status"].includes(String(action)));
        }
        return service !== "comic" && kind === "kikoeru" && state.status === "error"
          && typeof base === "string" && !isAsmrServerUrl(base);
      },
    }, { cancelRefetch: false });
  }), [queryClient]);
  const comicPreference = useQuery({
    queryKey: [voiceComicEnabledSettingKey],
    networkMode: "always",
    enabled: supportsVoiceComics,
    queryFn: async () => await api.invoke(channels.settingsGet, voiceComicEnabledSettingKey) === true,
    staleTime: Infinity,
    retry: false,
  });
  const voiceComicEnabled = supportsVoiceComics && comicPreference.data === true;
  const [showKikoeru, setShowKikoeru] = useState(readShowKikoeru);
  const [activeView, setActiveView] = useState("recent");
  // A completed write still updates its data after navigation. It only owns
  // the destination until the next deliberate interaction, including edits
  // to a different form within the same desktop settings page.
  const navigation = useRef(0);
  const noteInteraction = useCallback(() => { navigation.current++; }, []);
  const [statusMessage, setScanMessage] = useState<string | null>(null);
  const [routeNotice, setRouteNotice] = useState<string | null>(null);
  const [nextNode, setNextNode] = useState<string | null>(null);
  const favorites = useWorkFavorites(setScanMessage);
  const showingFavorites = activeView === "favorites";
  const [works, setWorks] = useState<WorkSummary[]>([]);
  // Playback checkpoints update cards without changing searchable file names.
  const [mediaRevision, setMediaRevision] = useState(0);
  const [storedCollections, setCollections] = useState<CollectionSummary[]>([]);
  const pendingCollectionReads = useRef(new Set<CollectionEdit[]>());
  const [creatingList, setCreatingList] = useState(false);
  const [managedCollection, setManagedCollection] = useState<(CollectionSummary & { confirmDelete?: boolean }) | null>(null);
  const activeCollection = storedCollections.find((list) => activeView === `collection:${list.id}`);
  const collectionComicIds = useMemo(
    () => showingFavorites ? favorites.entries.filter(isVoiceComicWork).map(entry => entry.id)
      : activeCollection?.workIds.filter((id) => isVoiceComicWork({ id })) ?? [],
    [activeCollection, showingFavorites, favorites.entries],
  );
  // A service shortcut opens its setup form, while a row in Settings opens its overview.
  const [settingsRoute, setSettingsRoute] = useState<{ from?: string; server?: RemoteLibraryView | SetupService; section?: MobileSettingsSection; downloadJob?: string }>({});
  const { server: settingsServer, from: settingsSource = "recent" } = settingsRoute;
  const openSettings = useCallback((server?: RemoteLibraryView | SetupService) => {
    setSettingsRoute(route => ({ server, from: activeView === "settings" ? route.from : activeView }));
    setActiveView("settings");
  }, [activeView]);
  const [loadingHistory, setLoadingHistory] = useState(true);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const pendingWorkRead = useRef<ReturnType<typeof startWorkRead> | null>(null);
  const keepPlaybackWrite = useCallback((id: string, fields: PlaybackFields) => {
    const pending = pendingWorkRead.current;
    if (!pending) return;
    if (fields.lastPlayedAt) pending.additions.add(id);
    pending.playback.set(id, { ...pending.playback.get(id), ...fields });
  }, []);
  // Native playback can restore its own queue directly. The launch screen
  // only needs played works, even on a phone with thousands of local albums.
  const historyFirst = Boolean(mobile && window.dlsitePlayer?.nativeAudio);
  const [historyOnly, setHistoryOnly] = useState(historyFirst);
  const [comicRemoteOpen, setComicRemoteOpen] = useState(false);
  useEffect(() => {
    if (activeView !== "voice-comic") setComicRemoteOpen(false);
  }, [activeView]);
  const setupComic = activeView === "settings" && settingsServer === "voice-comic"
    && (voiceComicEnabled || window.dlsitePlayer?.isTauri === true);
  const [selectedCard, setSelectedWork] = useState<WorkSummary | null>(null);
  const voiceComic = useVoiceComicLibrary({
    detail: selectedCard && isVoiceComicWork(selectedCard) ? selectedCard : null,
    batchSize,
    enabled: voiceComicEnabled,
    showCatalog: activeView === "voice-comic",
    showRecent: activeView === "recent",
    showConnection: comicRemoteOpen || (activeView === "settings" && (voiceComicEnabled || setupComic)),
    collectionIds: collectionComicIds,
  });
  const allWorks = useMemo(() => {
    if (!voiceComicEnabled) return works.filter((work) => !isVoiceComicWork(work));
    const merged = new Map(works.map((work) => [work.id, work]));
    for (const work of voiceComic.libraryWorks) merged.set(work.id, work);
    for (const history of voiceComic.recentWorks) {
      const current = merged.get(history.id);
      if (!current) {
        merged.set(history.id, history);
      } else if (lastPlayedTimestamp(history) >= lastPlayedTimestamp(current)) {
        // A persisted playback snapshot can predate newly scanned video versions.
        // Keep the live catalog and apply only the newer playback fields.
        const lastMediaId = history.metadataJson?.voiceComicLastPlayedMediaId;
        const lastPosition = history.metadataJson?.voiceComicLastPositionMs;
        merged.set(history.id, {
          ...current, lastPlayedAt: history.lastPlayedAt, progress: history.progress,
          metadataJson: { ...current.metadataJson,
            ...(typeof lastMediaId === "string" ? { voiceComicLastPlayedMediaId: lastMediaId } : {}),
            ...(typeof lastPosition === "number" ? { voiceComicLastPositionMs: lastPosition } : {}),
          },
        });
      }
    }
    return Array.from(merged.values());
  }, [works, voiceComicEnabled, voiceComic.libraryWorks, voiceComic.recentWorks]);
  const indexedIds = useMemo(() => new Set(works.map(work => work.id)), [works]);
  const collections = useMemo(() => {
    return storedCollections.map((collection) => ({
      ...collection,
      workIds: collection.workIds.filter((id) => isVoiceComicWork({ id }) ? voiceComicEnabled : historyOnly || indexedIds.has(id)),
    }));
  }, [storedCollections, indexedIds, voiceComicEnabled, historyOnly]);
  const offline = window.dlsitePlayer?.offline;
  const showingOffline = !!offline && activeView === "offline";
  const compact = useCompactMobileLayout();
  const [location, setLocation] = useState<{
    workId: string; fromFiles: boolean; sequence: number;
    origin?: { work: WorkSummary; media: LibraryMediaItem | null; loadingFiles: boolean };
  }>();
  const origin = location?.workId === selectedCard?.id ? location?.origin : undefined;
  useEffect(() => {
    if (location && selectedCard?.id !== location.workId) setLocation(undefined);
  }, [location, selectedCard?.id]);
  const { work: selectedWork, query: directory } = useIndexedFiles(selectedCard);
  const comicId = selectedWork && isVoiceComicWork(selectedWork) ? selectedWork.id : null;
  const comicDetail = voiceComic.detail;
  useEffect(() => {
    // A catalog refresh can move a work outside the current page or filter.
    // Only dismiss the detail when its source is no longer available.
    if (comicId && (!voiceComicEnabled || (!comicDetail && !voiceComic.isPending))) {
      setSelectedWork(current => current?.id === comicId ? null : current);
    }
  }, [comicId, comicDetail, voiceComicEnabled, voiceComic.isPending]);
  const [remoteBrowse, setRemoteBrowse] = useState(() => ({
    kikoeru: initialRemoteBrowse("kikoeru"),
    asmr: initialRemoteBrowse("asmr"),
  }));
  const updateRemoteBrowse = useCallback((view: RemoteLibraryView, update: Partial<ReturnType<typeof initialRemoteBrowse>>) => {
    setRemoteBrowse((current) => ({ ...current, [view]: { ...current[view], ...update } }));
  }, []);
  const [libraryPositions] = useState(createLibraryPositions);
  const catalogReturn = useRef<CatalogPosition | null>(null);
  const catalogSnapshot = useRef<(() => void) | null>(null);
  const connectionInFlightRef = useRef(new Set<RemoteLibraryView>());
  const openPlaylistsAfterLoginRef = useRef(false);
  const [startupAsmrPending, setStartupAsmrPending] = useState(true);
  const [startupConnectionPending, setStartupConnectionPending] = useState(true);
  const [subtitleEnabled, setSubtitleEnabled] = useState(false);
  const [libraryRoot, setLibraryRoot] = useState<string | null>(null);
  const [libraryRoots, setLibraryRoots] = useState<LibraryRootSummary[]>([]);
  const [isScanning, setIsScanning] = useState(false);
  const [scanMode, setScanMode] = useState<"waiting" | "running" | "paused" | "stoppingScan" | "stoppingImport">("waiting");
  const scanMessage = scanMode === "stoppingScan" ? "正在停止扫描…"
    : scanMode === "stoppingImport" ? "正在停止导入…" : statusMessage;
  useEffect(() => {
    if (activeView !== "voice-comic" && voiceComic.local?.error) setScanMessage(voiceComic.local.error);
  }, [activeView, voiceComic.local?.error]);
  const [reconnectingRootId, setReconnectingRootId] = useState<number | null>(null);
  const [successNotice, setSuccessNotice] = useState<{ text: string; destination?: string } | null>(null);
  const [offlineError, setOfflineError] = useState<string | null>(null);
  const [quickPlayError, setQuickPlayError] = useState<string | null>(null);
  const [playlistError, setPlaylistError] = useState<string | null>(null);
  useEffect(() => setSuccessNotice((notice) => notice?.destination === activeView ? notice : null), [activeView]);
  const [playbackErrorMessage, setPlaybackErrorMessage] = useState<string | null>(null);
  const clearPlaybackError = useCallback(() => setPlaybackErrorMessage(null), []);
  const [webFailed, setWebFailed] = useState(false);
  const reportWebFailure = useCallback((message: string) => {
    setWebFailed(true);
    setPlaybackErrorMessage(message);
  }, []);
  const resetWebFailure = useCallback(() => {
    setWebFailed(false);
    setPlaybackErrorMessage(null);
  }, []);
  const [urlInputDialog, setUrlInputDialog] = useState<{
    title: string;
    description?: string;
    initialValue?: string;
    placeholder?: string;
    onSubmit: (url: string) => void;
  } | null>(null);
  const [libraryDepthDialog, setLibraryDepthDialog] = useState<{ rootType: LibraryRootType } | null>(null);
  const [clearPendingMetadataDialogStableIds, setClearPendingMetadataDialogStableIds] = useState<string[] | null>(null);
  const [clearRootIndexDialogRoot, setClearRootIndexDialogRoot] = useState<LibraryRootSummary | null>(null);
  const [isClearingPendingMetadata, setIsClearingPendingMetadata] = useState(false);
  const [activeMedia, setActiveMedia] = useState<LibraryMediaItem | null>(null);
  const [searchQueries, setSearchQueries] = useState<Record<string, string>>({});
  const searchQuery = searchQueries[activeView] ?? "";
  const setSearchQuery = useCallback((query: string) => {
    setSearchQueries((prev) => ({ ...prev, [activeView]: query }));
  }, [activeView]);
  const [currentTimeSeconds, setCurrentTimeSeconds] = useState(0);
  // A drag previews another cue in the player while the floating window
  // continues to follow the media that is actually playing.
  const [overlayTime, setOverlayTime] = useState(0);
  const sessionVolume = useRef(1);
  const [webTransport, setWebTransport] = useState<PlaybackTransportState>({
    playing: false,
    durationSeconds: 0,
    volume: 1,
  });
  const setPlaybackTransport = useCallback((state: PlaybackTransportState) => {
    sessionVolume.current = state.volume;
    setWebTransport(state);
  }, []);
  const [playbackSeekIntervals, setPlaybackSeekIntervals] = useState(readPlaybackSeekIntervals);
  const [subtitleFontScale, setSubtitleFontScale] = useState<SubtitleFontScale>(readSubtitleFontScale);
  const [isRefreshingMetadata, setIsRefreshingMetadata] = useState(false);
  const [fileRefresh, setFileRefresh] = useState<{ workId: string; loading: boolean; error: string | null } | null>(null);
  const fileRefreshRequestRef = useRef(0);
  const [nowPlayingOpen, setNowPlayingOpen] = useState(false);
  const [previewing, setPreviewing] = useState(false);
  const lightbox = useImageLightbox();
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  // A slow track listing or NAS reconnect must never override a new selection or an explicit pause.
  const playbackRequestRef = useRef(0);
  const preparing = useRef<string | null>(null);
  const [pendingPlayId, setPendingPlayId] = useState<string | null>(null);
  const canAutoAdvance = useCallback(() => !preparing.current, []);
  const preparePlayback = useCallback((id: string | null) => {
    preparing.current = id;
    setPendingPlayId(id);
  }, []);
  useLayoutEffect(noteInteraction, [activeView, selectedCard?.id, settingsRoute, nowPlayingOpen, noteInteraction]);
  const cancelPendingPlayback = useCallback(() => {
    preparePlayback(null);
    return ++playbackRequestRef.current;
  }, [preparePlayback]);
  useEffect(() => {
    const offline = () => {
      if (!preparing.current?.startsWith("kikoeru:")) return;
      cancelPendingPlayback();
      setSuccessNotice(null);
      setQuickPlayError("网络已断开，恢复后请重新点播。");
    };
    const suspend = (event: Event) => {
      if (preparing.current && interruptsPlayback(event)) cancelPendingPlayback();
    };
    window.addEventListener("offline", offline);
    window.addEventListener("kuma:audio-session", suspend);
    return () => {
      window.removeEventListener("offline", offline);
      window.removeEventListener("kuma:audio-session", suspend);
    };
  }, [cancelPendingPlayback]);
  const lastSubtitleTextRef = useRef<{ key: string } | null>(null);
  const subtitleSession = useRef(0);
  const playback = usePlaybackSession();
  const reconcileLocalComic = useEffectEvent(async (signal: AbortSignal) => {
    const id = playback.session?.work.id;
    if (!id || !isLocalComicId(id)) return;
    // A paused video can keep playing from the decoder buffer after its
    // folder is removed. A merged work may still have other valid editions.
    const hasRoots = voiceComic.local?.roots.length;
    try {
      const [updated] = hasRoots ? await api.invoke<WorkSummary[]>(channels.voiceComicLocalList,
        { mode: "selection", sourceId: "local", ids: [id] }) : [];
      if (signal.aborted) return;
      const kept = new Set(updated?.mediaFiles.map(file => file.id));
      playback.detachSource((work, track) => work.id === id && !kept.has(track.id));
      if (updated) playback.reconcileWorks([updated]);
    } catch {
      if (!signal.aborted) setScanMessage("本地音声漫画播放信息暂时无法刷新。");
    }
  });
  useEffect(() => {
    if (!voiceComic.localRevision) return;
    const controller = new AbortController();
    void reconcileLocalComic(controller.signal);
    return () => controller.abort();
  }, [voiceComic.localRevision]);
  const selectedWorkRef = useRef<WorkSummary | null>(null);
  const playbackWork = playback.session?.work ?? null;
  const playingCard = useMemo(() => playbackWork?.id
    ? allWorks.find(work => work.id === playbackWork.id) ?? null : null, [allWorks, playbackWork?.id]);
  const { work: indexedPlayback } = useIndexedFiles(playingCard && !isKikoeruWork(playingCard) ? playingCard : null);
  const toggleComics = useMutation({
    networkMode: "always",
    mutationFn: (enabled: boolean) => api.invoke(channels.settingsUpdate, { key: voiceComicEnabledSettingKey, value: enabled }),
    onSuccess: (_, enabled) => {
      queryClient.setQueryData([voiceComicEnabledSettingKey], enabled);
      if (!enabled) {
        playback.detachSource(isVoiceComicWork);
        // The user may already have left Settings while the local write finished.
        setActiveView(view => view === "voice-comic" ? "recent" : view);
      }
    },
  });
  useEffect(() => {
    if (!playbackWork) setNowPlayingOpen(false);
  }, [playbackWork]);
  const playingMedia = playback.session?.track ?? null;
  const playingComic = Boolean(playbackWork && isVoiceComicWork(playbackWork));
  const subtitleVisible = subtitleEnabled && !playingComic;
  const currentMediaType = playingMedia?.type === "audio" || playingMedia?.type === "video"
    ? playingMedia.type
    : null;
  // On a first play the position can be confirmed before the work card exists.
  const pendingCard = useRef<{ id: string; progress?: number } | null>(null);
  const handleProgressSaved = useCallback((id: string, progress: number) => {
    if (pendingCard.current?.id === id) pendingCard.current.progress = progress;
    keepPlaybackWrite(id, { progress });
    setWorks((current) => {
      const saved = current.find((work) => work.id === id);
      if (!saved || saved.progress === progress) return current;
      return upsertWorkSummary(current, { ...saved, progress });
    });
  }, [keepPlaybackWrite]);
  const native = useNativeAudio(playback, {
    volume: sessionVolume,
    onPlaybackIntent: () => { if (preparing.current) cancelPendingPlayback(); },
    onAudioFallback: () => { sleepTimer.handoffWebTrack(); },
    onError: setPlaybackErrorMessage,
    onProgress: (id, progress) => {
      supersedeWebCheckpoint(id);
      handleProgressSaved(id, progress);
    },
    onStopped: () => {
      cancelPendingPlayback();
      playback.stop();
      setNowPlayingOpen(false);
      setActiveMedia(null);
      setCurrentTimeSeconds(0);
      setPlaybackErrorMessage(null);
    },
  });
  // WebView playback uses the same Rust store. The native actor records
  // its own selection, including media keys and automatic background skips.
  const webSession = native.active ? null : playback.session;
  const webSource = webSession?.webSource ?? webSession?.track ?? null;
  const decoderEntry = playback.session?.retainedEntry ?? (playingMedia && queueRowKey(playingMedia));
  const webEntry = webSource && decoderEntry;
  // Resolving an address or selecting a row can fail before a decoder starts.
  // Keep the last successful cursor until the selected source actually plays.
  // Metadata refreshes can rebuild a row without changing the decoder.
  const webTrackKey = useMemo(() => webSource && JSON.stringify([
    playbackWork?.id, webEntry, webSource.path, webSource.url, webSource.streamUrl,
  ]), [playbackWork?.id, webEntry, webSource]);
  const [startedWebTrack, setStartedWebTrack] = useState<string | null>(null);
  if (startedWebTrack && startedWebTrack !== webTrackKey) setStartedWebTrack(null);
  const playbackStarted = native.active ? native.started : !!webTrackKey && startedWebTrack === webTrackKey;
  const written = useRef<typeof webSession>(null);
  useEffect(() => {
    const previous = written.current;
    const refreshed = previous && webSession && sameLocalSelection(previous, webSession);
    if (!playbackStarted || !webSession) {
      if (!refreshed && previous?.queue !== webSession?.queue) written.current = null;
      return;
    }
    if (previous === webSession) return;
    written.current = webSession;
    if (refreshed) return;
    if (!window.dlsitePlayer?.queueHistory) return rememberPlayback(webSession);
    const sameLayout = previous?.queue === webSession.queue && previous.beforeShuffle === webSession.beforeShuffle
      && previous.work.id === webSession.work.id && previous.queueMode === webSession.queueMode;
    void rememberWebPlayback(webSession, sameLayout).catch(() => {
      if (written.current === webSession) written.current = null;
    });
  }, [webSession, playbackStarted]);

  const playbackTransport = native.active ? {
    playing: native.playing, buffering: native.busy, durationSeconds: native.duration, volume: native.volume,
  } : webTransport;
  // An incoming skip must not start the old path while the new directory
  // is in flight. A confirmed decoder can stay in place until handoff.
  const awaitingMove = !playbackStarted && webSession && movedLocalFile(webSession.work, webSession.track);
  const { url: webUrl, offline: webOffline, switchToOffline, warning: mediaCacheWarning, dismissWarning: dismissMediaCacheWarning, retry: retryLookup }
    = useCachedMediaUrl(awaitingMove ? null : webSource, playbackWork?.id);
  const loadedWebTrack = useRef<LibraryMediaItem | null>(null);
  loadedWebTrack.current = webUrl && !webFailed ? playingMedia : null;
  // If a pinned transport fails after a rotation, retry the renewed entry
  // through the normal resolver, never the expired link or a direct URL.
  const retrySource = webSession?.webSource && (retryLookup || webFailed) &&
    (webSource?.url !== playingMedia?.url || webSource?.streamUrl !== playingMedia?.streamUrl)
    ? () => playback.playAt(webSession.queueIndex) : retryLookup;
  // Only an explicit play request overrides a paused WebView on URL renewal.
  const retryHandoff = useRef<typeof native.fallback>(null);
  const autoplayBlocked = useRef(false);
  const retryMedia = retrySource ? () => {
    cancelPendingPlayback();
    autoplayBlocked.current = false;
    if (native.fallback) retryHandoff.current = native.fallback;
    retrySource();
  } : undefined;
  // A non-null UI identity enables the timeline. It never becomes a media src.
  const currentMediaUrl = native.active ? "native:" + native.key : webUrl;
  const getActivePlaybackElement = useCallback((): HTMLMediaElement | null => {
    if (currentMediaType === "video") return videoRef.current;
    if (currentMediaType === "audio") return audioRef.current;
    return null;
  }, [currentMediaType]);
  const handleStopPlayback = useCallback(() => {
    cancelPendingPlayback();
    pauseStream(getActivePlaybackElement());
    playback.stop();
    setNowPlayingOpen(false);
    setActiveMedia(null);
    setCurrentTimeSeconds(0);
    setOverlayTime(0);
    setPlaybackErrorMessage(null);
  }, [cancelPendingPlayback, getActivePlaybackElement, playback.stop]);
  const sleepTimer = useSleepTimer(handleStopPlayback, decoderEntry, native.active);
  const playbackPlan = usePlaybackPlan(webSession, audioRef, pendingPlayId ? null : webUrl, sleepTimer.timer?.track);
  const playingOffline = !!playbackWork && (isOfflineWorkId(playbackWork.id) || isLocalComicId(playbackWork.id)
    || (native.active ? native.offline : webOffline));
  const scrub = useMemo<PlaybackScrubScope>(() => ({
    offline: playingOffline,
    mediaUrl: currentMediaUrl, transport: { current: native.active ? native.clock.transport : null },
    mediaRef: native.active ? undefined : currentMediaType === "video" ? videoRef : audioRef,
  }), [currentMediaUrl, currentMediaType, playingOffline, native.active, native.clock]);
  const previousTrack = useCallback(() => {
    cancelPendingPlayback();
    if (native.active) return native.issue({ op: "previous" });
    if (playbackPlan) {
      if (playbackPlan.previousIndex != null) playback.playAt(playbackPlan.previousIndex);
    } else playback.previous();
  }, [cancelPendingPlayback, native.active, native.issue, playbackPlan, playback.playAt, playback.previous]);
  const nextTrack = useCallback(() => {
    cancelPendingPlayback();
    if (native.active) return native.issue({ op: "next" });
    if (playbackPlan) {
      if (playbackPlan.nextIndex != null) playback.playAt(playbackPlan.nextIndex);
    } else playback.next();
  }, [cancelPendingPlayback, native.active, native.issue, playbackPlan, playback.next, playback.playAt]);
  const canPrevious = native.active ? native.canPrevious : playback.canPrevious;
  const canNext = native.active ? native.canNext : playback.canNext;
  const currentFilePath = (webSource ?? playingMedia)?.path ?? null;
  // A late cache resolution can replace null with a URL even after a playback
  // error. Only a source change or an actual recovery can clear that error.
  useEffect(() => {
    // A native skip may report its new selection and a denied grant together.
    if (!native.failed) resetWebFailure();
  }, [native.failed, resetWebFailure, currentFilePath, playbackWork?.id, webSource?.url, webSource?.streamUrl]);
  const resumeCurrent = useCallback(() => {
    autoplayBlocked.current = false;
    if (native.active) return native.playAt();
    if (retryMedia) return retryMedia();
    const element = getActivePlaybackElement();
    if (!element || !currentMediaUrl || retryFailedStream(element) || !element.paused) return;
    const requestId = playbackRequestRef.current;
    void Promise.resolve(element.play()).catch((error) => {
      const message = describePlayRejection(error);
      if (message && playbackRequestRef.current === requestId && !isReconnecting(element)) reportWebFailure(message);
    });
  }, [currentMediaUrl, getActivePlaybackElement, native.active, native.playAt, retryMedia, reportWebFailure]);
  const {
    cues: subtitleCues, path: currentSubtitlePath, selection: subtitleSelection, feedback: detailSubtitleFeedback,
    select: handleSelectSubtitle, selectForDetail: handleSelectDetailSubtitle, timing: subtitleTiming, detailSelection: detailSubtitleSelection,
  } = usePlaybackSubtitles(playbackWork?.id, playingComic ? null : playingMedia, selectedWork?.id, playbackWork);
  const audioDetail = nowPlayingOpen && currentMediaType === "audio";
  const waitingForLyrics = Boolean(subtitleSelection?.pendingPath && !currentSubtitlePath);
  const detailQueue = useNowPlayingQueue({
    enabled: audioDetail,
    hasLyrics: subtitleCues.length > 0 || waitingForLyrics,
    queueLength: playback.session?.queue.length ?? 0,
  });
  const detailHasPlayer = playbackWork?.id === selectedWork?.id && (playbackStarted || native.pausedAfterStart || Boolean(location && !native.failed && !webFailed && !retryLookup));
  const currentEntry = useMemo(() => playbackWork && playingMedia && selectedWork &&
    matchingPlaybackEntry(playbackWork, playingMedia, selectedWork), [playbackWork, playingMedia, selectedWork]);
  const detailPlaying = detailHasPlayer ? currentEntry ?? playingMedia : null;
  const activeDetailVideo = detailPlaying?.type === "video" ? detailPlaying : null;
  const kikoeruRoot = activeRemoteRoot(libraryRoots, "kikoeru");
  const asmrRoot = activeRemoteRoot(libraryRoots, "asmr");
  const downloadRoot = showKikoeru && window.dlsitePlayer?.supportsNasDownload ? kikoeruRoot : null;
  const favoriteWorks = useMemo(() => showingFavorites ? resolveFavorites(favorites.entries, allWorks, asmrRoot) : [],
    [showingFavorites, favorites.entries, allWorks, asmrRoot]);
  const favoriteCount = useMemo(() => favorites.entries.filter(entry =>
    entry.remote || (isVoiceComicWork(entry) ? voiceComicEnabled : historyOnly || indexedIds.has(entry.id))
  ).length, [indexedIds, favorites.entries, voiceComicEnabled, historyOnly]);
  const resolveWorkRoot = useCallback((work: WorkSummary) => {
    if (!isKikoeruWork(work)) return null;
    if (kikoeruRoot && isWorkFromKikoeruRoot(work, kikoeruRoot)) return kikoeruRoot;
    if (asmrRoot && isWorkFromKikoeruRoot(work, asmrRoot)) return asmrRoot;
    return null;
  }, [kikoeruRoot, asmrRoot]);
  const playbackRoot = playbackWork ? resolveWorkRoot(playbackWork) : null;
  const remoteHistory = useMemo(() => new Map(works.filter(isKikoeruWork).map((work) => [work.id, work])), [works]);
  const detailRoot = selectedWork ? resolveWorkRoot(selectedWork) : null;
  const detailCatalogHidden = !showKikoeru && !!detailRoot && detailRoot === kikoeruRoot;
  const selfHostedSource = useKikoeruSource(
    window.dlsitePlayer?.isTauri && showKikoeru && detailRoot && detailRoot === asmrRoot
      && location?.workId !== selectedWork?.id ? selectedWork : null,
    kikoeruRoot,
  );
  const kikoeru = useKikoeruLibrary({
    catalogEnabled: showKikoeru && (!mobile || activeView === "kikoeru"),
    batchSize,
    history: remoteHistory,
    ...remoteBrowse.kikoeru,
    selectedWork: detailRoot && detailRoot === kikoeruRoot ? selectedWork : null,
    root: kikoeruRoot,
  });
  const asmrLibrary = useKikoeruLibrary({
    catalogEnabled: !mobile || activeView === "asmr",
    batchSize,
    history: remoteHistory,
    ...remoteBrowse.asmr,
    root: startupAsmrPending ? null : asmrRoot,
    selectedWork: detailRoot && detailRoot === asmrRoot ? selectedWork : null,
  });
  useEffect(() => {
    if (mobile || !window.dlsitePlayer?.isTauri || activeView !== "recent" || loadingHistory ||
        selectedWork || nowPlayingOpen) return;
    const covers = [showKikoeru && kikoeru.pageData, asmrLibrary.pageData].flatMap(page =>
      page ? page.items.slice(0, 8).map(work => cardPreview(work.coverPath ?? "")) : []);
    if (voiceComicEnabled) covers.push(...voiceComic.displayWorks.slice(0, 8).map(work => work.coverUrl ?? ""));
    return prepareCatalogCovers(covers);
  }, [mobile, activeView, loadingHistory, selectedWork, nowPlayingOpen, showKikoeru, kikoeru.pageData,
    asmrLibrary.pageData, voiceComicEnabled, voiceComic.displayWorks]);
  const remoteDetail = kikoeru.detailQuery.data ?? asmrLibrary.detailQuery.data;
  const asmr = useAsmrServers();
  const asmrUsername = kikoeru.accounts.find((account) => account.serverUrl === asmrRoot?.path)?.username ?? null;

  // A trip to another screen keeps the account's lists warm. Losing the
  // account (including expired credentials) must end that cache lifetime.
  useLayoutEffect(() => {
    if (!asmrRoot || !asmrUsername || asmrLibrary.authRequired) return;
    const queryKey = asmrPlaylistKey(asmrRoot, asmrUsername);
    const pressure = (event: Event) => {
      if ((event as CustomEvent).detail !== "memory-warning") return;
      queryClient.removeQueries({ queryKey, fetchStatus: "idle", predicate: query =>
        !query.getObserversCount() && !queryClient.isMutating({ mutationKey: query.queryKey }) });
    };
    window.addEventListener("kuma:audio-session", pressure);
    return () => {
      window.removeEventListener("kuma:audio-session", pressure);
      queryClient.removeQueries({ queryKey });
    };
  }, [queryClient, asmrUsername, asmrRoot?.id, asmrRoot?.path, asmrLibrary.authRequired]);

  useLayoutEffect(() => {
    setPlaylistError(null);
    setNextNode(null);
  }, [asmrUsername, asmrRoot?.id, asmrRoot?.path]);

  const openServerSettings = useCallback((view: RemoteLibraryView | SetupService, openPlaylistsAfterLogin = false) => {
    openPlaylistsAfterLoginRef.current = openPlaylistsAfterLogin;
    cancelPendingPlayback();
    setSelectedWork(null);
    setActiveMedia(null);
    openSettings(view);
  }, [cancelPendingPlayback, openSettings]);

  // A local scan can finish with a snapshot taken before a server was
  // removed or switched. Such a read still owns its local folders.
  const remoteRootsRevision = useRef(0);
  const applyRootSnapshot = useCallback((roots: LibraryRootSummary[], revision: number) => {
    if (remoteRootsRevision.current === revision) setLibraryRoots(roots);
    else setLibraryRoots(current => [
      ...current.filter(root => root.type === "kikoeru"),
      ...roots.filter(root => root.type !== "kikoeru"),
    ]);
  }, []);
  const refreshLibraryRoots = useCallback(async (): Promise<LibraryRootSummary[]> => {
    const revision = remoteRootsRevision.current;
    const roots = await api.invoke<LibraryRootSummary[]>(channels.libraryListRoots);
    const validRoots = Array.isArray(roots) ? roots.filter(isLibraryRootSummary) : [];
    applyRootSnapshot(validRoots, revision);
    return validRoots;
  }, [applyRootSnapshot]);

  const refreshWorks = useCallback(async (
    recentOnly = false, changed?: (id: string) => boolean,
    history?: { disposed?: () => boolean; retry?: boolean },
  ): Promise<WorkSummary[]> => {
    // Replay only confirmed changes that raced this snapshot. A new scan can
    // change titles and file counts independently of a playback checkpoint.
    const read = startWorkRead();
    const { additions, offlineChanges, edits, playback } = read;
    pendingWorkRead.current = read;
    if (history?.retry) setLoadingHistory(true);
    let validWorks: WorkSummary[];
    try {
      const updatedWorks = recentOnly
        ? await api.invoke<WorkSummary[]>(channels.libraryListWorks, { recentOnly: true })
        : await api.invoke<WorkSummary[]>(channels.libraryListWorks);
      validWorks = Array.isArray(updatedWorks) ? updatedWorks.filter(isWorkSummary) : [];
      if (pendingWorkRead.current === read && !history?.disposed?.()) {
        // Completed offline writes replace a whole album, including a deletion.
        if (offlineChanges.size) validWorks = validWorks.filter(work => !offlineChanges.has(work.id));
        const applyChanges = (work: WorkSummary) => {
          const fields = playback.get(work.id);
          return edits.reduce(applyWorkEdit, fields ? { ...work, ...fields } : work);
        };
        if (edits.length || playback.size) validWorks = validWorks.map(applyChanges);
        setHistoryError(null);
        if (additions.size) for (const row of validWorks) additions.delete(row.id);
        setWorks(additions.size || offlineChanges.size
          ? current => [...validWorks, ...current.filter(row => additions.has(row.id) || offlineChanges.has(row.id)).map(applyChanges)]
          : validWorks);
        if (changed) setMediaRevision(value => value + 1);
        setHistoryOnly(recentOnly);
      }
    } catch (error) {
      if (!history) throw error;
      if (pendingWorkRead.current === read && !history.disposed?.()) {
        setHistoryError(formatDesktopError(error, "").trim() || "播放记录暂时无法读取，请稍后重试。");
      }
      return [];
    } finally {
      if (pendingWorkRead.current === read) {
        pendingWorkRead.current = null;
        if (!history?.disposed?.()) setLoadingHistory(false);
      }
    }
    // A rescan or a remounted share can change paths without changing the work ID.
    if (changed) await refreshDirectories(queryClient, changed);
    return validWorks;
  }, [queryClient]);

  const keepOffline = showingOffline || (activeView === "settings" && settingsSource === "offline");
  const downloads = useOfflineDownloads(offline, keepOffline, (text, failed, affectedId, updated) => {
    setOfflineError(failed ? text : null);
    setSuccessNotice(failed ? null : { text });
    if (!affectedId) return;
    if (updated !== undefined) {
      pendingWorkRead.current?.offlineChanges.add(affectedId);
      setWorks(current => updated ? upsertWorkSummary(current, updated) : current.filter(work => work.id !== affectedId));
      setSelectedWork(current => current?.id === affectedId ? updated : current);
      setMediaRevision(value => value + 1);
    }
    const cover = updated?.coverPath ?? works.find(work => work.id === affectedId)?.coverPath;
    if (cover) clearLocalCovers([cover]);
    void refreshDirectories(queryClient, id => id === affectedId);
  }, (id, paths) => {
    const removed = new Set(paths);
    playback.detachSource((work, track) => work.id === id && removed.has(track.relativePath));
  }, apply => {
    setWorks(current => current.map(apply));
    setSelectedWork(current => current && apply(current));
  });
  const { setManaging: setOfflineManager, setSource: setDownloadSource } = downloads;
  useEffect(() => {
    if (!remoteDetail) return;
    // Tracks and details load in parallel. A late detail also belongs to an
    // open picker, but must not replace its directory or selected files.
    const apply = (current: WorkSummary | null) => {
      if (current?.id !== remoteDetail.id) return current;
      const incoming = remoteDetail.metadataJson;
      const metadataJson = incoming ? { ...current.metadataJson, ...incoming } : current.metadataJson;
      if (metadataJson && incoming && current.metadataJson) {
        for (const key of ["genres", "voiceActors", "circle", "release", "durationMs", "totalDurationMs"]) {
          const value = incoming[key];
          if ((!value || (Array.isArray(value) && !value.length)) && current.metadataJson[key]) {
            metadataJson[key] = current.metadataJson[key];
          }
        }
      }
      return {
        ...current, metadataJson, title: remoteDetail.title ?? current.title,
        language: incoming?.language || current.language === "unknown" ? remoteDetail.language : current.language,
        creator: remoteDetail.creator ?? current.creator, coverPath: remoteDetail.coverPath ?? current.coverPath,
      };
    };
    setSelectedWork(apply);
    setDownloadSource(apply);
  }, [remoteDetail, setDownloadSource]);
  const offlineScope = JSON.stringify([downloads.revision, kikoeruRoot?.id, kikoeruRoot?.path, asmrRoot?.id,
    asmrRoot?.path, asmrUsername, kikoeru.accounts.find(a => a.serverUrl === kikoeruRoot?.path)?.username]);
  // Share the picker's verified list. The original work remains the queue and
  // history owner, even when the decoder uses a file from the local album.
  const onlineDetailId = detailRoot && selectedWork ? selectedWork.id : "";
  const cachedDetail = useQuery({
    ...fileQuery(offline!, onlineDetailId), enabled: !!offline && !!onlineDetailId,
  });
  const cachedAlbum = onlineDetailId && !cachedDetail.isError ? cachedDetail.data?.album : undefined;
  const coverage = useMemo(() => selectedWork && cachedAlbum
    ? offlineCoverage(selectedWork, cachedAlbum.files) : undefined,
  [selectedWork?.mediaFiles, selectedWork?.subtitleFiles, cachedAlbum]);
  const managedSource = downloads.managing && playingOffline && playbackRoot ? playbackWork?.id : undefined;
  const managedCopy = useQuery({
    ...fileQuery(offline!, managedSource ?? ""), enabled: !!offline && !!managedSource,
  });
  const needsIndex = activeView === "library" || showingFavorites || activeView.startsWith("collection:");
  useEffect(() => {
    if (!historyOnly || !needsIndex) return;
    setLoadingHistory(true);
    void refreshWorks().catch(() => {
      setScanMessage("读取本机资料库失败，请重新打开本机页面。");
    });
  }, [historyOnly, needsIndex, refreshWorks]);

  // Replay only writes committed while a snapshot was in flight. This keeps
  // unseen lists on startup without reviving a deleted list or undoing edits.
  const commitCollectionEdit = useCallback((edit: CollectionEdit) => {
    for (const pending of pendingCollectionReads.current) pending.push(edit);
    setCollections(edit);
  }, []);

  const refreshCollections = useCallback(async (disposed?: () => boolean) => {
    const pending = pendingCollectionReads.current;
    const older = [...pending];
    const edits: CollectionEdit[] = [];
    pending.add(edits);
    try {
      const lists = await api.invoke<CollectionSummary[]>(channels.collectionList);
      if (disposed?.() || !pending.has(edits) || !Array.isArray(lists)) return;
      for (const read of older) pending.delete(read);
      setCollections(edits.reduce((rows, edit) => edit(rows), lists.filter(isCollectionSummary)));
    } finally {
      pending.delete(edits);
    }
  }, []);

  useEffect(() => {
    selectedWorkRef.current = selectedWork;
  }, [selectedWork]);

  const reconcileIndexedPlayback = useEffectEvent((work: WorkSummary) => {
    // A catalog refresh can renew a comic route before the user taps replay.
    // Preserve the decoder's URL while still refreshing other files and metadata.
    if (playingComic && playingMedia) {
      const renewed = work.mediaFiles.find(item => item.url !== playingMedia.url
        && samePlaybackMedia(work, item, playbackWork?.id, playingMedia));
      if (renewed) {
        const mediaFiles = work.mediaFiles.map(item => item === renewed ? { ...item, url: playingMedia.url } : item);
        work = { ...work, mediaFiles };
      }
    }
    playback.reconcileWorks([work]);
  });
  useEffect(() => {
    if (indexedPlayback && !indexedPlayback.filesDeferred) reconcileIndexedPlayback(indexedPlayback);
  }, [indexedPlayback]);

  useEffect(() => {
    const currentWork = selectedWorkRef.current;
    // Kikoeru directories come from the server; a recent-play snapshot may be older.
    if (!currentWork || isKikoeruWork(currentWork)) return;
    const refreshedWork = allWorks.find((work) => work.id === currentWork.id);
    if (!refreshedWork) return;
    selectedWorkRef.current = refreshedWork;
    setSelectedWork(refreshedWork);
    setActiveMedia((currentMedia) => {
      if (!currentMedia) return currentMedia;
      return refreshedWork.mediaFiles.find((candidate) => (
        (currentMedia.id && candidate.id === currentMedia.id)
        || (candidate.type === currentMedia.type && candidate.relativePath === currentMedia.relativePath)
      )) ?? currentMedia;
    });
  }, [allWorks]);

  const performLibraryRootReconnect = useCallback(async (
    root: LibraryRootSummary,
    mountUrl?: string,
    force = false,
    refreshOnSuccess = true,
  ): Promise<LibraryRootReconnectResult | null> => {
    // Startup and focus checks should never lock the source menu or replace
    // feedback for a scan the user started while a share was offline.
    if (force) {
      setReconnectingRootId(root.id);
      setScanMessage(`正在连接 ${root.name}...`);
    }
    try {
      const result = await api.invoke<LibraryRootReconnectResult>(channels.libraryReconnectRoot, {
        rootId: root.id,
        ...(mountUrl ? { mountUrl } : {}),
        ...(force ? { force: true } : {}),
      });
      setLibraryRoots(current => current.map(item => item.id === root.id && item.status !== "removed"
        && item.path === root.path ? result.root : item));
      if (result.connected) {
        if (force) setLibraryRoot(result.root.path);
        else setLibraryRoot(current => current === root.path ? result.root.path : current);
        if (refreshOnSuccess) await refreshWorks(false, id => id.startsWith(`local:root-${root.id}:`));
      }
      if (force) setScanMessage(result.message);
      return result;
    } catch (error) {
      if (force) setScanMessage(formatDesktopError(error, "NAS 重新连接失败。"));
      return null;
    } finally {
      if (force) setReconnectingRootId((current) => current === root.id ? null : current);
    }
  }, [refreshWorks]);

  const handleReconnectLibraryRoot = useCallback((root: LibraryRootSummary): void => {
    void performLibraryRootReconnect(root, undefined, true).then((result) => {
      if (!result?.needsConfiguration) return;
      setUrlInputDialog({
        title: `设置 ${root.name} 自动连接`,
        description: "这里只保存 NAS 主机和共享名，不保存密码。首次认证时请让 macOS 钥匙串记住密码。",
        initialValue: result.suggestedMountUrl ?? "smb://",
        placeholder: "smb://NAS地址/共享名",
        onSubmit: (mountUrl) => void performLibraryRootReconnect(root, mountUrl, true),
      });
    });
  }, [performLibraryRootReconnect]);

  useEffect(() => {
    const reconnectOnReturn = (): void => {
      if (document.visibilityState === "hidden" || isScanning) return;
      void refreshLibraryRoots().then((roots) => Promise.allSettled(
        roots
          .filter((root) => (root.type === "local" || root.type === "dlsite") && root.status === "unreachable")
          .map((root) => performLibraryRootReconnect(root)),
      )).catch(() => {
        // Cached works remain visible even when reachability probing fails.
      });
    };
    window.addEventListener("focus", reconnectOnReturn);
    document.addEventListener("visibilitychange", reconnectOnReturn);
    return () => {
      window.removeEventListener("focus", reconnectOnReturn);
      document.removeEventListener("visibilitychange", reconnectOnReturn);
    };
  }, [isScanning, performLibraryRootReconnect, refreshLibraryRoots]);

  const remembered = useRef<{ rootId: number; work: WorkSummary; path: string } | null>(null);
  const recordedEntry = useRef<string | null>(null);
  useEffect(() => {
    const previous = remembered.current;
    if (!playbackWork || !playbackRoot || playback.session?.waitingForPlay) recordedEntry.current = null;
    if (previous && native.active && !playback.session?.waitingForPlay &&
        previous.work === playbackWork && previous.rootId === playbackRoot?.id && playingMedia) {
      // The live player already exposes the selected track. Updating the
      // entire history (and the indexes derived from it) on every skip is
      // unnecessary. Preserve the final selection when leaving this work.
      if (playbackStarted) {
        previous.path = playingMedia.relativePath;
        recordedEntry.current = decoderEntry;
      }
      return;
    }
    remembered.current = null;
    if (previous) {
      const id = previous.work.id;
      const path = previous.path;
      keepPlaybackWrite(id, { lastPlayedRelativePath: path });
      setWorks(current => {
        const card = current.find(item => item.id === id);
        return !card || card.lastPlayedRelativePath === path ? current
          : upsertWorkSummary(current, { ...card, lastPlayedRelativePath: path });
      });
    }
    if (!playbackStarted || playback.session?.waitingForPlay || !playbackRoot || !playbackWork || !playingMedia) return;

    const entry = native.active
      ? { rootId: playbackRoot.id, work: playbackWork, path: playingMedia.relativePath } : null;
    remembered.current = entry;
    let disposed = false;
    const card: { id: string; progress?: number } = { id: playbackWork.id };
    pendingCard.current = card;
    // A directory refresh can replace expiring URLs while the decoder is
    // paused. Persist the new catalog without advancing the last-played date.
    const indexOnly = window.dlsitePlayer?.isTauri && playback.session?.retainedEntry
      && recordedEntry.current === decoderEntry;
    void api.invoke<{ ok: boolean; lastPlayedAt: string }>(channels.playbackRememberWork, {
      rootId: playbackRoot.id, work: playbackWork, ...(indexOnly ? { queueOnly: true } : {}),
    }).then(result => {
      if ((entry ? remembered.current !== entry : disposed) || typeof result?.lastPlayedAt !== "string") return;
      recordedEntry.current = decoderEntry;
      const path = entry?.path ?? playingMedia.relativePath;
      const progress = card.progress;
      keepPlaybackWrite(playbackWork.id, { lastPlayedAt: result.lastPlayedAt, lastPlayedRelativePath: path,
        ...(progress !== undefined ? { progress } : {}) });
      setMediaRevision(value => value + 1);
      setWorks(current => upsertWorkSummary(current, {
        ...playbackWork,
        ...(entry || window.dlsitePlayer?.isTauri ? { mediaFiles: [], subtitleFiles: [], filesDeferred: true, hasRemoteMedia: true } : {}),
        progress: progress ?? current.find(work => work.id === playbackWork.id)?.progress ?? playbackWork.progress,
        lastPlayedAt: result.lastPlayedAt,
        lastPlayedRelativePath: path,
      }));
    }).catch(() => {
      if (remembered.current === entry) remembered.current = null;
    }).finally(() => {
      if (pendingCard.current === card) pendingCard.current = null;
    });
    return () => { disposed = true; };
  }, [keepPlaybackWrite, decoderEntry, playbackStarted, playback.session?.waitingForPlay, playbackRoot?.id, playbackWork?.id, native.active,
    native.active ? playbackWork : null, playingMedia?.id, playingMedia?.path]);

  useEffect(() => {
    if (!playbackStarted || playback.session?.waitingForPlay || !voiceComicEnabled || !playbackWork || !isVoiceComicWork(playbackWork) || !playingMedia?.id) return;
    let disposed = false;
    void voiceComic.remember(playbackWork, playingMedia.id).catch(() => {
      if (!disposed) setScanMessage("当前视频仍可播放，但最近播放记录未能保存，请稍后重试。");
    });
    return () => { disposed = true; };
  }, [playbackStarted, playback.session?.waitingForPlay, voiceComicEnabled, voiceComic.remember, playbackWork?.id, playingMedia?.id]);

  useEffect(() => {
    let disposed = false;
    void (async () => {
      // Show history independently of saved servers, their reachability and other caches.
      void refreshWorks(historyFirst, undefined, { disposed: () => disposed });
      const cachedDataPromise = Promise.allSettled([
        api.invoke<string | null>(channels.settingsGet, libraryRootSettingKey),
        refreshCollections(() => disposed),
      ]).then(([rootPathResult]) => {
        if (disposed) return;
        if (
          rootPathResult.status === "fulfilled" &&
          typeof rootPathResult.value === "string" &&
          rootPathResult.value.length > 0
        ) {
          setLibraryRoot(rootPathResult.value);
        }
      });

      let validRoots: LibraryRootSummary[] = [];
      try {
        const cachedRoots = await api.invoke<LibraryRootSummary[]>(channels.libraryListRoots, { checkReachability: false });
        if (disposed) return;
        validRoots = Array.isArray(cachedRoots) ? cachedRoots.filter(isLibraryRootSummary) : [];
        setLibraryRoots(validRoots);
        const offlineFilesystemRoots = validRoots.filter(
          (root) => (root.type === "local" || root.type === "dlsite") && root.status === "unreachable",
        );
        if (offlineFilesystemRoots.length > 0) {
          void Promise.allSettled(offlineFilesystemRoots.map((root) => performLibraryRootReconnect(root)));
        }
      } catch {
        if (!disposed) setScanMessage("读取本地目录缓存失败。");
      }

      if (disposed) return;
      setStartupConnectionPending(false);
      const savedAsmr = activeRemoteRoot(validRoots, "asmr");
      if (savedAsmr) {
        try {
          const autoSelect = await api.invoke(channels.settingsGet, asmrAutoSelectSettingKey);
          if (disposed) return;
          if (autoSelect === true) {
            const connected = await api.invoke<{ root: LibraryRootSummary }>(channels.kikoeruConnect, {
              rootId: savedAsmr.id, serverUrl: savedAsmr.path,
            });
            if (!disposed && connected?.root && isLibraryRootSummary(connected.root)) {
              await refreshKikoeruAccounts(queryClient);
              if (disposed) return;
              remoteRootsRevision.current++;
              setLibraryRoots((current) => storeConnectedRoot(current, connected.root));
            }
          }
        } catch (error) {
          if (!disposed) {
            if (window.dlsitePlayer?.isTauri) {
              const reason = formatAsmrCatalogError(error);
              setRouteNotice(/HTTP 522\b/.test(reason)
                ? "ASMR.ONE 自动选线超时（HTTP 522），已保留原节点。"
                : `ASMR.ONE 自动选线未完成，已保留原节点。${reason}`);
            } else {
              setScanMessage(`自动选线未完成，保留原节点。${formatKikoeruError(error)}`);
            }
          }
        }
      }
      if (!disposed) setStartupAsmrPending(false);
      await cachedDataPromise;
    })().catch(() => {
      if (!disposed) {
        setLoadingHistory(false);
        setStartupConnectionPending(false);
        setStartupAsmrPending(false);
        setScanMessage("读取本地目录缓存失败。");
      }
    });

    return () => {
      disposed = true;
    };
  }, [performLibraryRootReconnect, queryClient, historyFirst, refreshWorks, refreshCollections]);

  const latestScanBatch = useRef(0);
  const scanControl = useRef({
    running: false, accepting: false, importing: false, stopRequested: false, batch: undefined as number | undefined,
  });
  useEffect(() => {
    const dispose = api.on(channels.libraryScanProgress, (payload) => {
      const control = scanControl.current;
      if (!control.accepting || control.stopRequested || !isScanProgress(payload)) return;
      if (control.batch !== undefined && payload.batch !== control.batch) return;
      if (payload.batch !== undefined && control.batch === undefined) {
        // A late message from the previous import must never enable controls
        // while a new system picker is open.
        if (payload.batch <= latestScanBatch.current) return;
        latestScanBatch.current = payload.batch;
      }
      control.batch = payload.batch;
      if (payload.phase === "completed") control.accepting = false;
      setScanMode(!control.accepting || payload.batch === undefined ? "waiting" : payload.phase === "paused" ? "paused" : "running");
      setScanMessage(formatScanProgress(payload, control.importing));
    });
    return () => {
      dispose?.();
    };
  }, []);

  const localMove = useRef<{ entry: string; from: string; to: string } | null>(null);
  const trackLocalMoves = useEffectEvent((cards: WorkSummary[]) => {
    for (const [index, card] of cards.entries()) {
      if (!("localTrackRenames" in card)) continue;
      const { localTrackRenames, ...summary } = card;
      cards[index] = summary;
      if (webSession?.work.id !== card.id || card.sourceType !== "local") continue;
      noteLocalMoves(webSession.work, localTrackRenames);
      const next = movedLocalFile(webSession.work, webSession.track);
      if (next && webEntry) localMove.current = { entry: webEntry, from: webSession.track.path, to: next.path };
      // An equal-sized name swap can leave every catalog field unchanged.
      // Do not let structural sharing reuse the pre-scan directory objects.
      void queryClient.resetQueries({ queryKey: [channels.libraryWorkFiles, card.id], exact: true });
    }
  });
  useEffect(() => {
    const dispose = api.on(channels.libraryWorkFound, (payload) => {
      // The scanner may group adjacent cards into one update.
      const cards = Array.isArray(payload) ? payload.filter(isWorkSummary)
        : isWorkSummary(payload) ? [payload] : [];
      if (!cards.length) return;
      trackLocalMoves(cards);
      setMediaRevision(value => value + 1);
      setWorks(current => {
        if (cards.length === 1) return upsertWorkSummary(current, cards[0]);
        const byId = new Map(current.map(work => [work.id, work]));
        for (const card of cards) byId.set(card.id, card);
        return Array.from(byId.values());
      });
    });
    const disposeMetadata = api.on(channels.libraryMetadataUpdated, (payload) => {
      const update = payload as Pick<WorkSummary, "id" | "title" | "coverPath" | "metadataJson">;
      if (!update?.id || !update.metadataJson) return;
      setWorks((current) => current.map((work) => work.id === update.id ? {
        ...work,
        title: keepsLocalTitle(work.metadataJson) ? work.title : update.title ?? work.title,
        coverPath: update.coverPath ?? work.coverPath,
        metadataJson: {
          ...update.metadataJson,
          ...(work.metadataJson?.localMetadataOverride ? { localMetadataOverride: true } : {}),
          ...(keepsLocalTitle(work.metadataJson) ? { localTitleOverride: true } : {}),
          ...(work.metadataJson?.localCreatorOverride !== undefined
            ? { localCreatorOverride: work.metadataJson.localCreatorOverride } : {}),
        },
      } : work));
    });
    return () => {
      dispose?.();
      disposeMetadata?.();
    };
  }, []);

  const scanLibrary = useCallback(async (requests: LibraryScanPayload[]) => {
    if (scanControl.current.running || isClearingPendingMetadata) return;
    if (!requests.length) {
      setScanMessage("请先添加一个资料库。");
      return;
    }
    const importing = Boolean(mobile && !requests[0].rootPath);
    const control: typeof scanControl.current = {
      running: true, accepting: false, importing, stopRequested: false, batch: undefined,
    };
    scanControl.current = control;
    setIsScanning(true);
    setSuccessNotice(null);
    setScanMessage(requests[0].rootPath ? "正在重新扫描资料库..." : importing
      ? "等待系统选取并准备文件…" : "请选择资料库目录...");
    const failures: string[] = [];
    const scanned: WorkSummary[] = [];
    let completed = 0;
    let stopped = false;
    let skipped = false;
    try {
      for (const request of requests) {
        if (stopped) break;
        if (control.stopRequested) {
          skipped = true;
          break;
        }
        control.accepting = true;
        control.batch = undefined;
        // Only expose controls once the host has assigned this scan a batch.
        setScanMode("waiting");
        try {
          const result = await api.invoke<LibraryScanResponse>(channels.libraryScan, request);
          if (result.cancelled) {
            setScanMessage(null);
            return;
          }
          if (result.stopped && !result.rootPath && !result.works.length && request.rootPath
              && !completed && !failures.length) {
            // Stopped before indexing. Another full read would immediately
            // launch new reachability checks for the share we just stopped.
            setScanMessage("扫描已停止，已保留原有资料库索引。");
            return;
          }
          for (const work of result.works) if (isWorkSummary(work)) scanned.push(work);
          if (result.rootPath) setLibraryRoot(result.rootPath);
          if (result.stopped) stopped = true;
          else completed++;
        } catch (error) {
          const reason = formatDesktopError(error, "扫描失败，已继续显示上次索引。");
          failures.push(requests.length > 1 ? `${request.rootPath}（${reason}）` : reason);
        } finally {
          control.accepting = false;
          setScanMode("waiting");
        }
      }

      if (importing && stopped && !scanned.length) {
        setScanMessage("导入已停止，本次没有新增作品。");
        return;
      }
      if (importing && completed) setScanMessage("正在更新资料库…");
      const changed = new Set(scanned.map(work => work.id));
      clearLocalCovers(scanned.flatMap(work => work.coverPath ? [work.coverPath] : []));
      const refreshed = await Promise.allSettled([refreshWorks(false, id => changed.has(id)), refreshLibraryRoots(), refreshCollections()]);
      if (refreshed[0].status === "fulfilled" && !refreshed[0].value.length && scanned.length) setWorks(scanned);
      if (refreshed.some((result) => result.status === "rejected")) failures.push("界面刷新未完成，请刷新重试。");
      const summary = importing ? `已导入 ${scanned.length} 个作品。` : requests.length === 1
        ? `已从该来源扫描 ${scanned.length} 个作品。`
        : `已扫描 ${completed} 个来源，共 ${scanned.length} 个作品。`;
      if (stopped) {
        const action = importing ? "导入" : "扫描";
        setScanMessage(`${action}已停止，已保留本次${action}的 ${scanned.length} 个作品。${failures.join(" ")}`);
      } else if (skipped) {
        setScanMessage(`${summary}已停止扫描后续来源。${failures.join(" ")}`);
      } else if (failures.length) {
        setScanMessage((completed ? summary : "") + failures.join(" "));
      } else {
        setScanMessage(null);
        setSuccessNotice({ text: summary });
      }
    } finally {
      control.running = false;
      setIsScanning(false);
    }
  }, [isClearingPendingMetadata, mobile, refreshCollections, refreshLibraryRoots, refreshWorks]);

  const [refreshingCollection, setRefreshingCollection] = useState(false);
  const refreshActiveCollection = useCallback(async () => {
    setRefreshingCollection(true);
    setScanMessage(null);
    const results = await Promise.allSettled([
      showingFavorites ? favorites.refetch({ throwOnError: true }) : refreshCollections(), refreshWorks(),
      ...(voiceComicEnabled && collectionComicIds.length ? [voiceComic.refreshCollection()] : []),
    ]);
    if (results.some((result) => result.status === "rejected")) setScanMessage("列表未能完整刷新，请稍后重试。");
    else setSuccessNotice({ text: "列表已刷新。" });
    setRefreshingCollection(false);
  }, [refreshCollections, refreshWorks, voiceComicEnabled, collectionComicIds, voiceComic.refreshCollection,
    showingFavorites, favorites.refetch]);

  const releaseSource = useCallback((root: LibraryRootSummary) => {
    const matches = (work: WorkSummary) => isKikoeruWork(work) && isWorkFromKikoeruRoot(work, root);
    if (preparing.current?.startsWith(`kikoeru:root-${root.id}:`)) cancelPendingPlayback();
    if (selectedWorkRef.current && matches(selectedWorkRef.current)) {
      fileRefreshRequestRef.current++;
      setFileRefresh(null);
      setActiveMedia(null);
      lightbox.closeLightbox();
    }
    setDownloadSource(current => current && matches(current) ? null : current);
    setLocation(current => current?.origin && matches(current.origin.work)
      ? { ...current, origin: undefined } : current);
    setMediaRevision(value => value + 1);
    clearSourceSubtitles(root.id);
    queryClient.removeQueries({ queryKey: offlineDetails, predicate: query =>
      String(query.queryKey[2]).startsWith(`kikoeru:root-${root.id}:`) });
    invalidatePlaybackSource(root.id);
    clearCoverPool();
    queryClient.removeQueries({ queryKey: ["kikoeru", root.id, root.path], type: "inactive" });
    playback.detachSource(matches);
    setSelectedWork(current => current && matches(current) ? null : current);
  }, [cancelPendingPlayback, lightbox.closeLightbox, playback.detachSource, queryClient, setDownloadSource]);

  const expiredKikoeru = kikoeru.authRequired ? kikoeruRoot : null;
  const expiredAsmr = asmrLibrary.authRequired ? asmrRoot : null;
  const handleExpired = useEffectEvent((root: LibraryRootSummary | null) => {
    if (!root) return;
    const view = remoteLibraryView(root.path);
    if (activeView !== view && activeView !== "settings" && selectedWork && isWorkFromKikoeruRoot(selectedWork, root)) {
      setQuickPlayError(`${view === "asmr" ? "ASMR.ONE" : "Kikoeru"} 需要重新登录，请在设置中连接。`);
    }
    releaseSource(root);
  });
  useEffect(() => handleExpired(expiredKikoeru), [expiredKikoeru?.id, expiredKikoeru?.path]);
  useEffect(() => handleExpired(expiredAsmr), [expiredAsmr?.id, expiredAsmr?.path]);

  const connectKikoeruLibrary = useCallback(async (
    serverUrl: string,
    credentials?: { username: string; password: string },
    options?: { manualAsmrNode: true; destination: number },
  ): Promise<void> => {
    const destination = options?.destination ?? navigation.current;
    const url = normalizeKikoeruBaseUrl(serverUrl.trim());
    const view = remoteLibraryView(url);
    const connecting = connectionInFlightRef.current;
    if ((view === "asmr" ? startupAsmrPending : startupConnectionPending) || connecting.has(view)) {
      throw new Error("正在连接服务器，请稍候。");
    }
    connecting.add(view);
    if (view === "asmr") setNextNode(null);
    const openPlaylistsAfterLogin = openPlaylistsAfterLoginRef.current;
    setScanMessage(null);
    try {
      const previousRoot = view === "asmr" ? asmrRoot : kikoeruRoot;
      const previousUser = kikoeru.accounts.find(account => account.serverUrl === previousRoot?.path)?.username;
      const connect = view === "asmr" ? asmrLibrary.connect : kikoeru.connect;
      const result = await connect({
        serverUrl: url, ...credentials,
        ...(options?.manualAsmrNode && view === "asmr" ? { manualAsmrNode: true } : {}),
      });
      if (view === "asmr") setRouteNotice(null);
      setQuickPlayError(null);
      remoteRootsRevision.current++;
      setLibraryRoots((current) => storeConnectedRoot(current, result.root));
      const changedAccount = credentials && credentials.username.trim() !== previousUser;
      if (changedAccount || result.root.path !== previousRoot?.path || result.root.id !== previousRoot?.id) {
        if (previousRoot) releaseSource(previousRoot);
        // ASMR.ONE mirrors share one catalog. Kikoeru tag IDs belong to a particular server.
        if (view === "kikoeru") updateRemoteBrowse(view, initialRemoteFilters);
        if (navigation.current === destination) catalogReturn.current = null;
      }
      const stayInSettings = activeView === "settings" && settingsServer !== "kikoeru" && view === "kikoeru";
      // A connection that opens a different catalog is an explicit navigation,
      // not a return to the work underneath Settings.
      if (activeView === "settings" && !stayInSettings && navigation.current === destination) {
        catalogReturn.current = null;
        setSelectedWork(null);
        setOfflineManager("");
      }
      setActiveView((current) => {
        if (navigation.current !== destination || current !== activeView || current === "asmr-playlists") return current;
        if (stayInSettings) return current;
        return view === "asmr" && (credentials || openPlaylistsAfterLogin && asmrUsername)
          ? "asmr-playlists" : view;
      });
      void refreshWorks().catch(() => {});
    } catch (error) {
      if (activeView !== "settings" && activeView !== "asmr" && activeView !== "kikoeru") {
        setScanMessage(formatKikoeruError(error));
      }
      throw error;
    } finally {
      connecting.delete(view);
    }
  }, [activeView, asmrLibrary.connect, asmrRoot, asmrUsername, kikoeru.connect, kikoeru.accounts, kikoeruRoot, releaseSource,
    refreshWorks, settingsServer, setOfflineManager, startupAsmrPending, startupConnectionPending, updateRemoteBrowse]);

  const removeKikoeru = async (address: string) => {
    const serverUrl = kikoeruAccountKey(address);
    const pending = connectionInFlightRef.current;
    if (isAsmrServerUrl(serverUrl) || startupConnectionPending || pending.has("kikoeru")) {
      throw new Error("当前无法移除此连接，请稍后重试。");
    }
    pending.add("kikoeru");
    try {
      await kikoeru.removeConnection(serverUrl);
      // Only this address was changed. A concurrent ASMR login or local scan
      // may already have committed newer data than the returned snapshot.
      remoteRootsRevision.current++;
      setLibraryRoots(current => current.filter(root => root.type !== "kikoeru" || root.path !== serverUrl));
      if (kikoeruRoot?.path === serverUrl) {
        releaseSource(kikoeruRoot);
        updateRemoteBrowse("kikoeru", initialRemoteFilters);
        setQuickPlayError(null);
      }
    } finally {
      pending.delete("kikoeru");
    }
  };

  const switchingPlayback = Boolean(asmrRoot && playbackRoot === asmrRoot && !playback.session?.waitingForPlay);
  const switchNode = async (
    serverUrl: string,
    credentials?: { username: string; password: string },
    destination = navigation.current,
  ) => {
    setNextNode(null);
    // Pin this request without changing the saved preference before login succeeds.
    await connectKikoeruLibrary(serverUrl, credentials, { manualAsmrNode: true, destination });
    if (!asmr.autoSelect) return;
    try {
      await asmr.setAutoSelect(false);
    } catch {
      setRouteNotice("已切换节点，但未能关闭自动选择。请在设置中重试。");
    }
  };
  const applyNextNode = useEffectEvent((serverUrl: string) => {
    void switchNode(serverUrl, undefined, -1).then(() => setSuccessNotice({ text: "已切换 ASMR.ONE 节点。" }))
      .catch(() => setRouteNotice("ASMR.ONE 节点切换未完成，请在设置中检查连接。"));
  });
  useEffect(() => {
    if (!nextNode || pendingPlayId || !asmrRoot || asmrLibrary.isConnecting) return;
    // Pausing is not the end of a session. Wait for the last track, an
    // explicit stop or playback of another source, without redirecting.
    if (switchingPlayback && !(native.active ? native.ended : currentMediaUrl && getActivePlaybackElement()?.ended)) return;
    applyNextNode(nextNode);
  }, [nextNode, pendingPlayId, asmrRoot, asmrLibrary.isConnecting, switchingPlayback, native.active,
    native.ended, currentMediaUrl, getActivePlaybackElement, playbackTransport.playing]);

  const syncKikoeruLibrary = useCallback(async (serverUrl?: string): Promise<void> => {
    if (serverUrl) {
      return connectKikoeruLibrary(serverUrl).catch(() => {});
    }
    openSettings("kikoeru");
  }, [connectKikoeruLibrary, openSettings]);

  const handleClearRootIndex = useCallback(async (root: LibraryRootSummary): Promise<void> => {
    try {
      const revision = remoteRootsRevision.current;
      const roots = await api.invoke<LibraryRootSummary[]>(channels.libraryClearRootIndex, { rootId: root.id });
      applyRootSnapshot(Array.isArray(roots) ? roots.filter(isLibraryRootSummary) : [], revision);
      setLibraryRoot((current) => current === root.path ? null : current);
      const refreshed = await Promise.allSettled([
        refreshWorks(false, id => id.startsWith(`local:root-${root.id}:`)), refreshCollections(),
      ]);
      const warning = refreshed.some((result) => result.status === "rejected") ? "，界面刷新未完成，请刷新重试。" : "";
      setScanMessage(`已清除来源索引：${root.name}${warning}`);
    } catch (error) {
      setScanMessage(error instanceof Error ? error.message : "清除来源索引失败。");
    }
  }, [applyRootSnapshot, refreshCollections, refreshWorks]);

  const handleClearPendingMetadataWorks = useCallback(async (stableIds: string[]): Promise<void> => {
    setClearPendingMetadataDialogStableIds(null);
    setIsClearingPendingMetadata(true);
    let result: ClearPendingMetadataWorksResult;
    try {
      result = await api.invoke<ClearPendingMetadataWorksResult>(
        channels.libraryClearPendingMetadataWorks,
        { stableIds },
      );
    } catch (error) {
      setScanMessage(formatDesktopError(error, "清除待同步作品失败。"));
      setIsClearingPendingMetadata(false);
      return;
    }

    const cleared = new Set(stableIds);
    const refreshResults = await Promise.allSettled([
      refreshWorks(false, id => cleared.has(id)),
      refreshLibraryRoots(),
      refreshCollections(),
    ]);
    const refreshIncomplete = refreshResults.some((refreshResult) => refreshResult.status === "rejected");
    const resultMessage = result.removed > 0
      ? `已从资料库索引清除 ${result.removed} 个待同步作品，磁盘和 NAS 原文件未删除。`
      : "没有需要清除的待同步作品。";
    setScanMessage(
      refreshIncomplete
        ? `${resultMessage} 但界面刷新未完整完成，请点击刷新重试。`
        : resultMessage,
    );
    setIsClearingPendingMetadata(false);
  }, [refreshCollections, refreshLibraryRoots, refreshWorks]);

  const controlScan = (action: "暂停" | "继续" | "停止") => {
    const control = scanControl.current;
    if (!control.accepting || control.stopRequested || control.batch === undefined) return;
    const { batch } = control;
    const operation = control.importing ? "导入" : "扫描";
    const command = action === "停止" ? channels.libraryScanStop
      : action === "暂停" ? channels.libraryScanPause : channels.libraryScanResume;
    if (action === "停止") {
      control.stopRequested = true;
      setScanMode(control.importing ? "stoppingImport" : "stoppingScan");
    }
    setScanMessage(`正在${action}${operation}…`);
    const pending = api.invoke(command, { batch });
    void pending.catch(error => {
      if (!control.accepting || control.batch !== batch || (control.stopRequested && action !== "停止")) return;
      control.stopRequested = false;
      setScanMode(scanMode);
      setScanMessage(formatDesktopError(error, `${action}${operation}失败。`));
    });
  };

  const startMediaPlaybackNow = useCallback((work: WorkSummary, media: LibraryMediaItem,
    { saved, folderQueue }: StartMediaOptions, sameTrack = false) => {
    if (media.type !== "audio" && media.type !== "video") return;
    const requestId = playbackRequestRef.current;
    const queue = isVoiceComicWork(work) ? [media] : folderQueue;
    const start = (history?: SavedQueue | null) => {
      if (requestId !== playbackRequestRef.current) return;
      preparePlayback(null);
      if (!sameTrack) {
        setCurrentTimeSeconds(0);
        setOverlayTime(0);
        setPlaybackErrorMessage(null);
      }
      playback.start({ work, track: media, saved: history, queue, fromFileTree: !!folderQueue,
        retainedEntry: sameTrack ? decoderEntry ?? undefined : undefined,
        webSource: sameTrack ? playback.session?.webSource : undefined });
    };
    if (!queue && saved === undefined && window.dlsitePlayer?.queueHistory
      && (playback.session?.work.id !== work.id || playback.session.queueMode === "selection")) {
      preparePlayback(work.id);
      void loadPlayback(work).then(start);
    } else start(saved);
  }, [playback, preparePlayback, decoderEntry]);

  // Don't interrupt a running stream when a download finishes. Re-evaluate
  // the source on an explicit tap, without losing the current position.
  const replayCurrent = useCallback((requestId: number) => {
    if (playingOffline || !offline || !playbackRoot) return resumeCurrent();
    if (native.active) return native.playAt(undefined, true);
    if (!switchToOffline) return resumeCurrent();
    const current = () => playbackRequestRef.current === requestId;
    if (native.fallback) retryHandoff.current = native.fallback;
    void switchToOffline(current).then(switched => {
      if (!switched && current()) resumeCurrent();
    });
  }, [playingOffline, offline, playbackRoot, native.active, native.playAt, native.fallback, switchToOffline, resumeCurrent]);

  const handlePlayQueueItem = useCallback((index: number) => {
    const requestId = cancelPendingPlayback();
    if (playback.session?.queueIndex === index) replayCurrent(requestId);
    else if (native.active) native.playAt(index);
    else playback.playAt(index);
  }, [cancelPendingPlayback, native.active, native.playAt, playback.playAt, playback.session?.queueIndex, replayCurrent]);

  const startMediaPlayback = useCallback((work: WorkSummary, media: LibraryMediaItem, options: StartMediaOptions = {}) => {
    if (media.type !== "audio" && media.type !== "video") return;
    const requestId = cancelPendingPlayback();
    if (samePlaybackMedia(work, media, playbackWork?.id, playingMedia)
      && (!isKikoeruWork(work) || (playbackWork && playingMedia
        && matchingPlaybackEntry(playbackWork, playingMedia, work) === media))) {
      // A file click can narrow the current queue without restarting the decoder.
      // The header's Continue action, unlike a track row, keeps the active queue.
      if (options.folderQueue || (playback.session?.fromFileTree && !options.resume)) {
        startMediaPlaybackNow(work, media, options, true);
      }
      replayCurrent(requestId);
      return;
    }
    const filesystemRoot = libraryRoots.find(
      (root) => (root.type === "local" || root.type === "dlsite")
        && root.status !== "removed"
        && mediaPathBelongsToRoot(media.path, root.path),
    );
    const shouldEnsureAvailable = filesystemRoot
      && (filesystemRoot.status === "unreachable" || isNetworkRootPath(filesystemRoot.path));
    if (!shouldEnsureAvailable) {
      startMediaPlaybackNow(work, media, options);
      return;
    }
    const reconnectRoot = filesystemRoot;

    const reconnectAndPlay = async (mountUrl?: string): Promise<void> => {
      const result = await performLibraryRootReconnect(reconnectRoot, mountUrl, true, false);
      if (requestId !== playbackRequestRef.current) return;
      if (!result || !result.connected) preparePlayback(null);
      if (!result) return;
      if (result.needsConfiguration) {
        setUrlInputDialog({
          title: `设置 ${reconnectRoot.name} 自动连接`,
          description: "这里只保存 NAS 主机和共享名，不保存密码。连接成功后会继续播放你刚才选择的文件。",
          initialValue: result.suggestedMountUrl ?? "smb://",
          placeholder: "smb://NAS地址/共享名",
          onSubmit: reconnect,
        });
        return;
      }
      if (!result.connected) return;

      const refreshedWorks = await refreshWorks(false, id => id === work.id || id.startsWith(`local:root-${reconnectRoot.id}:`));
      if (requestId !== playbackRequestRef.current) return;
      const card = refreshedWorks.find(candidate => candidate.id === work.id);
      if (!card) throw new Error("重连后未找到原作品，请刷新资料库。");
      const refreshedWork = card.filesDeferred
        ? { ...card, ...await queryClient.fetchQuery(indexedFiles(card.id)), filesDeferred: false } : card;
      if (requestId !== playbackRequestRef.current) return;
      const refreshedMedia = refreshedWork.mediaFiles.find(
        (candidate) => candidate.type === media.type && candidate.relativePath === media.relativePath,
      );
      if (!refreshedMedia) throw new Error("重连后未找到原文件，请刷新资料库。");
      // A remount changes paths and URLs. Resolve the visible rows against the new mount.
      let folderQueue: LibraryMediaItem[] | undefined;
      if (options.folderQueue) {
        const files = new Map(refreshedWork.mediaFiles.map(item => [item.relativePath, item]));
        folderQueue = options.folderQueue.flatMap(item => {
          const fresh = files.get(item.relativePath);
          return fresh?.type === item.type ? [fresh] : [];
        });
      }
      startMediaPlaybackNow(refreshedWork, refreshedMedia, { folderQueue });
    };

    function reconnect(mountUrl?: string) {
      if (requestId !== playbackRequestRef.current) return;
      preparePlayback(work.id);
      void reconnectAndPlay(mountUrl).catch(error => {
        if (requestId !== playbackRequestRef.current) return;
        preparePlayback(null);
        setScanMessage(formatDesktopError(error, "重新读取文件失败。"));
      });
    }
    reconnect();
  }, [cancelPendingPlayback, preparePlayback, libraryRoots, performLibraryRootReconnect, playback.session?.fromFileTree, playbackWork, playingMedia, queryClient, refreshWorks, replayCurrent, startMediaPlaybackNow]);

  const handleSelectMedia = useCallback((media: LibraryMediaItem, selection?: MediaSelection) => {
    setActiveMedia(media);
    if ((media.type === "audio" || media.type === "video") && selectedWork) {
      startMediaPlayback(selectedWork, media, selection);
    } else if (media.type === "image" && selectedWork) {
      // 收集同作品所有图片，打开灯箱
      const images = selection?.imageOrder ?? selectedWork.mediaFiles.filter((f) => f.type === "image");
      lightbox.openLightbox(images, media);
    }
  }, [lightbox, selectedWork, startMediaPlayback]);

  const handleVoiceComicStart = useCallback((work: WorkSummary, media: LibraryMediaItem | undefined) => {
    if (!voiceComicEnabled || !isVoiceComicWork(work) || media?.type !== "video") {
      setScanMessage("这部作品暂无可播放的视频版本，请刷新音声漫画资料库。");
      return;
    }
    // Keep the detail under the video. Recent playback still opens directly.
    setSelectedWork(current => current?.id === work.id ? current : null);
    setActiveMedia(null);
    startMediaPlayback(work, media);
    setNowPlayingOpen(true);
  }, [voiceComicEnabled, startMediaPlayback]);

  const handleVoiceComicPlay = useCallback((displayWork: VoiceComicWork, version: VoiceComicVersion) => {
    const work = allWorks.find((candidate) => candidate.id === displayWork.id);
    if (!work) {
      setScanMessage("这部作品的播放信息已变化，请刷新资料库后重试。");
      return;
    }
    handleVoiceComicStart(work, work.mediaFiles.find((media) => media.id === version.id && media.type === "video"));
  }, [allWorks, handleVoiceComicStart]);

  const handleVoiceComicContinue = useCallback((work: WorkSummary) => {
    const lastMediaId = work.metadataJson?.voiceComicLastPlayedMediaId;
    const media = work.mediaFiles.find((candidate) => candidate.type === "video" && candidate.id === lastMediaId)
      ?? work.mediaFiles.find((candidate) => candidate.type === "video");
    handleVoiceComicStart(work, media);
  }, [handleVoiceComicStart]);

  const handleToggleSubtitle = useCallback(() => {
    const element = getActivePlaybackElement();
    if (element && Number.isFinite(element.currentTime)) setOverlayTime(element.currentTime);
    setSubtitleEnabled((visible) => !visible);
  }, [getActivePlaybackElement]);

  useEffect(() => {
    if (window.dlsitePlayer?.isMobile) return;
    if (!subtitleVisible) {
      if (lastSubtitleTextRef.current !== null) {
        const closing = ++subtitleSession.current;
        lastSubtitleTextRef.current = null;
        void Promise.resolve(api.invoke(channels.subtitleWindowHide)).catch(() => {
          if (subtitleSession.current === closing) setScanMessage("字幕浮窗关闭失败。");
        });
      }
      return;
    }
    const text = currentSubtitleText(subtitleCues, overlayTime, subtitleTiming.delayMs);
    const dedupeKey = `${subtitleFontScale}|${text}`;
    if (lastSubtitleTextRef.current?.key === dedupeKey) return;
    const opening = lastSubtitleTextRef.current === null;
    const session = opening ? ++subtitleSession.current : subtitleSession.current;
    const frame = { key: dedupeKey };
    lastSubtitleTextRef.current = frame;
    const failed = () => {
      if (session !== subtitleSession.current) return;
      setSubtitleEnabled(false);
      setScanMessage("字幕浮窗更新失败，请重新打开。");
    };
    // Prime the native window before showing it, even when playback is paused.
    const update = api.invoke(channels.subtitleWindowUpdate,
      subtitleFontScale === "medium" ? { text } : { style: { fontScale: subtitleFontScale }, text });
    if (opening) void Promise.resolve(api.invoke(channels.subtitleWindowShow)).catch(failed);
    void Promise.resolve(update).catch(() => {
      if (lastSubtitleTextRef.current === frame) failed();
    });
  }, [subtitleVisible, subtitleCues, overlayTime, subtitleFontScale, subtitleTiming.delayMs]);

  const setNowPlayingVisible = useCallback((open: boolean) => {
    if (open) catalogSnapshot.current?.();
    const element = getActivePlaybackElement();
    if (element && Number.isFinite(element.currentTime)) {
      setCurrentTimeSeconds(element.currentTime);
    }
    setPreviewing(false);
    setNowPlayingOpen(open);
  }, [getActivePlaybackElement]);

  const refreshHistory = useCallback(() => {
    void refreshWorks(historyOnly, undefined, { retry: !!historyError });
    if (voiceComicEnabled) void voiceComic.refreshRecent();
  }, [refreshWorks, historyOnly, historyError, voiceComicEnabled, voiceComic.refreshRecent]);

  const handleNavigate = useCallback((view: string, restoreDetail = false) => {
    cancelPendingPlayback();
    setQuickPlayError(null);
    openPlaylistsAfterLoginRef.current = false;
    if (view === "settings") openSettings();
    else {
      if (!restoreDetail) {
        catalogReturn.current = null;
        setOfflineManager("");
        setSelectedWork(null);
      }
      setActiveView(view);
      setSettingsRoute({});
    }
    setNowPlayingVisible(false);
    if (view === "recent") refreshHistory();
  }, [cancelPendingPlayback, openSettings, refreshHistory, setNowPlayingVisible, setOfflineManager]);

  const transitionPlayer = usePlayerTransition(currentMediaType === "audio", setNowPlayingVisible,
    mobile ? setPreviewing : undefined);
  const onPlayerPull = useCallback((phase: "start" | "cancel" | "commit") => {
    if (phase === "commit") setNowPlayingVisible(false);
    else if (phase === "start") flushSync(() => setPreviewing(true));
    else setPreviewing(false);
  }, [setNowPlayingVisible]);
  const playerOpen = nowPlayingOpen && !!playbackWork;
  const preview = Boolean(mobile && previewing && playerOpen);
  const handleCloseNowPlaying = useCallback(() => transitionPlayer(false), [transitionPlayer]);
  const locatePlaying = () => {
    if (!playbackWork || !playingMedia) return;
    // Repeated jumps replace the located detail, never the page we came from.
    // Keep the resolved directory; a deferred card alone would unmount its tree.
    const source = origin ?? (!location && selectedWork ? {
      work: selectedWork, media: activeMedia,
      loadingFiles: fileRefresh?.workId === selectedWork.id && fileRefresh.loading,
    } : undefined);
    setOfflineManager("");
    if (activeView === "settings") setActiveView("recent");
    // Use the owner of the current queue item. Looking around must not
    // refresh the stream, rebuild the queue or change playback state.
    setSelectedWork(playbackWork);
    setLocation(previous => ({
      workId: playbackWork.id, fromFiles: Boolean(playback.session?.fromFileTree),
      sequence: (previous?.sequence ?? 0) + 1,
      origin: source?.work.id !== playbackWork.id ? source : undefined,
    }));
    setActiveMedia(playingMedia);
    setNowPlayingVisible(false);
  };

  const closeWork = () => {
    cancelPendingPlayback();
    if (origin) {
      setLocation(undefined);
      setSelectedWork(origin.work);
      setActiveMedia(origin.media);
      // Rejoin the existing request or its cached result. It may have finished
      // behind the player or during the return gesture.
      if (origin.loadingFiles) void handleRefreshKikoeruFiles(origin.work, false);
      return;
    }
    if (mobile || keepDesktopCatalog()) revealRetainedCatalog(catalogReturn);
    setOfflineManager("");
    setSelectedWork(null);
    setActiveMedia(null);
    setNowPlayingVisible(false);
  };
  // The destination can disappear while editing the visible services.
  const settingsReturn = (settingsSource === "kikoeru" && !showKikoeru) || (settingsSource === "voice-comic" && !voiceComicEnabled) ||
    (settingsSource === "offline" && !offline) ||
    (settingsSource.startsWith("collection:") && !storedCollections.some(list => settingsSource === `collection:${list.id}`))
    ? "recent" : settingsSource;
  const dismissPage = useMobileBack(Boolean(mobile), () => {
    if (nowPlayingOpen && !mobile) setNowPlayingVisible(false);
    else if (nowPlayingOpen) handleCloseNowPlaying();
    else if (activeView === "settings") handleNavigate(settingsReturn, settingsReturn === settingsSource && !!(selectedWork || downloads.album));
    else if (selectedWork || downloads.album) closeWork();
    else if (activeView === "asmr-playlists") handleNavigate("asmr");
    else if (mobile && activeCollection) handleNavigate("collections");
    else if (activeView !== "recent") handleNavigate("recent");
    else if (recent.manager?.editing) recent.manager.setEditing(false);
    else return false;
    return true;
  }, onPlayerPull);

  const handleTogglePlayback = useCallback(() => {
    cancelPendingPlayback();
    if (native.active) return native.toggle();
    if (retryMedia) return retryMedia();
    const element = getActivePlaybackElement();
    if (!element) return;
    if (isReconnecting(element)) return pauseStream(element);
    if (retryFailedStream(element)) return;
    if (element.paused) {
      resumeCurrent();
    } else {
      pauseStream(element);
    }
  }, [cancelPendingPlayback, getActivePlaybackElement, native.active, native.toggle, resumeCurrent, retryMedia]);

  const handleSeekBy = useCallback((offsetSeconds: number) => {
    if (preparing.current) cancelPendingPlayback();
    if (native.active) return native.seekBy(offsetSeconds);
    const element = getActivePlaybackElement();
    if (!element) return;
    const durationLimit = Number.isFinite(element.duration) && element.duration > 0
      ? element.duration
      : Math.max(0, element.currentTime + offsetSeconds);
    const nextTime = Math.max(0, Math.min(durationLimit, element.currentTime + offsetSeconds));
    if (scrub.transport.current) return scrub.transport.current.seek(nextTime);
    element.currentTime = nextTime;
    setCurrentTimeSeconds(nextTime);
    setOverlayTime(nextTime);
  }, [cancelPendingPlayback, getActivePlaybackElement, native.active, native.seekBy, scrub]);

  const handleSeekTo = useCallback((timeSeconds: number) => {
    if (preparing.current) cancelPendingPlayback();
    if (native.active) return native.seek(timeSeconds);
    const element = getActivePlaybackElement();
    if (!element || !Number.isFinite(timeSeconds)) return;
    const durationLimit = Number.isFinite(element.duration) && element.duration > 0
      ? element.duration
      : Math.max(0, timeSeconds);
    const nextTime = Math.max(0, Math.min(durationLimit, timeSeconds));
    if (scrub.transport.current) return scrub.transport.current.seek(nextTime);
    element.currentTime = nextTime;
    setCurrentTimeSeconds(nextTime);
    setOverlayTime(nextTime);
  }, [cancelPendingPlayback, getActivePlaybackElement, native.active, native.seek, scrub]);

  const handlePlaybackVolumeChange = useCallback((nextVolume: number) => {
    const element = getActivePlaybackElement();
    if (!element || !Number.isFinite(nextVolume)) return;
    element.volume = Math.min(1, Math.max(0, nextVolume));
  }, [getActivePlaybackElement]);

  // Keep these detail actions local to the render. Memoizing them by
  // selectedWork can link old catalogs through the transport callbacks
  // when URL renewals alternate with track changes.
  const handleRefreshMetadata = async () => {
    if (!selectedWork?.rjCode || isKikoeruWork(selectedWork) || isRemoteNasWork(selectedWork) || isVoiceComicWork(selectedWork)) return;
    setScanMessage(null);
    setIsRefreshingMetadata(true);
    try {
      const result = await api.invoke<{ updated: boolean; reason?: string }>(channels.libraryRefreshMetadata, {
        stableId: selectedWork.id,
        rjCode: selectedWork.rjCode,
        force: true,
      });
      if (!result?.updated) {
        if (selectedWorkRef.current?.id === selectedWork.id) {
          setScanMessage(result?.reason === "invalid_work"
            ? "作品或 RJ 编号已变更，无法同步，请刷新资料库。"
            : "未取得作品元数据，已保留原有资料，请稍后重试。");
        }
        return;
      }
      if (selectedWork.coverPath) clearLocalCovers([selectedWork.coverPath]);
      await refreshWorks();
      if (selectedWorkRef.current?.id === selectedWork.id) setSuccessNotice({ text: "作品元数据已更新。" });
    } catch (error) {
      if (selectedWorkRef.current?.id === selectedWork.id) setScanMessage(formatDesktopError(error, "元数据同步失败。"));
    } finally {
      setIsRefreshingMetadata(false);
    }
  };

  const handleSubtitleFontScaleChange = useCallback((fontScale: SubtitleFontScale) => {
    setSubtitleFontScale(fontScale);
    if (!rememberPreference(subtitleFontScaleStorageKey, fontScale)) setScanMessage("字幕字号仅在本次打开期间生效。");
  }, []);

  const handleMetadataFilter = (query: string, byTag = false) => {
    if (!selectedWork) return;
    if (isKikoeruWork(selectedWork)) {
      const source = resolveWorkRoot(selectedWork);
      if (!source) {
        setScanMessage("当前作品的在线来源已断开，请重新连接后筛选。");
        return;
      }
      const view = remoteLibraryView(source.path);
      const tags = selectedWork.metadataJson?.tags;
      const tag = byTag && Array.isArray(tags) ? tags.find(item => item?.name === query) : null;
      const id = Number(tag?.id);
      const tagFilter = Number.isSafeInteger(id) && id > 0 ? { id, name: query } : null;
      catalogReturn.current = null;
      updateRemoteBrowse(view, { searchQuery: tagFilter ? "" : query, activeTags: tagFilter ? [tagFilter] : [], page: 1 });
      setActiveView(view);
    } else {
      catalogReturn.current = null;
      const view = activeView === "recent" || activeView === "favorites" || activeView === "offline" || activeCollection
        ? activeView : "library";
      setSearchQueries((current) => ({ ...current, [view]: query }));
      setActiveView(view);
    }
    setSelectedWork(null);
    setActiveMedia(null);
  };

  const commitWorkEdit = useCallback((edit: WorkEdit) => {
    // A completed write is authoritative even if a separate list read fails
    // or returns an older snapshot after this point.
    pendingWorkRead.current?.edits.push(edit);
    setWorks(current => current.map(work => applyWorkEdit(work, edit)));
    setSelectedWork(current => current && applyWorkEdit(current, edit));
    setLocation(current => {
      if (!current?.origin || current.origin.work.id !== edit.stableId) return current;
      const { origin } = current;
      return { ...current, origin: { ...origin, work: applyWorkEdit(origin.work, edit) } };
    });
  }, []);
  const workEdits = useWorkEdits(commitWorkEdit);

  const handleCreateCollection = useCallback(async (rawName: string) => {
    const name = rawName.trim();
    if (!name || creatingList) return false;
    const destination = navigation.current;
    setCreatingList(true);
    try {
      const created = await api.invoke<CollectionSummary>(channels.collectionCreate, { name });
      if (!isCollectionSummary(created)) throw new Error("暂时无法确认新列表，请刷新后检查。");
      commitCollectionEdit(current => current.some(list => list.id === created.id) ? current : [...current, created]);
      if (navigation.current !== destination) {
        setSuccessNotice({ text: `已创建列表「${created.name}」` });
        return true;
      }
      handleNavigate(`collection:${created.id}`);
      return true;
    } catch (error) {
      setScanMessage(error instanceof Error ? error.message : "创建列表失败。");
      return false;
    } finally {
      setCreatingList(false);
    }
  }, [creatingList, handleNavigate, commitCollectionEdit]);

  const handleCollectionChange = useCallback(async (change: CollectionChange) => {
    if (!managedCollection) throw new Error("请选择要管理的列表。");
    const collectionId = managedCollection.id;
    try {
      const result = change.action === "rename"
        ? await api.invoke<{ ok: boolean }>(channels.collectionRename, { collectionId, name: change.name })
        : await api.invoke<{ ok: boolean }>(channels.collectionDelete, { collectionId });
      if (!result?.ok) throw new Error("列表更新失败，请重试。");
    } catch (error) {
      throw new Error(formatDesktopError(error, "列表更新失败，请重试。"));
    }
    if (change.action === "rename") {
      commitCollectionEdit((lists) => lists.map((list) => list.id === collectionId ? { ...list, name: change.name } : list));
    } else {
      commitCollectionEdit((lists) => lists.filter((list) => list.id !== collectionId));
      const view = `collection:${collectionId}`;
      setSearchQueries((queries) => ({ ...queries, [view]: "" }));
      const destination = mobile ? "collections" : "library";
      setActiveView((current) => current === view ? destination : current);
      setSuccessNotice({ text: `已删除列表「${managedCollection.name}」`, destination });
    }
  }, [managedCollection, mobile, commitCollectionEdit]);

  const addCollectionItem = useCallback(async (target: CollectionTarget, work: WorkSummary) => {
    const remote = window.dlsitePlayer?.isTauri ? remoteWorkSnapshot(work) : null;
    const result = await api.invoke<{ added: boolean; collectionId?: number }>(channels.collectionAddWork, {
      ...target, workId: work.id, ...(remote ? { remote } : {}),
    });
    if (typeof result?.added !== "boolean") throw new Error("添加到 Kuma 播放列表失败，请重试。");
    // Unplayed online works have no card in the local index yet. Keep existing
    // progress and the active queue untouched, and fetch tracks only on open.
    if (remote) {
      pendingWorkRead.current?.additions.add(remote.id);
      setWorks(current => current.some(row => row.id === remote.id) ? current : [...current, remote]);
    }
    const id = result.collectionId;
    if (window.dlsitePlayer?.isTauri && id) {
      // The insert has already committed. A follow-up read failure must not
      // prompt the user to create a second list with the same name.
      commitCollectionEdit(current => {
        if ("newName" in target && !current.some(list => list.id === id)) {
          return [...current, {id, name: target.newName, workIds: [work.id]}];
        }
        return current.map(list => list.id !== id || list.workIds.includes(work.id)
          ? list : {...list, workIds: [work.id, ...list.workIds]});
      });
    } else {
      await refreshCollections();
    }
    setSuccessNotice({ text: `${result.added ? "已添加到 Kuma 播放列表" : "Kuma 播放列表已包含"}：${work.title ?? work.id}` });
  }, [refreshCollections, commitCollectionEdit]);

  const handleAddToCollection = useCallback(async (collectionId: number, work: WorkSummary) => {
    try {
      await addCollectionItem({collectionId}, work);
    } catch (error) {
      setScanMessage(error instanceof Error ? error.message : "添加到 Kuma 播放列表失败，请重试。");
    }
  }, [addCollectionItem]);

  const handleRemoveFromCollection = useCallback(async (collectionId: number, work: WorkSummary) => {
    try {
      const result = await api.invoke<{ ok: boolean }>(channels.collectionRemoveWork, { collectionId, workId: work.id });
      if (!result?.ok) throw new Error("移除作品失败，请重试。");
      commitCollectionEdit(lists => lists.map(list => list.id !== collectionId ? list
        : { ...list, workIds: list.workIds.filter(id => id !== work.id) }));
      setSuccessNotice({ text: `已从列表移除：${work.title ?? work.id}` });
    } catch (error) {
      setScanMessage(error instanceof Error ? error.message : "移除作品失败。");
    }
  }, [commitCollectionEdit]);

  const handleAddAllToCollection = useCallback(async (collectionId: number, worksToAdd: WorkSummary[]) => {
    let added = 0;
    let existing = 0;
    let failed = 0;
    if (window.dlsitePlayer?.addCollectionWorks) {
      try {
        ({ added, existing, failed } = await window.dlsitePlayer.addCollectionWorks(
          collectionId, worksToAdd.map(work => work.id),
        ));
      } catch {
        setScanMessage("未能完成批量收藏，请刷新列表后重试。");
        return;
      }
    } else {
      for (const work of worksToAdd) {
        try {
          const result = await api.invoke<{ added: boolean }>(channels.collectionAddWork, { collectionId, workId: work.id });
          if (result.added) added++;
          else if (result.added === false) existing++;
          else failed++;
        } catch {
          failed++;
        }
      }
    }
    const text = `批量收藏完成，新增 ${added} 部，已有 ${existing} 部，失败 ${failed} 部。`;
    try {
      await refreshCollections();
      if (failed) setScanMessage(text);
      else {
        setScanMessage(null);
        setSuccessNotice({ text });
      }
    } catch {
      setScanMessage(`${text}列表刷新失败，请重试。`);
    }
  }, [refreshCollections]);

  const viewWorks = useMemo(() => {
    if (showingOffline) return downloads.works;
    if (mobile && offline && activeView === "library") {
      return allWorks.filter(isImportedWork);
    }
    const byId = activeCollection ? new Map(allWorks.map((work) => [work.id, work])) : null;
    return showingFavorites ? favoriteWorks : activeCollection && byId
      ? activeCollection.workIds
        .map((id) => byId.get(id))
        .filter((w): w is WorkSummary => w !== undefined)
      : filterWorksByView(allWorks, activeView);
  }, [allWorks, activeView, activeCollection, showingFavorites, favoriteWorks, showingOffline, downloads.works, mobile, offline]);
  const recent = useRecentPlayback(viewWorks, activeView === "recent",
    playbackStarted && playbackTransport.playing && !playback.session?.waitingForPlay ? playbackWork?.id : undefined,
    decoderEntry, setScanMessage);
  const search = useLibrarySearch(recent.works, searchQuery, mediaRevision);
  const filteredWorks = search.works;
  const canClearPendingMetadata = activeView === "library";
  const pendingMetadataWorkIds = useMemo(() => {
    if (!canClearPendingMetadata) return [];
    const scopedWorks = filterWorksByView(works, "library");
    return scopedWorks.filter(isWorkMetadataPending).map((work) => work.id);
  }, [activeView, canClearPendingMetadata, works]);

  const playbackWorkMetadata = useMemo(
    () => (playbackWork ? normalizeWorkMetadata(playbackWork) : null),
    [playbackWork],
  );


  // 系统媒体键与锁屏信息（MediaSession）：元数据、播放状态、按键处理与进度。
  // Keep artwork and metadata stable across timeupdate events. In WebKit, assigning
  // a new MediaMetadata object can cause a fresh system artwork request.
  const trackTitle = playingMedia?.relativePath.split(/[\\/]/).pop()?.replace(/\.[^.]+$/, "")
    ?? playbackWork?.title ?? playbackWork?.externalId ?? "未命名媒体";
  const album = playbackWork?.title ?? "";
  const artist = playbackWorkMetadata?.circle ?? playbackWork?.creator ?? "";
  const artwork = playbackWork?.coverPath ?? null;
  useEffect(() => {
    if (!("mediaSession" in navigator) || typeof MediaMetadata === "undefined") return;
    navigator.mediaSession.metadata = currentMediaUrl && !native.active ? new MediaMetadata({
      title: trackTitle, artist, album, artwork: mediaSessionArtwork(artwork),
    }) : null;
  }, [native.active, currentMediaUrl, trackTitle, artist, album, artwork]);

  useEffect(() => {
    if (!("mediaSession" in navigator)) return;
    const session = navigator.mediaSession;
    const element = getActivePlaybackElement();
    if (!currentMediaUrl || !element) {
      session.playbackState = "none";
      return;
    }
    session.playbackState = playbackTransport.playing ? "playing" : "paused";
    let previous = 0;
    const publish = () => {
      const { duration, currentTime, playbackRate } = element;
      if (!Number.isFinite(duration) || duration <= 0 || !Number.isFinite(currentTime)) return;
      try {
        session.setPositionState?.({
          duration, position: Math.min(Math.max(0, currentTime), duration),
          playbackRate: playbackRate > 0 ? playbackRate : 1,
        });
        previous = Date.now();
      } catch { /* A source change can temporarily invalidate duration. */ }
    };
    const tick = () => { if (Date.now() - previous >= 1000) publish(); };
    publish();
    element.addEventListener("timeupdate", tick);
    element.addEventListener("seeked", publish);
    element.addEventListener("durationchange", publish);
    element.addEventListener("ratechange", publish);
    return () => {
      element.removeEventListener("timeupdate", tick);
      element.removeEventListener("seeked", publish);
      element.removeEventListener("durationchange", publish);
      element.removeEventListener("ratechange", publish);
    };
  }, [currentMediaUrl, getActivePlaybackElement, playbackTransport.playing]);

  useEffect(() => {
    if (!("mediaSession" in navigator)) return;
    const session = navigator.mediaSession;
    if (native.active) return;
    const setHandler = (action: MediaSessionAction, handler: MediaSessionActionHandler | null) => {
      try {
        session.setActionHandler(action, handler);
      } catch {
        // 环境不支持的动作（如 seekto 在旧版本）会抛错，忽略即可。
      }
    };
    setHandler("play", () => {
      cancelPendingPlayback();
      resumeCurrent();
    });
    setHandler("pause", () => {
      cancelPendingPlayback();
      autoplayBlocked.current = true;
      pauseStream(getActivePlaybackElement());
    });
    setHandler("previoustrack", canPrevious ? previousTrack : null);
    setHandler("nexttrack", canNext ? nextTrack : null);
    setHandler("seekbackward", (details) => {
      handleSeekBy(-(details.seekOffset ?? playbackSeekIntervals.backwardSeconds));
    });
    setHandler("seekforward", (details) => {
      handleSeekBy(details.seekOffset ?? playbackSeekIntervals.forwardSeconds);
    });
    setHandler("seekto", (details) => {
      if (typeof details.seekTime === "number") handleSeekTo(details.seekTime);
    });
    return () => {
      setHandler("play", null);
      setHandler("pause", null);
      setHandler("previoustrack", null);
      setHandler("nexttrack", null);
      setHandler("seekbackward", null);
      setHandler("seekforward", null);
      setHandler("seekto", null);
    };
  }, [
    getActivePlaybackElement,
    handleSeekBy,
    handleSeekTo,
    canPrevious, canNext, previousTrack, nextTrack, native.active, cancelPendingPlayback,
    resumeCurrent,
    playbackSeekIntervals.backwardSeconds,
    playbackSeekIntervals.forwardSeconds,
  ]);

  const currentLibraryRoots = useMemo(
    () => libraryRoots.filter((root) => (root.type === "local" || root.type === "dlsite") && root.status !== "removed"),
    [libraryRoots],
  );
  const manageImport = mobile && window.dlsitePlayer?.manageImport;
  const sourcePanelRoots = useMemo(() => manageImport
    ? [...currentLibraryRoots, ...libraryRoots.filter(root => root.imported && root.status === "removed")]
    : currentLibraryRoots, [manageImport, currentLibraryRoots, libraryRoots]);
  const scanRequest = (root: LibraryRootSummary): LibraryScanPayload => ({
    rootType: root.type, rootPath: root.path, workDirectoryDepth: root.workDirectoryDepth,
  });
  const currentLibraryRootLabel =
    currentLibraryRoots.length === 1
      ? currentLibraryRoots[0].path
      : currentLibraryRoots.length > 1
        ? `${currentLibraryRoots.length} 个来源`
        : libraryRoot;

  const isAsmrView = activeView === "asmr" || activeView === "asmr-playlists";
  const remoteView = isAsmrView ? "asmr" : "kikoeru";
  const remote = isAsmrView ? asmrLibrary : kikoeru;
  const remoteRoot = isAsmrView ? asmrRoot : kikoeruRoot;
  const remotePending = (isAsmrView ? startupAsmrPending : startupConnectionPending) || remote.isConnecting;
  const browse = remoteBrowse[remoteView];
  const pageData = remote.pageData;
  const remoteWorks = pageData?.items ?? [];
  const ensureWorkTracks = (work: WorkSummary, options?: { force?: boolean }) => {
    const root = resolveWorkRoot(work);
    if (!root) throw new Error("这部作品的服务器未连接。");
    return (remoteLibraryView(root.path) === "asmr" ? asmrLibrary : kikoeru).ensureTracks(work, options);
  };

  const playFromHistory = async (work: WorkSummary, requestId: number) => {
    const saved = window.dlsitePlayer?.queueHistory ? await loadPlayback(work) : undefined;
    if (requestId !== playbackRequestRef.current) return;
    const track = resumeTarget(work, null, remoteHistory.get(work.id)?.lastPlayedRelativePath, saved)?.track
      ?? naturalPlayback(work.mediaFiles).find(media => media.type === "audio")
      ?? work.mediaFiles.find(media => media.type === "video");
    if (!track) {
      preparePlayback(null);
      setScanMessage("这部作品没有可播放的音频或视频。");
      return;
    }
    startMediaPlayback(work, track, { saved, resume: true });
  };
  const resolveDetailPlayback = () => {
    const cancel = preparing.current === selectedWork?.id;
    const requestId = cancelPendingPlayback();
    if (cancel || !selectedWork) return;
    preparePlayback(selectedWork.id);
    void playFromHistory(selectedWork, requestId);
  };
  const handleKikoeruContinue = async (work: WorkSummary) => {
    const cancel = preparing.current === work.id;
    setQuickPlayError(null);
    const requestId = cancelPendingPlayback();
    if (cancel) return;
    if (playbackWork?.id === work.id && playingMedia) {
      replayCurrent(requestId);
      return;
    }
    preparePlayback(work.id);
    try {
      if (!onlineManager.isOnline()) {
        const saved = offline && resolveWorkRoot(work)
          ? (await queryClient.fetchQuery(fileQuery(offline, work.id)))?.album : undefined;
        if (requestId !== playbackRequestRef.current) return;
        if (saved && saved.files.some(f => !f.missing && (f.type === "audio" || f.type === "video"))) {
          const files = await queryClient.fetchQuery({ ...indexedFiles(saved.work.id), staleTime: 0 });
          if (requestId === playbackRequestRef.current) {
            await playFromHistory({ ...saved.work, ...files, filesDeferred: false }, requestId);
          }
          return;
        }
        setSuccessNotice(null);
        setQuickPlayError("网络已断开，恢复后请重新点播。");
        return;
      }
      const tracks = await ensureWorkTracks(work);
      if (requestId !== playbackRequestRef.current) return;
      await playFromHistory(mergeKikoeruTracks(work, tracks), requestId);
    } catch (error) {
      if (requestId === playbackRequestRef.current) setQuickPlayError(formatKikoeruError(error));
    } finally {
      if (requestId === playbackRequestRef.current) preparePlayback(null);
    }
  };

  const handleRefreshKikoeruFiles = useCallback(async (work: WorkSummary, force = true, warm = false) => {
    const requestId = ++fileRefreshRequestRef.current;
    setFileRefresh(warm ? null : { workId: work.id, loading: true, error: null });
    try {
      const tracks = await ensureWorkTracks(work, { force });
      if (requestId !== fileRefreshRequestRef.current) return;
      if (force) clearRemoteSubtitles(work.id);
      setSelectedWork((current) => current?.id === work.id ? mergeKikoeruTracks(current, tracks) : current);
      // Resolve the selection at commit time. A user may have changed
      // tracks while the server was renewing the rest of the manifest.
      playback.reconcileWorks([mergeKikoeruTracks(work, tracks)], loadedWebTrack.current);
      setFileRefresh({ workId: work.id, loading: false, error: null });
    } catch (error) {
      if (requestId !== fileRefreshRequestRef.current) return;
      const hint = work.mediaFiles.length || work.subtitleFiles.length ? "已保留现有目录，请重试。" : "请点击「刷新数据」重试。";
      setFileRefresh({ workId: work.id, loading: false, error: `刷新数据失败：${formatKikoeruError(error)} ${hint}` });
    }
  }, [ensureWorkTracks, playback.reconcileWorks]);

  const handleOpenKikoeruDetails = useCallback(async (work: WorkSummary) => {
    cancelPendingPlayback();
    const root = resolveWorkRoot(work);
    if (root && (root === expiredAsmr || root === expiredKikoeru)) {
      openServerSettings(remoteLibraryView(root.path));
      return;
    }
    const state = window.dlsitePlayer?.isTauri && root
      ? queryClient.getQueryState<KikoeruTrackResult>(["kikoeru", root.id, root.path, "tracks", upstreamWorkId(work)])
      : undefined;
    const warm = state?.isInvalidated ? undefined : state?.data;
    // Paint the authorized directory in the first render. A background
    // freshness check must not replace playable rows with a placeholder.
    const detail = warm ? mergeKikoeruTracks(work, warm) : { ...work, filesDeferred: false };
    setSelectedWork(detail);
    await handleRefreshKikoeruFiles(detail, !window.dlsitePlayer?.isTauri, !!warm);
  }, [cancelPendingPlayback, handleRefreshKikoeruFiles, queryClient, resolveWorkRoot, expiredAsmr, expiredKikoeru, openServerSettings]);

  // A local history card can outlive its connection or point to an old
  // account. Offer deletion only for the current self-hosted server's detail.
  const kikoeruDeleteTarget = window.dlsitePlayer?.supportsKikoeruDelete && selectedWork?.sourceType === "kikoeru"
    && !showingOffline && !detailCatalogHidden && detailRoot?.status === "available" && detailRoot === kikoeruRoot
    && kikoeru.detailQuery.isSuccess && kikoeru.detailQuery.data?.id === selectedWork.id
    ? { rootId: detailRoot.id, workId: upstreamWorkId(selectedWork) } : undefined;
  const handleKikoeruDeleted = (result: KikoeruDeleteResult) => {
    if (!selectedWork || !kikoeruDeleteTarget || !kikoeru.forgetDeletedWork(kikoeruDeleteTarget.workId, result.workId)) return;
    const id = selectedWork.id;
    if (preparing.current === id) cancelPendingPlayback();
    playback.detachSource(work => work.id === id);
    clearRemoteSubtitles(id);
    const cover = selectedWork.coverPath && imageKey(selectedWork.coverPath);
    if (cover) imageChanged({ removed: cover });
    setDownloadSource(current => current?.id === id ? null : current);
    setLocation(current => current?.origin?.work.id === id ? { ...current, origin: undefined } : current);
    if (selectedWorkRef.current?.id === id) {
      fileRefreshRequestRef.current++;
      setFileRefresh(null);
      lightbox.closeLightbox();
      closeWork();
    }
    const text = result.filesDeleted ? `已删除 ${result.workId} 和服务器上的作品目录。`
      : `已从 Kikoeru 移除 ${result.workId}，已保留作品文件。`;
    setSuccessNotice({ text: result.warning || text });
  };

  const listPaused = remote.listQuery.isPaused;
  const remoteListStatus = pageData ? "ready"
    : remotePending || (remoteRoot && remote.listQuery.isPending && !listPaused) ? "loading"
      : "error";
  const nodeOffline = isAsmrView && asmr.latencies.some((result) => result.serverUrl === remoteRoot?.path
    && result.status === "offline" && Date.parse(result.checkedAt) > remote.lastListCheck.at);
  const checkingList = isAsmrView && remote.listQuery.isFetching && (!remote.scrollFeed || !pageData);
  const remoteError = (isAsmrView ? remote.listQuery.failureReason ?? remote.lastListCheck.error : remote.listQuery.error)
    ?? (remoteRoot ? null : remote.connectError);
  const listError = listPaused ? "网络已断开，恢复后将自动重试。"
    : remoteError ? (isAsmrView ? formatAsmrCatalogError(remoteError) : formatKikoeruError(remoteError))
    : nodeOffline && asmr.latencies.length === asmrServers.length && asmr.latencies.every((node) => node.status === "offline")
      ? "ASMR.ONE 暂无可用节点。"
    : nodeOffline ? "ASMR.ONE 当前节点暂时无法连接。" : null;
  const staleCatalog = isAsmrView && pageData && !listError && !checkingList && !remotePending && remote.listQuery.isStale;

  const cardPlayback = playbackWork && playingMedia
    ? { workId: playbackWork.id, playing: playbackTransport.playing, toggle: handleTogglePlayback }
    : undefined;

  const remoteLibrary = (
    <KikoeruLibraryView
      key={remoteView}
      switcher={compact && showKikoeru && <LibrarySwitcher group="online" current={remoteView} onNavigate={handleNavigate} />}
      authRequired={remote.authRequired}
      scrollFeed={remote.scrollFeed}
      asmrUsername={asmrUsername}
      onOpenAsmrAccount={() => openServerSettings("asmr", true)}
      onOpenAsmrPlaylists={() => handleNavigate("asmr-playlists")}
      onConfigureServer={() => openServerSettings(remoteView)}
      activeTags={browse.activeTags}
      otherTagRoot={isAsmrView ? (showKikoeru ? kikoeruRoot : null) : asmrRoot}
      playback={cardPlayback}
      pendingPlayId={pendingPlayId}
      returnPosition={catalogReturn}
      connectionStatus={remotePending || checkingList ? "checking" : remoteRoot && !listError ? "online" : "offline"}
      headerMeta={staleCatalog ? <span>上次更新 {new Date(remote.listQuery.dataUpdatedAt).toLocaleTimeString()}</span> : undefined}
      currentPage={pageData?.currentPage ?? browse.page}
      requestedPage={isAsmrView ? browse.page : undefined}
      error={listError}
      onContinuePlay={(work) => void handleKikoeruContinue(work)}
      onOpenDetails={(work) => void handleOpenKikoeruDetails(work)}
      onPageChange={(page) => {
        if (isAsmrView && page === browse.page && listError) void remote.listQuery.refetch({ cancelRefetch: false });
        else updateRemoteBrowse(remoteView, { page });
      }}
      onRetry={() => {
        if (remoteRoot) return remote.listQuery.refetch({ cancelRefetch: false }).then(result => result.isSuccess);
        else if (isAsmrView) void connectKikoeruLibrary(defaultAsmrServerUrl).catch(() => {});
        else void syncKikoeruLibrary();
      }}
      onSearchQueryChange={(searchQuery) => updateRemoteBrowse(remoteView, { searchQuery, page: 1 })}
      onSortModeChange={(sortMode) => {
        updateRemoteBrowse(remoteView, { sortMode, page: 1 });
        if (!rememberPreference(remoteSortKey(remoteView), sortMode)) setScanMessage("排序仅在本次打开期间生效。");
      }}
      onSubtitleFilterChange={(subtitleFilter) => updateRemoteBrowse(remoteView, { subtitleFilter, page: 1 })}
      onTagFilterChange={(activeTags) => updateRemoteBrowse(remoteView, { activeTags, page: 1 })}
      root={remoteRoot}
      searchQuery={browse.searchQuery}
      summarizeWork={remote.summarizeWork}
      sortMode={browse.sortMode}
      sourceScope={remoteView}
      status={remoteListStatus}
      subtitleFilter={browse.subtitleFilter}
      totalCount={pageData?.totalCount ?? 0}
      totalPages={pageData?.totalPages ?? 1}
      works={remoteWorks}
    />
  );

  const asmrIssue = asmrLibrary.scrollFeed?.error ?? asmrLibrary.listQuery.error;
  const asmrOperation = remoteBrowse.asmr.activeTags.length ? "标签筛选" : remoteBrowse.asmr.searchQuery.trim() ? "搜索" : "作品列表";
  // Native startup reads recent works only. Root counts include unplayed
  // imports and exclude the separate download store. Never use search results.
  const hasLocal = useMemo(() => mobile
    ? currentLibraryRoots.some(root => root.workCount > 0) || works.some(isImportedWork)
    : currentLibraryRoots.length > 0, [mobile, currentLibraryRoots, works]);
  const localDestination = !offline || hasLocal ? "library" : "offline";
  const pendingLocal = useRef<number | null>(null);
  const openLocal = () => {
    if (offline && startupConnectionPending) pendingLocal.current = navigation.current;
    else handleNavigate(localDestination);
  };
  // Resolve a very early tap once. Later changes, such as hiding the last
  // import, must not pull the user away from a manually selected category.
  useEffect(() => {
    if (startupConnectionPending || pendingLocal.current === null) return;
    const visit = pendingLocal.current;
    pendingLocal.current = null;
    if (visit === navigation.current) handleNavigate(localDestination);
  }, [startupConnectionPending, handleNavigate, localDestination]);
  const hasComics = voiceComicEnabled && !voiceComic.isUnconfigured;
  const openComics = voiceComic.local ? () => handleNavigate("voice-comic") : undefined;
  const setupVoiceComic = async (input: VoiceComicSetupInput) => {
    const destination = navigation.current;
    const saved = await voiceComic.setup(input);
    if (saved.serviceUrl !== voiceComic.connection?.serviceUrl) {
      playback.detachSource(work => isVoiceComicWork(work) && !isLocalComicId(work.id));
    }
    if (!voiceComicEnabled) {
      try { await toggleComics.mutateAsync(true); }
      catch { throw new Error("连接已保存，请重新开启音声漫画。"); }
    }
    if (setupComic && navigation.current === destination) setActiveView(current => current === "settings" ? "voice-comic" : current);
  };
  const addLocalComics = voiceComic.local ? async () => {
    const destination = navigation.current;
    setScanMessage(null);
    if (await voiceComic.addLocal() && navigation.current === destination) {
      handleNavigate("voice-comic");
    }
  } : undefined;
  const addLibrary = () => setLibraryDepthDialog({ rootType: "local" });
  const startHere = activeView === "recent" && !viewWorks.length && !searchQuery.trim() ? (
    <RecentStart mobile={mobile}
      error={historyError}
      onRetry={refreshHistory}
      pending={loadingHistory || (!historyError && (startupConnectionPending || comicPreference.isLoading || voiceComic.recentPending))}
      showKikoeru={showKikoeru}
      hasLocal={hasLocal}
      hasKikoeru={Boolean(kikoeruRoot)}
      hasComics={hasComics}
      onOpenComics={openComics}
      localComicsBusy={voiceComic.local?.pending || toggleComics.isPending}
      connecting={!asmrRoot && (startupAsmrPending || asmrLibrary.isConnecting)}
      onLocal={() => {
        handleNavigate("library");
        if (!hasLocal) addLibrary();
      }}
      onOnline={() => {
        handleNavigate("asmr");
        if (!asmrRoot) void connectKikoeruLibrary(defaultAsmrServerUrl).catch(() => {});
      }}
      onService={service => {
        if (service === "kikoeru" && kikoeruRoot) handleNavigate(service);
        else if (service === "voice-comic" && hasComics) handleNavigate(service);
        else openServerSettings(service);
      }}
    />
  ) : null;
  const settings = activeView === "settings" ? (
      <SettingsView
        sleepTimer={sleepTimer}
        focusServer={settingsServer === "voice-comic" && !setupComic ? undefined : settingsServer}
        mobileSection={settingsRoute.section}
        downloadJob={settingsRoute.downloadJob}
        onMobileSectionChange={section => {
          openPlaylistsAfterLoginRef.current = false;
          setSettingsRoute({ from: settingsSource, section });
        }}
        asmrLatencies={asmr.latencies}
        isMeasuringAsmr={asmr.isMeasuring}
        asmrAutoSelect={asmr.autoSelect}
        asmrPreferencePending={asmr.preferencePending}
        asmrPreferenceError={asmr.preferenceError}
        asmrProbeError={asmr.probeError}
        asmrCatalogIssue={batchSize && asmrRoot && asmrIssue
          ? `当前节点最近一次${asmrOperation}${/HTTP 522\b/.test(String(asmrIssue)) ? "超时（HTTP 522）" : "请求失败"}，可在作品库重试。`
          : null}
        onMeasureAsmr={() => asmr.measure(true)}
        onAsmrAutoSelectChange={async enabled => {
          setNextNode(null);
          await asmr.setAutoSelect(enabled);
        }}
        deferNode={switchingPlayback ? setNextNode : undefined}
        nextNode={nextNode}
        onSelectAsmrServer={switchNode}
        kikoeruAccounts={kikoeru.accounts}
        showKikoeru={showKikoeru}
        onKikoeruVisibilityChange={visible => {
          localStorage.setItem(showKikoeruStorageKey, String(visible));
          setShowKikoeru(visible);
          if (!visible && settingsServer === "kikoeru") setSettingsRoute({ from: settingsSource });
        }}
        kikoeruServerUrl={kikoeruRoot?.path ?? ""}
        kikoeruRootId={kikoeruRoot?.id}
        asmrServerUrl={asmrRoot?.path ?? ""}
        isConnectingKikoeru={startupConnectionPending || kikoeru.isConnecting}
        isConnectingAsmr={startupAsmrPending || asmrLibrary.isConnecting}
        kikoeruConnectionError={kikoeru.connectError ? formatKikoeruError(kikoeru.connectError) : null}
        asmrConnectionError={asmrLibrary.connectError ? formatKikoeruError(asmrLibrary.connectError) : null}
        onConnectKikoeru={connectKikoeruLibrary}
        onRemoveKikoeru={removeKikoeru}
        voiceComicEnabled={voiceComicEnabled}
        onOpenComics={openComics}
        localComicsBusy={voiceComic.local?.pending}
        localComicRootCount={voiceComic.local?.roots.length}
        voiceComicPreferencePending={comicPreference.isLoading || toggleComics.isPending}
        voiceComicPreferenceError={toggleComics.isError ? "音声漫画开关保存失败，请重试。" : voiceComic.connectionError}
        onToggleVoiceComic={supportsVoiceComics
          ? (enabled, onSaved) => toggleComics.mutate(enabled, { onSuccess: onSaved })
          : undefined}
        voiceComicConnection={voiceComicEnabled || setupComic ? voiceComic.connection : undefined}
        onSetupVoiceComic={voiceComicEnabled || setupComic ? setupVoiceComic : undefined}
        onBackgroundSaveError={setScanMessage}
        onPlaybackSeekIntervalsChange={setPlaybackSeekIntervals}
        playbackSeekIntervals={playbackSeekIntervals}
      />
    ) : null;
  // Keep the video in the same React slot when the library becomes visible again.
  const videoDocked = !native.active && !nowPlayingOpen && currentMediaType === "video" && Boolean(currentMediaUrl);
  const player = (nowPlayingOpen || videoDocked) && playbackWork ? (
      <NowPlayingView
        nativeClock={native.active ? native.clock : undefined}
        onPlayerPull={mobile ? onPlayerPull : undefined}
        buffering={playbackTransport.buffering}
        reconnecting={webTransport.reconnecting && !native.active}
        subtitlePending={waitingForLyrics}
        subtitleSelection={subtitleSelection}
        videoDocked={videoDocked}
        detailQueue={detailQueue}
        canNext={canNext}
        canPrevious={canPrevious}
        cues={subtitleCues}
        currentTimeSeconds={currentTimeSeconds}
        durationSeconds={playbackTransport.durationSeconds}
        subtitleFontScale={subtitleFontScale}
        subtitleTiming={subtitleTiming}
        availableSubtitles={playbackWork.subtitleFiles ?? []}
        currentSubtitlePath={currentSubtitlePath}
        mediaType={currentMediaType}
        mediaUrl={currentMediaUrl}
        retryMedia={native.networkError ? handleTogglePlayback : retryMedia}
        playbackPhase={native.active ? native.phase : webFailed ? "error" : undefined}
        playbackError={playbackErrorMessage}
        onDismissPlaybackError={clearPlaybackError}
        onNext={nextTrack}
        onBack={handleCloseNowPlaying}
        onLocate={window.dlsitePlayer?.isTauri && playingMedia && !playingComic ? locatePlaying : undefined}
        onPrevious={previousTrack}
        onSeekBy={handleSeekBy}
        onSeekTo={handleSeekTo}
        onStop={handleStopPlayback}
        onTogglePlay={handleTogglePlayback}
        onVolumeChange={handlePlaybackVolumeChange}
        onSubtitleFontScaleChange={handleSubtitleFontScaleChange}
        onSelectSubtitle={(subtitle) => void handleSelectSubtitle(subtitle)}
        onPlayQueueItem={handlePlayQueueItem}
        queueActions={playback.queueActions}
        playing={playbackTransport.playing}
        queueIndex={playback.session?.queueIndex ?? -1}
        queueLength={playback.session?.queue.length ?? 0}
        queue={playback.session?.queue ?? []}
        seekBackwardSeconds={playbackSeekIntervals.backwardSeconds}
        seekForwardSeconds={playbackSeekIntervals.forwardSeconds}
        trackName={playingMedia?.relativePath ?? null}
        videoRef={videoRef}
        volume={playbackTransport.volume}
        work={playbackWork}
      />
    ) : null;
  const detail = downloads.album && !selectedWork
    ? <OfflineFileManager downloads={downloads} album={downloads.album}
        playing={playbackWork?.id === downloads.album.work.id || Boolean(managedSource && (managedCopy.isPending
          || managedCopy.isError || managedCopy.data?.album?.work.id === downloads.album.work.id))}
        onBack={() => dismissPage(closeWork)} />
    : selectedWork && (!settings || settingsReturn === settingsSource) ? comicId ? (
    comicDetail && voiceComic.paging && <VoiceComicDetail key={comicDetail.id}
      work={comicDetail} paging={voiceComic.paging}
      collectionAction={<DetailCollectionButton work={selectedWork} collections={storedCollections} onAdd={addCollectionItem} />}
      onBack={() => dismissPage(closeWork)}
      onTag={tag => dismissPage(() => {
        catalogReturn.current = null;
        voiceComic.paging?.change({ tag, query: "" });
        closeWork();
      })}
      onLoadDlsiteTags={isLocalComicId(comicId) ? undefined : voiceComic.loadDlsiteTags}
      lastVersionId={typeof selectedWork.metadataJson?.voiceComicLastPlayedMediaId === "string"
        ? selectedWork.metadataJson.voiceComicLastPlayedMediaId : undefined}
      onPlay={handleVoiceComicPlay} />
  ) : (
      <>
        <WorkDetail
          key={location?.workId === selectedWork.id ? location.sequence : 0}
          locate={location?.workId === selectedWork.id ? location : undefined}
          backToWork={!!origin}
          onDownload={offline && detailRoot && isKikoeruWork(selectedWork)
            ? () => downloads.setSource(selectedWork) : undefined}
          coverage={coverage}
          needsCover={!!selectedWork.coverPath && cachedAlbum?.coverBytes === 0}
          transfer={downloads.transfer?.workId === selectedWork.id ? downloads.transfer : undefined}
          playingOffline={playingOffline}
          selfHostedSource={selfHostedSource}
          nativeDownloadRoot={downloadRoot ?? undefined}
          onOpenSelfHosted={handleOpenKikoeruDetails}
          kikoeruDeleteTarget={kikoeruDeleteTarget}
          onKikoeruDeleted={handleKikoeruDeleted}
          collectionAction={window.dlsitePlayer?.isTauri
            ? <DetailCollectionButton key={selectedWork.id} work={selectedWork} collections={storedCollections} onAdd={addCollectionItem} />
            : undefined}
          lastPlayedRelativePath={remoteHistory.get(selectedWork.id)?.lastPlayedRelativePath}
          isRefreshingMetadata={isRefreshingMetadata}
          onRefreshFiles={isKikoeruWork(selectedWork) ? () => {
            if (offline && onlineDetailId) void cachedDetail.refetch();
            void handleRefreshKikoeruFiles(selectedWork);
          }
            : directory.isError ? () => void directory.refetch() : undefined}
          isRefreshingFiles={directory.isFetching || (fileRefresh?.workId === selectedWork.id && fileRefresh.loading)}
          fileRefreshError={fileRefresh?.workId === selectedWork.id ? fileRefresh.error
            : directory.isError ? formatDesktopError(directory.error, "读取作品文件失败，请重试。") : null}
          subtitleFeedback={detailSubtitleFeedback}
          subtitleSelection={detailSubtitleSelection}
          onBack={() => dismissPage(closeWork)}
          onRefreshMetadata={isKikoeruWork(selectedWork) || isRemoteNasWork(selectedWork) || isVoiceComicWork(selectedWork)
            ? undefined : () => void handleRefreshMetadata()}
          onMetadataFilter={detailCatalogHidden ? undefined : handleMetadataFilter}
          onTagFilter={detailCatalogHidden ? undefined : (name) => handleMetadataFilter(name, true)}
          onSelectMedia={handleSelectMedia}
          onResolvePlayback={resolveDetailPlayback}
          preparingPlayback={pendingPlayId === selectedWork.id}
          onSelectSubtitle={(subtitle) => void handleSelectDetailSubtitle(subtitle)}
          onUpdateWork={workEdits.save}
          drafts={workEdits.drafts.get(selectedWork.id)}
          onDiscardEdit={field => workEdits.discard(selectedWork.id, field)}
          activeAudio={detailPlaying?.type === "audio" ? detailPlaying : null}
          activeVideo={activeDetailVideo}
          activeDurationSeconds={currentEntry && (playbackStarted || native.pausedAfterStart) ? playbackTransport.durationSeconds : undefined}
          work={selectedWork}
        />
        <MediaViewer
          workId={selectedWork.id}
          allImages={lightbox.images}
          currentImageIndex={lightbox.index}
          lightboxOpen={lightbox.open}
          onCloseLightbox={lightbox.closeLightbox}
        />
      </>
    ) : null;
  const catalog = settings || activeView === "collections" ? null : (activeView === "voice-comic" && (voiceComicEnabled || voiceComic.local) ? (
      <VoiceComicLibraryView
        local={voiceComic.local}
        works={voiceComic.displayWorks}
        paging={voiceComic.paging}
        returnPosition={catalogReturn}
        onOpenDetail={voiceComic.paging ? id => {
          const work = allWorks.find(candidate => candidate.id === id);
          if (work) setSelectedWork(work);
          else {
            catalogReturn.current = null;
            setScanMessage("这部作品的信息已变化，请刷新漫画资料库后重试。");
          }
        } : undefined}
        onPlay={handleVoiceComicPlay}
        onLoadDlsiteTags={voiceComic.local?.active ? undefined : voiceComic.loadDlsiteTags}
        connectionError={voiceComic.error}
        onReconnect={() => void voiceComic.refresh()}
        scan={voiceComic.scan}
        closeOnPlay
        onOpenSettings={voiceComic.local ? () => setComicRemoteOpen(true)
          : voiceComic.isUnconfigured ? () => openServerSettings("voice-comic") : undefined}
        unconnectedArt={voiceComic.isUnconfigured ? connectionArt : undefined}
        emptyTitle={voiceComic.isPending ? "正在连接音声漫画资料库"
          : voiceComic.isUnconfigured ? "尚未配置音声漫画资料库"
          : voiceComic.error ? "音声漫画资料库暂不可用" : "音声漫画资料库暂无作品"}
        emptyDescription={voiceComic.isPending ? "正在读取作品封面和视频版本。"
          : voiceComic.isUnconfigured ? "填写远程音声漫画的服务地址和访问密钥。"
          : voiceComic.error ? "检查资料库服务和网络后，可以重新连接。" : voiceComic.scan?.scanUnavailable ? "请在漫画服务端扫描作品目录。" : "首次使用时，请点击「扫描远程目录」导入作品。"}
      />
    ) : activeView === "asmr-playlists" ? (
      <AsmrPlaylistsView
        root={startupAsmrPending ? null : asmrRoot}
        username={expiredAsmr ? null : asmrUsername}
        onBack={() => dismissPage(() => handleNavigate("asmr"))}
        onLogin={() => openServerSettings("asmr", true)}
        onConnectAsmr={() => {
          if (!startupAsmrPending) void connectKikoeruLibrary(defaultAsmrServerUrl).catch(() => {});
        }}
        libraryProps={{
          summarizeWork: asmrLibrary.summarizeWork,
          playback: cardPlayback, pendingPlayId,
          returnPosition: catalogReturn,
          onContinuePlay: (work) => void handleKikoeruContinue(work),
          onOpenDetails: (work) => void handleOpenKikoeruDetails(work),
        }}
      />
    ) : activeView === "kikoeru" || activeView === "asmr" ? (
      remoteLibrary
    ) : (
      <LibraryGrid
        positions={libraryPositions}
        switcher={mobile && (activeView === "recent" || showingFavorites)
          ? <LibrarySwitcher group="playlists" current={activeView} onNavigate={handleNavigate} />
          : !!(mobile && offline) && (showingOffline || activeView === "library")
            && <LibrarySwitcher group="local" current={activeView} onNavigate={handleNavigate} />}
        loading={showingOffline ? downloads.index.isPending
          : (loadingHistory || showingFavorites && favorites.isPending) && !filteredWorks.length}
        onBack={mobile && activeCollection
          ? () => dismissPage(() => handleNavigate("collections")) : undefined}
        offline={showingOffline ? {
          summary: downloads.summary,
          footer: downloads.footer,
          onManage: work => setOfflineManager(work.id),
          status: downloads.status ?? (downloads.issue && <span role="alert">{downloads.issue.message}</span>),
          empty: <OfflineEmpty haveKikoeru={showKikoeru && !!kikoeruRoot} navigate={handleNavigate}
            failed={downloads.index.isError} retry={() => void downloads.index.refetch()} />,
        } : undefined}
        recentEmpty={startHere}
        recentManager={recent.manager}
        returnPosition={catalogReturn}
        activeCollectionId={activeCollection?.id ?? null}
        onManageCollection={setManagedCollection}
        collectionMessage={showingFavorites && favorites.isError ? "读取喜欢的作品失败，请点击刷新。"
          : showingFavorites && favorites.isPending ? "正在读取喜欢的作品…" : voiceComic.collectionMessage}
        collections={collections}
        mode={showingOffline ? "offline" : showingFavorites ? "favorites" : activeView === "recent" ? "recent" : "library"}
        isScanning={isScanning}
        canControlScan={scanMode === "running" || scanMode === "paused"}
        isScanPaused={scanMode === "paused"}
        libraryRoot={currentLibraryRootLabel}
        libraryRoots={activeCollection || showingFavorites ? [] : sourcePanelRoots}
        onAddLibrary={addLibrary}
        refreshingCollection={showingOffline ? downloads.index.isFetching : refreshingCollection}
        onRescan={showingOffline ? () => void downloads.index.refetch() : activeCollection || showingFavorites
          ? () => void refreshActiveCollection()
          : () => void scanLibrary(currentLibraryRoots.map(scanRequest))}
        onRescanRoot={(root) => void scanLibrary([scanRequest(root)])}
        onClearRootIndex={setClearRootIndexDialogRoot}
        onClearPendingMetadataWorks={canClearPendingMetadata
          ? () => setClearPendingMetadataDialogStableIds(pendingMetadataWorkIds)
          : undefined}
        pendingMetadataWorkCount={pendingMetadataWorkIds.length}
        isClearingPendingMetadata={isClearingPendingMetadata}
        onReconnectRoot={handleReconnectLibraryRoot}
        reconnectingRootId={reconnectingRootId}
        onScanPause={() => controlScan("暂停")}
        onScanResume={() => controlScan("继续")}
        onScanStop={() => controlScan("停止")}
        onAddToCollection={handleAddToCollection}
        onRemoveFromCollection={handleRemoveFromCollection}
        onAddAllToCollection={handleAddAllToCollection}
        onSelectWork={(work) => {
          if (isVoiceComicWork(work)) handleVoiceComicContinue(work);
          else if (isKikoeruWork(work)) void handleOpenKikoeruDetails(work);
          else setSelectedWork(work);
        }}
        scanMessage={scanMessage}
        works={filteredWorks}
        searchMatches={search.matches}
        searchingFiles={search.pending}
        searchFailed={search.failed}
        searchQuery={searchQuery}
        onSearchQueryChange={setSearchQuery}
      />
    ));

  // LibraryGrid 只在本地库视图里渲染 scanMessage；其余视图（Kikoeru/最近播放/详情/设置）
  // 通过全局横幅反馈，避免操作结果被静默吞掉。
  const libraryStatusVisible =
    activeView !== "settings" &&
    activeView !== "kikoeru" &&
    activeView !== "asmr" &&
    activeView !== "asmr-playlists" &&
    activeView !== "voice-comic" &&
    activeView !== "recent" &&
    activeView !== "collections" &&
    !showingOffline &&
    !showingFavorites &&
    !selectedWork &&
    !nowPlayingOpen;
  const showMediaCacheWarning = Boolean(mediaCacheWarning && !playbackErrorMessage && !scanMessage
    && !remoteError);
  const showRecentError = voiceComicEnabled && activeView === "recent" && voiceComic.recentError;
  // A compacted background warning shouldn't hide confirmation of a new
  // action. Preserve the warning, and start the timer only while visible.
  const notice = (text: string, dismiss: () => void, kind: "info" | "error" = "info") => ({ text, dismiss, kind });
  const hideNotice = nowPlayingOpen && currentMediaType === "video";
  const miniNetworkError = native.networkError && !playerOpen;
  const showSuccess = successNotice && !hideNotice && (!playbackErrorMessage || miniNetworkError);
  const shellNotice = hideNotice ? (showMediaCacheWarning ? notice(mediaCacheWarning!, dismissMediaCacheWarning) : null)
    : playbackErrorMessage && !miniNetworkError ? notice(playbackErrorMessage, clearPlaybackError, "error")
    : showSuccess ? notice(successNotice.text, () => setSuccessNotice(null))
    : quickPlayError ? notice(quickPlayError, () => setQuickPlayError(null), "error")
    : playlistError ? notice(playlistError, () => setPlaylistError(null), "error")
    : offlineError ? notice(offlineError, () => setOfflineError(null), "error")
    : activeView === "recent" && historyError && !startHere && !selectedWork && !playerOpen && !loadingHistory
      ? notice(`最近播放刷新失败，已保留现有记录。${historyError}`, () => setHistoryError(null), "error")
    : showRecentError ? notice(showRecentError, voiceComic.dismissRecentError, "error")
    : !libraryStatusVisible && scanMessage ? notice(scanMessage, () => setScanMessage(null))
    : showMediaCacheWarning ? notice(mediaCacheWarning!, dismissMediaCacheWarning)
    : routeNotice ? notice(routeNotice, () => setRouteNotice(null)) : null;
  useEffect(() => {
    if (!showSuccess) return;
    const timeout = window.setTimeout(() => setSuccessNotice(null), 3000);
    return () => window.clearTimeout(timeout);
  }, [showSuccess, successNotice]);

  const enqueueFile: EnqueueFile = (file, placement) => {
    const work = selectedWork;
    if (!work || isVoiceComicWork(work)) return;
    const keys = queueMenuKeys(work);
    const media = work.mediaFiles.find(item => (keys?.get(item) ?? item.path) === file);
    if (!media || (media.type !== "audio" && media.type !== "video")) return;
    // The native player can advance while the page is suspended. Register
    // a newly queued remote album before it is needed by liveSession, with
    // no last-played timestamp and without blocking the user's tap.
    const root = mobile && window.dlsitePlayer?.nativeAudio && resolveWorkRoot(work);
    if (root && work.id !== playbackWork?.id) {
      void api.invoke(channels.playbackRememberWork, { rootId: root.id, work, queueOnly: true })
        .catch(() => setScanMessage("音轨已加入队列，但未能保存目录。重启后可能需要重新选择。"));
    }
    playback.enqueue(work, media, placement);
    const current = currentEntry === media;
    setSuccessNotice({ text: current ? "当前播放项已在队列中" : !playback.session ? "已加入播放队列"
      : placement === "next" ? "已设为下一首" : "已加入队列末尾" });
  };

  const appShell = (
    <AppShell
      creatingList={creatingList}
      onInteraction={noteInteraction}
      onEnqueue={enqueueFile}
      showOffline={!!offline}
      onManageCollection={(collection, action) => setManagedCollection({ ...collection, confirmDelete: action === "delete" })}
      showKikoeru={showKikoeru}
      onOpenLocal={openLocal}
      showVoiceComics={voiceComicEnabled || (activeView === "voice-comic" && !!voiceComic.local)}
      activeView={activeView}
      favoriteCount={favoriteCount}
      collections={collections}
      notice={shellNotice}
      onDismissNotice={shellNotice?.dismiss}
      onNavigate={handleNavigate}
      onCreateCollection={(name) => void handleCreateCollection(name)}
      playerExpanded={playerOpen}
      playerPreview={preview}
      playerImmersive={nowPlayingOpen && Boolean(playbackWork) && currentMediaType === "video"}
      player={native.active ? (
        <MobileMini nativeClock={native.clock} currentMediaType="audio" currentMediaUrl={currentMediaUrl}
          workId={playbackWork?.id} workTitle={playbackWork?.title ?? null} creator={artist}
          trackName={playingMedia?.relativePath ?? null} coverPath={artwork} hideWorkInfo={playerOpen && !preview}
          retryMedia={native.networkError ? handleTogglePlayback : undefined}
          playing={native.playing} buffering={native.busy} currentTime={0} durationSeconds={native.duration}
          canNext={canNext} onNext={nextTrack} onStop={handleStopPlayback} togglePlay={handleTogglePlayback}
          onOpenNowPlaying={() => transitionPlayer(true)} />
      ) : (
        <PlayerBar
          onPlaybackIntent={cancelPendingPlayback}
          onPlaybackStarted={() => setStartedWebTrack(webTrackKey)}
          canAutoAdvance={canAutoAdvance}
          initialVolume={sessionVolume.current}
          handoff={native.fallback}
          retryHandoff={retryHandoff}
          autoplayBlocked={autoplayBlocked}
          playbackPlan={playbackPlan}
          retryMedia={retryMedia}
          detailQueue={audioDetail ? detailQueue : undefined}
          audioRef={audioRef}
          videoRef={videoRef}
          currentMediaUrl={currentMediaUrl}
          currentMediaType={currentMediaType}
          currentFilePath={currentFilePath}
          entryKey={webEntry}
          localMove={localMove}
          mediaId={(webSource ?? playingMedia)?.id}
          onQueuedPlay={playback.session?.waitingForPlay ? playback.markPlaying : undefined}
          onComicProgress={voiceComic.updateRecentProgress}
          workId={playbackWork?.id}
          workTitle={playbackWork?.title ?? null}
          coverPath={playbackWork?.coverPath ?? null}
          creator={playbackWorkMetadata?.circle ?? playbackWork?.creator ?? null}
          trackName={playingMedia?.relativePath ?? null}
          onTimeUpdate={nowPlayingOpen ? setCurrentTimeSeconds : undefined}
          onPlaybackTime={subtitleVisible && !mobile ? setOverlayTime : undefined}
          onProgressSaved={handleProgressSaved}
          onOpenNowPlaying={playbackWork ? () => transitionPlayer(true) : undefined}
          onCloseNowPlaying={handleCloseNowPlaying}
          hideWorkInfo={playerOpen && !preview}
          onStop={playingMedia ? handleStopPlayback : undefined}
          onPrevious={previousTrack}
          onNext={nextTrack}
          canPrevious={canPrevious}
          canNext={canNext}
          queue={playback.session?.queue ?? []}
          queueIndex={playback.session?.queueIndex ?? -1}
          onPlayQueueItem={handlePlayQueueItem}
          queueActions={playback.queueActions}
          seekBackwardSeconds={playbackSeekIntervals.backwardSeconds}
          seekForwardSeconds={playbackSeekIntervals.forwardSeconds}
          onTransportStateChange={setPlaybackTransport}
          onPlaybackError={reportWebFailure}
          onPlaybackRecovered={resetWebFailure}
          onToggleSubtitle={handleToggleSubtitle}
          subtitleVisible={subtitleVisible}
        />
      )}
    >
      {mobile ? <DismissPane.Provider value={dismissPage}>
        <MobilePages view={settings ? settingsReturn : activeView} settings={settings} catalog={catalog} asmr={remoteLibrary} detail={detail}
          lists={<MobileLists creating={creatingList} collections={collections}
            onNavigate={handleNavigate} onCreate={handleCreateCollection} onManage={setManagedCollection} />}
          stacked={!!origin} playerOpen={playerOpen} preview={preview} />
      </DismissPane.Provider> : <DesktopPages detail={detail} stacked={!!origin} playerOpen={playerOpen} settings={settings}
        catalog={<CatalogSnapshot.Provider value={keepDesktopCatalog() ? null : catalogSnapshot}>
          {keepDesktopCatalog() && isAsmrView ? <>
            <MobilePage name="index" covered={activeView === "asmr-playlists"}>{remoteLibrary}</MobilePage>
            {activeView === "asmr-playlists" && <MobilePage name="asmr-playlists" covered={false}>{catalog}</MobilePage>}
          </> : catalog}
        </CatalogSnapshot.Provider>} />}
      {player}
    </AppShell>
  );

  return (
    <>
      <AsmrPlaylistEditor root={startupAsmrPending || expiredAsmr ? null : asmrRoot} username={asmrUsername}
        onBackgroundError={message => { setSuccessNotice(null); setPlaylistError(message); }}
        onLogin={() => openServerSettings("asmr", true)}>
        <FavoriteContext.Provider value={favorites.controls}>
          <SleepTimerContext.Provider value={sleepTimer}>
            <OfflineCardProvider scope={offlineScope}>
              <NasDownloadCenter rootId={downloadRoot?.id}
                account={kikoeru.accounts.find(a => a.serverUrl === downloadRoot?.path)?.username}
                onOpenJobs={downloadJob => {
                  handleNavigate("settings");
                  setSettingsRoute({ from: activeView === "settings" ? settingsSource : activeView, section: "nas", downloadJob });
                }}>
                <PlaybackScrubContext.Provider value={scrub}>{appShell}</PlaybackScrubContext.Provider>
              </NasDownloadCenter>
            </OfflineCardProvider>
          </SleepTimerContext.Provider>
        </FavoriteContext.Provider>
      </AsmrPlaylistEditor>
      {downloads.source && <OfflineDownloadPicker source={downloads.source} downloads={downloads}
        metadataPending={remoteDetail?.id !== downloads.source.id} />}
      {managedCollection ? (
        <ManageCollectionDialog
          name={managedCollection.name}
          initialDelete={managedCollection.confirmDelete}
          onCancel={() => setManagedCollection(null)}
          onSubmit={handleCollectionChange}
        />
      ) : null}
      {urlInputDialog ? (
        <UrlInputDialog
          initialValue={urlInputDialog.initialValue}
          description={urlInputDialog.description}
          placeholder={urlInputDialog.placeholder}
          title={urlInputDialog.title}
          onCancel={() => setUrlInputDialog(null)}
          onSubmit={(url) => {
            setUrlInputDialog(null);
            urlInputDialog.onSubmit(url);
          }}
        />
      ) : null}
      {comicRemoteOpen && activeView === "voice-comic" && voiceComic.local && (
        <ComicRemoteDialog
          connection={voiceComic.connection}
          error={voiceComic.connectionError}
          canRecover={voiceComic.canRecoverConnection}
          kikoeru={kikoeruRoot?.path}
          onRetry={voiceComic.retryConnection}
          onSetup={setupVoiceComic}
          onEnable={async () => {
            await toggleComics.mutateAsync(true);
            voiceComic.local?.select(false);
          }}
          onClose={() => setComicRemoteOpen(false)}
        />
      )}
      {libraryDepthDialog && mobile ? (
        <MobileImportDialog onClose={() => setLibraryDepthDialog(null)} onPick={(importMode, importTitle) => {
          setLibraryDepthDialog(null);
          void scanLibrary([{ rootType: "local", workDirectoryDepth: 0, importMode, importTitle }]);
        }} />
      ) : libraryDepthDialog ? (
        <LibraryDepthDialog
          onCancel={() => setLibraryDepthDialog(null)}
          onComicFolder={addLocalComics && !voiceComic.local?.pending ? () => {
            setLibraryDepthDialog(null);
            void addLocalComics();
          } : undefined}
          onSubmit={(workDirectoryDepth) => {
            const { rootType } = libraryDepthDialog;
            setLibraryDepthDialog(null);
            void scanLibrary([{ rootType, workDirectoryDepth }]);
          }}
        />
      ) : null}
      {clearPendingMetadataDialogStableIds !== null ? (
        <ClearPendingMetadataWorksDialog
          count={clearPendingMetadataDialogStableIds.length}
          onCancel={() => setClearPendingMetadataDialogStableIds(null)}
          onConfirm={() => void handleClearPendingMetadataWorks(clearPendingMetadataDialogStableIds)}
        />
      ) : null}
      {clearRootIndexDialogRoot?.imported && manageImport ? (
        <ManageImportDialog
          root={clearRootIndexDialogRoot}
          onCancel={() => setClearRootIndexDialogRoot(null)}
          onSubmit={async op => {
            const root = clearRootIndexDialogRoot;
            if (op === "forget") await manageImport(root.id, op, root.workCount);
            else await manageImport(root.id, op);
            if (op === "hide") {
              cancelPendingPlayback();
              playback.detachSource(work => work.id.startsWith(`local:root-${root.id}:`));
              setLibraryRoot(current => current === root.path ? null : current);
            }
            const results = await Promise.allSettled([refreshWorks(false, id => id.startsWith(`local:root-${root.id}:`)), refreshLibraryRoots(), refreshCollections(),
              ...(op === "delete" ? [favorites.refetch()] : [])]);
            setScanMessage(results.some(result => result.status === "rejected")
              ? "操作已完成，请重新打开本机资料库以刷新。" : null);
            setSuccessNotice({ text: op === "restore" ? "已恢复作品" : op === "delete" ? "已删除应用内副本"
              : op === "forget" ? "已移除失效记录，未删除文件" : "已隐藏，可在「来源」中恢复" });
          }}
        />
      ) : clearRootIndexDialogRoot ? (
        <ClearRootIndexDialog
          root={clearRootIndexDialogRoot}
          onCancel={() => setClearRootIndexDialogRoot(null)}
          onConfirm={() => {
            const root = clearRootIndexDialogRoot;
            setClearRootIndexDialogRoot(null);
            void handleClearRootIndex(root);
          }}
        />
      ) : null}
    </>
  );
}

function mergeKikoeruTracks(work: WorkSummary, tracks: KikoeruTrackResult): WorkSummary {
  return {
    ...work,
    mediaCountsKnown: true,
    filesDeferred: false,
    audioCount: tracks.audioCount,
    imageCount: tracks.imageCount,
    videoCount: tracks.videoCount,
    hasSubtitles: tracks.hasSubtitles,
    mediaFiles: tracks.mediaFiles,
    subtitleFiles: tracks.subtitleFiles,
  };
}

function formatAsmrCatalogError(error: unknown): string {
  const message = formatKikoeruError(error).replace(/^Kikoeru\b/, "ASMR.ONE");
  const status = message.match(/HTTP (?:5\d\d|408)\b/)?.[0];
  if (status || /KIKOERU_ERROR:offline:/.test(String(error))) {
    return `暂时无法连接 ASMR.ONE${status ? `（${status}）` : ""}。`;
  }
  return message;
}

function formatKikoeruError(error: unknown): string {
  const cleaned = formatDesktopError(error, "Kikoeru 请求失败。");
  return cleaned.replace(/^(?:KikoeruIpcError:\s*)?KIKOERU_ERROR:(?:offline|auth_required|incompatible):\s*/, "");
}

function formatDesktopError(error: unknown, fallback: string): string {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : fallback;
  return message.replace(/^Error invoking remote method '[^']+':\s*(?:[\w.]*Error:\s*)?/, "");
}

function mediaSessionArtwork(coverPath: string | null): MediaImage[] {
  if (!coverPath) return [];
  try {
    const url = new URL(coverPath);
    // Chromium MediaSession cannot use file URLs, even though the app can display them.
    return ["http:", "https:", "data:", "blob:"].includes(url.protocol)
      ? [{ src: url.href, sizes: "512x512" }]
      : [];
  } catch {
    return [];
  }
}

function mediaPathBelongsToRoot(mediaPath: string, rootPath: string): boolean {
  const normalizedMediaPath = mediaPath.replace(/\\/g, "/");
  const normalizedRootPath = rootPath.replace(/\\/g, "/").replace(/\/+$/, "");
  return normalizedMediaPath === normalizedRootPath || normalizedMediaPath.startsWith(`${normalizedRootPath}/`);
}

/** 网络位置在播放前先尝试重连：macOS 挂载卷（/Volumes/...）与 Windows UNC（\\\\NAS\\share）。 */
function isNetworkRootPath(rootPath: string): boolean {
  return rootPath.startsWith("/Volumes/") || /^\\\\[^\\]+\\/.test(rootPath);
}
