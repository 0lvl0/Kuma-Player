import { Heart } from "@phosphor-icons/react";
import { replaceEqualDeep, useQuery, useQueryClient } from "@tanstack/react-query";
import { createContext, useCallback, useContext, useMemo, useRef, useState, type Dispatch, type SetStateAction } from "react";
import { channels } from "../../main/ipc/channels";
import { isAsmrServerUrl } from "../../shared/kikoeruProvider";
import type { FavoriteWork, LibraryRootSummary, LibraryWorkSummary } from "../../shared/types";
import { api } from "../api/client";
import { upstreamWorkId } from "../hooks/useKikoeruLibrary";
import { getWorkTiming, normalizeWorkMetadata } from "./workMetadata";

type Card = LibraryWorkSummary | Pick<LibraryWorkSummary, "id" | "title">;
type FavoriteEdit = (entries: FavoriteWork[]) => FavoriteWork[];
type FavoriteRead = { result?: FavoriteWork[]; edits: FavoriteEdit[] };
const queryKey = [channels.favoriteList];
const empty: FavoriteWork[] = [];
const saveFailure = "未能保存喜欢的作品，请重试。";

// ASMR.one nodes share the same catalog. Private Kikoeru servers have separate IDs.
function favoriteId(work: Card) {
  return "sourceType" in work && work.sourceType === "kikoeru" && work.rootPaths?.some(isAsmrServerUrl)
    ? `asmr.one:${upstreamWorkId(work)}` : work.id;
}

export function remoteWorkSnapshot(work: Card): LibraryWorkSummary | null {
  if (!("sourceType" in work) || work.sourceType !== "kikoeru") return null;
  // Never copy the playback queue, track URLs or the raw server response into favorites.
  const { releaseDate, durationMs } = getWorkTiming(work);
  return {
    id: work.id, sourceType: work.sourceType, externalId: work.externalId, rjCode: work.rjCode,
    title: work.title, creator: work.creator, language: work.language, workKind: work.workKind,
    rootPaths: work.rootPaths, coverPath: work.coverPath, hasSubtitles: work.hasSubtitles,
    audioCount: work.audioCount, videoCount: work.videoCount, imageCount: work.imageCount,
    mediaCountsKnown: work.mediaCountsKnown, mediaFiles: [], subtitleFiles: [], progress: 0,
    metadataJson: { ...normalizeWorkMetadata(work), provider: "kikoeru", kikoeruWorkId: upstreamWorkId(work),
      release: releaseDate, durationMs },
  };
}

export function resolveFavorites(entries: FavoriteWork[], library: LibraryWorkSummary[], asmr: LibraryRootSummary | null) {
  const indexed = new Map(library.map(work => [work.id, work]));
  return entries.flatMap(({ id, remote }) => {
    if (!remote) return indexed.get(id) ?? [];
    if (asmr && id.startsWith("asmr.one:") && !remote.id.startsWith(`kikoeru:root-${asmr.id}:`)) {
      const workId = encodeURIComponent(upstreamWorkId(remote));
      remote = { ...remote, id: `kikoeru:root-${asmr.id}:${workId}`, rootPaths: [asmr.path],
        coverPath: `${asmr.path}/api/cover/${workId}.jpg?type=main` };
    }
    return indexed.get(remote.id) ?? remote;
  });
}

export function useWorkFavorites(setMessage: Dispatch<SetStateAction<string | null>>) {
  const client = useQueryClient();
  const pending = useRef(new Set<string>());
  const failedId = useRef<string | null>(null);
  const reading = useRef<FavoriteRead | null>(null);
  const { data, isError, isPending, refetch } = useQuery({
    queryKey, staleTime: Infinity, retry: false, networkMode: "always",
    queryFn: async () => {
      const read: FavoriteRead = { edits: [] };
      reading.current = read;
      try {
        const result = await api.invoke<FavoriteWork[]>(channels.favoriteList);
        if (!Array.isArray(result)) throw new Error("读取喜欢的作品失败。");
        read.result = result;
        return result;
      } catch (error) {
        if (reading.current === read) reading.current = null;
        throw error;
      }
    },
    // A save can finish even between queryFn resolving and the query committing
    // its snapshot. Replay confirmed edits at publication, never on manual sets.
    structuralSharing(previous, incoming) {
      const read = reading.current;
      if (read?.result && incoming === read.result) {
        reading.current = null;
        incoming = read.edits.reduce((rows, edit) => edit(rows), read.result);
      }
      return replaceEqualDeep(previous, incoming);
    },
  });
  const entries = data ?? empty;
  const toggle = useCallback(async (work: Card, liked: boolean) => {
    const id = favoriteId(work);
    if (pending.current.has(id)) return;
    pending.current.add(id);
    try {
      const entry: FavoriteWork = { id, remote: liked ? remoteWorkSnapshot(work) : null };
      await api.invoke(channels.favoriteSet, { ...entry, liked });
      const edit = (current: FavoriteWork[] = empty) => {
        const others = current.filter(item => item.id !== id);
        return liked ? [entry, ...others] : others;
      };
      reading.current?.edits.push(edit);
      client.setQueryData<FavoriteWork[]>(queryKey, edit);
      if (failedId.current === id) {
        failedId.current = null;
        setMessage(current => current === saveFailure ? null : current);
      }
    } catch {
      failedId.current = id;
      setMessage(saveFailure);
    } finally {
      pending.current.delete(id);
    }
  }, [client, setMessage]);
  const controls = useMemo(() => ({
    ids: new Set(entries.map(entry => entry.id)), toggle, disabled: !data,
  }), [entries, toggle, data]);
  return { entries, controls, refetch, isError, isPending };
}

export const FavoriteContext = createContext<ReturnType<typeof useWorkFavorites>["controls"] | null>(null);

export function FavoriteButton({ work, label = work.title || work.id }: { work: Card; label?: string }) {
  const favorites = useContext(FavoriteContext);
  const [saving, setSaving] = useState(false);
  if (!favorites) return null;
  const liked = favorites.ids.has(favoriteId(work));
  const action = liked ? "取消喜欢" : "加入我喜欢的";
  return <button type="button" className="work-favorite" data-context-action={liked ? "unlike" : "like"} aria-pressed={liked} disabled={saving || favorites.disabled}
    title={window.dlsitePlayer?.isTauri ? undefined : action} aria-label={`${action} ${label}`}
    onClick={async () => {
      setSaving(true);
      await favorites.toggle(work, !liked);
      setSaving(false);
    }}>
    <Heart size={18} weight={liked ? "fill" : "bold"} aria-hidden="true" />
  </button>;
}
