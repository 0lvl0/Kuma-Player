import type { NasDownloadConfig, NasDownloadJob } from "../../shared/nasDownload";

export function serverAccepted(job: NasDownloadJob, native: boolean): boolean {
  if (job.resubmitRequired || job.state === "exists") return false;
  if (job.serverAccepted !== undefined) return job.serverAccepted;
  // Independent jobs come from the server. Older native receipts can be
  // written before the POST, so 'preparing' alone isn't confirmation.
  return !native || ["queued", "downloading", "verifying", "scan_pending", "completed"].includes(job.state);
}

export function nasJobSummary(job: NasDownloadJob, native: boolean): string {
  const total = job.totalFiles;
  if (!Number.isSafeInteger(total) || total <= 0) return "文件数量待确认";
  const confirmed = job.state === "completed";
  const transferred = !native && (confirmed || job.state === "scan_pending");
  const succeeded = job.succeededFiles ?? (transferred ? total : !native ? job.completedFiles : undefined);
  const failed = job.failedFiles ?? (transferred || succeeded === total ? 0 : undefined);
  const parts = [`共 ${total} 个文件`];
  if (succeeded != null) parts.push(`成功 ${succeeded}`);
  else if (job.completedFiles > 0) parts.push(`已处理 ${job.completedFiles}`);
  if (failed != null) parts.push(`失败 ${failed}`);
  const outstanding = total - (succeeded ?? 0) - (failed ?? 0);
  if (outstanding > 0) {
    if (native && confirmed && succeeded != null) parts.push(`${outstanding} 个附件待核实`);
    else parts.push(succeeded == null || failed == null ? `${outstanding} 项待核实` : `未完成 ${outstanding}`);
  }
  return parts.join(" · ");
}

// Preserve the existing independent service's hidden rows, but never carry them
// over to a native library or another root folder on the same server.
export function nasDownloadTargetKey(config?: NasDownloadConfig | null) {
  return config?.mode === "native"
    ? JSON.stringify([config.mode, config.serviceUrl, config.kikoeruRootId, config.rootFolderName])
    : config?.serviceUrl ?? "";
}
