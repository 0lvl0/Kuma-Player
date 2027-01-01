import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import type { LibraryMediaItem, LibrarySubtitleItem, LibraryWorkSummary, SubtitleCue } from "../../shared/types";
import { occurrence } from "../playbackHistory";
import { normalizeSubtitleDelay } from "../subtitleTimeline";
import { readPreference, rememberPreference } from "../uiPreferences";
import { emptySubtitleMessage, onSubtitleReset, readSubtitle, type SubtitleRead } from "./remoteSubtitles";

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

interface LoadOptions {
  prepared?: SubtitleRead;
  fallback?: { subtitle: LibrarySubtitleItem; manual: boolean };
  notice?: Omit<Attempt, "key">;
}

export interface SubtitleSelection {
  pendingPath?: string;
  error?: string;
  retry?: () => void;
  dismiss?: () => void;
}

export interface DetailSubtitleSelection {
  path?: string | null;
  pendingPath?: string;
  failed?: { path: string; reason: string };
}

function failedRow(subtitle: LibrarySubtitleItem, error: string) {
  return { path: subtitle.path, reason: error === emptySubtitleMessage ? "无有效台词" : "读取失败" };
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
  const [feedback, setFeedback] = useState<(DetailSubtitleSelection & { id: string; text?: string }) | null>(null);
  const pending = useRef<PreparedSubtitle | null>(null);
  const confirmed = useRef<PreparedSubtitle | null>(null);
  const choices = useRef(new Map<string, Choice>());
  const activeRequest = useRef(0);
  const lastVisit = useRef<{ key: string; rows?: LibrarySubtitleItem[]; refresh?: boolean; hasMatch?: boolean } | null>(null);
  const current = active?.key === key ? active : null;
  const change = attempt?.key === key ? attempt : null;
  const rows = work?.subtitleFiles;
  const hasMatch = Boolean(media?.matchedSubtitle && !work?.filesDeferred);

  const load = useCallback(async (
    subtitle: LibrarySubtitleItem, manual: boolean, { prepared, fallback, notice }: LoadOptions = {},
  ): Promise<void> => {
    const generation = ++activeRequest.current;
    const read = prepared ?? readSubtitle(workId, subtitle);
    const history = choices.current;
    const choice: Choice | undefined = manual && workId ? {
      workId, wanted: { id: subtitle.id, relativePath: subtitle.relativePath },
      confirmed: fallback?.manual
        ? { id: fallback.subtitle.id, relativePath: fallback.subtitle.relativePath }
        : history.get(trackKey)?.confirmed,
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
      setAttempt(notice ? { key, ...notice } : null);
    } catch (reason) {
      if (read.invalidated) return;
      if (choice && history.get(trackKey) === choice) {
        if (choice.confirmed) choice.wanted = choice.confirmed;
        else history.delete(trackKey);
      }
      if (generation === activeRequest.current) {
        const error = failure(reason);
        // Playback may have begun or returned to this track mid-switch.
        // Online failures can still fall back to a cached timeline. Local
        // access failures must not restore text that could not be verified.
        if (fallback && (error === emptySubtitleMessage || remote)) {
          // The requested file can stay unchanged while the previous file
          // disappears or gets a new signed URL.
          const latest = lastVisit.current?.rows;
          const file = latest ? resolveRow(latest, fallback.subtitle) : fallback.subtitle;
          if (file) return load(file, fallback.manual, { notice: { subtitle, manual, error } });
        }
        // An authorized read with no dialogue can keep the last good text.
        // If we could not verify access to the file, drop it as before.
        if (workId?.startsWith("local:") && error !== emptySubtitleMessage) {
          setActive(previous => previous?.subtitle.path === subtitle.path ? null : previous);
        }
        // If the fallback also failed, retry the file the user picked.
        setAttempt(notice?.subtitle ? { key, ...notice } : { key, subtitle, manual, error });
      }
    }
  }, [key, trackKey, workId, remote]);
  const pendingMatch = !current && !change?.manual && !change?.error ? change?.subtitle : undefined;
  const select = useCallback((subtitle: LibrarySubtitleItem) => load(subtitle, true, {
    fallback: pendingMatch && pendingMatch.path !== subtitle.path ? { subtitle: pendingMatch, manual: false } : undefined,
  }), [load, pendingMatch]);

  const selectForDetail = useCallback(async (subtitle: LibrarySubtitleItem) => {
    if (!detailId) return;
    if (detailId === workId) return select(subtitle);
    const read = readSubtitle(detailId, subtitle);
    const prepared: PreparedSubtitle = { workId: detailId, subtitle, read };
    if (confirmed.current?.workId !== detailId) confirmed.current = null;
    const path = confirmed.current?.subtitle.path;
    pending.current = prepared;
    setFeedback({ id: detailId, path, pendingPath: subtitle.path });
    try {
      await read.request;
      if (pending.current !== prepared || read.invalidated) return;
      // The bounded cache owns the timeline. A preselection should not pin
      // it after eviction, or bypass local validation on a later visit.
      if (read.reusable || detailId.startsWith("local:")) prepared.read = undefined;
      confirmed.current = prepared;
      pending.current = null;
      setFeedback({ id: detailId, path: subtitle.path, text: `已选择 ${subtitle.relativePath}，播放本作品时生效。` });
    } catch (reason) {
      if (pending.current !== prepared || read.invalidated) return;
      pending.current = null;
      const text = failure(reason);
      setFeedback({ id: detailId, path, failed: failedRow(subtitle, text), text });
    }
  }, [detailId, workId, select]);

  const visit = useEffectEvent(() => {
    const previous = lastVisit.current;
    // A local reset can run against the old directory before a downloaded
    // subtitle appears. Only an idle track should adopt a newly arrived match.
    const newMatch = hasMatch && !previous?.hasMatch && !current && !change;
    lastVisit.current = { key, rows, hasMatch };
    if (previous?.key === key && !previous.refresh && !newMatch) {
      const switching = !change?.error && change?.subtitle;
      const target = switching || current?.subtitle;
      if (!rows || !target || work?.filesDeferred) return;
      const row = resolveRow(rows, target);
      if (switching && current && !resolveRow(rows, current.subtitle)) setActive(null);
      // A signature renewal can re-label an already decoded subtitle. An
      // outstanding request, however, must follow the latest signed address.
      if (row && row.sizeBytes === target.sizeBytes &&
        (remote && !switching || row.url === target.url && row.path === target.path)) return;
      // When returning to a pending switch, rebuild its fallback below.
      if (row && switching && current) return void load(row, !!change.manual);
    }
    activeRequest.current++;
    setActive(null);
    setAttempt(null);
    if (!media || !workId) return;
    const intent = pending.current ?? confirmed.current;
    const prepared = intent?.workId === workId ? intent : null;
    const previousFile = prepared && confirmed.current?.subtitle;
    const previousChoice = previousFile ?? choices.current.get(trackKey)?.confirmed;
    if (prepared) {
      pending.current = null;
      confirmed.current = null;
      setFeedback(null);
    }
    const wanted = prepared?.subtitle ?? choices.current.get(trackKey)?.wanted;
    const matched = rows && media.matchedSubtitle && !work?.filesDeferred
      ? resolveRow(rows, media.matchedSubtitle) : media.matchedSubtitle;
    if (wanted) {
      const previousRow = rows && previousChoice ? resolveRow(rows, previousChoice) : previousFile;
      const row = rows ? resolveRow(rows, wanted) : prepared?.subtitle ?? (matched && resolveRow([matched], wanted));
      if (row) {
        const read = prepared?.read;
        const reuse = read && !read.invalidated && (read.reusable?.() ?? true)
          && row.path === prepared.subtitle.path && row.url === prepared.subtitle.url && row.sizeBytes === prepared.subtitle.sizeBytes;
        const fallback = previousRow ?? matched;
        return void load(row, true, {
          prepared: reuse ? read : undefined,
          fallback: fallback && fallback.path !== row.path ? { subtitle: fallback, manual: !!previousRow } : undefined,
        });
      }
      const notice = "上次选用的字幕已不在当前文件列表中。";
      if (previousRow) return void load(previousRow, true, { notice: { error: notice + "已恢复原字幕。" } });
      choices.current.delete(trackKey);
      if (matched) return void load(matched, false, { notice: { error: notice + "已改用自动匹配。" } });
      return setAttempt({ key, error: notice + "请重新选择字幕。" });
    }
    if (matched) void load(matched, false);
    else if (media.matchedSubtitle) setAttempt({ key, error: "匹配的字幕已不在当前文件列表中，请重新选择。" });
  });

  const reset = useEffectEvent((online: boolean, id: string | undefined, matches: (candidate: string) => boolean) => {
    if (!id) {
      for (const [track, choice] of choices.current) if (matches(choice.workId)) choices.current.delete(track);
    }
    for (const choice of [pending, confirmed]) {
      if (!choice.current || !matches(choice.current.workId)) continue;
      if (id) choice.current.read = undefined;
      else choice.current = null;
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
  }, [key, work, hasMatch]);

  const path = useMemo(() => {
    if (!current) return null;
    if (remote && rows) return resolveRow(rows, current.subtitle)?.path ?? current.subtitle.path;
    return current.subtitle.path;
  }, [current, remote, rows]);

  const failedFile = useMemo(() => {
    if (!change?.error || !change.subtitle) return;
    return rows ? resolveRow(rows, change.subtitle) : change.subtitle;
  }, [change, rows]);
  const selection = useMemo<SubtitleSelection | undefined>(() => {
    if (change?.error) {
      return {
        error: change.error,
        retry: failedFile ? () => void load(failedFile, !!change.manual) : undefined,
        dismiss: () => setAttempt(previous => previous === change ? { key } : previous),
      };
    }
    const pendingPath = change?.subtitle?.path ?? (!current && !change ? media?.matchedSubtitle?.path : undefined);
    return pendingPath ? { pendingPath } : undefined;
  }, [change, current, key, load, media?.matchedSubtitle?.path, failedFile]);
  const error = change?.error ?? null;
  const detailSelection = useMemo<DetailSubtitleSelection | undefined>(() => {
    if (!detailId) return;
    if (detailId !== workId) return feedback?.id === detailId ? feedback : undefined;
    const failed = error && failedFile ? failedRow(failedFile, error) : undefined;
    return { path, pendingPath: selection?.pendingPath, failed };
  }, [detailId, workId, feedback, path, selection?.pendingPath, error, failedFile]);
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
    detailSelection,
    feedback: detailId === workId ? error : feedback?.id === detailId ? feedback?.text ?? null : null,
    select,
    selectForDetail,
  };
}
