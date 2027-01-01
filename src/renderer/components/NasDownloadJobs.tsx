import { ArrowsClockwise, ListChecks, MinusCircle, Pause, Play } from "@phosphor-icons/react";
import { useRef, useState } from "react";
import type { NasDownloadConfig, NasDownloadJob, NasDownloadNativeConfig, NasDownloadState } from "../../shared/nasDownload";
import type { useNasDownloadJobs } from "../hooks/useNasDownloadJobs";
import "./nas-download.css";

export const nasDownloadStateLabels: Record<NasDownloadState, string> = {
  queued: "排队中", preparing: "读取作品文件", downloading: "下载中", verifying: "校验中",
  paused: "已暂停", failed: "下载失败", scan_pending: "文件已保存，等待入库", completed: "已入库", exists: "自建库已有作品",
};
export function formatNasBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  if (bytes >= 1024 ** 2) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}
export function canPauseNasJob(job: NasDownloadJob): boolean {
  return ["queued", "preparing", "downloading", "verifying"].includes(job.state);
}
export function canRetryNasJob(job: NasDownloadJob, native = false): boolean {
  if (native && job.state === "scan_pending" && job.retryInSeconds != null) return false;
  return ["paused", "failed", "scan_pending"].includes(job.state);
}
export function nasRetryLabel(job: NasDownloadJob): string {
  return job.state === "scan_pending" ? "重试入库" : job.state === "paused" ? "继续下载" : "重试下载";
}

export function isFinishedNasJob(job: NasDownloadJob): boolean {
  return job.state === "completed" || job.state === "exists";
}

function loadRemovedIds(storageKey: string): Set<string> {
  try {
    const ids: unknown = JSON.parse(localStorage.getItem(storageKey) ?? "[]");
    return new Set(Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : []);
  } catch {
    return new Set();
  }
}

// Preserve the existing independent service's hidden rows, but never carry them
// over to a native library or another root folder on the same server.
export function nasDownloadTargetKey(config?: NasDownloadConfig | null) {
  return config?.mode === "native"
    ? JSON.stringify([config.mode, config.serviceUrl, config.kikoeruRootId, config.rootFolderName])
    : config?.serviceUrl ?? "";
}

export function NativeDownloadTarget({ config }: { config: NasDownloadNativeConfig }) {
  return <>
    Kikoeru 原生下载 · 根目录 <bdi>{config.rootFolderName}</bdi><br />
    <bdi>{config.serviceUrl}</bdi>
  </>;
}

