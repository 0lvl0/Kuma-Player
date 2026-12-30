import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { LibraryMediaItem, LibrarySubtitleItem, LibraryWorkSummary, SubtitleCue } from "../../shared/types";
import { occurrence } from "../playbackHistory";
import { normalizeSubtitleDelay } from "../subtitleTimeline";
import { readPreference, rememberPreference } from "../uiPreferences";
import { readSubtitle, type SubtitleRead } from "./remoteSubtitles";

function failure(error: unknown) {
  return error instanceof Error ? error.message : "字幕加载失败。";
}

interface PreparedSubtitle {
  workId: string;
  subtitle: LibrarySubtitleItem;
  read: SubtitleRead;
}

const emptyCues: SubtitleCue[] = [];
const hideFutureKey = "subtitle.hideFuture";

export interface SubtitleTiming {
  delayMs: number;
  hideFuture: boolean;
  saved: boolean;
  setDelayMs: (ms: number) => void;
  setHideFuture: (hide: boolean) => void;
}

interface ActiveSubtitle {
  key: string;
  subtitle: LibrarySubtitleItem;
  cues: SubtitleCue[];
  delayKey: string;
  delayMs: number;
  saved: boolean;
}

export function usePlaybackSubtitles(
  workId: string | undefined,
  media: LibraryMediaItem | null,
  detailId: string | undefined,
  work?: LibraryWorkSummary | null,
) {
  const remote = media?.id && (work?.sourceType === "kikoeru" || workId?.startsWith("kikoeru:"));
  const ordinal = remote && work ? occurrence(work.mediaFiles, media) : 0;
  const key = JSON.stringify([workId, media?.type, media?.id, remote ? media.relativePath : media?.path, ordinal]);
  // Persist relative catalog identities only. Signed links, local absolute paths
  // and temporary mobile gateway URLs can all change between sessions.
  const trackKey = JSON.stringify([workId, media?.type, media?.id, media?.relativePath, ordinal]);
  const [hideFuture, setHideFuture] = useState(() => readPreference(hideFutureKey) === "true");
  const [visibilitySaved, setVisibilitySaved] = useState(true);
  const [active, setActive] = useState<ActiveSubtitle | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ id: string; text: string } | null>(null);
  const pending = useRef<PreparedSubtitle | null>(null);
  const activeRequest = useRef(0);

  const select = useCallback(async (subtitle: LibrarySubtitleItem, read = readSubtitle(workId, subtitle)) => {
    const generation = ++activeRequest.current;
    setError(null);
    try {
      const cues = await read.request;
      if (read.invalidated) throw new Error("字幕缓存已重置，请重新选择字幕。");
      if (generation === activeRequest.current) {
        const delayKey = `subtitle.delay.v1:${trackKey}:${JSON.stringify([subtitle.id, subtitle.relativePath])}`;
        const delayMs = normalizeSubtitleDelay(Number(readPreference(delayKey)));
        setActive({ key, subtitle, cues, delayKey, delayMs, saved: true });
      }
    } catch (reason) {
      if (generation === activeRequest.current) setError(failure(reason));
    }
  }, [key, trackKey, workId]);

  const selectForDetail = useCallback(async (subtitle: LibrarySubtitleItem) => {
    if (!detailId) return;
    if (detailId === workId) return select(subtitle);
    // Browsing another work must leave the current subtitles untouched. Reuse
    // this promise even when the user presses play before parsing finishes.
    const prepared = { workId: detailId, subtitle, read: readSubtitle(detailId, subtitle) };
    pending.current = prepared;
    setFeedback(null);
    try {
      await prepared.read.request;
      if (prepared.read.invalidated) return;
      if (pending.current === prepared) setFeedback({ id: detailId, text: `已选择 ${subtitle.relativePath}，播放本作品时生效。` });
    } catch (reason) {
      if (pending.current !== prepared) return;
      pending.current = null;
      setFeedback({ id: detailId, text: failure(reason) });
    }
  }, [detailId, workId, select]);

  useEffect(() => {
    activeRequest.current++;
    setActive(null);
    setError(null);
    if (!media || !workId) return;
    const prepared = pending.current;
    if (prepared?.workId === workId) {
      pending.current = null;
      setFeedback(null);
      // Resolve a remote preselection against the actual playback manifest.
      // A renewed link must be authorized again, even if the old one was warm.
      if (prepared.read.reusable && work) {
        const { id, relativePath } = prepared.subtitle;
        const row = work.subtitleFiles.find(item => item.id === id && item.relativePath === relativePath);
        if (row && !prepared.read.invalidated) return void select(row);
      } else if (prepared.read.reusable?.() ?? true) {
        return void select(prepared.subtitle, prepared.read);
      }
    }
    if (media.matchedSubtitle) void select(media.matchedSubtitle);
    // URL refreshes may rebuild the media object without changing the track.
  }, [key, select, workId]);

  // Keep decoded cues on a link rotation, but mark the renewed subtitle row.
  const path = useMemo(() => {
    if (active?.key !== key) return null;
    const selected = active.subtitle;
    if (remote && selected.id && work) {
      const rows = work.subtitleFiles.filter(row => row.id === selected.id && row.relativePath === selected.relativePath);
      if (rows.length === 1) return rows[0].path;
    }
    return selected.path;
  }, [active, key, remote, work]);

  const current = active?.key === key ? active : null;
  const timing = useMemo<SubtitleTiming>(() => ({
    delayMs: current?.delayMs ?? 0,
    hideFuture,
    saved: visibilitySaved && (current?.saved ?? true),
    setDelayMs(ms) {
      if (!current) return;
      const delayMs = normalizeSubtitleDelay(ms);
      const saved = rememberPreference(current.delayKey, String(delayMs));
      setActive(previous => previous?.delayKey === current.delayKey ? { ...previous, delayMs, saved } : previous);
    },
    setHideFuture(hide) {
      setHideFuture(hide);
      setVisibilitySaved(rememberPreference(hideFutureKey, String(hide)));
    },
  }), [current, hideFuture, visibilitySaved]);

  return {
    cues: current?.cues ?? emptyCues,
    timing,
    path,
    error,
    feedback: detailId === workId ? error : feedback?.id === detailId ? feedback?.text : null,
    select,
    selectForDetail,
  };
}
