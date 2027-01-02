import { ArrowsClockwise, ListChecks, MinusCircle, Pause, Play } from "@phosphor-icons/react";
import { useRef, useState } from "react";
import type { NasDownloadJob, NasDownloadNativeConfig, NasDownloadState } from "../../shared/nasDownload";
import { nasJobSummary, serverAccepted } from "../hooks/nasJobStatus";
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
  if (native && job.resubmitRequired) return false;
  if (native && job.state === "scan_pending" && job.retryInSeconds != null) return false;
  return ["paused", "failed", "scan_pending"].includes(job.state);
}
export function nasRetryLabel(job: NasDownloadJob): string {
  return job.state === "scan_pending" ? "重试入库" : job.state === "paused" ? "继续下载" : "重试下载";
}

export function isFinishedNasJob(job: NasDownloadJob): boolean {
  return job.state === "completed" || job.state === "exists";
}

export function nasJobLabel(job: NasDownloadJob, native: boolean) {
  if (canPauseNasJob(job) && !serverAccepted(job, native)) return "等待服务端确认";
  if (native && job.state === "scan_pending") return "正在核对入库";
  if (native && job.state === "preparing") return "等待下载";
  return nasDownloadStateLabels[job.state];
}

function jobHint(job: NasDownloadJob, native?: NasDownloadNativeConfig, detail?: boolean) {
  if (native && job.resubmitRequired) return detail ? "请重新选择要下载的文件。" : "请回到原作品页重新选择文件。";
  if (job.state === "paused") return "下载已暂停，点“继续下载”恢复任务。";
  if (job.state === "failed") return job.retryInSeconds != null
    ? "服务端会自动重试，也可以点“重试下载”。"
    : "排除故障后，点“重试下载”继续原任务。";
  if (job.state === "scan_pending") {
    if (canRetryNasJob(job, !!native)) return "入库尚未确认。点“重试入库”不会重复下载文件。";
    return native?.watcherEnabled ? "正在等待 Kikoeru 自动扫描入库。" : "正在确认入库。如已退出，请重新打开播放器以完成检查。";
  }
  if (isFinishedNasJob(job)) return "";
  if (!serverAccepted(job, !!native)) return "等待确认期间请勿退出或重复提交。";
  if (job.error) return "";
  return `${native ? "Kikoeru 已接收任务" : "下载服务已接收任务"}。可关闭此页或退出播放器，服务端会继续下载。`
    + (native && !native.watcherEnabled ? "目录监控未开启，请稍后重新打开播放器以扫描入库。" : "");
}

export function NasJobProgress({ job, native, stale, detail }: {
  job: NasDownloadJob; native?: NasDownloadNativeConfig; stale?: boolean; detail?: boolean;
}) {
  if (job.state === "exists") return null;
  const active = canPauseNasJob(job);
  const showMeter = active || job.state === "paused" || job.state === "failed";
  const count = job.totalFiles > 0 ? `已处理 ${job.completedFiles} / ${job.totalFiles} 个文件` : "文件数量待确认";
  const summary = active || job.state === "paused" ? count : nasJobSummary(job, !!native);
  // Native progress describes a position in the file list, never the byte
  // fraction of the whole download. Only the independent service reports bytes.
  const percent = native && job.state === "downloading" ? job.currentFilePercent : undefined;
  const byBytes = !native && job.totalBytes > 0 && job.downloadedBytes <= job.totalBytes;
  const max = byBytes ? job.totalBytes : job.totalFiles;
  const value = byBytes ? job.downloadedBytes : job.completedFiles + (percent ?? 0) / 100;
  const extra = native ? percent != null && `当前文件约 ${percent}%`
    : byBytes ? `${formatNasBytes(job.downloadedBytes)} / ${formatNasBytes(job.totalBytes)}`
    : job.downloadedBytes > 0 && `已下载 ${formatNasBytes(job.downloadedBytes)}`;
  const hint = stale ? (detail ? "显示上次读取的进度，可稍后刷新任务。" : "") : jobHint(job, native, detail);
  return <div className="nas-job-progress" data-state={job.state}>
    <div className="nas-job-stats"><span>{summary}</span>{extra && <span>{extra}</span>}</div>
    {showMeter && (max > 0 || active) && <span role="progressbar" className="nas-job-meter"
      aria-label={`${job.workId} ${native ? "文件" : "下载"}进度`} aria-valuemin={0}
      aria-valuemax={max || undefined} aria-valuenow={max ? Math.min(value, max) : undefined}
      aria-valuetext={extra ? `${summary}，${extra}` : summary}
      data-pending={!stale && active && !value || undefined}>
      <span style={{ transform: `scaleX(${max ? Math.min(value / max, 1) : 0})` }} />
    </span>}
    {job.error && !stale && <p className="nas-download-error">{job.error}</p>}
    {hint && <p className="nas-download-muted" role={detail ? "status" : undefined}>{hint}</p>}
  </div>;
}

