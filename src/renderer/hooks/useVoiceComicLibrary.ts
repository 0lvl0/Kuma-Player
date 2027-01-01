import { onlineManager, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo, useRef, useState } from "react";
import { channels } from "../../main/ipc/channels";
import type { LibraryWorkSummary } from "../../shared/types";
import type { VoiceComicConnectionSettings, VoiceComicDlsiteTag, VoiceComicPublicConfig, VoiceComicSetupInput, VoiceComicSetupResult } from "../../shared/voiceComics";
import { api } from "../api/client";
import { mapServerWorks } from "../voiceComicAppCatalog";
import { useVoiceComicScan } from "./useVoiceComicScan";
import { usePagedVoiceComics } from "./usePagedVoiceComics";

const catalogKey = ["voice-comic", "desktop-catalog"];
const recentKey = ["voice-comic", "desktop-recent"];
const connectionKey = ["voice-comic", "connection"];
const noWorks: LibraryWorkSummary[] = [];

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
  const paged = usePagedVoiceComics(enabled, batchSize, collectionIds,
    !window.dlsitePlayer?.isMobile || showCatalog || needsCatalog, detail, showCatalog,
    needsCatalog ? missingInHistory : []);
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
    if (batchSize) return paged.refresh();
    void queryClient.invalidateQueries({ queryKey: catalogKey, exact: true });
  }, [batchSize, paged.refresh, queryClient]);
  const scan = useVoiceComicScan(enabled && (batchSize ? paged.available : Array.isArray(catalog.data)),
    showCatalog, refreshScannedCatalog, batchSize ? paged.updating : catalog.isRefetching);
  const connection = useQuery({
    queryKey: [...connectionKey, enabled],
    networkMode: "always",
    enabled: showConnection,
    retry: false,
    queryFn: () => enabled ? api.invoke<VoiceComicConnectionSettings>(channels.voiceComicGetConnection)
      : api.invoke<VoiceComicConnectionSettings>(channels.voiceComicGetConnection, { firstSetup: true }),
  });
  const setup = useCallback(async (input: VoiceComicSetupInput) => {
    const payload = enabled ? input : { ...input, firstSetup: true };
    const result = await api.invoke<VoiceComicSetupResult>(channels.voiceComicSetup, payload).catch(() => null);
    if (!result) throw new Error("音声漫画设置暂不可用，请重新打开应用。");
    if ("error" in result) throw new Error(result.error);
    pendingWrites.current.clear();
    await queryClient.cancelQueries({ queryKey: connectionKey });
    queryClient.setQueryData([...connectionKey, true], result.connection);
    if (batchSize) paged.reset();
    await Promise.all([
      queryClient.resetQueries({ queryKey: catalogKey, exact: true }),
      queryClient.resetQueries({ queryKey: recentKey, exact: true }),
      queryClient.resetQueries({ queryKey: ["voice-comic", "scan-status"], exact: true }),
    ]);
    return result.connection;
  }, [batchSize, enabled, paged.reset, queryClient]);
  const loadDlsiteTags = useCallback((code: string) => queryClient.fetchQuery({
    queryKey: ["voice-comic", "dlsite-tags", code],
    queryFn: () => api.invoke<VoiceComicDlsiteTag[]>(channels.voiceComicDlsiteTags, code),
    retry: false,
    staleTime: 5 * 60_000,
  }), [queryClient]);
  const classic = useMemo(() => mapServerWorks(catalog.data ?? noWorks), [catalog.data]);
  const mapped = batchSize ? paged : classic;
  const pending = batchSize ? paged.pending || paged.resolving : catalog.isPending || catalog.isFetching;
  const failed = batchSize ? paged.failed : catalog.isError;
  const unconfigured = batchSize ? paged.unconfigured : catalog.data === null;
  // A confirmed removal hides that list entry, without deleting its local
  // history snapshot or the saved member ID. Recent playback stays available.
  const recentWorks = useMemo(() => {
    const history = recent.data ?? noWorks;
    const removed = paged.removedMembers;
    return removed ? history.filter(work => !removed.has(work.id)) : history;
  }, [recent.data, paged.removedMembers]);
  const unresolved = useMemo(() => {
    if (!collectionIds.length) return 0;
    const loaded = new Set(mapped.libraryWorks.map((work) => work.id));
    for (const work of recentWorks) loaded.add(work.id);
    return collectionIds.filter((id) => !loaded.has(id)).length;
  }, [mapped.libraryWorks, recentWorks, collectionIds]);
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
    if (batchSize && onlineManager.isOnline()) {
      // Explicit refresh includes played works, even off the first page.
      // Read local history after the connector has updated its snapshots.
      try { await paged.refreshCollection(collectionIds); }
      finally { await recent.refetch({ cancelRefetch: false }); }
      return;
    }
    const saved = await recent.refetch({ cancelRefetch: false });
    const available = new Set(saved.data?.map((work) => work.id));
    if (saved.isError || collectionIds.some((id) => !available.has(id))) {
      if (batchSize) return paged.refreshCollection(collectionIds.filter(id => !available.has(id)));
      const fresh = await catalog.refetch({ cancelRefetch: false, throwOnError: true });
      if (!fresh.data) throw new Error("音声漫画资料库尚未配置。");
    }
  }, [enabled, collectionIds, recent.refetch, catalog.refetch, batchSize, paged.refreshCollection]);
  return {
    displayWorks: mapped.displayWorks,
    libraryWorks: mapped.libraryWorks,
    detail: batchSize ? paged.detail : undefined,
    paging: batchSize ? paged.paging : undefined,
    collectionMessage,
    recentPending: enabled && showRecent && recent.isPending,
    recentWorks,
    isPending: enabled && showCatalog && (batchSize ? paged.pending : catalog.isPending),
    isUnconfigured: unconfigured,
    error: !failed ? null : mapped.displayWorks.length ? "作品列表暂时未能更新，已保留上次读取的作品。"
      : "音声漫画资料库暂时无法连接，请检查服务后重试。",
    recentError: recent.isError && dismissedRecentError !== recent.errorUpdatedAt
      ? "音声漫画最近播放暂时无法读取，请重试。" : null,
    dismissRecentError: () => setDismissedRecentError(recent.errorUpdatedAt),
    connection: connection.data,
    connectionError: showConnection && connection.isError ? "音声漫画连接设置读取失败，请重新打开设置。" : null,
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
