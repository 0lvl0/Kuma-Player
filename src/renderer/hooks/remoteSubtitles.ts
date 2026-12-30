import { channels } from "../../main/ipc/channels";
import type { LibrarySubtitleItem, SubtitleCue } from "../../shared/types";
import { api } from "../api/client";

// Reuse the parsed timeline, never per-track timing or visibility settings.
// Neither signed links nor cues are persisted to storage.
const maxEntries = 32;
const maxBytes = 4 * 1024 * 1024;
const lifetime = 10 * 60_000;
export interface SubtitleRead {
  request: Promise<SubtitleCue[]>;
  invalidated?: boolean;
  reusable?(): boolean;
}
type Entry = SubtitleRead & { workId: string; bytes: number; expires: number };
const reads = new Map<string, Entry>();

export function clearRemoteSubtitles(workId?: string) {
  for (const [key, entry] of reads) {
    if (workId !== undefined && workId !== entry.workId) continue;
    entry.invalidated = true;
    reads.delete(key);
  }
}

function trim() {
  let bytes = 0;
  for (const entry of reads.values()) bytes += entry.bytes;
  for (const [key, entry] of reads) {
    if (reads.size <= maxEntries && bytes <= maxBytes) break;
    if (entry.expires === Infinity && reads.size <= maxEntries) continue;
    bytes -= entry.bytes;
    reads.delete(key);
  }
}

async function parse(path: string) {
  const cues = await api.invoke<SubtitleCue[]>(channels.subtitleParse, { path });
  if (!Array.isArray(cues)) throw new Error("字幕文件无法读取。");
  return [...cues].sort((a, b) => a.startMs - b.startMs);
}

export function readSubtitle(workId: string | undefined, file: LibrarySubtitleItem): SubtitleRead {
  const path = /^https?:\/\//i.test(file.url) ? file.url : file.path;
  if (!workId?.startsWith("kikoeru:") || !/^https?:\/\//i.test(path)) return { request: parse(path) };
  // Keep the complete signed URL. Work IDs also carry the Kikoeru root.
  const key = JSON.stringify([workId, file.id, path, file.sizeBytes]);
  const old = reads.get(key);
  if (old) {
    reads.delete(key);
    if (old.expires > performance.now()) {
      reads.set(key, old);
      return old;
    }
  }
  const entry: Entry = {
    workId, bytes: 0, expires: Infinity,
    reusable: () => reads.get(key) === entry && entry.expires > performance.now(),
    request: parse(path).then(cues => {
      if (reads.get(key) === entry) {
        entry.expires = performance.now() + lifetime;
        entry.bytes = cues.reduce((size, cue) => size + 128 + 2 * ((cue.sourceText?.length ?? 0)
          + (cue.translatedText?.length ?? 0) + (cue.editedText?.length ?? 0)), 2 * key.length);
        if (entry.bytes > maxBytes) reads.delete(key);
        else trim();
      }
      return cues;
    }).catch(error => {
      if (reads.get(key) === entry) reads.delete(key);
      throw error;
    }),
  };
  reads.set(key, entry);
  trim();
  return entry;
}
