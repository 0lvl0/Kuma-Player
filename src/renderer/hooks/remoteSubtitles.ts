import { channels } from "../../main/ipc/channels";
import type { LibrarySubtitleItem, SubtitleCue } from "../../shared/types";
import { api } from "../api/client";

// Reuse the parsed timeline, never per-track timing or visibility settings.
// Neither signed links nor cues are persisted to storage.
const maxEntries = 32;
const maxBytes = 4 * 1024 * 1024;
const lifetime = 10 * 60_000;
export const emptySubtitleMessage = "字幕中没有可显示的台词，请检查时间轴和内容。";
export interface SubtitleRead {
  request: Promise<SubtitleCue[]>;
  invalidated?: boolean;
  reusable?(): boolean;
}
type LocalTimeline = { revision: string; cues: SubtitleCue[] };
type Entry = SubtitleRead & { workId: string; bytes: number; expires: number; local?: LocalTimeline };
const reads = new Map<string, Entry>();
const inFlight = new Set<Entry>();
type Reset = (remote: boolean, workId: string | undefined, matches: (candidate: string) => boolean) => void;
const resets = new Set<Reset>();

export function onSubtitleReset(listener: Reset) {
  resets.add(listener);
  return () => { resets.delete(listener); };
}

function clear(remote: boolean, workId?: string, sourcePrefix?: string) {
  const matches = (candidate: string) => candidate.startsWith("kikoeru:") === remote
    && (workId === undefined || candidate === workId)
    && (sourcePrefix === undefined || candidate.startsWith(sourcePrefix));
  for (const entry of inFlight) if (matches(entry.workId)) entry.invalidated = true;
  for (const [key, entry] of reads) {
    if (!matches(entry.workId)) continue;
    entry.invalidated = true;
    reads.delete(key);
  }
  for (const reset of resets) reset(remote, workId, matches);
}

export function clearRemoteSubtitles(workId?: string) {
  clear(true, workId);
}

export function clearSourceSubtitles(rootId: number) {
  clear(true, undefined, `kikoeru:root-${rootId}:`);
}

export function clearLocalSubtitles(workId?: string) {
  clear(false, workId);
}

// Memory pressure is not an authorization change. Active reads can still
// finish and the player retains its visible cues and lightweight choices.
export function trimSubtitleCache() {
  for (const [key, entry] of reads) if (!inFlight.has(entry)) reads.delete(key);
}

function trim() {
  let bytes = 0;
  for (const entry of reads.values()) bytes += entry.bytes;
  for (const [key, entry] of reads) {
    if (reads.size <= maxEntries && bytes <= maxBytes) break;
    if (inFlight.has(entry) && reads.size <= maxEntries) continue;
    bytes -= entry.bytes;
    reads.delete(key);
  }
}

// Older bridges may return empty timelines, or records that never become
// active. Check the text the player will actually render before caching.
const visibleText = /[^\s\p{Cc}\p{Cf}]/u;
function displayable(cue: SubtitleCue) {
  if (!Number.isFinite(cue?.startMs) || !Number.isFinite(cue.endMs) || cue.endMs <= Math.max(0, cue.startMs)) return false;
  const translation = cue.editedText ?? cue.translatedText;
  return typeof cue.sourceText === "string" && (translation == null || typeof translation === "string")
    && (visibleText.test(cue.sourceText) || visibleText.test(translation ?? ""));
}

async function parse(path: string, local = false, previous?: LocalTimeline,
  online?: { workId: string; file: LibrarySubtitleItem }) {
  const hints = online && window.dlsitePlayer?.offline ? {
    workId: online.workId, relativePath: online.file.relativePath, mediaId: online.file.id, sizeBytes: online.file.sizeBytes,
  } : undefined;
  const result = await api.invoke<SubtitleCue[] | { revision: string; unchanged?: boolean; cues?: SubtitleCue[] }>(
    channels.subtitleParse, local ? { path, localRevision: previous?.revision ?? "" } : { path, ...hints },
  );
  if (local && previous && !Array.isArray(result) && result?.unchanged && result.revision === previous.revision) {
    return previous;
  }
  const rows = Array.isArray(result) ? result : local ? result?.cues : undefined;
  if (!Array.isArray(rows)) throw new Error("字幕文件无法读取。");
  const cues = rows.filter(displayable);
  if (!cues.length) throw new Error(emptySubtitleMessage);
  const revision = !Array.isArray(result) && typeof result.revision === "string" ? result.revision : "";
  return { revision, cues: cues.sort((a, b) => a.startMs - b.startMs) };
}

export function readSubtitle(workId: string | undefined, file: LibrarySubtitleItem): SubtitleRead {
  const path = /^https?:\/\//i.test(file.url) ? file.url : file.path;
  const remote = workId?.startsWith("kikoeru:") && /^https?:\/\//i.test(path);
  const local = workId?.startsWith("local:") && window.dlsitePlayer?.isTauri === true;
  if (!workId || !(remote || local)) return { request: parse(path).then(result => result.cues) };
  // Keep the complete signed URL. Local entries must go back through the
  // host's membership and file-content checks after every completed read.
  const key = JSON.stringify([workId, file.id, path, file.sizeBytes]);
  const old = reads.get(key);
  if (old) {
    reads.delete(key);
    if (inFlight.has(old) || (remote && old.expires > performance.now())) {
      reads.set(key, old);
      return old;
    }
  }
  const entry: Entry = {
    workId, bytes: old?.local ? old.bytes : 0, expires: Infinity, local: old?.local,
    reusable: () => reads.get(key) === entry && (inFlight.has(entry) || !local && entry.expires > performance.now()),
    request: parse(path, local, old?.local, remote ? { workId, file } : undefined).then(result => {
      inFlight.delete(entry);
      if (reads.get(key) === entry) {
        entry.expires = performance.now() + lifetime;
        if (result !== entry.local) {
          entry.local = local && result.revision ? result : undefined;
          entry.bytes = result.cues.reduce((size, cue) => size + 128 + 2 * ((cue.sourceText?.length ?? 0)
            + (cue.translatedText?.length ?? 0) + (cue.editedText?.length ?? 0)), 2 * key.length);
        }
        if (entry.bytes > maxBytes || (local && !entry.local)) reads.delete(key);
        else trim();
      }
      return result.cues;
    }).catch(error => {
      inFlight.delete(entry);
      if (reads.get(key) === entry) reads.delete(key);
      throw error;
    }),
  };
  reads.set(key, entry);
  inFlight.add(entry);
  trim();
  return entry;
}
