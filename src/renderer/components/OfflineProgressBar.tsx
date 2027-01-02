import { CheckCircle, Clock, SpinnerGap } from "@phosphor-icons/react";
import { memo, useLayoutEffect, useRef, useState } from "react";
import type { OfflineTransferFile } from "../../shared/offline";
import type { Transfer } from "../hooks/offlineTransfer";
import { remainingTime } from "../hooks/offlineSpeed";
import { bytesLabel } from "./NasDownloadSelectionDialog";

function byteCount(received: number, total?: number | null) {
  return `${bytesLabel(received)} / ${total ? bytesLabel(total) : "大小未知"}`;
}
function eta(received: number, total: number | null | undefined, speed?: number) {
  if (!total) return "剩余时间未知";
  if (received >= total) return "正在保存";
  return speed ? "剩余" + remainingTime(total - received, speed) : "估算剩余时间中";
}

function Meter({ label, fraction, pending }: { label: string; fraction: number; pending?: boolean }) {
  return <span className="offline-meter" role="progressbar" aria-label={label}
    aria-valuenow={pending ? undefined : Math.floor(fraction * 100)} data-pending={pending || undefined}>
    <span style={{ transform: `scaleX(${fraction})` }} />
  </span>;
}

export function OfflineProgressBar({ progress, compact }: { progress: Transfer; compact?: boolean }) {
  const { completed, total, bytes, totalBytes } = progress;
  const done = completed >= total;
  const fraction = done ? 1 : totalBytes ? Math.min(.99, bytes / totalBytes) : completed / total;
  return <>
    <Meter label="缓存进度" fraction={fraction} pending={!done && !totalBytes} />
    {!compact && (done || totalBytes != null) && <b aria-hidden="true" className="offline-percent">{Math.floor(fraction * 100)}%</b>}
  </>;
}

const ProgressRow = memo(function ProgressRow({ file, done, current, received, speed }: {
  file: OfflineTransferFile; done: boolean; current: boolean; received: number; speed?: number;
}) {
  const { relativePath: path, sizeBytes: total } = file;
  const split = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  const fraction = done ? 1 : total ? Math.min(received / total, .99) : 0;
  const Icon = done ? CheckCircle : current ? SpinnerGap : Clock;
  return <li data-state={done ? "done" : current ? "current" : "waiting"}>
    <div className="offline-row-name">
      <Icon size={17} weight={done ? "fill" : "bold"} aria-hidden="true" />
      <strong title={path}>{path.slice(split + 1)}</strong>
      {split > 0 && <span>{path.slice(0, split)}</span>}
    </div>
    <Meter label={path} fraction={fraction} pending={current && !total} />
    <div className="offline-transfer-info">
      <span>{byteCount(done ? total ?? 0 : received, total)}</span>
      <span>{done ? "已完成" : current ? eta(received, total, speed) : "等待中"}</span>
    </div>
  </li>;
});

const pageSize = 100;
function FileProgress({ progress, files }: { progress: Transfer; files: OfflineTransferFile[] }) {
  const current = Math.min(progress.completed, files.length - 1);
  const [manual, setManual] = useState<number>();
  const page = manual ?? Math.floor(current / pageSize);
  const start = page * pageSize;
  const list = useRef<HTMLOListElement>(null);
  useLayoutEffect(() => {
    const viewport = list.current;
    if (!viewport || manual != null) return;
    const row = viewport.children[current - start] as HTMLElement | undefined;
    if (!row) return;
    const bottom = row.offsetTop + row.offsetHeight;
    if (row.offsetTop < viewport.scrollTop) viewport.scrollTop = row.offsetTop;
    else if (bottom > viewport.scrollTop + viewport.clientHeight) viewport.scrollTop = bottom - viewport.clientHeight;
  }, [current, start, manual]);
  return <>
    {files.length > pageSize && <select aria-label="查看缓存文件范围" value={manual ?? "current"}
      onChange={e => setManual(e.target.value === "current" ? undefined : Number(e.target.value))}>
      <option value="current">跟随当前文件</option>
      {Array.from({ length: Math.ceil(files.length / pageSize) }, (_, i) =>
        <option key={i} value={i}>{i * pageSize + 1}–{Math.min(files.length, (i + 1) * pageSize)}</option>)}
    </select>}
    <ol className="offline-transfer-list" ref={list} aria-label="所选文件缓存进度">
      {files.slice(start, start + pageSize).map((file, i) => {
        const active = start + i === progress.completed && file.relativePath === progress.relativePath;
        return <ProgressRow key={file.relativePath} file={file} done={start + i < progress.completed}
          current={active} received={active ? progress.fileBytes ?? 0 : 0} speed={active ? progress.bytesPerSecond : undefined} />;
      })}
    </ol>
  </>;
}

export function OfflineTransferView({ transfer, expanded, cancel, cancelling }: {
  transfer: Transfer; expanded: boolean; cancel: () => void; cancelling: boolean;
}) {
  const { completed, total, bytes, files, totalBytes, bytesPerSecond } = transfer;
  return <div className="offline-progress" data-expanded={expanded || undefined}>
    <div className="offline-progress-content">
      <strong><SpinnerGap aria-hidden="true" size={18} weight="bold" />正在缓存 · {completed} / {total} 项</strong>
      {!expanded && <span title={transfer.title}>{transfer.title}</span>}
      <OfflineProgressBar progress={transfer} />
      <div className="offline-transfer-info">
        <span>{byteCount(bytes, totalBytes)}</span>
        <span>{completed === total ? "正在保存" : eta(bytes, totalBytes, bytesPerSecond)}</span>
      </div>
    </div>
    {expanded && files && files.length > 0 && <FileProgress progress={transfer} files={files} />}
    <div className="offline-transfer-controls">
      {expanded && <span>{bytesPerSecond ? bytesLabel(bytesPerSecond) + "/s" : ""}</span>}
      <button type="button" className="nas-download-secondary" disabled={cancelling} onClick={cancel}>取消下载</button>
    </div>
  </div>;
}
