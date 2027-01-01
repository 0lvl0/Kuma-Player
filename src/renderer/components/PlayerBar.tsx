import { kikoeruImageUrl } from "../../shared/kikoeruProvider";
import {
  CaretUp,
  ClosedCaptioning,
  MusicNotesSimple,
  Playlist,
  SpeakerHigh,
  SpeakerSlash,
} from "@phosphor-icons/react";
import { type MouseEvent, type PointerEvent as ReactPointerEvent, type RefObject, useCallback, useContext, useEffect, useRef, useState } from "react";

import { channels } from "../../main/ipc/channels";
import type { LibraryMediaItem } from "../../shared/types";
import type { PlaybackPlan } from "../../shared/playbackRuntime";
import { api } from "../api/client";
import type { QueueActions } from "../hooks/usePlaybackSession";
import { usePlaybackScrub } from "../hooks/usePlaybackScrub";
import { registerUpdatePlayback } from "../hooks/updatePlayback";
import { SleepTimerContext } from "../hooks/useSleepTimer";
import type { NowPlayingQueue } from "../hooks/useNowPlayingQueue";
import { defaultPlaybackSeekSeconds } from "../playbackPreferences";
import { interruptsPlayback, isGatewayUrl, isReconnecting, pauseStream, recentFailure, retryFailedStream, watchStream } from "../tauri/mediaRecovery";
import { MobileMini } from "../mobile/MobileMini";
import { PlayerCover } from "./CardArtwork";
import { sharedImage } from "../hooks/workImages";
import { WorkImage } from "./WorkImageTile";
import { ComicCover } from "./ComicCover";
import { audioTrackName, PlaybackQueue, PlaybackTimeline, TransportButtons, rangeFill } from "./PlaybackControls";

export type PlayerMediaType = "audio" | "video";

function isBarControl(target: EventTarget) {
  return target instanceof Element && target.closest(
    'button, input, select, textarea, a, [role="dialog"], [role="menu"], .playback-scrubber, .player-volume',
  );
}

function isPlainClick(event: MouseEvent) {
  return event.button === 0 && !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey;
}

export interface PlaybackTransportState {
  buffering?: boolean;
  reconnecting?: boolean;
  playing: boolean;
  durationSeconds: number;
  volume: number;
}

type Handoff = { positionMs: number; autoplay: boolean };

// A pause can still be saving when its decoder is replaced. Keep only the
// active players and their latest outstanding write, including across remounts.
type PlaybackSource = { key: string; active: number; latest?: symbol };
const playbackSources = new Map<string, PlaybackSource>();

function acquirePlaybackSource(key: string): PlaybackSource {
  const source = playbackSources.get(key) ?? { key, active: 0 };
  source.active++;
  playbackSources.set(key, source);
  return source;
}

function forgetIdleSource(source: PlaybackSource) {
  if (!source.active && !source.latest && playbackSources.get(source.key) === source) playbackSources.delete(source.key);
}

// A different account can reuse the same work and media identifiers.
export function invalidatePlaybackSource(rootId: number) {
  const prefix = `kikoeru:root-${rootId}:`;
  for (const key of playbackSources.keys()) if (key.startsWith(prefix)) playbackSources.delete(key);
}

// A mobile queue can return to native playback before WebView receives
// its last acknowledgement. The committed native progress takes precedence.
export function supersedeWebCheckpoint(workId: string) {
  const source = playbackSources.get(workId);
  if (!source) return;
  source.latest = undefined;
  forgetIdleSource(source);
}

export interface PlayerBarProps {
  initialVolume?: number;
  handoff?: Handoff | null;
  retryHandoff?: RefObject<Handoff | null>;
  autoplayBlocked?: RefObject<boolean>;
  playbackPlan?: PlaybackPlan;
  retryMedia?: () => void;
  audioRef: RefObject<HTMLAudioElement | null>;
  videoRef: RefObject<HTMLVideoElement | null>;
  currentMediaUrl: string | null;
  currentMediaType: PlayerMediaType | null;
  currentFilePath: string | null;
  entryKey?: string | null;
  localMove?: RefObject<{ entry: string; from: string; to: string } | null>;
  mediaId?: string;
  workId?: string | null;
  workTitle: string | null;
  coverPath: string | null;
  creator: string | null;
  trackName: string | null;
  subtitleVisible: boolean;
  onToggleSubtitle: () => void;
  onOpenNowPlaying?: () => void;
  onCloseNowPlaying?: () => void;
  hideWorkInfo?: boolean;
  /** Player display time, including uncommitted drag previews. */
  onTimeUpdate?: (currentTimeSeconds: number) => void;
  /** Decoder time and committed seeks only, including while previewing. */
  onPlaybackTime?: (seconds: number) => void;
  onComicProgress?: (workId: string, path: string, positionMs: number, durationMs: number | null) => void;
  onProgressSaved?: (workId: string, progress: number) => void;
  onPlaybackIntent?: () => void;
  onPlaybackStarted?: () => void;
  canAutoAdvance?: () => boolean;
  onStop?: () => void;
  onPrevious?: () => void;
  onNext?: () => void;
  canPrevious?: boolean;
  canNext?: boolean;
  queue?: LibraryMediaItem[];
  queueIndex?: number;
  queueActions?: QueueActions;
  detailQueue?: NowPlayingQueue;
  onPlayQueueItem?: (index: number) => void;
  onQueuedPlay?: () => void;
  onTransportStateChange?: (state: PlaybackTransportState) => void;
  onPlaybackError?: (message: string) => void;
  onPlaybackRecovered?: () => void;
  seekBackwardSeconds?: number;
  seekForwardSeconds?: number;
}

function mediaElementForType(
  type: PlayerMediaType | null,
  audioRef: RefObject<HTMLAudioElement | null>,
  videoRef: RefObject<HTMLVideoElement | null>,
): HTMLMediaElement | null {
  if (type === "audio") return audioRef.current;
  if (type === "video") return videoRef.current;
  return null;
}

function oppositeMediaType(type: PlayerMediaType | null): PlayerMediaType | null {
  if (type === "audio") return "video";
  if (type === "video") return "audio";
  return null;
}

