import { CheckCircle } from "@phosphor-icons/react";
import { useLayoutEffect, useMemo, useRef, useState } from "react";
import { offlineCoverage } from "../hooks/offlineCoverage";
import type { OfflineFile, OfflineStore } from "../../shared/offline";
import type { LibraryWorkSummary } from "../../shared/types";
import { upstreamWorkId } from "../hooks/useKikoeruLibrary";
import { buildTree, bytesLabel, EntryList } from "./NasDownloadSelectionDialog";
import "./nas-download.css";
import "./offline-selection.css";

interface SelectionProps {
  work: LibraryWorkSummary;
  saved: OfflineFile[];
  availableBytes: number | null;
  busy: boolean;
  message?: string | null;
  blockSubmit?: boolean;
  sizes?: OfflineStore["sizes"];
  onDownload: (selected: { relativePath: string; id: string; sizeBytes: number | null }[]) => void;
}

const reserveBytes = 100 * 1024 ** 2;
type Attempt = "visible" | "selected";
type Estimates = Map<string, { id: string; sizeBytes: number | null; tried: Attempt }>;

function manifest(coverage: ReturnType<typeof offlineCoverage>, estimates: Estimates, showSaved: boolean) {
  const files = [...coverage.entries.values()].map(entry => {
    const cached = estimates.get(entry.path);
    const estimate = cached?.id === entry.id ? cached : undefined;
    return { ...entry, type: "file" as const, size: entry.size ?? estimate?.sizeBytes ?? null, tried: estimate?.tried };
  });
  const tree = buildTree(showSaved ? files : files.filter(f => !coverage.downloaded.has(f.path)));
  return { tree, entries: new Map(files.map(f => [f.path, f])), files };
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

function FileSelection({ work, saved, availableBytes, busy, blockSubmit, sizes, onDownload, message }: SelectionProps) {
  const [estimates, setEstimates] = useState<Estimates>(() => new Map());
  const coverage = useMemo(() => offlineCoverage(work, saved), [work, saved]);
  const { downloaded, unavailable, complete, remaining: toSave, conflict } = coverage;
  const [showSaved, setShowSaved] = useState(false);
  const { tree, entries, files } = useMemo(() => manifest(coverage, estimates, showSaved), [coverage, estimates, showSaved]);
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
  if (complete) return <p className="offline-caption offline-result" role="status">
    <CheckCircle aria-hidden="true" size={21} weight="fill" />已全部缓存，共 {downloaded.size} 项。
  </p>;
  return <>
    {message && <p className="offline-caption" role="status">{message}</p>}
    <div className="offline-selection">
    <fieldset disabled={busy} className="nas-selection-fieldset">
      {conflict && <p className="offline-caption">同一路径存在不同版本。要换成新版，请先到「本地缓存」管理并移除旧文件。</p>}
      <div className="nas-selection-toolbar" data-matched={matched.size > 0 || undefined}>
        <span>{downloaded.size && toSave ? `还可补充 ${toSave} 项` : "勾选要下载的文件夹或文件"}</span>
        <div className="nas-download-actions">
          {downloaded.size > 0 && <button type="button" className="nas-download-secondary"
            onClick={() => setShowSaved(value => !value)}>{showSaved ? "隐藏已缓存" : "显示已缓存"}</button>}
          {!!matched.size && <button type="button" className="nas-download-secondary" disabled={!unmatched.length}
            onClick={() => toggle(unmatched, true)}>
            {unmatched.length ? `勾选匹配字幕（${unmatched.length}）` : "已勾选匹配字幕"}
          </button>}
          <button type="button" className="nas-download-secondary" disabled={!chosen.length}
            onClick={() => setChoices(new Map())}>清空选择</button>
        </div>
      </div>
      <div className="nas-selection-tree" role="group" aria-label="离线文件">
        <EntryList key={String(showSaved) + ":" + downloaded.size} node={tree} selected={selected} toggle={toggle}
          depth={0} unavailable={unavailable} missingSize={missingSize} />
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
          onDownload(chosen.map(({ path, id, size }) => ({ relativePath: path, id, sizeBytes: size })));
        }}>
        下载所选文件
      </button>
    </div>
    </div>
  </>;
}

export function OfflineSelection(props: SelectionProps) {
  if (props.work.sourceType !== "kikoeru" || props.work.id.startsWith("voice-comic:")) return null;
  return <FileSelection key={props.work.id} {...props} />;
}
