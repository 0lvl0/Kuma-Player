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

export function useLibrarySearch(works: WorkSummary[], query: string, revision: number) {
  const key = query.toLowerCase().trim().replace(/\s+/gu, " ");
  const terms = useMemo(() => key ? [...new Set(key.split(" "))] : [], [key]);
  const deferred = useMemo(() => !!key && works.some(work => work.filesDeferred), [works, key]);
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
    const timer = setTimeout(() => void searchFiles(terms).then(finish, () => finish(null)), 120);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [terms, deferred, revision]);
  const files = deferred && result?.terms === terms && result.revision === revision ? result.files : undefined;
  return useMemo(() => {
    if (!terms.length) return { works };
    const matches = new Map<string, Match>();
    const filtered = works.filter(work => {
      const match = matchWork(work, terms, work.filesDeferred ? files?.get(work.id) : undefined);
      if (match) matches.set(work.id, match);
      return !!match;
    });
    return { works: filtered, matches, pending: deferred && files === undefined, failed: files === null };
  }, [works, terms, files, deferred]);
}
