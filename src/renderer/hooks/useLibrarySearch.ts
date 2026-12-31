import { useEffect, useMemo, useState } from "react";
import { channels } from "../../main/ipc/channels";
import { api } from "../api/client";
import type { WorkSummary } from "../components/types";
import { getWorkDisplayCode, normalizeWorkMetadata } from "../components/workMetadata";

// A null filename still counts as a match (e.g. an image or a video).
type FileHit = [termIndex: number, audio: string | null];
type FileHits = Map<string, FileHit[]>;
type Match = { exactCode: boolean; score: number; audio?: string };
export type SearchMatches = ReadonlyMap<string, Match>;

async function searchFiles(terms: string[]): Promise<FileHits> {
  const rows = await api.invoke<[string, FileHit[]][]>(channels.librarySearchMedia, { terms });
  return new Map(rows);
}

interface FileSearch {
  request: Promise<FileHits | null>;
  files?: FileHits;
  bytes: number;
  discard?: boolean;
}

// The host searches the whole index. Share only file hits across views;
// each view still applies its current works, metadata and ordering below.
function readIndex(cache: Map<string, FileSearch>, key: string, terms: string[]) {
  const existing = cache.get(key);
  if (existing) {
    cache.delete(key);
    cache.set(key, existing);
    return existing;
  }
  const mobile = window.dlsitePlayer?.isMobile;
  const budget = (mobile ? 2 : 8) * 1024 * 1024;
  const entry: FileSearch = { request: searchFiles(terms).catch(() => null), bytes: 0 };
  cache.set(key, entry);
  if (cache.size > (mobile ? 8 : 16)) cache.delete(cache.keys().next().value!);
  void entry.request.then(files => {
    if (cache.get(key) !== entry) return;
    if (!files || entry.discard) {
      cache.delete(key);
      return;
    }
    entry.files = files;
    entry.bytes = key.length * 2;
    for (const [id, hits] of files) {
      entry.bytes += 128 + id.length * 2;
      for (const [, name] of hits) entry.bytes += 96 + (name?.length ?? 0) * 2;
      if (entry.bytes > budget) break;
    }
    let remaining = budget;
    for (const [word, item] of [...cache].reverse()) {
      if (item.bytes > remaining) cache.delete(word);
      else remaining -= item.bytes;
    }
  });
  return entry;
}

function matchWork(work: WorkSummary, terms: string[], files?: FileHit[]): Match | null {
  const metadata = normalizeWorkMetadata(work);
  const title = work.title?.trim().toLowerCase() ?? "";
  const codes = [getWorkDisplayCode(work), work.rjCode, work.externalId]
    .flatMap(code => code ? [code.trim().toLowerCase()] : []);
  const fields = [work.creator, metadata.circle, ...metadata.voiceActors, ...metadata.genres]
    .flatMap(field => field ? [field.trim().toLowerCase()] : []);
  const match: Match = { exactCode: false, score: 0 };
  for (const [i, term] of terms.entries()) {
    // Keep exact IDs ahead of any number of title, cast or filename hits.
    if (codes.some(code => code === term || (/^(?:rj|bj|vj|cc)\d{6,8}$/.test(code) && code.slice(2) === term))) {
      match.exactCode = true;
    } else if (title === term) match.score += 8;
    else if (title.startsWith(term)) match.score += 7;
    else if (title.includes(term) || codes.some(code => code.includes(term))) match.score += 6;
    else if (fields.includes(term)) match.score += 5;
    else if (fields.some(field => field.includes(term))) match.score += 4;
    else if (work.sourceType.includes(term)) match.score += 1;
    else {
      const hit = files?.find(([index]) => index === i);
      const file = !work.filesDeferred && work.mediaFiles.find(item => item.relativePath.toLowerCase().includes(term));
      if (!hit && !file) return null;
      match.audio ??= hit?.[1] ?? (file && file.type === "audio" ? file.relativePath.split(/[\\/]/).pop() : undefined);
      match.score += 2;
    }
  }
  return match;
}

export function librarySearchKey(query: string) {
  return [...new Set(query.toLowerCase().trim().split(/\s+/u))].join(" ");
}

export function useLibrarySearch(works: WorkSummary[], query: string, revision: number) {
  const key = useMemo(() => librarySearchKey(query), [query]);
  const terms = useMemo(() => key ? key.split(" ") : [], [key]);
  const deferred = useMemo(() => !!key && works.some(work => work.filesDeferred), [works, key]);
  const cache = useMemo(() => new Map<string, FileSearch>(), [revision]);
  useEffect(() => {
    const trim = (event: Event) => {
      if ((event as CustomEvent).detail !== "memory-warning") return;
      for (const [word, entry] of cache) {
        if (entry.files) cache.delete(word);
        else entry.discard = true;
      }
    };
    window.addEventListener("kuma:audio-session", trim);
    return () => { window.removeEventListener("kuma:audio-session", trim); cache.clear(); };
  }, [cache]);
  const [result, setResult] = useState<{ terms: string[]; revision: number; files: FileHits | null }>();
  useEffect(() => {
    if (!deferred) {
      setResult(undefined);
      return;
    }
    let cancelled = false;
    const finish = (files: FileHits | null) => {
      if (!cancelled) setResult({ terms, revision, files });
    };
    const read = () => {
      const entry = readIndex(cache, key, terms);
      if (entry.files) finish(entry.files);
      else void entry.request.then(finish);
    };
    if (cache.has(key)) {
      read();
      return () => { cancelled = true; };
    }
    // A scan can update the index several times while the user reads a
    // result. Keep only the last completed hits for this same active query
    // until replacement; the current works still determine what is visible.
    setResult(previous => previous?.terms === terms && previous.files ? previous : undefined);
    const timer = setTimeout(read, 120);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [cache, key, terms, deferred, revision]);
  const current = result?.terms === terms ? result : undefined;
  const latest = !deferred ? undefined : current?.revision === revision ? current.files : cache.get(key)?.files;
  const pending = deferred && latest === undefined;
  const files = pending && current?.files ? current.files : latest;
  return useMemo(() => {
    if (!terms.length) return { works };
    const matches = new Map<string, Match>();
    const filtered = works.filter(work => {
      const match = matchWork(work, terms, work.filesDeferred ? files?.get(work.id) : undefined);
      if (match) matches.set(work.id, match);
      return !!match;
    });
    return { works: filtered, matches, pending, failed: files === null };
  }, [works, terms, files, pending]);
}
