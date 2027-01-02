import { ArrowLeft, DownloadSimple, X } from "@phosphor-icons/react";
import { DetailSection, DetailToolbar } from "./DetailToolbar";
import { isCancelledError, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type { OfflineAlbum, OfflineStore, OfflineSummary, OfflineTransferFile } from "../../shared/offline";
import type { WorkSummary } from "./types";
import { getWorkDisplayCode, getWorkTiming, normalizeWorkMetadata } from "./workMetadata";
import { upstreamWorkId } from "../hooks/useKikoeruLibrary";
import {
  fileQuery, localRead, offlineDetails, offlineIndex, readIndex, reconcileAlbum, summarize,
  repairMetadata, updateCard, watchOfflineFiles, type OfflineOperation,
} from "../hooks/offlineCatalog";
import { ModalDialog } from "./ModalDialog";
import { OfflineTransferView } from "./OfflineProgressBar";
import { createOfflineSpeed } from "../hooks/offlineSpeed";
import { readTransfer, totalSize, type Transfer } from "../hooks/offlineTransfer";
import { OfflineSelection } from "./OfflineSelection";
import { bytesLabel } from "./NasDownloadSelectionDialog";
import "./offline-library.css";

const emptyAlbums: OfflineSummary[] = [];
const progressKey = ["offline-progress"] as const;
type Selection = (OfflineTransferFile & { id: string })[];

function ManageFiles({ album, busy, remove, playing }: {
  album: OfflineAlbum; busy: boolean; remove: (paths: string[]) => void; playing: boolean;
}) {
  const [paths, setPaths] = useState(new Set<string>());
  const [confirm, setConfirm] = useState(false);
  useEffect(() => {
    setConfirm(false);
    setPaths(old => {
      if (!old.size) return old;
      const current = new Set(album.files.map(file => file.relativePath));
      return new Set([...old].filter(path => current.has(path)));
    });
  }, [album.files]);
  const totalBytes = useMemo(() => summarize(album).sizeBytes, [album]);
  const bytes = paths.size === album.files.length ? totalBytes
    : album.files.reduce((sum, file) => sum + (!file.missing && paths.has(file.relativePath) ? file.sizeBytes : 0), 0);
  const onlyExtras = paths.size < album.files.length && !album.files.some(file =>
    !paths.has(file.relativePath) && !file.missing && (file.type === "audio" || file.type === "video"));
  return <>
    <h1>{album.work.title}</h1>
    <p className="offline-caption">{album.files.length} 个文件 · {bytesLabel(totalBytes)}</p>
    {album.files.some(file => file.missing) && <p className="offline-caption">
      要补齐缺失文件，请回到原来源的在线作品详情，点「继续缓存」或「缓存到本地」重新勾选。
    </p>}
    <div className="offline-files">
      {album.files.map(file => <label key={file.relativePath}>
        <input type="checkbox" disabled={busy || playing} checked={paths.has(file.relativePath)}
          onChange={event => {
            const next = new Set(paths);
            if (event.target.checked) next.add(file.relativePath);
            else next.delete(file.relativePath);
            setPaths(next);
            setConfirm(false);
          }} />
        <span>{file.relativePath}</span><small>{file.missing ? "文件缺失" : bytesLabel(file.sizeBytes)}</small>
      </label>)}
    </div>
    {playing ? <p className="offline-caption">请先停止播放这部离线作品，再移除文件。</p> :
      <div className="nas-selection-footer offline-manage-actions">
        <button type="button" className="nas-download-secondary" disabled={busy} onClick={() => {
          setPaths(new Set(paths.size === album.files.length ? [] : album.files.map(f => f.relativePath)));
          setConfirm(false);
        }}>{paths.size === album.files.length ? "取消全选" : "全选"}</button>
        <p>{confirm ? "仅移除本机副本，服务器文件不变。" : "可释放 " + bytesLabel(bytes)}
          {onlyExtras && <small>剩余文件中没有可播放的音视频。</small>}</p>
        <button type="button" className="nas-download-secondary offline-delete" disabled={busy || !paths.size}
          onClick={() => confirm ? remove([...paths]) : setConfirm(true)}>
          {confirm ? "确认移除" : "移除所选"}（{paths.size}）
        </button>
      </div>}
  </>;
}

function ReadIssue({ stale, retrying, retry }: { stale: boolean; retrying: boolean; retry: () => void }) {
  return <div className="offline-read-issue" role="alert">
    <span>{stale ? "暂时无法核对离线文件，当前显示上次记录。" : "暂时无法读取离线文件。"}</span>
    <button type="button" className="nas-download-secondary" disabled={retrying} onClick={retry}>
      {retrying ? "正在重试…" : "重新加载"}
    </button>
  </div>;
}

// Navigation can unmount the grid and chooser independently. Keep transfers
// and their completion callbacks alive in the main application.
export function useOfflineDownloads(store: OfflineStore | undefined, visible: boolean,
  onChange: (message: string, failed: boolean, affectedId?: string, updatedWork?: WorkSummary | null) => void,
  onRemoved: (id: string, paths: string[]) => void,
  onRepair?: (apply: (work: WorkSummary) => WorkSummary) => void) {
  const [source, setSource] = useState<WorkSummary | null>(null);
  const [managing, setManaging] = useState("");
  const [revision, setRevision] = useState(0);
  const client = useQueryClient();
  useEffect(() => store && watchOfflineFiles(client), [client, store]);
  const index = useQuery({
    ...localRead, queryKey: offlineIndex, queryFn: ({ signal }) => readIndex(client, store!, false, signal),
    enabled: !!store && visible, staleTime: 60_000,
  });
  const needsMetadata = useMemo(() => !!index.data?.some(card => !card.work.metadataJson?.offlineMetadata), [index.data]);
  const repair = useQuery({
    queryKey: ["offline", "metadata"], queryFn: () => repairMetadata(client, store!, onRepair),
    enabled: visible && !!store?.repairMetadata && needsMetadata, staleTime: 60_000, retry: false,
  });
  const refresh = async () => {
    try {
      await client.fetchQuery({
        ...localRead, queryKey: offlineIndex, queryFn: ({ signal }) => readIndex(client, store!, true, signal), staleTime: 0,
      });
      await client.invalidateQueries({ queryKey: offlineDetails, refetchType: "none" });
      if (store?.repairMetadata && needsMetadata) void repair.refetch({ cancelRefetch: false });
      setRevision(n => n + 1);
      return { isError: false };
    } catch (error) {
      // A newer write superseding an old snapshot isn't a read failure.
      return { isError: !isCancelledError(error) };
    }
  };
  const target = source?.id ?? (visible ? managing : "");
  const detail = useQuery({
    ...fileQuery(store!, target), enabled: !!store && !!target,
  });
  useEffect(() => {
    if (!detail.data?.album || detail.isError || detail.isFetching || !managing || target !== managing) return;
    if (client.getQueryState(offlineIndex)?.status === "success") updateCard(client, managing, detail.data.album);
  }, [client, detail.data, detail.isError, detail.isFetching, managing, target]);
  const cancel = useMutation({ networkMode: "always", mutationFn: (id: string) => store!.cancel(id) });
  const submitting = useRef(false);
  const change = useMutation({
    networkMode: "always", gcTime: 0,
    mutationFn: async (op: OfflineOperation) => {
      if ("download" in op) {
        const { id, added, cancelled, coverSaved } = await store!.download(op.download);
        if (!added && (coverSaved || (op.download.coverOnly && !cancelled))) {
          return { message: cancelled ? "已取消，已保存离线封面" : "已保存离线封面", id };
        }
        const message = (cancelled ? "已取消，已保存 " : "已离线保存 ") + added + " 个文件";
        return { message, id: added ? id : undefined };
      }
      await store!.remove(op.id, op.paths);
      return { message: "已移除所选本机文件", id: op.id };
    },
    onSettled: async (result, error, op) => {
      submitting.current = false;
      cancel.reset();
      await client.cancelQueries({ queryKey: progressKey });
      const changed = result?.id || error ? await reconcileAlbum(client, store!, op, result?.id) : {};
      client.setQueryData(progressKey, null);
      if (changed.id || error) setRevision(n => n + 1);
      if ("paths" in op && changed.id) {
        onRemoved(op.id, op.paths);
        setManaging(current => current === op.id ? "" : current);
      }
      const summary = error?.message ?? result?.message ?? "";
      onChange("download" in op ? `「${op.download.title}」${summary}` : summary, !!error, changed.id, changed.work);
    },
  });
  const op = change.variables;
  const preview = useMemo<Transfer | undefined>(() => {
    if (!change.isPending || !op || !("download" in op)) return;
    const { workId, title, selected } = op.download;
    return { workId, title, relativePath: "", files: op.files, totalBytes: totalSize(op.files),
      total: selected.length || 1, completed: 0, bytes: 0 };
  }, [change.isPending, op]);
  const speed = useMemo(createOfflineSpeed, []);
  const activity = useQuery({
    queryKey: progressKey, ...localRead,
    queryFn: () => readTransfer(store!, client.getQueryData<Transfer | null>(progressKey), preview, speed),
    enabled: !!store && (visible || !!source || change.isPending), gcTime: 0,
    refetchInterval: q => change.isPending || q.state.data ? 450 : false,
  });
  const reset = change.reset;
  useEffect(() => {
    if (!source && !managing && (change.isSuccess || change.isError)) reset();
  }, [source, managing, change.isSuccess, change.isError, reset]);
  const observed = useRef(false);
  useEffect(() => {
    if (activity.data === undefined) return;
    // A restarted WebView can observe a transfer without owning the mutation.
    if (observed.current && !activity.data && !change.isPending) {
      setRevision(n => n + 1);
      void client.invalidateQueries({ queryKey: ["offline"] });
    }
    observed.current = !!activity.data && !change.isPending;
  }, [activity.data, client, change.isPending]);

  const active = activity.data;
  const busy = change.isPending || !!active;
  const blockSubmit = busy || detail.isError || detail.isFetching;
  function download(work: WorkSummary, selected: Selection | "cover", metadataPending = false) {
    if (blockSubmit || submitting.current) return;
    submitting.current = true;
    // Closing the picker evicts its remote query before a transfer may settle.
    const saved = detail.data?.album;
    const meta = work.metadataJson;
    const { durationMs, releaseDate } = getWorkTiming(work);
    change.mutate({
      files: selected === "cover" ? undefined : selected.map(({ relativePath, sizeBytes }) => ({ relativePath, sizeBytes })),
      previous: saved && { id: saved.work.id, missingCover: saved.coverBytes === 0 },
      download: {
        workId: work.id, upstreamId: upstreamWorkId(work), title: work.title || getWorkDisplayCode(work) || "未命名作品",
        creator: work.creator, rjCode: getWorkDisplayCode(work), coverPath: work.coverPath,
        language: work.language, metadataPending,
        metadataJson: meta && { ...normalizeWorkMetadata(work), durationMs, release: releaseDate,
          workType: meta.workType ?? meta.work_type ?? meta.work_type_string },
        ...(selected === "cover" ? { coverOnly: true, selected: [] }
          : { selected: selected.map(({ relativePath, id }) => ({ relativePath, id })) }),
      },
    });
  }
  const albums = index.data ?? emptyAlbums;
  const byId = useMemo(() => new Map(albums.map(album => [album.work.id, album])), [albums]);
  const works = useMemo(() => albums.map(album => album.work), [albums]);
  const summary = useMemo(() => albums.length
    ? " · 占用 " + bytesLabel(albums.reduce((n, album) => n + album.sizeBytes, 0)) : "", [albums]);
  const footer = useCallback((work: WorkSummary, manage: () => void) => {
    const album = byId.get(work.id);
    if (!album) return null;
    return <div className="offline-card-footer">
      <small>{album.missing ? "部分文件缺失"
        : !work.audioCount && !work.videoCount ? "仅附件" : album.fileCount + " 项"} · {bytesLabel(album.sizeBytes)}</small>
      <button type="button" aria-label={`管理离线文件 ${work.title ?? work.id}`} onClick={manage}>管理</button>
    </div>;
  }, [byId]);

  function closePicker() {
    setSource(null);
    if (!change.isPending) change.reset();
    cancel.reset();
  }
  const transfer = active ?? preview;
  const progress = transfer ? <OfflineTransferView transfer={transfer} expanded={source?.id === transfer.workId}
    cancel={() => cancel.mutate(transfer.workId)} cancelling={!active || cancel.isPending} />
    : change.isPending ? <p role="status">正在移除所选文件…</p> : null;
  const status = !target && index.isError && albums.length
    ? <>{progress}<ReadIssue stale retrying={index.isFetching} retry={() => void refresh()} /></> : progress;
  // Transfers outlive the picker. Progress is shared, but completion and
  // error text belong to the work that started the operation.
  const matchesSource = !source || (op && "download" in op && op.download.workId === source.id);
  const issue = (!source || cancel.variables === source.id ? cancel.error : null)
    ?? (matchesSource ? change.error : null);
  const entry = visible && !source ? byId.get(managing) : undefined;
  return {
    source, setSource, closePicker, managing, setManaging, revision,
    works, summary, footer, detail, busy, status, issue, transfer,
    index: { isError: index.isError, isPending: index.isPending, isFetching: index.isFetching, refetch: refresh },
    savingSelection: !!source && (active?.workId === source.id || (change.isPending && !!matchesSource)),
    album: entry ? detail.data?.album ?? { work: entry.work, files: [] } : undefined,
    remove: (id: string, paths: string[]) => change.mutate({ id, paths }),
    download, blockSubmit, sizes: store?.sizes,
    message: matchesSource && change.isSuccess ? change.data.message : null,
  };
}

type Downloads = ReturnType<typeof useOfflineDownloads>;

export function OfflineEmpty({ failed, haveKikoeru, navigate, retry }: {
  failed: boolean; haveKikoeru: boolean; navigate: (view: string) => void; retry: () => void;
}) {
  return <div className="empty-state offline-empty">
    <DownloadSimple aria-hidden="true" size={48} weight="duotone" />
    <h2>{failed ? "本地缓存读取失败" : "暂无离线作品"}</h2>
    {failed ? <button type="button" onClick={retry}>重新加载</button> : <>
      <p>在作品详情点「缓存到本地」，选择想离线收听的音轨或视频。若有「下载」菜单，请先点开它。</p>
      <div>
        {haveKikoeru && <button type="button" onClick={() => navigate("kikoeru")}>浏览 Kikoeru</button>}
        <button type="button" onClick={() => navigate("asmr")}>浏览 ASMR.ONE</button>
      </div>
    </>}
  </div>;
}

export function OfflineFileManager({ downloads, album, playing, onBack }: {
  downloads: Downloads; album: OfflineAlbum; playing: boolean; onBack: () => void;
}) {
  const { detail } = downloads;
  return <DetailSection className="work-detail offline-manager" aria-label="管理离线文件">
    <DetailToolbar>
      <button type="button" className="work-detail-back" data-page-back onClick={onBack}>
        <ArrowLeft size={18} aria-hidden="true" />返回本地缓存
      </button>
    </DetailToolbar>
    <div className="offline-manager-content">
      {downloads.status}
      {(detail.isError || (detail.isSuccess && !detail.data.album && !downloads.busy))
        && <ReadIssue stale={!!detail.data?.album} retrying={detail.isFetching}
        retry={() => void detail.refetch()} />}
      {detail.isPending && <p role="status">正在读取离线文件…</p>}
      {detail.data?.album && <ManageFiles key={album.work.id} album={album}
        busy={downloads.busy || detail.isError || detail.isFetching} playing={playing}
        remove={paths => downloads.remove(album.work.id, paths)} />}
    </div>
  </DetailSection>;
}

// Only the explicit file picker is modal. The offline collection and file
// management are ordinary navigable pages, independent of this chooser.
export function OfflineDownloadPicker({ source, downloads, metadataPending }: {
  source: WorkSummary; downloads: Downloads; metadataPending?: boolean;
}) {
  const title = useId();
  const { closePicker, detail, issue, message, status } = downloads;
  const saved = detail.data?.album;
  const files = useMemo(() => saved?.files.filter(f => !f.missing) ?? [], [saved]);
  const transferring = downloads.savingSelection && !!downloads.transfer;
  return <ModalDialog className="nas-selection-dialog offline-dialog" titleId={title} onClose={closePicker}>
    <div className="nas-selection-heading">
      <h3 id={title}>缓存到本地</h3>
      <button type="button" aria-label="关闭本地缓存" className="nas-selection-close" onClick={closePicker}><X size={20} /></button>
    </div>
    {status}
    {issue && <p role="alert" className="nas-download-error">{issue.message}</p>}
    {detail.isPending && <p role="status">正在读取离线文件…</p>}
    {detail.isError && <ReadIssue stale={!!detail.data} retrying={detail.isFetching}
      retry={() => void detail.refetch()} />}
    {detail.data && <div className="offline-picker-content" hidden={transferring}>
      {source.coverPath && saved?.coverBytes === 0 && files.some(f => f.type === "audio" || f.type === "video")
        && <button type="button" className="nas-download-secondary offline-cover-repair" disabled={downloads.blockSubmit}
          onClick={() => downloads.download(source, "cover")}>补存封面</button>}
      <OfflineSelection key={source.id} work={source} saved={files} availableBytes={detail.data.availableBytes}
        busy={downloads.savingSelection} blockSubmit={downloads.blockSubmit} sizes={downloads.sizes} message={message}
        onDownload={selected => downloads.download(source, selected, metadataPending)} />
    </div>}
  </ModalDialog>;
}
