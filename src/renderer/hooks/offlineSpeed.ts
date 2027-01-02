const WINDOW_MS = 4000;
const STALL_MS = 3000;
const MIN_SAMPLE_MS = 350;

/** 按最近几秒内实际新增的字节估速，短暂停顿也计入耗时。 */
export function createOfflineSpeed() {
  const samples: { jobId: string; bytes: number; time: number }[] = [];
  let lastProgress = 0;

  return (jobId: string, bytes: number, nowMs: number): number | undefined => {
    if (!Number.isFinite(bytes) || bytes < 0 || !Number.isFinite(nowMs)) {
      samples.length = 0;
      return undefined;
    }

    const last = samples.at(-1);
    if (!last || jobId !== last.jobId || bytes < last.bytes || nowMs < last.time) {
      samples.length = 0;
      lastProgress = nowMs;
    } else {
      // 长暂停后以恢复时的读数为起点，避免沿用暂停前的速度。
      if (nowMs - lastProgress >= STALL_MS) samples.length = 0;
      if (bytes > last.bytes) lastProgress = nowMs;
      if (nowMs === last.time) samples.pop();
    }

    samples.push({ jobId, bytes, time: nowMs });
    while (nowMs - samples[0].time > WINDOW_MS) samples.shift();
    const elapsed = nowMs - samples[0].time;
    const received = bytes - samples[0].bytes;
    if (elapsed < MIN_SAMPLE_MS || received <= 0) return undefined;
    return received * 1000 / elapsed;
  };
}

export function remainingTime(bytesLeft: number | undefined, bytesPerSecond: number | undefined): string {
  if (bytesLeft === undefined || !Number.isFinite(bytesLeft)) return "大小未知";
  if (bytesLeft <= 0) return "0 秒";
  if (!bytesPerSecond || !Number.isFinite(bytesPerSecond) || bytesPerSecond < 0) return "估算中";

  const seconds = Math.ceil(bytesLeft / bytesPerSecond);
  const minutes = Math.floor(seconds / 60);
  if (minutes >= 60) {
    const rest = minutes % 60;
    return `约 ${Math.floor(minutes / 60)} 小时${rest ? ` ${rest} 分` : ""}`;
  }
  if (minutes > 0) {
    const rest = seconds % 60;
    return `约 ${minutes} 分${rest ? ` ${rest} 秒` : ""}`;
  }
  return `约 ${seconds} 秒`;
}
