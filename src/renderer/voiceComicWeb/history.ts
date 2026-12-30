const historyKey = "kuma-voice-comic-web-history-v1";
const historyLimit = 250;

export interface WatchRecord {
  workId: string;
  versionId: string;
  seconds: number;
  completed: boolean;
}

function isWatchRecord(value: unknown): value is WatchRecord {
  if (!value || typeof value !== "object") return false;
  const entry = value as Partial<WatchRecord>;
  return typeof entry.workId === "string" && typeof entry.versionId === "string"
    && typeof entry.seconds === "number" && Number.isFinite(entry.seconds) && entry.seconds >= 0
    && typeof entry.completed === "boolean";
}

export function readWatchHistory(): WatchRecord[] {
  try {
    const data: unknown = JSON.parse(localStorage.getItem(historyKey) ?? "[]");
    return Array.isArray(data) ? data.filter(isWatchRecord).slice(0, historyLimit) : [];
  } catch {
    return [];
  }
}

export function saveWatchRecord(entry: WatchRecord): void {
  const others = readWatchHistory().filter((previous) => previous.workId !== entry.workId
    || previous.versionId !== entry.versionId);
  try {
    localStorage.setItem(historyKey, JSON.stringify([entry, ...others].slice(0, historyLimit)));
  } catch {
    // Keep playing if the browser disables local storage.
  }
}

export function formatWatchPosition(seconds: number): string {
  const wholeSeconds = Math.floor(seconds);
  const hours = Math.floor(wholeSeconds / 3600);
  const minutes = Math.floor(wholeSeconds / 60) % 60;
  const remainder = String(wholeSeconds % 60).padStart(2, "0");
  return hours > 0 ? `${hours}:${String(minutes).padStart(2, "0")}:${remainder}` : `${minutes}:${remainder}`;
}
