import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import type { LibraryMediaItem, LibrarySubtitleItem, LibraryWorkSummary, SubtitleCue } from "../../shared/types";
import { occurrence } from "../playbackHistory";
import { normalizeSubtitleDelay } from "../subtitleTimeline";
import { readPreference, rememberPreference } from "../uiPreferences";
import { onSubtitleReset, readSubtitle, type SubtitleRead } from "./remoteSubtitles";

function failure(error: unknown) {
  return error instanceof Error && error.message ? error.message : "字幕加载失败。";
}

interface PreparedSubtitle {
  workId: string;
  subtitle: LibrarySubtitleItem;
  read?: SubtitleRead;
}

type Identity = Pick<LibrarySubtitleItem, "id" | "relativePath">;
interface Choice {
  workId: string;
  wanted: Identity;
  confirmed?: Identity;
}

function resolveRow(rows: LibrarySubtitleItem[], identity: Identity) {
  const matches = rows.filter(row => row.id === identity.id && row.relativePath === identity.relativePath);
  return matches.length === 1 ? matches[0] : undefined;
}

interface Attempt {
  key: string;
  subtitle?: LibrarySubtitleItem;
  manual?: boolean;
  error?: string;
}

export interface SubtitleSelection {
  pendingPath?: string;
  error?: string;
  retry?: () => void;
  dismiss?: () => void;
}