// MediaError 常量（MEDIA_ERR_ABORTED=1, NETWORK=2, DECODE=3, SRC_NOT_SUPPORTED=4）；
// 用数值避免 jsdom 等测试环境缺少 MediaError 全局。
function describeMediaError(element: HTMLMediaElement): string {
  const code = element.error?.code;
  if (code === 4 && recentFailure(element)) {
    return "媒体服务暂时没有响应，请检查连接后重试。";
  }
  if (code === 4) {
    return "无法播放：文件可能已被移动、删除，或格式不受支持。";
  }
  if (code === 2) {
    return "无法播放：读取文件失败，请检查网络磁盘或 NAS 是否在线。";
  }
  if (code === 3) {
    return "无法播放：文件解码失败，可能已损坏。";
  }
  return "无法播放该文件。";
}

/** play() 被拒绝时只上报真正的格式/源错误；AbortError/未授权自动播放等属正常流程。 */
export function describePlayRejection(error: unknown): string | null {
  if (typeof DOMException !== "undefined" && error instanceof DOMException && error.name === "NotSupportedError") {
    return "无法播放：文件可能已被移动、删除，或格式不受支持。";
  }
  return null;
}

export function PlayerBar({
  initialVolume = 1,
  handoff,
  retryHandoff,
  autoplayBlocked,
  playbackPlan,
  retryMedia,
  audioRef,
  videoRef,
  currentMediaUrl,
  currentMediaType,
  currentFilePath,
  entryKey,
  localMove,
  mediaId,
  workId,
  workTitle,
  coverPath,
  creator,
  trackName,
  subtitleVisible,
  onToggleSubtitle,
  onOpenNowPlaying,
  onCloseNowPlaying,
  hideWorkInfo = false,
  onTimeUpdate,
  onPlaybackTime,
  onComicProgress,
  onProgressSaved,
  onPlaybackIntent,
  onPlaybackStarted,
  canAutoAdvance,
  onStop: stopPlayback,
  onPrevious,
  onNext,
  canPrevious = false,
  canNext = false,
  queue = [],
  queueIndex = -1,
  queueActions,
  detailQueue,
  onPlayQueueItem,
  onQueuedPlay,
  onTransportStateChange,
  onPlaybackError,
  onPlaybackRecovered,
  seekBackwardSeconds = defaultPlaybackSeekSeconds,
  seekForwardSeconds = defaultPlaybackSeekSeconds,
}: PlayerBarProps) {
  const [running, setPlaying] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);
  const playing = running || reconnecting;
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [volume, setVolume] = useState(initialVolume);
  const volumeRef = useRef(initialVolume);
  const lastAudibleVolumeRef = useRef(1);
  const currentTimeRef = useRef(0);
  const onTimeUpdateRef = useRef(onTimeUpdate);
  onTimeUpdateRef.current = onTimeUpdate;
  const playbackTimeRef = useRef(onPlaybackTime);
  playbackTimeRef.current = onPlaybackTime;
  const restartPathRef = useRef<string | null>(null);
  const mediaIdentityRef = useRef<string | null>(null);
  const webResume = useRef<(Handoff & { source: Handoff }) | null>(null);
  const localResume = useRef<(Handoff & { entry: string; path: string }) | null>(null);
  const saveTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const playbackIntent = useRef(onPlaybackIntent);
  playbackIntent.current = onPlaybackIntent;
  const started = useRef(onPlaybackStarted);
  started.current = onPlaybackStarted;
  const queuedPlay = useRef(onQueuedPlay);
  queuedPlay.current = onQueuedPlay;
  const activePlaybackRef = useRef<{
    element: HTMLMediaElement;
    source: PlaybackSource;
    filePath: string | null;
    restoring: boolean;
    canSave: boolean;
    checkpoint?: {
      filePath: string; positionMs: number; durationMs: number | null; relativePath: string | null;
      writing: Promise<boolean>; retryOnFailure?: boolean;
    };
    pending?: () => void;
    confirm: () => void;
    fail: (message: string) => void;
  } | null>(null);
  const loadRequestRef = useRef(0);
  // Headphones may disappear before a URL exists, or before a native track
  // hands off to WebView. No element can receive pause() during that gap.
  const localBlock = useRef(false);
  const holdAutoplay = autoplayBlocked ?? localBlock;
  useEffect(() => {
    holdAutoplay.current = false;
    if (!currentMediaType) return;
    const suspend = (event: Event) => {
      if (interruptsPlayback(event)) holdAutoplay.current = true;
    };
    window.addEventListener("kuma:audio-session", suspend);
    return () => window.removeEventListener("kuma:audio-session", suspend);
  }, [currentMediaType, currentFilePath, workId, holdAutoplay]);
  const [openPopover, setOpenPopover] = useState<"volume" | "queue" | null>(null);
  const hasMedia = Boolean(currentMediaType && currentMediaUrl);
  const sleep = useContext(SleepTimerContext);
  const finishWebTrack = sleep?.finishWebTrack;
  // Native element looping suppresses the ended event needed by a one-shot timer.
  const repeatCurrent = !sleep?.timer?.track && (playbackPlan?.loopCurrent ?? (queueActions?.repeatMode === "one"
    || (queueActions?.repeatMode === "all" && queue.length === 1)));
  const repeatNextPath = queueActions?.repeatMode === "all" && queue.length > 1
    ? queue[(queueIndex + 1) % queue.length].path : null;
  const advance = useRef<(() => void) | null>(null);
  // Updating a plan must not rebind the media clock during an in-flight seek.
  advance.current = playbackPlan && onPlayQueueItem ? () => {
    const next = playbackPlan.advanceIndex;
    if (next === null || !queue[next]) return;
    restartPathRef.current = playbackPlan.restartOnAdvance ? queue[next].path : null;
    onPlayQueueItem(next);
  } : null;
  const volumeOpen = openPopover === "volume";
  const queueOpen = !detailQueue && openPopover === "queue";
  const queueVisible = detailQueue?.visible ?? queueOpen;
  const emptyQueueOpen = queueOpen && !queue.length;
  const extraRef = useRef<HTMLDivElement>(null);
  const volumeTriggerRef = useRef<HTMLButtonElement>(null);
  const volumeButtonRef = useRef<HTMLButtonElement>(null);
  const volumeSliderRef = useRef<HTMLInputElement>(null);
  const queueTriggerRef = useRef<HTMLButtonElement>(null);
  const barAction = currentMediaType && (hideWorkInfo ? onCloseNowPlaying : onOpenNowPlaying);
  const barPress = useRef<{ id: number; x: number; y: number; blocked: boolean } | null>(null);

  // A press on a control released over blank space can produce a click on their
  // common ancestor. Record the origin before outside-click dismissal runs.
  function startBarPress(event: ReactPointerEvent<HTMLElement>) {
    barPress.current = {
      id: event.pointerId, x: event.clientX, y: event.clientY,
      blocked: !barAction || !!openPopover || event.isPrimary === false
        || !isPlainClick(event) || !!isBarControl(event.target)
        || (hideWorkInfo && !!event.currentTarget.closest(".app-shell")?.querySelector(".now-playing-subtitle-popover")),
    };
  }

  function checkBarPress(event: ReactPointerEvent<HTMLElement>) {
    const press = barPress.current;
    if (!press || press.blocked) return;
    if (press.id !== event.pointerId || Math.hypot(event.clientX - press.x, event.clientY - press.y) > 6
      || (event.type === "pointerup" && isBarControl(event.target))) {
      press.blocked = true;
    }
  }

  function cancelBarPress() {
    if (barPress.current) barPress.current.blocked = true;
  }

  function toggleFromBar(event: MouseEvent<HTMLElement>) {
    const press = barPress.current;
    barPress.current = null;
    if (event.defaultPrevented || !isPlainClick(event) || isBarControl(event.target)) return;
    if (openPopover) {
      setOpenPopover(null);
      return;
    }
    if (press?.blocked || (!press && event.detail > 0) || event.detail > 1) return;
    barAction?.();
  }

  useEffect(() => {
    if (!openPopover) return;
    if (emptyQueueOpen) {
      extraRef.current?.querySelector<HTMLElement>('[role="dialog"]')?.focus({ preventScroll: true });
    }
    const dismissOutside = (event: PointerEvent | FocusEvent) => {
      if (event.target instanceof Node && !extraRef.current?.contains(event.target)) {
        setOpenPopover(null);
      }
    };
    const dismissOnEscape = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.key !== "Escape") return;
      event.preventDefault();
      setOpenPopover(null);
      const trigger = openPopover === "volume" ? volumeTriggerRef : queueTriggerRef;
      trigger.current?.focus({ preventScroll: true });
    };
    document.addEventListener("pointerdown", dismissOutside);
    document.addEventListener("focusin", dismissOutside);
    // Close the foreground player menu before the playback page handles Escape.
    document.addEventListener("keydown", dismissOnEscape, true);
    return () => {
      document.removeEventListener("pointerdown", dismissOutside);
      document.removeEventListener("focusin", dismissOutside);
      document.removeEventListener("keydown", dismissOnEscape, true);
    };
  }, [openPopover, emptyQueueOpen]);

  useEffect(() => {
    if (!volumeOpen) return;
    volumeSliderRef.current?.focus({ preventScroll: true });
    if (typeof window.matchMedia !== "function") return;
    const compactLayout = window.matchMedia("(max-width: 1000px)");
    const handleLayoutChange = () => {
      if (!compactLayout.matches) {
        setOpenPopover(null);
        if (document.activeElement === volumeTriggerRef.current) {
          volumeButtonRef.current?.focus({ preventScroll: true });
        }
      }
    };
    compactLayout.addEventListener("change", handleLayoutChange);
    return () => compactLayout.removeEventListener("change", handleLayoutChange);
  }, [volumeOpen]);

  const getActiveMediaElement = useCallback(
    () => mediaElementForType(currentMediaType, audioRef, videoRef),
    [audioRef, currentMediaType, videoRef],
  );

  // Ignore brief decoder stalls and metadata-only network delays while paused.
  // One timer per source, independent of the playback clock and UI layout.
  const [waiting, setBuffering] = useState(false);
  const buffering = waiting || reconnecting;
  useEffect(() => {
    setBuffering(false);
    const element = getActiveMediaElement();
    if (!element || !currentMediaUrl) return;
    let timeout: number | undefined;
    const clear = () => {
      window.clearTimeout(timeout);
      timeout = undefined;
      setBuffering(false);
    };
    const delayed = () => {
      if (timeout !== undefined) return;
      timeout = window.setTimeout(() => {
        timeout = undefined;
        setBuffering(!element.paused && !element.ended && (element.seeking || element.readyState < 3));
      }, 500);
    };
    const start = ["play", "waiting", "seeking", "stalled"];
    const end = ["pause", "canplay", "playing", "error", "ended", "emptied"];
    for (const event of start) element.addEventListener(event, delayed);
    for (const event of end) element.addEventListener(event, clear);
    const seeked = () => element.readyState >= 3 ? clear() : delayed();
    element.addEventListener("seeked", seeked);
    return () => {
      window.clearTimeout(timeout);
      for (const event of start) element.removeEventListener(event, delayed);
      for (const event of end) element.removeEventListener(event, clear);
      element.removeEventListener("seeked", seeked);
    };
  }, [currentMediaUrl, getActiveMediaElement]);

  const getInactiveMediaElement = useCallback(
    () => mediaElementForType(oppositeMediaType(currentMediaType), audioRef, videoRef),
    [audioRef, currentMediaType, videoRef],
  );

  const publishScrub = useCallback((seconds: number, committed: boolean) => {
    if (committed) {
      playbackIntent.current?.();
      currentTimeRef.current = seconds;
      if (activePlaybackRef.current) {
        activePlaybackRef.current.restoring = false;
        activePlaybackRef.current.canSave = true;
      }
      playbackTimeRef.current?.(seconds);
    }
    setCurrentTime(seconds);
    onTimeUpdateRef.current?.(seconds);
  }, []);
  const scrub = usePlaybackScrub(currentMediaUrl, currentFilePath, getActiveMediaElement, publishScrub);

  // A manifest can rename the playing file without changing its decoder.
  // Passive cleanup saves the outgoing track before the next name is installed.
  const checkpointName = useRef(trackName);
  const pendingWrites = useRef(new Set<Promise<boolean>>());
  const pausingForUpdate = useRef<HTMLMediaElement | null>(null);
  const onStop = stopPlayback && (() => {
    // An explicit stop is the last chance to save a paused track. A pending
    // pause write could still fail after the transport has gone away.
    const active = activePlaybackRef.current;
    if (active?.element.paused && active.checkpoint && pendingWrites.current.has(active.checkpoint.writing)) {
      active.checkpoint = undefined;
    }
    stopPlayback();
  });
  useEffect(() => { checkpointName.current = trackName; }, [trackName]);
  const persistPlaybackState = useCallback((element: HTMLMediaElement, filePath: string | null, reason?: "final" | "update") => {
    // Restoring an existing position can itself emit seeked on a paused
    // element. It must not create a new entry in Recently Played.
    const active = activePlaybackRef.current;
    if (!active?.canSave || active.element !== element || active.pending) return;
    const source = active.source;
    if (playbackSources.get(source.key) !== source) return;
    if (!filePath || !Number.isFinite(element.currentTime) || element.currentTime < 0) return;
    // Stopping during restore must not replace the saved position with the initial zero.
    if (element.currentTime === 0 && (element.error || activePlaybackRef.current?.restoring)) return;
    const durationMs = Number.isFinite(element.duration) && element.duration >= 0
      ? Math.floor(element.duration * 1000)
      : null;
    const positionMs = Math.floor(element.currentTime * 1000);
    const move = localMove?.current;
    if (move && move.entry === entryKey && move.from === filePath) filePath = move.to;
    const relativePath = workId?.startsWith("kikoeru:") ? checkpointName.current : null;
    // Natural completion can deliver pause, ended and source cleanup in order.
    // Share only the last pending or successful write for this exact playback.
    const last = active.checkpoint;
    if (reason !== "update" && last?.positionMs === positionMs && last.durationMs === durationMs &&
      last.relativePath === relativePath && (last.filePath === filePath || !pendingWrites.current.has(last.writing))) {
      if (reason === "final") last.retryOnFailure = true;
      return last.writing;
    }
    if (workId?.startsWith("voice-comic:")) onComicProgress?.(workId, filePath, positionMs, durationMs);
    const payload = {
      filePath, positionMs, durationMs,
      ...(relativePath ? {
        workId, relativePath,
        ...(window.dlsitePlayer?.isTauri && mediaId ? { mediaId, type: currentMediaType } : {}),
      } : {}),
    };
    const attempt = Symbol();
    source.latest = attempt;
    const latest = () => source.latest === attempt && playbackSources.get(source.key) === source;
    const save = async () => {
      try {
        return await api.invoke<{ ok: boolean; progress?: number }>(channels.playbackSaveState, payload);
      } catch {
        // App shutdown can tear down IPC before the media element unmounts.
        return null;
      }
    };
    const writing = save().then(async result => {
      // A final event shared an unfinished pause write. If it failed, retry
      // its snapshot once, without reading the next track's name or clock.
      if (!result?.ok && reason !== "update" && active.checkpoint?.retryOnFailure && latest()) result = await save();
      // A final event can also run between this response and promise cleanup.
      if (!result?.ok && active.checkpoint?.writing === writing) active.checkpoint = undefined;
      if (workId && latest() && result?.ok && typeof result.progress === "number") onProgressSaved?.(workId, result.progress);
      return result?.ok === true;
    }).catch(() => false);
    const pending = pendingWrites.current;
    pending.add(writing);
    active.checkpoint = { filePath, positionMs, durationMs, relativePath, writing };
    void writing.then(() => {
      pending.delete(writing);
      if (source.latest === attempt) source.latest = undefined;
      forgetIdleSource(source);
    });
    return writing;
  }, [onProgressSaved, onComicProgress, workId, mediaId, currentMediaType, localMove, entryKey]);

  useEffect(() => registerUpdatePlayback(async () => {
    const active = activePlaybackRef.current;
    const el = active?.element;
    const wasPlaying = el && !el.ended && (!el.paused || isReconnecting(el));
    const resume = () => {
      if (!el || pausingForUpdate.current !== el) return;
      pausingForUpdate.current = null;
      if (active !== activePlaybackRef.current || !wasPlaying || !el.paused || el.ended || holdAutoplay.current) return;
      if (!retryFailedStream(el)) void Promise.resolve(el.play()).catch(() => {});
    };
    try {
      pausingForUpdate.current = el ?? null;
      if (el) pauseStream(el);
      // Finish older checkpoints first so a slow write cannot replace the
      // final position. Held queue items have no playback history to create.
      const previous = pendingWrites.current.size ? await Promise.all(pendingWrites.current) : [];
      let saved = !previous.includes(false);
      if (active && active === activePlaybackRef.current && active.canSave && !active.pending) {
        const position = active.element.currentTime;
        saved = await persistPlaybackState(active.element, active.filePath, "update") === true;
        if (position !== active.element.currentTime) throw new Error("播放位置已改变，请重试。");
      }
      if (!saved) throw new Error("未能保存播放进度，已取消安装。请稍后重试。");
      if (active !== activePlaybackRef.current || (el && !el.paused && !el.ended)) {
        throw new Error("播放状态已改变，请重试。");
      }
      return resume;
    } catch (error) {
      resume();
      throw error;
    }
  }), [holdAutoplay, persistPlaybackState]);

  const persistActivePlaybackState = useCallback((element: HTMLMediaElement, reason?: "final") => {
    const activePlayback = activePlaybackRef.current;
    if (!activePlayback || activePlayback.element !== element) return;
    persistPlaybackState(element, activePlayback.filePath, reason);
  }, [persistPlaybackState]);

  useEffect(() => {
    const el = getActiveMediaElement();
    if (!el) return;
    // Native looping keeps the media, playback rate and subtitle timeline in sync.
    el.loop = repeatCurrent;
    const onPlay = () => {
      // An interrupted stream can deliver its queued play event after it paused.
      if (el.paused) return;
      holdAutoplay.current = false;
      getInactiveMediaElement()?.pause();
      setPlaying(true);
    };
    const onPause = () => {
      setPlaying(false);
      if (pausingForUpdate.current !== el) persistActivePlaybackState(el);
    };
    const handleTimeUpdate = (event: Event) => {
      if (document.hidden && event.type === "visibilitychange") {
        persistActivePlaybackState(el);
      }
      // load() and a failed decoder can both publish a spurious timeupdate at
      // zero while the original position is still needed to recover the track.
      if (el.currentTime === 0 && (el.error || activePlaybackRef.current?.restoring)) return;
      const sought = event.type === "seeked";
      if (scrub && !scrub.acceptsTime(el, sought)) return;
      currentTimeRef.current = el.currentTime;
      playbackTimeRef.current?.(el.currentTime);
      // Hidden windows still need transport checkpoints and the floating subtitle
      // track. The invisible scrubber can catch up once when the window returns.
      if (!scrub?.previewing) {
        if (!document.hidden || sought) setCurrentTime(el.currentTime);
        if (!document.hidden || subtitleVisible || sought) onTimeUpdate?.(el.currentTime);
      }
      // A paused scrub has no subsequent timer or pause event to save it.
      if (sought && el.paused && !el.ended && !activePlaybackRef.current?.restoring) {
        persistActivePlaybackState(el);
      }
    };
    const onDurationChange = () => setDuration(Number.isFinite(el.duration) ? el.duration : 0);
    const onVolumeChange = () => {
      volumeRef.current = el.volume;
      if (el.volume > 0) lastAudibleVolumeRef.current = el.volume;
      setVolume(el.volume);
    };
    const onEnded = () => {
      if (el.loop) return;
      if (window.dlsitePlayer?.planPlayback && (!el.ended || activePlaybackRef.current?.element !== el)) return;
      setPlaying(false);
      persistActivePlaybackState(el, "final");
      if (finishWebTrack?.() || canAutoAdvance?.() === false) return;
      if (advance.current) {
        advance.current();
      } else if (canNext && onNext) {
        restartPathRef.current = repeatNextPath;
        onNext();
      }
    };
    const onError = () => {
      setPlaying(false);
      const active = activePlaybackRef.current;
      if (active?.element === el) active.fail(describeMediaError(el));
      else onPlaybackError?.(describeMediaError(el));
    };
    const onPlaying = () => {
      setPlaying(!el.paused && !el.error);
      if (!el.error) activePlaybackRef.current?.confirm();
      onPlaybackRecovered?.();
    };
    el.addEventListener("play", onPlay);
    el.addEventListener("playing", onPlaying);
    el.addEventListener("kuma:stream-advanced", onPlaying);
    el.addEventListener("pause", onPause);
    el.addEventListener("timeupdate", handleTimeUpdate);
    document.addEventListener("visibilitychange", handleTimeUpdate);
    el.addEventListener("seeked", handleTimeUpdate);
    el.addEventListener("durationchange", onDurationChange);
    el.addEventListener("volumechange", onVolumeChange);
    el.addEventListener("ended", onEnded);
    el.addEventListener("error", onError);
    // The visible video can begin from its native controls before this effect
    // subscribes. Initialize from the real element so the bottom bar does not
    // miss that first `play` event and show the opposite state.
    setPlaying(!el.paused && !el.error);
    if (!scrub || scrub.acceptsTime(el, false)) {
      currentTimeRef.current = el.currentTime;
      if (!scrub?.previewing) setCurrentTime(el.currentTime);
    }
    if (Number.isFinite(el.duration)) setDuration(el.duration);
    // A newly mounted media element starts at full volume and 1×. The loader
    // applies our session preferences before playback, then native events take over.
    return () => {
      el.loop = false;
      el.removeEventListener("play", onPlay);
      el.removeEventListener("playing", onPlaying);
      el.removeEventListener("kuma:stream-advanced", onPlaying);
      el.removeEventListener("pause", onPause);
      el.removeEventListener("timeupdate", handleTimeUpdate);
      document.removeEventListener("visibilitychange", handleTimeUpdate);
      el.removeEventListener("seeked", handleTimeUpdate);
      el.removeEventListener("durationchange", onDurationChange);
      el.removeEventListener("volumechange", onVolumeChange);
      el.removeEventListener("ended", onEnded);
      el.removeEventListener("error", onError);
    };
  }, [canAutoAdvance, canNext, currentMediaUrl, finishWebTrack, getActiveMediaElement, getInactiveMediaElement, onNext, onPlaybackError, onPlaybackRecovered, onTimeUpdate, persistActivePlaybackState, repeatCurrent, repeatNextPath, scrub, subtitleVisible]);

  useEffect(() => {
    // One native handoff can outlive several signed URLs, including the
    // interval without a URL while the gateway resolves a replacement.
    if (webResume.current?.source !== handoff) webResume.current = null;
    const local = localResume.current;
    const resume = webResume.current ?? handoff ?? (local && local.path === currentFilePath && local.entry === entryKey ? local : null);
    if (currentMediaUrl || local?.entry !== entryKey || local?.path !== currentFilePath) localResume.current = null;
    const requestId = ++loadRequestRef.current;
    const mediaIdentity = currentMediaType && currentMediaUrl
      ? JSON.stringify([currentMediaType, entryKey, currentFilePath ?? currentMediaUrl])
      : null;
    const restoresInMemoryPosition = mediaIdentity !== null && mediaIdentity === mediaIdentityRef.current;
    const inMemoryPositionSeconds = restoresInMemoryPosition ? currentTimeRef.current : 0;

    if (!restoresInMemoryPosition) {
      currentTimeRef.current = 0;
      setCurrentTime(0);
      if (mediaIdentityRef.current || handoff) {
        onTimeUpdateRef.current?.(0);
        playbackTimeRef.current?.(0);
      }
      setDuration(0);
    } else {
      setCurrentTime(inMemoryPositionSeconds);
    }
    setPlaying(false);
    audioRef.current?.pause();
    videoRef.current?.pause();

    const el = getActiveMediaElement();
    activePlaybackRef.current = null;
    // The previous effect saved the outgoing position. Drop its decoder and
    // outstanding range requests while WebKit is loading a video.
    const audio = audioRef.current;
    if ((!currentMediaType || ((!currentMediaUrl || currentMediaType === "video") && window.dlsitePlayer?.isTauri === true))
      && audio?.hasAttribute("src")) {
      audio.removeAttribute("src");
      audio.load();
    }
    if (!currentMediaType) {
      restartPathRef.current = null;
      mediaIdentityRef.current = null;
      return;
    }
    if (!el || !currentMediaUrl) return;
    mediaIdentityRef.current = mediaIdentity;
    // An automatic repeat starts at zero, even if a previous pass was skipped partway.
    // Wait for the next URL to resolve before consuming the request.
    const fromStart = restartPathRef.current !== null && restartPathRef.current === currentFilePath;
    restartPathRef.current = null;

    // 先切断旧媒体，再异步恢复新媒体进度，避免等待 IPC 时继续播放上一项。
    el.volume = volumeRef.current;
    el.defaultPlaybackRate = 1;
    el.src = currentMediaUrl;
    el.load();
    el.playbackRate = 1;
    let disposed = false;
    let confirmed = false;
    const onStarted = started.current;
    const source = acquirePlaybackSource(workId ?? `file:${currentFilePath ?? currentMediaUrl}`);
    const activePlayback = { element: el, source, filePath: currentFilePath, restoring: true, pending: queuedPlay.current, canSave: false,
      fail(message: string) {
        if (disposed || isReconnecting(el)) return;
        onPlaybackError?.(message);
      },
      confirm() {
        if (disposed || confirmed || el.error) return;
        confirmed = true;
        activePlayback.canSave = true;
        activePlayback.pending?.();
        activePlayback.pending = undefined;
        onStarted?.();
      },
    };
    activePlaybackRef.current = activePlayback;

    // This file can still be current after the listener has taken control.
    // A late history read must neither seek nor start it a second time.
    let manual = false;
    const takeControl = (event: Event) => {
      manual = true;
      if (event.type === "play") activePlayback.restoring = false;
    };
    el.addEventListener("kuma:user-pause", takeControl);
    el.addEventListener("play", takeControl);
    const stopTracking = () => {
      el.removeEventListener("kuma:user-pause", takeControl);
      el.removeEventListener("play", takeControl);
    };
    let removeLoadedListener: (() => void) | null = null;
    let stopWatching: (() => void) | undefined;
    let attempt = 0;

    // Snapshot before load() can clear the clock. A gateway reload can
    // itself fail before metadata arrives on a renewed URL.
    const checkpointForReload = (autoplay: boolean) => {
      const position = Number.isFinite(el.currentTime) && el.currentTime > 0 ? el.currentTime : currentTimeRef.current;
      const positionMs = Math.floor(position * 1000);
      if (handoff) webResume.current = { source: handoff, positionMs, autoplay };
      return positionMs;
    };

    void (async () => {
      let restoredPositionMs = resume?.positionMs ?? Math.floor(inMemoryPositionSeconds * 1000);
      let readingHistory = true;
      const applyRestoredPosition = () => {
        if (disposed || requestId !== loadRequestRef.current || !activePlayback.restoring) return;
        // WebKit can publish metadata before the duration of a remote stream.
        if (restoredPositionMs > 0 && (!Number.isFinite(el.duration) || el.duration <= 0)) return;
        activePlayback.restoring = false;
        removeLoadedListener?.();
        if (restoredPositionMs > 0) {
          const restoredSeconds = Math.min(restoredPositionMs / 1000, Math.max(0, el.duration - 0.25));
          el.currentTime = restoredSeconds;
          currentTimeRef.current = restoredSeconds;
          playbackTimeRef.current?.(restoredSeconds);
          if (!scrub?.previewing) {
            setCurrentTime(restoredSeconds);
            onTimeUpdateRef.current?.(restoredSeconds);
          }
        }
        // The preceding local decoder already played this selection. A
        // paused replacement can accept queue edits without starting audio.
        if (local && local === resume && !local.autoplay) onStarted?.();
      };
      const play = () => {
        const current = ++attempt;
        void Promise.resolve(el.play()).then(() => {
          if (!disposed && current === attempt) {
            activePlayback.confirm();
            setPlaying(!el.paused && !el.error);
          }
        }).catch((error) => {
          if (disposed || current !== attempt || requestId !== loadRequestRef.current) return;
          const message = describePlayRejection(error);
          if (message) activePlayback.fail(recentFailure(el) ? describeMediaError(el) : message);
        });
      };
      const restore = () => {
        removeLoadedListener?.();
        el.addEventListener("loadedmetadata", applyRestoredPosition, { once: true });
        el.addEventListener("durationchange", applyRestoredPosition);
        removeLoadedListener = () => {
          el.removeEventListener("loadedmetadata", applyRestoredPosition);
          el.removeEventListener("durationchange", applyRestoredPosition);
        };
        if (el.readyState >= HTMLMediaElement.HAVE_METADATA) applyRestoredPosition();
      };
      // A queued track can fail before its first native playing event. The
      // handoff already includes any play or pause requested in the meantime.
      const retry = !!handoff && retryHandoff?.current === handoff;
      if (retry) retryHandoff.current = null;
      const autoplay = !holdAutoplay.current && (retry || (resume?.autoplay ?? !activePlayback.pending));
      if (isGatewayUrl(currentMediaUrl)) {
        stopWatching = watchStream(el, () => {
          if (disposed || readingHistory || requestId !== loadRequestRef.current || scrub?.previewing) return false;
          if (!activePlayback.restoring) restoredPositionMs = checkpointForReload(true);
          activePlayback.restoring = true;
          removeLoadedListener?.();
          el.load();
          restore();
          play();
          return true;
        }, () => {
          setPlaying(false);
          onPlaybackError?.("媒体连接未恢复，请检查网络后重新播放。");
        }, autoplay, busy => {
          setReconnecting(busy);
          if (busy) onPlaybackRecovered?.();
        }, { local: workId?.startsWith("local:") || workId?.startsWith("voice-comic:local:"),
          onUnsupported: () => onPlaybackError?.(describeMediaError(el)) });
      }
      if (!resume && !restoresInMemoryPosition && !fromStart) {
        try {
          if (currentFilePath) {
            const state = await api.invoke<{ positionMs: number; durationMs: number | null } | null>(
              channels.playbackGetState,
              currentFilePath,
            );
            const completed = state?.durationMs != null && state.durationMs > 0 && state.positionMs >= state.durationMs;
            restoredPositionMs = completed ? 0 : state?.positionMs ?? 0;
          }
        } catch {
          // ignore restore errors
        }
      }

      stopTracking();
      if (disposed || requestId !== loadRequestRef.current) return;
      readingHistory = false;
      if (activePlayback.restoring) restore();
      if (autoplay && !manual && !holdAutoplay.current && !isReconnecting(el)) play();
    })();

    return () => {
      if (handoff && !activePlayback.restoring) checkpointForReload(!el.paused);
      persistPlaybackState(el, currentFilePath, "final");
      const move = localMove?.current;
      if (move && move.entry === entryKey && move.from === currentFilePath) {
        localMove.current = null;
        if (!el.ended && (activePlayback.canSave || (local && local === resume))) {
          const positionMs = local && local === resume && activePlayback.restoring
            ? local.positionMs : checkpointForReload(!el.paused);
          localResume.current = { entry: move.entry, path: move.to, positionMs, autoplay: !el.paused };
        }
      }
      source.active--;
      forgetIdleSource(source);
      if (window.dlsitePlayer?.isMobile && window.dlsitePlayer.nativeAudio && !el.isConnected && el.hasAttribute("src")) {
        el.pause();
        el.removeAttribute("src");
        el.load();
      }
      if (activePlaybackRef.current?.element === el) {
        activePlaybackRef.current = null;
      }
      disposed = true;
      stopTracking();
      stopWatching?.();
      removeLoadedListener?.();
    };
  }, [audioRef, currentFilePath, currentMediaType, currentMediaUrl, entryKey, getActiveMediaElement, handoff, localMove, onPlaybackError, onPlaybackRecovered, persistPlaybackState, retryHandoff, scrub, videoRef, workId]);

  // Docking keeps the video playing, so there may be no pause or checkpoint yet.
  useEffect(() => {
    const active = activePlaybackRef.current;
    if (!hideWorkInfo && workId?.startsWith("voice-comic:") && active && !active.restoring) {
      persistPlaybackState(active.element, active.filePath);
    }
  }, [hideWorkInfo, persistPlaybackState, workId]);

  useEffect(() => {
    onTransportStateChange?.({
      ...(buffering && { buffering }),
      ...(reconnecting && { reconnecting }),
      playing,
      durationSeconds: duration,
      volume,
    });
  }, [buffering, reconnecting, duration, onTransportStateChange, playing, volume]);

  useEffect(() => {
    if (saveTimerRef.current) clearInterval(saveTimerRef.current);
    if (!currentFilePath || !currentMediaType) return;
    saveTimerRef.current = setInterval(() => {
      const activePlayback = activePlaybackRef.current;
      if (!activePlayback || activePlayback.element.paused) return;
      persistPlaybackState(activePlayback.element, activePlayback.filePath);
    }, 5000);
    return () => {
      if (saveTimerRef.current) clearInterval(saveTimerRef.current);
    };
  }, [currentFilePath, currentMediaType, persistPlaybackState]);

  const togglePlay = useCallback(() => {
    onPlaybackIntent?.();
    if (retryMedia) return retryMedia();
    const el = getActiveMediaElement();
    if (!el) return;
    if (isReconnecting(el)) return pauseStream(el);
    if (retryFailedStream(el)) return;
    if (el.paused) {
      getInactiveMediaElement()?.pause();
      const active = activePlaybackRef.current;
      void Promise.resolve(el.play()).then(() => active?.confirm()).catch((error) => {
        if (activePlaybackRef.current !== active || isReconnecting(el)) return;
        const message = describePlayRejection(error);
        if (message) active?.fail(message);
      });
    } else {
      pauseStream(el);
    }
  }, [getActiveMediaElement, getInactiveMediaElement, onPlaybackError, onPlaybackIntent, retryMedia]);

  // Global Space play/pause. Buttons, links and form controls keep their native
  // Space activation, so this handler only fires for non-interactive targets.
  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented
        || event.isComposing
        || event.altKey
        || event.ctrlKey
        || event.metaKey
        || event.shiftKey
      ) {
        return;
      }
      if (event.key !== " " && event.code !== "Space") return;
      const target = event.target;
      if (
        target instanceof Element
        && target.closest(
          "input, select, textarea, button, a, [contenteditable]:not([contenteditable='false']), "
          + "[role='slider'], [role='textbox'], [role='spinbutton'], [role='combobox'], [role='dialog'], [role='alertdialog']",
        )
      ) {
        return;
      }
      if (!currentMediaUrl || !getActiveMediaElement()) return;
      event.preventDefault();
      if (!event.repeat) togglePlay();
    };
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [currentMediaUrl, getActiveMediaElement, togglePlay]);

  const seek = useCallback(
    (offset: number) => {
      const el = getActiveMediaElement();
      if (!el) return;
      const durationLimit = Number.isFinite(el.duration) && el.duration > 0
        ? el.duration
        : Math.max(0, el.currentTime + offset);
      const nextTime = Math.max(0, Math.min(durationLimit, el.currentTime + offset));
      if (scrub) return scrub.seek(nextTime);
      if (activePlaybackRef.current) activePlaybackRef.current.canSave = true;
      el.currentTime = nextTime;
      currentTimeRef.current = nextTime;
      setCurrentTime(nextTime);
      onTimeUpdateRef.current?.(nextTime);
      playbackTimeRef.current?.(nextTime);
    },
    [getActiveMediaElement, scrub],
  );

  const applyVolume = useCallback((nextVolume: number) => {
    const normalizedVolume = Number.isFinite(nextVolume)
      ? Math.min(1, Math.max(0, nextVolume))
      : 1;
    if (normalizedVolume > 0) lastAudibleVolumeRef.current = normalizedVolume;
    setVolume(normalizedVolume);
    volumeRef.current = normalizedVolume;
    const el = getActiveMediaElement();
    if (el) el.volume = normalizedVolume;
  }, [getActiveMediaElement]);

  const handleVolumeChange = useCallback(
    (e: React.ChangeEvent<HTMLInputElement>) => applyVolume(parseFloat(e.target.value)),
    [applyVolume],
  );

  const toggleMute = useCallback(() => {
    if (volume > 0) {
      lastAudibleVolumeRef.current = volume;
      applyVolume(0);
      return;
    }
    applyVolume(lastAudibleVolumeRef.current > 0 ? lastAudibleVolumeRef.current : 1);
  }, [applyVolume, volume]);

  const handleSeek = useCallback(
    (t: number) => {
      const el = getActiveMediaElement();
      if (activePlaybackRef.current) activePlaybackRef.current.canSave = true;
      if (el) el.currentTime = t;
      currentTimeRef.current = t;
      setCurrentTime(t);
      onTimeUpdateRef.current?.(t);
      playbackTimeRef.current?.(t);
    },
    [getActiveMediaElement],
  );

  if (window.dlsitePlayer?.isMobile) {
    return <MobileMini {...{ audioRef, currentMediaType, currentMediaUrl, hideWorkInfo, workId,
      workTitle, creator, trackName, coverPath, onOpenNowPlaying, canNext, onNext, onStop, playing,
      buffering, reconnecting, currentTime, togglePlay, retryMedia }} durationSeconds={duration} />;
  }

  const repeatedTitle = currentMediaType === "audio" && trackName && workTitle
    && (trackName === workTitle || audioTrackName(trackName).trim() === workTitle.trim());
  const subtitle = [creator, repeatedTitle ? null : trackName].filter(Boolean).join(" · ");

  return (
    <footer
      className="player-bar"
      data-context-menu={hasMedia ? "播放控制" : undefined}
      data-has-media={hasMedia}
      data-toggle-player={barAction && !openPopover ? (hideWorkInfo ? "collapse" : "expand") : undefined}
      hidden={!currentMediaType}
      onPointerDownCapture={startBarPress}
      onPointerMoveCapture={checkBarPress}
      onPointerUpCapture={checkBarPress}
      onPointerCancelCapture={cancelBarPress}
      onPointerLeave={cancelBarPress}
      onClick={toggleFromBar}
    >
      {/* biome-ignore lint/a11y/useMediaCaption: local audio files may not have embedded captions */}
      <audio ref={audioRef} preload="metadata" />

      {/* 左侧：封面 + 信息 */}
      <button
        aria-label="打开正在播放详情"
        aria-hidden={hideWorkInfo || undefined}
        className={`player-info${hideWorkInfo ? " player-info-hidden" : ""}`}
        disabled={hideWorkInfo || !onOpenNowPlaying}
        tabIndex={hideWorkInfo ? -1 : undefined}
        title={onOpenNowPlaying ? "打开正在播放详情" : undefined}
        onClick={() => {
          setOpenPopover(null);
          onOpenNowPlaying?.();
        }}
        type="button"
      >
        {currentMediaType === "video" && currentMediaUrl ? (
          <span aria-hidden="true" className="player-cover player-video-slot" />
        ) : workId?.startsWith("voice-comic:") && hideWorkInfo ? (
          <span aria-hidden="true" className="player-cover" />
        ) : coverPath && workId?.startsWith("voice-comic:") ? (
          <ComicCover key={coverPath} url={coverPath} title={workTitle ?? "作品"} layout="compact" fit="cover" className="player-cover" />
        ) : coverPath && sharedImage(coverPath) ? (
          <WorkImage src={coverPath} preview alt="" className="player-cover" decoding="async" />
        ) : coverPath ? (
          <PlayerCover key={coverPath} className="player-cover" url={kikoeruImageUrl(workId, coverPath)} />
        ) : (
          <span className="player-cover player-cover-placeholder">
            {/* 音符轮廓的中心在 (116, 124)，让画布中心与它重合。 */}
            <MusicNotesSimple aria-hidden="true" size={25} viewBox="-12 -4 256 256" />
          </span>
        )}
        {onOpenNowPlaying && !(currentMediaType === "video" && currentMediaUrl) &&
          <span className="player-expand" aria-hidden="true"><CaretUp size={21} weight="bold" /></span>}
        <div className="player-track-info">
          {workTitle ? (
            <span className="player-work-title" title={workTitle}>{workTitle}</span>
          ) : (
            <span className="player-track-placeholder">未选择媒体</span>
          )}
          {reconnecting || (currentFilePath && !currentMediaUrl && !retryMedia)
            ? <span className="player-track-sub" role="status">{reconnecting ? "正在重新连接…" : "正在准备播放…"}</span>
            : subtitle && <span className="player-track-sub" title={subtitle}>{subtitle}</span>}
        </div>
      </button>

      {/* 中间：控制 + 进度 */}
      <div className="player-center">
        <TransportButtons
          buffering={buffering}
          playing={playing}
          queueActions={queueActions}
          hasMedia={hasMedia}
          retryMedia={retryMedia}
          seekBackwardSeconds={seekBackwardSeconds}
          seekForwardSeconds={seekForwardSeconds}
          onSeekBy={seek}
          onTogglePlay={togglePlay}
          onStop={onStop}
          onPrevious={canPrevious ? onPrevious : undefined}
          onNext={canNext ? onNext : undefined}
        />
        <PlaybackTimeline position={currentTime} duration={hasMedia ? duration : 0} onSeek={handleSeek} scrub={scrub} />
      </div>

      {/* 右侧：设置 */}
      <div className="player-extra" ref={extraRef}>
        <div className={`player-volume ${volumeOpen ? "is-open" : ""}`}>
          <button
            aria-expanded={volumeOpen}
            aria-haspopup="dialog"
            aria-label="音量设置"
            className="player-volume-trigger"
            onClick={() => setOpenPopover((current) => current === "volume" ? null : "volume")}
            ref={volumeTriggerRef}
            title="调整音量"
            type="button"
          >
            {volume === 0
              ? <SpeakerSlash aria-hidden="true" size={20} weight="fill" />
              : <SpeakerHigh aria-hidden="true" size={20} />}
          </button>
          <div
            aria-label={volumeOpen ? "音量设置" : undefined}
            className="player-volume-panel"
            role={volumeOpen ? "dialog" : undefined}
          >
            <button
              aria-label={volume === 0 ? "取消静音" : "静音"}
              aria-pressed={volume === 0}
              className="player-volume-button"
              onClick={toggleMute}
              ref={volumeButtonRef}
              title={volume === 0 ? "恢复音量" : "静音"}
              type="button"
            >
              {volume === 0
                ? <SpeakerSlash aria-hidden="true" size={20} weight="fill" />
                : <SpeakerHigh aria-hidden="true" size={20} />}
            </button>
            <input
              aria-label="音量"
              aria-valuetext={`${Math.round(volume * 100)}%`}
              className="playback-range"
              style={rangeFill(volume)}
              title={`音量 ${Math.round(volume * 100)}%`}
              max="1"
              min="0"
              onChange={handleVolumeChange}
              ref={volumeSliderRef}
              step="0.05"
              type="range"
              value={volume}
            />
          </div>
        </div>
        <span aria-hidden="true" className="player-extra-divider" />
        {!workId?.startsWith("voice-comic:") && <>
          <button
            aria-label="桌面字幕浮窗"
            aria-pressed={subtitleVisible}
            className={subtitleVisible ? "player-icon-button active" : "player-icon-button"}
            onClick={() => {
              setOpenPopover(null);
              onToggleSubtitle();
            }}
            title={subtitleVisible ? "关闭字幕浮窗" : "打开字幕浮窗"}
            type="button"
          >
            <ClosedCaptioning aria-hidden="true" size={22} weight={subtitleVisible ? "fill" : "regular"} />
          </button>
          <span aria-hidden="true" className="player-extra-divider" />
        </>}
        <button
          aria-expanded={queueVisible}
          aria-controls={detailQueue ? "now-playing-queue" : undefined}
          aria-haspopup={detailQueue ? undefined : "dialog"}
          aria-label="播放队列"
          className={`player-icon-button ${queueVisible ? "active" : ""}`}
          onClick={(event) => {
            if (detailQueue) {
              setOpenPopover(null);
              detailQueue.toggle(event.currentTarget);
            } else {
              setOpenPopover((current) => current === "queue" ? null : "queue");
            }
          }}
          ref={queueTriggerRef}
          title={detailQueue?.expanded ? "收起播放队列" : detailQueue?.visible ? "定位当前音轨" : "播放队列"}
          type="button"
        >
          <Playlist aria-hidden="true" size={21} />
        </button>
        {queueOpen ? (
          <div className="player-queue-popover" role="dialog" tabIndex={-1} aria-label="播放队列">
            <PlaybackQueue
              queue={queue}
              queueIndex={queueIndex}
              actions={queueActions}
              paused={hasMedia && !playing}
              onPlay={onPlayQueueItem}
            />
          </div>
        ) : null}
      </div>
    </footer>
  );
}
