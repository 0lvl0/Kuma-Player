import { useMemo, useState } from "react";
import { audioExtensions, imageExtensions, subtitleExtensions, videoExtensions, type MediaType } from "../../shared/mediaTypes";
import type { OfflineFile } from "../../shared/offline";
import type { LibrarySubtitleItem, LibraryWorkSummary } from "../../shared/types";
import { buildTree, bytesLabel, EntryList } from "./NasDownloadSelectionDialog";
import "./nas-download.css";
import "./offline-selection.css";

interface SelectionProps {
  work: LibraryWorkSummary;
  saved: OfflineFile[];
  availableBytes: number | null;
  busy: boolean;
  blockSubmit?: boolean;
  onDownload: (selected: { relativePath: string; id: string }[]) => void;
}

const reserveBytes = 100 * 1024 ** 2;
const extensions: Record<MediaType, readonly string[]> = {
  audio: audioExtensions, video: videoExtensions, image: imageExtensions, subtitle: subtitleExtensions,
};
type Entry = { path: string; id: string; type: "file"; size: number | null; kind: MediaType };

function manifest(work: LibraryWorkSummary, saved: OfflineFile[]) {
  const downloaded = new Set(saved.map(file => file.relativePath));
  const entries = new Map<string, Entry>();
  const unavailable = new Map<string, string>();
  function add(file: LibrarySubtitleItem, kind: MediaType) {
    const { relativePath: path, id = "", sizeBytes } = file;
    if (entries.has(path)) {
      if (!downloaded.has(path)) unavailable.set(path, "路径重复");
      return;
    }
    const size = sizeBytes != null && Number.isSafeInteger(sizeBytes) && sizeBytes > 0 ? sizeBytes : null;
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

function FileSelection({ work, saved, availableBytes, busy, blockSubmit, onDownload }: SelectionProps) {
  const { tree, entries, files, downloaded, unavailable } = useMemo(() => manifest(work, saved), [work, saved]);
  // A refresh can replace a file without changing its path. Never apply a
  // previous selection to another file, or submit URLs as file identities.
  const [choices, setChoices] = useState(() => new Map<string, string>());
  const chosen = files.filter(file => !unavailable.has(file.path) && choices.get(file.path) === file.id);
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
      <div className="nas-selection-toolbar">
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
        <EntryList node={tree} selected={selected} toggle={toggle} depth={0} unavailable={unavailable} />
      </div>
    </fieldset>
    <div className="nas-selection-footer">
      <div aria-live="polite">
        <p>已选 {chosen.length} 项 · {unknown ? (size ? `至少 ${bytesLabel(size)}` : "大小未知") : bytesLabel(size)}</p>
        {unknown > 0 && <small>有 {unknown} 个文件大小未知</small>}
        <small>{availableBytes == null ? "暂时无法读取可用空间" : `本机可用 ${bytesLabel(availableBytes)}`} · 预留 100 MiB</small>
        {insufficient && <small className="offline-warning">空间不足，请减少选择或释放本机空间。</small>}
        {!playable && <small>首次下载请至少选择一条音轨或一个视频。</small>}
      </div>
      <button type="button" className="nas-selection-confirm" disabled={disabled}
        onClick={() => onDownload(chosen.map(({ path, id }) => ({ relativePath: path, id })))}>
        下载所选文件
      </button>
    </div>
  </div>;
}

export function OfflineSelection(props: SelectionProps) {
  if (props.work.sourceType !== "kikoeru" || props.work.id.startsWith("voice-comic:")) return null;
  return <FileSelection key={props.work.id} {...props} />;
}
