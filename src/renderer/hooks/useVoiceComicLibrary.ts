import { onlineManager, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { channels } from "../../main/ipc/channels";
import type { LibraryWorkSummary } from "../../shared/types";
import type { VoiceComicConnectionSettings, VoiceComicDlsiteTag, VoiceComicPublicConfig, VoiceComicSetupInput, VoiceComicSetupResult } from "../../shared/voiceComics";
import { isLocalComicId } from "../../shared/voiceComics";
import type { LocalComicControls } from "../components/LocalComicSources";
import { useLocalComicFolders, useLocalComicMetadata } from "./useLocalComicFolders";
import { api } from "../api/client";
import { mapServerWorks } from "../voiceComicAppCatalog";
import { useVoiceComicScan } from "./useVoiceComicScan";
import { usePagedVoiceComics } from "./usePagedVoiceComics";

const catalogKey = ["voice-comic", "desktop-catalog"];
const recentKey = ["voice-comic", "desktop-recent"];
const connectionKey = ["voice-comic", "connection"];
const noWorks: LibraryWorkSummary[] = [];
const unreadableProfile = "VOICE_COMIC_PROFILE_UNREADABLE";

function connectionFailure(error: unknown) {
  const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  if (message === unreadableProfile) return "unreadable";
  if (message.startsWith("系统安全存储不可用")) return "locked";
  return "unknown";
}

function recentFailureMessage(error: unknown) {
  switch (connectionFailure(error)) {
    case "unreadable": return "无法读取已保存的漫画连接，请打开「远程音声漫画」重试。";
    case "locked": return "暂时无法读取漫画连接，请解锁设备后重试。";
    default: return "音声漫画最近播放暂时无法读取，请重试。";
  }
}

export function useVoiceComicLibrary({ enabled, showCatalog, showRecent, showConnection, collectionIds = [], batchSize, detail }: {
  batchSize?: number;
  detail?: LibraryWorkSummary | null;
  enabled: boolean;
  showCatalog: boolean;
  showRecent: boolean;
  showConnection: boolean;
  collectionIds?: string[];
}) {
  const queryClient = useQueryClient();
  const [dismissedRecentError, setDismissedRecentError] = useState(0);
  const pendingWrites = useRef(new Set<{ work: LibraryWorkSummary }>());
  const changesDuringRead = useRef<Set<string> | null>(null);
  const recent = useQuery({
    queryKey: recentKey,
    networkMode: "always",
    enabled: enabled && (showRecent || collectionIds.length > 0),
    retry: false,
    staleTime: 0,
    queryFn: async () => {
      // A read can have taken its snapshot before a play or progress write
      // was acknowledged. Keep those rows and accept the rest of this read.
      const changed = new Set<string>();
      changesDuringRead.current = changed;
      try {
        const works = await api.invoke<LibraryWorkSummary[]>(channels.voiceComicRecentWorks);
        if (!Array.isArray(works)) throw new Error("音声漫画播放记录暂时无法读取。");
        const rows = mapServerWorks(works).libraryWorks;
        if (!changed.size) return rows;
        const current = queryClient.getQueryData<LibraryWorkSummary[]>(recentKey) ?? noWorks;
        return [...current.filter(work => changed.has(work.id)), ...rows.filter(work => !changed.has(work.id))]
          .sort((a, b) => (b.lastPlayedAt ?? "").localeCompare(a.lastPlayedAt ?? ""));
      } finally {
        if (changesDuringRead.current === changed) changesDuringRead.current = null;
      }
    },
  });
  // Resolve saved comics from local history first, including when the NAS is offline.
  const missingInHistory = useMemo(() => {
    if (!collectionIds.length) return collectionIds;
    const saved = new Set(recent.data?.map((work) => work.id));
    return collectionIds.filter((id) => !saved.has(id));
  }, [collectionIds, recent.data]);
  const needsCatalog = missingInHistory.length > 0 && recent.isFetched && !recent.isFetching;
  const folders = useLocalComicFolders(enabled, showCatalog);
  const supportsLocal = !!batchSize && folders.supported;
  const hasFolders = supportsLocal && folders.index.roots.length > 0;
  // A removed last folder must not leave a saved remote library hidden.
  const preferLocal = supportsLocal && (folders.previewLocal ?? (folders.preferred && (hasFolders || folders.loading)));
  const localMember = collectionIds.some(isLocalComicId);
  const lookupLocal = needsCatalog && missingInHistory.some(isLocalComicId);
  const lookupRemote = needsCatalog && missingInHistory.some(id => !isLocalComicId(id));
  // Local and remote pages have independent cursors. A mixed playlist may
  // require both sets of rows even when only one library is on screen.
  const remote = usePagedVoiceComics(enabled, batchSize, collectionIds,
    (!preferLocal && (!window.dlsitePlayer?.isMobile || showCatalog)) || lookupRemote,
    detail, showCatalog && !preferLocal, lookupRemote ? missingInHistory : []);
  const useLocal = supportsLocal && (folders.previewLocal ??
    (!enabled || preferLocal || remote.unconfigured || (remote.failed && !remote.sourceId)));
  const local = usePagedVoiceComics(enabled && hasFolders, batchSize, collectionIds,
    (useLocal && showCatalog) || lookupLocal || (localMember && !window.dlsitePlayer?.isMobile),
    detail, showCatalog && useLocal, lookupLocal ? missingInHistory : [], true);
  const paged = useLocal ? local : remote;
  const detailSource = detail && isLocalComicId(detail.id) ? local : remote;
  const both = useMemo(() => hasFolders ? [...remote.libraryWorks, ...local.libraryWorks] : remote.libraryWorks,
    [hasFolders, remote.libraryWorks, local.libraryWorks]);
  const { revision } = folders;
  useEffect(() => {
    if (!revision) return;
    // The recent query can contain a now-removed edition even after the
    // page query is reset. Re-read from the current local index.
    void queryClient.invalidateQueries({ queryKey: recentKey });
  }, [queryClient, revision]);
  const refreshMetadata = useLocalComicMetadata(enabled && hasFolders && folders.onlineMetadata, revision, async () => {
    await Promise.all([local.refreshMetadata(), queryClient.invalidateQueries({ queryKey: recentKey })]);
  }, folders.setMessage);
  const catalog = useQuery({
    queryKey: catalogKey,
    enabled: !batchSize && enabled && (showCatalog || needsCatalog),
    retry: false,
    staleTime: 30_000,
    queryFn: async () => {
      const config = await api.invoke<VoiceComicPublicConfig>(channels.voiceComicGetConfig);
      if (config?.configured === false) return null;
      if (config?.configured !== true) throw new Error("音声漫画配置暂时无法读取。");
      const works = await api.invoke<LibraryWorkSummary[]>(channels.voiceComicListWorks);
      if (!Array.isArray(works)) throw new Error("音声漫画资料库返回的数据格式不正确。");
      // Validate before caching so errors stay inside the normal query error state.
      return mapServerWorks(works).libraryWorks;
    },
  });
  const refreshScannedCatalog = useCallback(() => {
    if (batchSize) return remote.refresh();
    void queryClient.invalidateQueries({ queryKey: catalogKey, exact: true });
  }, [batchSize, remote.refresh, queryClient]);
  const scan = useVoiceComicScan(enabled && (batchSize ? remote.available : Array.isArray(catalog.data)),
    showCatalog && !useLocal, refreshScannedCatalog, batchSize ? remote.updating : catalog.isRefetching);
  const connection = useQuery({
    queryKey: [...connectionKey, enabled],
    networkMode: "always",
    enabled: showConnection,
    retry: false,
    queryFn: () => enabled ? api.invoke<VoiceComicConnectionSettings>(channels.voiceComicGetConnection)
      : api.invoke<VoiceComicConnectionSettings>(channels.voiceComicGetConnection, { firstSetup: true }),
  });
  const failure = connectionFailure(connection.error);
  const canRecoverConnection = enabled && connection.isError && failure === "unreadable";
  const retryConnection = async () => {
    const result = await connection.refetch({ cancelRefetch: false });
    if (!result.isSuccess || !enabled) return;
    // A temporary vault failure can also leave the catalog and history in error.
    if (batchSize) remote.reset();
    else void queryClient.invalidateQueries({ queryKey: catalogKey, exact: true });
    void queryClient.invalidateQueries({ queryKey: recentKey });
  };
  const setup = useCallback(async (input: VoiceComicSetupInput) => {
    const payload = enabled ? input : { ...input, firstSetup: true };
    const result = await api.invoke<VoiceComicSetupResult>(channels.voiceComicSetup, payload).catch(() => null);
    if (!result) throw new Error("音声漫画设置暂不可用，请重新打开应用。");
    if ("error" in result) throw new Error(result.error);
    pendingWrites.current.clear();
    await queryClient.cancelQueries({ queryKey: connectionKey });
    queryClient.setQueryData([...connectionKey, true], result.connection);
    if (batchSize) remote.reset();
    if (supportsLocal) folders.select(false);
    await Promise.all([
      queryClient.resetQueries({ queryKey: catalogKey, exact: true }),
      queryClient.resetQueries({ queryKey: recentKey, exact: true }),
      queryClient.resetQueries({ queryKey: ["voice-comic", "scan-status"], exact: true }),
    ]);
    return result.connection;
  }, [batchSize, enabled, remote.reset, queryClient, supportsLocal, folders.select]);
  const loadDlsiteTags = useCallback((code: string) => queryClient.fetchQuery({
    queryKey: ["voice-comic", "dlsite-tags", code],
    queryFn: () => api.invoke<VoiceComicDlsiteTag[]>(channels.voiceComicDlsiteTags, code),
    retry: false,
    staleTime: 5 * 60_000,
  }), [queryClient]);
  const classic = useMemo(() => mapServerWorks(catalog.data ?? noWorks), [catalog.data]);
  const mapped = batchSize ? paged : classic;
  const libraryWorks = batchSize ? both : classic.libraryWorks;
  const pending = batchSize ? (useLocal && !hasFolders ? folders.loading : paged.pending || paged.resolving)
    || (lookupLocal && hasFolders && (local.pending || local.resolving))
    || (lookupRemote && (remote.pending || remote.resolving)) : catalog.isPending || catalog.isFetching;
  const failed = batchSize ? paged.failed : catalog.isError;
  const unconfigured = batchSize ? !hasFolders && remote.unconfigured : catalog.data === null;
  // A confirmed removal hides that list entry, without deleting its local
  // history snapshot or the saved member ID. Recent playback stays available.
  const recentWorks = useMemo(() => {
    const history = recent.data ?? noWorks;
    if (!remote.removedMembers && !local.removedMembers) return history;
    return history.filter(work => !remote.removedMembers?.has(work.id) && !local.removedMembers?.has(work.id));
  }, [recent.data, remote.removedMembers, local.removedMembers]);
  const unresolved = useMemo(() => {
    if (!collectionIds.length) return 0;
    const loaded = new Set(libraryWorks.map((work) => work.id));
    for (const work of recentWorks) loaded.add(work.id);
    return collectionIds.filter((id) => !loaded.has(id)).length;
  }, [libraryWorks, recentWorks, collectionIds]);
  const collectionMessage = !enabled || !unresolved ? null
    : recent.isPending || recent.isFetching || pending
      ? "正在读取列表中的音声漫画…"
      : failed || unconfigured || (batchSize && paged.collectionError)
        ? `有 ${unresolved} 部音声漫画暂时无法读取，请检查连接后刷新列表。`
        : `有 ${unresolved} 部音声漫画不在当前资料库中，已保留列表记录。`;
  const remember = useCallback(async (work: LibraryWorkSummary, mediaId: string) => {
    if (!enabled) return;
    // Only a successful newer write supersedes earlier editions of this work.
    // Reconfiguration invalidates every outstanding receipt from the old source.
    const pending = pendingWrites.current;
    const earlier = [...pending].filter(write => write.work.id === work.id);
    const write = {
      work: { ...work, metadataJson: { ...work.metadataJson, voiceComicLastPlayedMediaId: mediaId } },
    };
    pending.add(write);
    let result;
    try {
      result = await api.invoke<{ lastPlayedAt: string }>(channels.voiceComicRememberWork, { workId: work.id, mediaId });
      if (!pending.has(write)) return;
    } finally {
      pending.delete(write);
    }
    if (!result || typeof result.lastPlayedAt !== "string") throw new Error("音声漫画播放记录未能保存。");
    for (const previous of earlier) pending.delete(previous);
    changesDuringRead.current?.add(work.id);
    const remembered = { ...write.work, lastPlayedAt: result.lastPlayedAt };
    const update = (current: LibraryWorkSummary[] | undefined) => [
      remembered, ...(current ?? []).filter((candidate) => candidate.id !== work.id),
    ];
    // Resuming a recent work can happen before the full catalog has loaded.
    queryClient.setQueryData<LibraryWorkSummary[] | null>(catalogKey, (current) => current ? update(current) : current);
    queryClient.setQueryData<LibraryWorkSummary[]>(recentKey, update);
  }, [enabled, queryClient]);
  const updateRecentProgress = useCallback((workId: string, path: string, positionMs: number, durationMs: number | null) => {
    const advance = (work: LibraryWorkSummary) => {
      // A late pause from another edition must not change the selected one.
      const media = work.mediaFiles.find(file => file.id === work.metadataJson?.voiceComicLastPlayedMediaId);
      if (!media || media.path !== path) return work;
      const duration = durationMs || media.durationMs;
      if (!duration || duration <= 0) return work;
      const progress = Math.min(1, positionMs / duration);
      if (work.progress === progress && work.metadataJson?.voiceComicLastPositionMs === positionMs) return work;
      return { ...work, progress, metadataJson: { ...work.metadataJson, voiceComicLastPositionMs: positionMs } };
    };
    // A quick pause can beat the initial rememberWork response.
    for (const pending of pendingWrites.current) {
      if (pending.work.id === workId) pending.work = advance(pending.work);
    }
    queryClient.setQueryData<LibraryWorkSummary[]>(recentKey, current => {
      const work = current?.find(item => item.id === workId);
      if (!work) return;
      const updated = advance(work);
      if (updated === work) return;
      changesDuringRead.current?.add(workId);
      return current?.map(item => item === work ? updated : item);
    });
  }, [queryClient]);
  const refreshRecent = useCallback(async () => {
    if (enabled) await recent.refetch();
  }, [enabled, recent.refetch]);
  const refreshCollection = useCallback(async () => {
    if (!enabled || !collectionIds.length) return;
    if (batchSize && supportsLocal && localMember) {
      const remoteIds = collectionIds.filter(id => !isLocalComicId(id));
      try {
        if (hasFolders) await local.refreshCollection(collectionIds.filter(isLocalComicId));
        if (remoteIds.length && onlineManager.isOnline()) await remote.refreshCollection(remoteIds);
      } finally { await recent.refetch({ cancelRefetch: false }); }
      return;
    }
    if (batchSize && onlineManager.isOnline()) {
      // Explicit refresh includes played works, even off the first page.
      // Read local history after the connector has updated its snapshots.
      try { await remote.refreshCollection(collectionIds); }
      finally { await recent.refetch({ cancelRefetch: false }); }
      return;
    }
    const saved = await recent.refetch({ cancelRefetch: false });
    const available = new Set(saved.data?.map((work) => work.id));
    if (saved.isError || collectionIds.some((id) => !available.has(id))) {
      if (batchSize) return remote.refreshCollection(collectionIds.filter(id => !available.has(id)));
      const fresh = await catalog.refetch({ cancelRefetch: false, throwOnError: true });
      if (!fresh.data) throw new Error("音声漫画资料库尚未配置。");
    }
  }, [enabled, collectionIds, recent.refetch, catalog.refetch, batchSize, supportsLocal, localMember,
    hasFolders, local.refreshCollection, remote.refreshCollection]);
  const changeFolders = async (op: "add" | "remove" | "rescan", id?: number) => {
    const changed = await folders.update(op, id);
    if (changed) {
      pendingWrites.current.forEach(write => {
        if (isLocalComicId(write.work.id)) pendingWrites.current.delete(write);
      });
      local.reset();
    } else if (op === "rescan") local.refresh();
    return changed;
  };
  const controls: LocalComicControls | undefined = supportsLocal ? {
    active: useLocal, roots: enabled ? folders.index.roots : [], hasServer: !!remote.sourceId,
    serverName: remote.serverName,
    loading: enabled && (folders.loading || (remote.sourceId === undefined && !remote.failed && !preferLocal)),
    pending: folders.pending || folders.loading || (hasFolders && local.pending && !local.available),
    message: folders.message, error: folders.error ?? (useLocal && local.failed ? "本地音声漫画读取失败，请重新扫描。" : null),
    select: folders.select, add: () => void changeFolders("add"),
    refresh: () => void changeFolders("rescan"),
    remove: id => void changeFolders("remove", id),
    onlineMetadata: folders.onlineMetadata, setOnlineMetadata: folders.setOnlineMetadata,
    onRefreshMetadata: refreshMetadata,
  } : undefined;
  return {
    local: controls,
    localRevision: revision,
    addLocal: () => changeFolders("add"),
    displayWorks: useLocal && !hasFolders ? [] : mapped.displayWorks,
    libraryWorks,
    detail: batchSize ? detailSource.detail : undefined,
    paging: batchSize ? (detail ? detailSource : paged).paging : undefined,
    collectionMessage,
    recentPending: enabled && showRecent && recent.isPending,
    recentWorks,
    isPending: enabled && showCatalog && (batchSize ? paged.pending : catalog.isPending),
    isUnconfigured: unconfigured,
    error: !failed ? null : mapped.displayWorks.length ? "作品列表暂时未能更新，已保留上次读取的作品。"
      : "音声漫画资料库暂时无法连接，请检查服务后重试。",
    recentError: recent.isError && dismissedRecentError !== recent.errorUpdatedAt ? recentFailureMessage(recent.error) : null,
    dismissRecentError: () => setDismissedRecentError(recent.errorUpdatedAt),
    connection: connection.data,
    retryConnection,
    canRecoverConnection,
    connectionError: !showConnection || !connection.isError ? null
      : canRecoverConnection ? "无法读取本机保存的远程漫画连接。原设置仍保留。"
      : failure === "locked"
        ? "暂时无法访问系统安全存储，请解锁设备后重试。"
        : "远程音声漫画连接设置读取失败。",
    scan,
    setup,
    loadDlsiteTags,
    refresh: batchSize ? paged.reconnect : catalog.refetch,
    refreshRecent,
    updateRecentProgress,
    refreshCollection,
    remember,
  };
}
