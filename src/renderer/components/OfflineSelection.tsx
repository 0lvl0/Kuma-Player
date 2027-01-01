import { useLayoutEffect, useMemo, useRef, useState } from "react";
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
type Attempt = "visible" | "selected";
type Entry = { path: string; id: string; type: "file"; size: number | null; kind: MediaType; tried?: Attempt };
type Estimates = Map<string, { id: string; sizeBytes: number | null; tried: Attempt }>;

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
    const cached = estimates.get(path);
    const estimate = cached?.id === id ? cached : undefined;
    const size = sizeBytes != null && Number.isSafeInteger(sizeBytes) && sizeBytes > 0 ? sizeBytes
      : estimate?.sizeBytes ?? null;
    entries.set(path, { path, id, size, kind, type: "file", tried: estimate?.tried });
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

// Only rows inside the scrollport need a preview. Collapsing a folder or
// switching pages detaches its rows even without a final intersection event.
function useVisibleFiles() {
  const [visible, setVisible] = useState<string[]>([]);
  const observe = useMemo(() => {
    if (typeof IntersectionObserver === "undefined") return;
    const paths = new Set<string>();
    let observer: IntersectionObserver;
    return (node: HTMLSpanElement | null) => {
      if (!node) return;
      observer ??= new IntersectionObserver(changes => {
        for (const { target, isIntersecting } of changes) {
          if (!target.isConnected) continue;
          const path = (target as HTMLElement).dataset.path!;
          if (isIntersecting) paths.add(path);
          else paths.delete(path);
        }
        setVisible([...paths]);
      });
      observer.observe(node);
      return () => {
        observer.unobserve(node);
        if (paths.delete(node.dataset.path!)) setVisible([...paths]);
      };
    };
  }, []);
  return { visible, observe };
}

function FileSelection({ work, saved, availableBytes, busy, blockSubmit, sizes, onDownload }: SelectionProps) {
  const [estimates, setEstimates] = useState<Estimates>(() => new Map());
  const { tree, entries, files, downloaded, unavailable } = useMemo(() => manifest(work, saved, estimates), [work, saved, estimates]);
  // A refresh can replace a file without changing its path. Never apply a
  // previous selection to another file, or submit URLs as file identities.
  const [choices, setChoices] = useState(() => new Map<string, string>());
  const { visible, observe } = useVisibleFiles();
  const chosen = useMemo(() => files.filter(file => !unavailable.has(file.path) && choices.get(file.path) === file.id),
    [files, unavailable, choices]);
  const pending = useMemo(() => chosen.filter(file => file.size === null && file.tried !== "selected"), [chosen]);
  const preview = useMemo(() => visible.flatMap(path => {
    const file = entries.get(path);
    return file?.size === null && !file.tried && !unavailable.has(path) ? [file] : [];
  }), [entries, unavailable, visible]);
  // Scrolling may replace a preview, but must never cancel an explicit selection.
  const queue = pending.length ? pending : preview;
  const checking = !!sizes && !busy && !blockSubmit && pending.length > 0;
  const probe = useRef<AbortController | null>(null);
  useLayoutEffect(() => {
    if (!sizes || busy || blockSubmit || !queue.length) return;
    const controller = new AbortController();
    probe.current = controller;
    const { signal } = controller;
    const timer = window.setTimeout(async () => {
      if (signal.aborted) return;
      // Return partial totals regularly, with at most four concurrent native reads.
      const batch = queue.slice(0, 16);
      const selected = batch.map(({ path, id }) => ({ relativePath: path, id }));
      const input = { workId: work.id, upstreamId: upstreamWorkId(work), selected };
      const result = await sizes(input, signal).catch(() => null);
      if (signal.aborted) return;
      const tried = checking ? "selected" : "visible";
      setEstimates(previous => {
        const next = new Map(previous);
        // A manifest failure affects the whole queue. A partial reply only
        // finishes this batch. Neither should trigger an automatic retry.
        for (const { path, id } of result ? batch : queue) {
          const row = result?.find(item => item.relativePath === path && item.id === id);
          const sizeBytes = row && Number.isSafeInteger(row.sizeBytes) && row.sizeBytes > 0 ? row.sizeBytes : null;
          next.set(path, { id, sizeBytes, tried });
        }
        return next;
      });
    }, 250);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [work, queue, checking, sizes, busy, blockSubmit]);
  const selected = new Set(chosen.map(file => file.path));
  const missingSize = (path: string) => {
    const tried = entries.get(path)?.tried;
    if (sizes && selected.has(path) && tried !== "selected") {
      if (busy) return "已提交";
      return blockSubmit ? "待查询" : "查询中…";
    }
    if (!sizes || tried || !observe) return "大小未知";
    return <span ref={observe} data-path={path}>{checking || busy || blockSubmit ? "待查询" : "查询中…"}</span>;
  };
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
  const sizeLabel = !unknown ? bytesLabel(size) : size ? `至少 ${bytesLabel(size)}` : null;
  // Submitting early cancels the probe. The transfer now reports actual bytes.
  const sizeStatus = !sizes || !pending.length ? `${unknown} 项大小未知`
    : busy ? "以实际接收量为准" : blockSubmit ? "等待查询文件大小…" : "正在查询文件大小…";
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
        <EntryList node={tree} selected={selected} toggle={toggle} depth={0} unavailable={unavailable} missingSize={missingSize} />
      </div>
    </fieldset>
    <div className="nas-selection-footer">
      <div aria-live="polite">
        <p>
          已选 {chosen.length} 项{sizeLabel && ` · ${sizeLabel}`}
          {unknown > 0 && <small>{sizeStatus}</small>}
          {unknown > 0 && sizes && !checking && !busy && !blockSubmit &&
            <button type="button" className="offline-size-retry" aria-label="重新查询文件大小"
              onClick={() => setEstimates(previous => {
                const next = new Map(previous);
                for (const file of chosen) if (file.size === null) next.delete(file.path);
                return next;
              })}>重试</button>}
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
