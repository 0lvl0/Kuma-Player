import { useEffectEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import { audioExtensions, imageExtensions, subtitleExtensions, videoExtensions, type MediaType } from "../../shared/mediaTypes";
import type { OfflineFile, OfflineStore } from "../../shared/offline";
import type { LibrarySubtitleItem, LibraryWorkSummary } from "../../shared/types";
import { upstreamWorkId } from "../hooks/useKikoeruLibrary";
import { buildTree, bytesLabel, EntryList } from "./NasDownloadSelectionDialog";
import "./nas-download.css";
import "./offline-selection.css";

interface SelectionProps {
  work: LibraryWorkSummary;
  saved: OfflineFile[];
  availableBytes: number | null;
  busy: boolean;
  blockSubmit?: boolean;
  sizes?: OfflineStore["sizes"];
  onDownload: (selected: { relativePath: string; id: string }[]) => void;
}

const reserveBytes = 100 * 1024 ** 2;
const extensions: Record<MediaType, readonly string[]> = {
  audio: audioExtensions, video: videoExtensions, image: imageExtensions, subtitle: subtitleExtensions,
};
type Entry = { path: string; id: string; type: "file"; size: number | null; kind: MediaType };
type Estimates = Map<string, { id: string; sizeBytes: number }>;

function manifest(work: LibraryWorkSummary, saved: OfflineFile[], estimates: Estimates) {
  const downloaded = new Set(saved.map(file => file.relativePath));
  const entries = new Map<string, Entry>();
  const unavailable = new Map<string, string>();
  function add(file: LibrarySubtitleItem, kind: MediaType) {
    const { relativePath: path, id = "", sizeBytes } = file;
    if (entries.has(path)) {
      if (!downloaded.has(path)) unavailable.set(path, "路径重复");
      return;
    }
    const estimate = estimates.get(path);
    const size = sizeBytes != null && Number.isSafeInteger(sizeBytes) && sizeBytes > 0 ? sizeBytes
      : estimate?.id === id ? estimate.sizeBytes : null;
    entries.set(path, { path, id, size, kind, type: "file" });
    const extension = /\.([^./]+)$/.exec(path)?.[1].toLowerCase();
    if (downloaded.has(path)) unavailable.set(path, "已下载");
    else if (!id.trim()) unavailable.set(path, "缺少文件标识");
    else if (!extension || !extensions[kind].includes(extension)) unavailable.set(path, "暂不支持");
  }
  for (const media of work.mediaFiles) add(media, media.type);
  for (const subtitle of work.subtitleFiles) add(subtitle, "subtitle");
  const files = [...entries.values()];
  return { tree: buildTree(files), entries, files, downloaded, unavailable };
}

function FileSelection({ work, saved, availableBytes, busy, blockSubmit, sizes, onDownload }: SelectionProps) {
  const [estimates, setEstimates] = useState<Estimates>(() => new Map());
  const { tree, entries, files, downloaded, unavailable } = useMemo(() => manifest(work, saved, estimates), [work, saved, estimates]);
  // A refresh can replace a file without changing its path. Never apply a
  // previous selection to another file, or submit URLs as file identities.
  const [choices, setChoices] = useState(() => new Map<string, string>());
  const chosen = files.filter(file => !unavailable.has(file.path) && choices.get(file.path) === file.id);
  // Only a selection or catalog change should start a batch. A partial reply
  // must not automatically start probing the next 64 items or retry failures.
  const missingSizes = useEffectEvent(() => chosen.filter(file => file.size === null).slice(0, 64)
    .map(({ path, id }) => ({ relativePath: path, id })));
  const probe = useRef<AbortController | null>(null);
  const [checking, setChecking] = useState<ReadonlySet<string>>();
  // Mark the exact batch before WebKit paints the changed checkboxes.
  useLayoutEffect(() => {
    const selected = sizes && !busy && !blockSubmit ? missingSizes() : [];
    if (!sizes || !selected.length) {
      setChecking(undefined);
      return;
    }
    setChecking(new Set(selected.map(file => file.relativePath)));
    const controller = new AbortController();
    probe.current = controller;
    const { signal } = controller;
    const timer = window.setTimeout(async () => {
      if (signal.aborted) return;
      const input = { workId: work.id, upstreamId: upstreamWorkId(work), selected };
      const result = await sizes(input, signal).catch(() => []);
      if (signal.aborted) return;
      setChecking(undefined);
      if (!result.length) return;
      const requested = new Map(selected.map(file => [file.relativePath, file.id]));
      setEstimates(previous => {
        const next = new Map(previous);
        for (const { relativePath, id, sizeBytes } of result) {
          if (requested.get(relativePath) === id && Number.isSafeInteger(sizeBytes) && sizeBytes > 0) {
            next.set(relativePath, { id, sizeBytes });
          }
        }
        return next;
      });
    }, 250);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [work, saved, choices, sizes, busy, blockSubmit]);
  const selected = new Set(chosen.map(file => file.path));
  const toggle = (paths: string[], checked: boolean) => setChoices(previous => {
    const next = new Map(previous);
    for (const path of paths) {
      const file = entries.get(path);
      if (checked && file && !unavailable.has(path)) next.set(path, file.id);
      else next.delete(path);
    }
    return next;
  });

  const matched = new Set<string>();
  for (const media of work.mediaFiles) {
    const sub = media.matchedSubtitle;
    if (!sub || !(selected.has(media.relativePath) || downloaded.has(media.relativePath))) continue;
    const target = entries.get(sub.relativePath);
    if (target?.kind === "subtitle" && (!sub.id || sub.id === target.id) && !unavailable.has(target.path)) {
      matched.add(target.path);
    }
  }
  const unmatched = [...matched].filter(path => !selected.has(path));
  const size = chosen.reduce((sum, file) => sum + (file.size ?? 0), 0);
  const unknown = chosen.filter(file => file.size === null).length;
  const sizeLabel = !unknown ? bytesLabel(size) : size ? `至少 ${bytesLabel(size)}`
    : checking ? null : "大小未知";
  const playable = saved.some(file => file.type === "audio" || file.type === "video")
    || chosen.some(file => file.kind === "audio" || file.kind === "video");
  const remaining = availableBytes == null ? null : availableBytes - size;
  const insufficient = remaining !== null && (remaining < reserveBytes || (remaining === reserveBytes && unknown > 0));
  // While another album is being saved the user can prepare this selection.
  // The single native transfer slot is acquired only on submission.
  const disabled = busy || blockSubmit || !chosen.length || !playable || insufficient;

  if (!files.length) return <p className="nas-download-muted">当前作品没有可下载的文件。</p>;
  return <div className="offline-selection">
    <fieldset disabled={busy} className="nas-selection-fieldset">
      <div className="nas-selection-toolbar" data-matched={matched.size > 0 || undefined}>
        <span>勾选要下载的文件夹或文件</span>
        <div className="nas-download-actions">
          {!!matched.size && <button type="button" className="nas-download-secondary" disabled={!unmatched.length}
            onClick={() => toggle(unmatched, true)}>
            {unmatched.length ? `勾选匹配字幕（${unmatched.length}）` : "已勾选匹配字幕"}
          </button>}
          <button type="button" className="nas-download-secondary" disabled={!chosen.length}
            onClick={() => setChoices(new Map())}>清空选择</button>
        </div>
      </div>
      <div className="nas-selection-tree" role="group" aria-label="离线文件">
        <EntryList node={tree} selected={selected} toggle={toggle} depth={0} unavailable={unavailable} checking={checking} />
      </div>
    </fieldset>
    <div className="nas-selection-footer">
      <div aria-live="polite">
        <p>
          已选 {chosen.length} 项{sizeLabel && ` · ${sizeLabel}`}
          {unknown > 0 && <small>{checking ? "正在查询文件大小…" : `有 ${unknown} 个文件大小未知`}</small>}
        </p>
        <small>{availableBytes == null ? "暂时无法读取可用空间" : `本机可用 ${bytesLabel(availableBytes)}`} · 预留 100 MiB</small>
        <small className={insufficient ? "offline-warning" : undefined}>
          {insufficient && (playable ? "空间不足，请减少选择或释放本机空间。" : "空间不足。")}
          {!playable && "首次下载请至少选择一条音轨或视频。"}
        </small>
      </div>
      <button type="button" className="nas-selection-confirm" disabled={disabled}
        onClick={() => {
          probe.current?.abort();
          setChecking(undefined);
          onDownload(chosen.map(({ path, id }) => ({ relativePath: path, id })));
        }}>
        下载所选文件
      </button>
    </div>
  </div>;
}

export function OfflineSelection(props: SelectionProps) {
  if (props.work.sourceType !== "kikoeru" || props.work.id.startsWith("voice-comic:")) return null;
  return <FileSelection key={props.work.id} {...props} />;
}
