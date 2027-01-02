import type { OfflineProgress, OfflineStore, OfflineTransferFile } from "../../shared/offline";
import type { createOfflineSpeed } from "./offlineSpeed";

export type Transfer = OfflineProgress & { bytesPerSecond?: number; totalBytes?: number };

export function totalSize(files?: OfflineTransferFile[]) {
  if (!files?.length) return;
  let total = 0;
  for (const file of files) {
    if (!file.sizeBytes) return;
    total += file.sizeBytes;
  }
  return total;
}

// The host orders playable files first. Only request that order once per job.
// The picker may have learned sizes from separate probes before submission.
export async function readTransfer(store: OfflineStore, last: Transfer | null | undefined,
  preview: Transfer | undefined, speed: ReturnType<typeof createOfflineSpeed>): Promise<Transfer | null> {
  const known = last?.jobId && last.files ? { knownJobId: last.jobId, knownCompleted: last.completed } : undefined;
  const next = await store.progress(known);
  if (!next) return null;
  const same = next.jobId && last?.jobId === next.jobId ? last : null;
  const prepared = preview?.workId === next.workId ? preview.files : undefined;
  let files = next.files ?? same?.files ?? prepared;
  if (next.files && prepared) {
    const hints = new Map(prepared.map(file => [file.relativePath, file.sizeBytes]));
    files = next.files.map(file => file.sizeBytes ? file : { ...file, sizeBytes: hints.get(file.relativePath) ?? null });
  }
  if (files && same && next.completedSizes?.length) {
    files = files.slice();
    next.completedSizes.forEach((sizeBytes, i) => {
      const index = same.completed + i;
      if (files?.[index]) files[index] = { ...files[index], sizeBytes };
    });
  }
  const current = files?.[next.completed];
  if (files && current && next.fileSize && next.fileSize !== current.sizeBytes && current.relativePath === next.relativePath) {
    files = files.slice();
    files[next.completed] = { ...current, sizeBytes: next.fileSize };
  }
  return {
    ...next, files, totalBytes: same && files === same.files ? same.totalBytes : totalSize(files),
    bytesPerSecond: speed(next.jobId ?? next.workId, next.bytes, performance.now()),
  };
}
