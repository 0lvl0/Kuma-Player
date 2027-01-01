import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useMemo, useState } from "react";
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
  const recent = useQuery({
    queryKey: recentKey,
    networkMode: "always",
    enabled: enabled && (showRecent || collectionIds.length > 0),
    retry: false,
    staleTime: 0,
    queryFn: async () => {
      const works = await api.invoke<LibraryWorkSummary[]>(channels.voiceComicRecentWorks);
      if (!Array.isArray(works)) throw new Error("音声漫画播放记录暂时无法读取。");
      return mapServerWorks(works).libraryWorks;
    },
  });
  // Resolve saved comics from local history first, including when the NAS is offline.
  const missingInHistory = useMemo(() => {
    const saved = new Set(recent.data?.map((work) => work.id));
    return collectionIds.filter((id) => !saved.has(id));
  }, [collectionIds, recent.data]);
  const needsCatalog = missingInHistory.length > 0 && recent.isFetched && !recent.isFetching;
  const paged = usePagedVoiceComics(enabled, batchSize, needsCatalog ? missingInHistory : [],
    !window.dlsitePlayer?.isMobile || showCatalog || needsCatalog, detail, showCatalog);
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
  const unresolved = useMemo(() => {
    const loaded = new Set(mapped.libraryWorks.map((work) => work.id));
    return missingInHistory.filter((id) => !loaded.has(id)).length;
  }, [mapped.libraryWorks, missingInHistory]);
  const collectionMessage = !enabled || !unresolved ? null
    : recent.isPending || recent.isFetching || pending
      ? "正在读取列表中的音声漫画…"
      : failed || unconfigured || (batchSize && paged.collectionError)
        ? `有 ${unresolved} 部音声漫画暂时无法读取，请检查连接后刷新列表。`
        : `有 ${unresolved} 部音声漫画不在当前资料库中，已保留列表记录。`;
  const remember = useCallback(async (work: LibraryWorkSummary, mediaId: string) => {
    if (!enabled) return;
    const result = await api.invoke<{ lastPlayedAt: string }>(channels.voiceComicRememberWork, { workId: work.id, mediaId });
    if (!result || typeof result.lastPlayedAt !== "string") throw new Error("音声漫画播放记录未能保存。");
    const remembered = {
      ...work,
      lastPlayedAt: result.lastPlayedAt,
      metadataJson: { ...work.metadataJson, voiceComicLastPlayedMediaId: mediaId },
    };
    const update = (current: LibraryWorkSummary[] | undefined) => [
      remembered, ...(current ?? []).filter((candidate) => candidate.id !== work.id),
    ];
    // Resuming a recent work can happen before the full catalog has loaded.
    queryClient.setQueryData<LibraryWorkSummary[] | null>(catalogKey, (current) => current ? update(current) : current);
    queryClient.setQueryData<LibraryWorkSummary[]>(recentKey, update);
  }, [enabled, queryClient]);
  const updateRecentProgress = useCallback((workId: string, path: string, positionMs: number, durationMs: number | null) => {
    queryClient.setQueryData<LibraryWorkSummary[]>(recentKey, (current) => {
      if (!current) return;
      const work = current.find(item => item.id === workId);
      if (!work) return;
      // A late save from the previous edition must not change the selected edition.
      const media = work.mediaFiles.find(file => file.id === work.metadataJson?.voiceComicLastPlayedMediaId);
      if (!media || media.path !== path) return;
      const duration = durationMs || media.durationMs;
      if (!duration || duration <= 0) return;
      const progress = Math.min(1, positionMs / duration);
      if (work.progress === progress) return;
      return current.map(item => item === work ? {
        ...work, progress, metadataJson: { ...work.metadataJson, voiceComicLastPositionMs: positionMs },
      } : item);
    });
  }, [queryClient]);
  const refreshRecent = useCallback(async () => {
    if (enabled) await recent.refetch();
  }, [enabled, recent.refetch]);
  const refreshCollection = useCallback(async () => {
    if (!enabled || !collectionIds.length) return;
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
    recentWorks: recent.data ?? noWorks,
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