type JobController = ReturnType<typeof useNasDownloadJobs>;
export function NasDownloadJobs({ controller, targetKey, native, switching }: {
  controller: JobController; targetKey: string; native?: NasDownloadNativeConfig; switching: boolean;
}) {
  const { jobs, refreshing, busyIds, error, refresh, perform } = controller;
  const storageKey = `nasDownload.removedJobs.v1:${targetKey}`;
  const [removedIds, setRemovedIds] = useState(() => loadRemovedIds(storageKey));
  const [removedWorkId, setRemovedWorkId] = useState<string | null>(null);
  const [removeError, setRemoveError] = useState(false);
  const heading = useRef<HTMLHeadingElement>(null);
  const visibleJobs = jobs?.filter((job) => !isFinishedNasJob(job) || !removedIds.has(job.id));

  function removeFromList(job: NasDownloadJob) {
    // A dismissed row is a local preference. The service keeps its inventory and download scope.
    const nextIds = loadRemovedIds(storageKey).add(job.id);
    try {
      localStorage.setItem(storageKey, JSON.stringify([...nextIds]));
    } catch {
      setRemoveError(true);
      setRemovedWorkId(null);
      return;
    }
    setRemovedIds(nextIds);
    setRemoveError(false);
    setRemovedWorkId(job.workId);
    heading.current?.focus();
  }

  return (
    <section className="settings-card nas-download-jobs" aria-labelledby="nas-download-jobs-heading">
      <header className="nas-download-jobs-heading">
        <h2 className="settings-card-title" id="nas-download-jobs-heading" ref={heading} tabIndex={-1}>
          <ListChecks aria-hidden="true" size={20} weight="duotone" />自建库下载任务
        </h2>
        <button className="nas-download-secondary" type="button" onClick={refresh} disabled={switching || refreshing || busyIds.length > 0}>
          <ArrowsClockwise aria-hidden="true" size={16} />刷新任务
        </button>
      </header>
      {native && <p className="nas-download-muted">
        <NativeDownloadTarget config={native} /><br />
        切换下载目标或关闭播放器后，Kikoeru 会继续下载。切回原目标或重新打开播放器后，播放器会继续跟踪任务并确认入库。
        {!native.watcherEnabled && "如需扫描，播放器会在恢复跟踪后通知 Kikoeru。"}
      </p>}
      {error ? <p className="nas-download-error" role="alert">{error}</p> : null}
      {error && <p className="nas-download-muted">{jobs ? "显示上次读取的任务。" : ""}已暂停自动刷新，恢复连接后请点击“刷新任务”。</p>}
      {removeError ? <p className="nas-download-error" role="alert">无法保存任务列表设置，请重试。</p> : null}
      {removedWorkId ? <p className="nas-download-feedback" role="status">已从本机列表移出 {removedWorkId}。</p> : null}
      {visibleJobs === undefined ? !error && <p className="nas-download-muted">正在读取任务…</p>
        : visibleJobs.length === 0 ? <p className="nas-download-muted">{jobs?.length ? "任务列表为空。" : "还没有下载任务。在 ASMR.ONE 作品详情点击“保存到自建库”。"}</p>
        : <ul className="nas-download-job-list">{visibleJobs.map((job) => (
          <li className="nas-download-job" key={job.id}>
            <div className="nas-download-job-top">
              <div className="nas-download-job-title"><strong>{job.title || job.workId}</strong><span>{job.workId}</span></div>
              <span className="nas-download-job-state" data-state={job.state}>{nasDownloadStateLabels[job.state]}</span>
            </div>
            {native
              ? canPauseNasJob(job) && job.totalFiles > 0 && <progress aria-label={`${job.workId} 文件进度`}
                max={job.totalFiles} value={job.completedFiles} aria-valuetext={`已处理 ${job.completedFiles} / ${job.totalFiles} 个文件`} />
              : job.totalBytes > 0 && !isFinishedNasJob(job) && <progress aria-label={`${job.workId} 下载进度`} max={job.totalBytes} value={Math.min(job.downloadedBytes, job.totalBytes)} />}
            <div className="nas-download-job-bottom">
              {native
                ? <span>已处理 {job.completedFiles} / {job.totalFiles} 个文件</span>
                : <span>{job.completedFiles} / {job.totalFiles} 个文件 · {formatNasBytes(job.downloadedBytes)}{job.totalBytes > 0 ? ` / ${formatNasBytes(job.totalBytes)}` : ""}</span>}
              {canPauseNasJob(job) ? <button type="button" className="nas-download-secondary" disabled={switching || busyIds.includes(job.id)}
                aria-label={`暂停 ${job.workId}`} onClick={() => void perform("pause", { jobId: job.id })}><Pause aria-hidden="true" size={15} />暂停</button> : null}
              {canRetryNasJob(job, Boolean(native)) ? <button type="button" className="nas-download-secondary" disabled={switching || busyIds.includes(job.id)}
                aria-label={`${nasRetryLabel(job)} ${job.workId}`} onClick={() => void perform("retry", { jobId: job.id })}><Play aria-hidden="true" size={15} />{nasRetryLabel(job)}</button> : null}
              {isFinishedNasJob(job) ? <button type="button" className="nas-download-secondary" title="仅从本机任务列表移出"
                aria-label={`移出列表 ${job.workId}`} onClick={() => removeFromList(job)}><MinusCircle aria-hidden="true" size={15} />移出列表</button> : null}
            </div>
            {job.currentFile ? <p className="nas-download-path" title={job.currentFile}>{job.currentFile}</p> : null}
            {job.error ? <p className="nas-download-error">{job.error}</p> : null}
          </li>
        ))}</ul>}
    </section>
  );
}