function loadRemovedIds(storageKey: string): Set<string> {
  try {
    const ids: unknown = JSON.parse(localStorage.getItem(storageKey) ?? "[]");
    return new Set(Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : []);
  } catch {
    return new Set();
  }
}

export { nasDownloadTargetKey } from "../hooks/nasJobStatus";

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
        切换下载目标后，切回原目标可继续跟踪任务并确认入库。
      </p>}
      {error ? <p className="nas-download-error" role="alert">{error}</p> : null}
      {error && <p className="nas-download-muted">{jobs ? "显示上次读取的任务。" : ""}请稍后点击“刷新任务”核对最新状态。</p>}
      {removeError ? <p className="nas-download-error" role="alert">无法保存任务列表设置，请重试。</p> : null}
      {removedWorkId ? <p className="nas-download-feedback" role="status">已从本机列表移出 {removedWorkId}。</p> : null}
      {visibleJobs === undefined ? !error && <p className="nas-download-muted">正在读取任务…</p>
        : visibleJobs.length === 0 ? <p className="nas-download-muted">{jobs?.length ? "任务列表为空。" : "还没有下载任务。在 ASMR.ONE 作品详情点「下载 → 保存到资源库」。"}</p>
        : <ul className="nas-download-job-list">{visibleJobs.map((job) => (
          <li className="nas-download-job" key={job.id} data-nas-job-id={job.id}>
            <div className="nas-download-job-top">
              <div className="nas-download-job-title"><strong>{job.title || job.workId}</strong><span>{job.workId}</span></div>
              <span className="nas-download-job-state" data-state={job.state}>{nasJobLabel(job, !!native)}</span>
            </div>
            <NasJobProgress job={job} native={native} stale={!!error} />
            <div className="nas-download-job-bottom">
              {!native && job.currentFile ? <p className="nas-download-path" title={job.currentFile}>{job.currentFile}</p> : null}
              {canPauseNasJob(job) && serverAccepted(job, !!native) ? <button type="button" className="nas-download-secondary" disabled={!!error || switching || busyIds.includes(job.id)}
                aria-label={`暂停 ${job.workId}`} onClick={() => void perform("pause", { jobId: job.id })}><Pause aria-hidden="true" size={15} />暂停</button> : null}
              {canRetryNasJob(job, Boolean(native)) ? <button type="button" className="nas-download-secondary" disabled={!!error || switching || busyIds.includes(job.id)}
                aria-label={`${nasRetryLabel(job)} ${job.workId}`} onClick={() => void perform("retry", { jobId: job.id })}><Play aria-hidden="true" size={15} />{nasRetryLabel(job)}</button> : null}
              {isFinishedNasJob(job) ? <button type="button" className="nas-download-secondary" title="仅从本机任务列表移出"
                aria-label={`移出列表 ${job.workId}`} onClick={() => removeFromList(job)}><MinusCircle aria-hidden="true" size={15} />移出列表</button> : null}
            </div>
          </li>
        ))}</ul>}
    </section>
  );
}