const maxChoices = 256;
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
  const remote = work?.sourceType === "kikoeru" || workId?.startsWith("kikoeru:");
  const ordinal = remote && work && media ? occurrence(work.mediaFiles, media) : 0;
  const key = JSON.stringify([workId, media?.type, media?.id, remote ? media?.relativePath : media?.path, ordinal]);
  // Persist relative catalog identities only. Signed links, local absolute paths
  // and temporary mobile gateway URLs can all change between sessions.
  const trackKey = JSON.stringify([workId, media?.type, media?.id, media?.relativePath, ordinal]);
  const [hideFuture, setHideFuture] = useState(() => readPreference(hideFutureKey) === "true");
  const [visibilitySaved, setVisibilitySaved] = useState(true);
  const [active, setActive] = useState<ActiveSubtitle | null>(null);
  const [attempt, setAttempt] = useState<Attempt | null>(null);
  const [feedback, setFeedback] = useState<{ id: string; text: string } | null>(null);
  const pending = useRef<PreparedSubtitle | null>(null);
  const choices = useRef(new Map<string, Choice>());
  const activeRequest = useRef(0);
  const lastVisit = useRef<{ key: string; refresh?: boolean } | null>(null);
  const current = active?.key === key ? active : null;
  const change = attempt?.key === key ? attempt : null;
  const rows = work?.subtitleFiles;

  const load = useCallback(async (subtitle: LibrarySubtitleItem, manual: boolean, prepared?: SubtitleRead, notice?: string) => {
    const generation = ++activeRequest.current;
    const read = prepared ?? readSubtitle(workId, subtitle);
    const history = choices.current;
    const choice: Choice | undefined = manual && workId ? {
      workId, wanted: { id: subtitle.id, relativePath: subtitle.relativePath }, confirmed: history.get(trackKey)?.confirmed,
    } : undefined;
    // Record the intent immediately, so a quick A → B → A also rejoins a
    // still-running selection. Only successful choices replace the last good one.
    if (choice) {
      history.delete(trackKey);
      history.set(trackKey, choice);
      if (history.size > maxChoices) history.delete(history.keys().next().value!);
    }
    setAttempt({ key, subtitle, manual });
    try {
      const cues = await read.request;
      if (read.invalidated) return;
      if (choice) choice.confirmed = choice.wanted;
      if (generation !== activeRequest.current) return;
      const delayKey = `subtitle.delay.v1:${trackKey}:${JSON.stringify([subtitle.id, subtitle.relativePath])}`;
      const delayMs = normalizeSubtitleDelay(Number(readPreference(delayKey)));
      setActive({ key, subtitle, cues, delayKey, delayMs, saved: true });
      setAttempt(notice ? { key, error: notice } : null);
    } catch (reason) {
      if (read.invalidated) return;
      if (choice && history.get(trackKey) === choice) {
        if (choice.confirmed) choice.wanted = choice.confirmed;
        else history.delete(trackKey);
      }
      if (generation === activeRequest.current) {
        // A failed revalidation of the visible local file must not leave
        // unverified text on screen. Other files can keep playing normally.
        if (workId?.startsWith("local:")) {
          setActive(previous => previous?.subtitle.path === subtitle.path ? null : previous);
        }
        setAttempt({ key, subtitle, manual, error: failure(reason) });
      }
    }
  }, [key, trackKey, workId]);
  const select = useCallback((subtitle: LibrarySubtitleItem) => load(subtitle, true), [load]);

  const selectForDetail = useCallback(async (subtitle: LibrarySubtitleItem) => {
    if (!detailId) return;
    if (detailId === workId) return select(subtitle);
    const read = readSubtitle(detailId, subtitle);
    const prepared: PreparedSubtitle = { workId: detailId, subtitle, read };
    pending.current = prepared;
    setFeedback(null);
    try {
      await read.request;
      if (pending.current !== prepared || read.invalidated) return;
      // The bounded cache owns the timeline. A preselection should not pin
      // it after eviction, or bypass local validation on a later visit.
      if (read.reusable || detailId.startsWith("local:")) prepared.read = undefined;
      setFeedback({ id: detailId, text: `已选择 ${subtitle.relativePath}，播放本作品时生效。` });
    } catch (reason) {
      if (pending.current !== prepared || read.invalidated) return;
      pending.current = null;
      setFeedback({ id: detailId, text: failure(reason) });
    }
  }, [detailId, workId, select]);

  const visit = useEffectEvent(() => {
    const previous = lastVisit.current;
    lastVisit.current = { key };
    if (previous?.key === key && !previous.refresh) {
      const switching = !change?.error && change?.subtitle;
      const target = switching || current?.subtitle;
      if (!rows || !target || work?.filesDeferred) return;
      const row = resolveRow(rows, target);
      if (switching && current && !resolveRow(rows, current.subtitle)) setActive(null);
      // A signature renewal can re-label an already decoded subtitle. An
      // outstanding request, however, must follow the latest signed address.
      if (row && row.sizeBytes === target.sizeBytes &&
        (remote && !switching || row.url === target.url && row.path === target.path)) return;
      if (row && switching) return void load(row, !!change.manual);
    }
    activeRequest.current++;
    setActive(null);
    setAttempt(null);
    if (!media || !workId) return;
    const prepared = pending.current?.workId === workId ? pending.current : null;
    if (prepared) {
      pending.current = null;
      setFeedback(null);
    }
    const wanted = prepared?.subtitle ?? choices.current.get(trackKey)?.wanted;
    const matched = rows && media.matchedSubtitle && !work?.filesDeferred
      ? resolveRow(rows, media.matchedSubtitle) : media.matchedSubtitle;
    if (wanted) {
      const row = rows ? resolveRow(rows, wanted) : prepared?.subtitle ?? (matched && resolveRow([matched], wanted));
      if (row) {
        const read = prepared?.read;
        const reuse = read && !read.invalidated && (read.reusable?.() ?? true)
          && row.path === prepared.subtitle.path && row.url === prepared.subtitle.url && row.sizeBytes === prepared.subtitle.sizeBytes;
        return void load(row, true, reuse ? read : undefined);
      }
      const notice = "上次选用的字幕已不在当前文件列表中。";
      choices.current.delete(trackKey);
      if (matched) return void load(matched, false, undefined, notice + "已改用自动匹配。");
      return setAttempt({ key, error: notice + "请重新选择字幕。" });
    }
    if (matched) void load(matched, false);
    else if (media.matchedSubtitle) setAttempt({ key, error: "匹配的字幕已不在当前文件列表中，请重新选择。" });
  });

  const reset = useEffectEvent((online: boolean, id: string | undefined, matches: (candidate: string) => boolean) => {
    if (!id) {
      for (const [track, choice] of choices.current) if (matches(choice.workId)) choices.current.delete(track);
    }
    if (pending.current && matches(pending.current.workId)) {
      if (id) pending.current.read = undefined;
      else pending.current = null;
    }
    setFeedback(previous => previous && matches(previous.id) ? null : previous);
    if (!workId || !matches(workId)) return;
    activeRequest.current++;
    lastVisit.current = { key, refresh: true };
    setActive(null);
    setAttempt({ key });
    // A local rescan can retain an identical manifest even after an in-place
    // edit. Revalidate with the host now. Online refreshes await renewed URLs.
    if (id && !online) visit();
  });
  useEffect(() => onSubtitleReset((...scope) => reset(...scope)), []);

  useEffect(() => {
    // A forced manifest refresh can keep the same arrays through structural
    // sharing. Reconciliation still supplies a new playback work.
    visit();
  }, [key, work]);

  const path = useMemo(() => {
    if (!current) return null;
    if (remote && rows) return resolveRow(rows, current.subtitle)?.path ?? current.subtitle.path;
    return current.subtitle.path;
  }, [current, remote, rows]);

  const selection = useMemo<SubtitleSelection | undefined>(() => {
    if (change?.error) {
      const subtitle = change.subtitle && (rows ? resolveRow(rows, change.subtitle) : change.subtitle);
      return {
        error: change.error,
        retry: subtitle ? () => void load(subtitle, !!change.manual) : undefined,
        dismiss: () => setAttempt(previous => previous === change ? { key } : previous),
      };
    }
    const pendingPath = change?.subtitle?.path ?? (!current && !change ? media?.matchedSubtitle?.path : undefined);
    return pendingPath ? { pendingPath } : undefined;
  }, [change, current, key, load, media?.matchedSubtitle?.path, rows]);
  const error = change?.error ?? null;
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
    selection,
    path,
    error,
    feedback: detailId === workId ? error : feedback?.id === detailId ? feedback?.text : null,
    select,
    selectForDetail,
  };
}
