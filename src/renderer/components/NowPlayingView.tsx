import {
  ArrowLeft,
  ArrowsIn,
  ArrowsOut,
  CaretUp,
  ClosedCaptioning,
  ListBullets,
  SpeakerHigh,
  SpeakerSlash,
} from "@phosphor-icons/react";
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type RefObject,
} from "react";
import { displayTextForCue } from "../../main/subtitles/subtitleEngine";
import { cueSeekSeconds, subtitleParagraphs, transcriptPosition } from "../subtitleTimeline";
import type { SubtitleSelection, SubtitleTiming } from "../hooks/usePlaybackSubtitles";
import { PlaybackScrubContext } from "../hooks/usePlaybackScrub";
import { SubtitlePreview } from "./SubtitlePreview";
import { SubtitleTimingControls } from "./SubtitleTimingControls";
import { SubtitleStatus } from "./SubtitleStatus";
import { MobileNowPlaying } from "../mobile/MobilePlayer";
import { useVideoDock } from "../hooks/useVideoDock";
import type { QueueActions } from "../hooks/usePlaybackSession";
import type { NowPlayingQueue } from "../hooks/useNowPlayingQueue";
import type { LibraryMediaItem, LibrarySubtitleItem, SubtitleCue, SubtitleFontScale } from "../../shared/types";
import { defaultPlaybackSeekSeconds } from "../playbackPreferences";
import type { PlayerMediaType } from "./PlayerBar";
import { PlaybackQueue, PlaybackTimeline, TransportButtons, formatTime, rangeFill } from "./PlaybackControls";
import { NowPlayingGallery } from "./NowPlayingGallery";
import { SleepTimerButton } from "./SleepTimerButton";
import { PlayerNotice } from "./PlayerNotice";
import { OverflowTitle, PlayingTitle } from "./OverflowTitle";
import type { WorkSummary } from "./types";
import { isVoiceComicWork } from "../voiceComicAppCatalog";

const videoChromeIdleDelayMs = 3000;
const subtitleSizes = [
  { value: "small", label: "小" },
  { value: "medium", label: "中" },
  { value: "large", label: "大" },
] as const;
// Let the WebView promote the overlays only during their CSS transitions.
const videoChromeStyle = { willChange: "auto" };

export interface NowPlayingViewProps {
  onLocate?: () => void;
  nativeClock?: import("../mobile/audioClock").AudioClock;
  onPlayerPull?: (phase: "start" | "cancel" | "commit") => void;
  playbackPhase?: import("../../shared/nativeAudio").NativePhase;
  buffering?: boolean;
  reconnecting?: boolean;
  subtitlePending?: boolean;
  subtitleSelection?: SubtitleSelection;
  work: WorkSummary;
  trackName: string | null;
  cues: SubtitleCue[];
  currentTimeSeconds: number;
  durationSeconds: number;
  subtitleFontScale: SubtitleFontScale;
  subtitleTiming?: SubtitleTiming;
  availableSubtitles: LibrarySubtitleItem[];
  currentSubtitlePath: string | null;
  mediaType: PlayerMediaType | null;
  mediaUrl: string | null;
  retryMedia?: () => void;
  playbackError?: string | null;
  onDismissPlaybackError?: () => void;
  videoRef: RefObject<HTMLVideoElement | null>;
  videoDocked?: boolean;
  playing: boolean;
  volume: number;
  canPrevious: boolean;
  canNext: boolean;
  queueIndex: number;
  queueLength: number;
  queue: LibraryMediaItem[];
  queueActions?: QueueActions;
  detailQueue: NowPlayingQueue;
  onBack: () => void;
  onPrevious: () => void;
  onNext: () => void;
  onTogglePlay: () => void;
  onStop?: () => void;
  onSeekBy: (seconds: number) => void;
  onSeekTo: (seconds: number) => void;
  onVolumeChange: (volume: number) => void;
  onSubtitleFontScaleChange: (fontScale: SubtitleFontScale) => void;
  onSelectSubtitle: (subtitle: LibrarySubtitleItem) => void;
  onPlayQueueItem: (index: number) => void;
  seekBackwardSeconds?: number;
  seekForwardSeconds?: number;
}

function isPlaybackControlTarget(target: EventTarget | null): boolean {
  return target instanceof Element
    && Boolean(target.closest(
      "input, select, textarea, [contenteditable]:not([contenteditable='false']), "
      + "[role='slider'], [role='textbox'], [role='spinbutton'], [role='combobox']",
    ));
}

export function NowPlayingView(props: NowPlayingViewProps) {
  return window.dlsitePlayer?.isMobile
    ? <MobileNowPlaying key={props.work.id} {...props} />
    : <DesktopNowPlayingView {...props} />;
}

function DesktopNowPlayingView({
  onLocate,
  buffering,
  reconnecting,
  work,
  trackName,
  cues,
  currentTimeSeconds,
  durationSeconds,
  subtitleFontScale,
  subtitleTiming,
  subtitleSelection,
  subtitlePending,
  availableSubtitles,
  currentSubtitlePath,
  mediaType,
  mediaUrl,
  retryMedia,
  playbackError,
  onDismissPlaybackError,
  videoRef,
  videoDocked = false,
  playing,
  volume,
  canPrevious,
  canNext,
  queueIndex,
  queueLength,
  queue,
  queueActions,
  detailQueue,
  onBack,
  onPrevious,
  onNext,
  onTogglePlay,
  onStop,
  onSeekBy,
  onSeekTo,
  onVolumeChange,
  onSubtitleFontScaleChange,
  onSelectSubtitle,
  onPlayQueueItem,
  seekBackwardSeconds = defaultPlaybackSeekSeconds,
  seekForwardSeconds = defaultPlaybackSeekSeconds,
}: NowPlayingViewProps) {
  const anchorCueRef = useRef<HTMLParagraphElement | null>(null);
  const lyricsRef = useRef<HTMLDivElement | null>(null);
  const manualSubtitleScrollRef = useRef(false);
  const keyboardCueRef = useRef<{ button: HTMLButtonElement; leave: () => void } | null>(null);
  const subtitleFollowTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const videoStageRef = useRef<HTMLDivElement | null>(null);
  const lastAudibleVolumeRef = useRef(volume > 0 ? volume : 1);
  const videoChromeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const videoChromeVisibleRef = useRef(true);
  const videoRangePointerRef = useRef<number | null>(null);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [videoChromeVisible, setVideoChromeVisible] = useState(true);
  const [subtitleOptionsOpen, setSubtitleOptionsOpen] = useState(false);
  const { expanded: queueOpen, visible: showQueue, close: closeQueue } = detailQueue;
  const subtitleAnchorRef = useRef<HTMLDivElement>(null);
  const subtitleTriggerRef = useRef<HTMLButtonElement>(null);
  const subtitleDialogRef = useRef<HTMLDivElement>(null);
  const hasMedia = Boolean(mediaType && mediaUrl);
  const videoSource = mediaType === "video" ? mediaUrl : null;
  const tauri = window.dlsitePlayer?.isTauri === true;
  const tauriVideo = mediaType === "video" && tauri;
  const showVideo = tauriVideo || Boolean(videoSource);
  const videoHasSubtitles = !isVoiceComicWork(work) && (availableSubtitles.length > 0 || !!currentSubtitlePath);
  useVideoDock(videoStageRef, videoDocked, videoSource);
  const safeDuration = Number.isFinite(durationSeconds) && durationSeconds > 0 ? durationSeconds : 0;
  const safeCurrentTime = Number.isFinite(currentTimeSeconds) ? Math.max(0, currentTimeSeconds) : 0;
  const playFromQueue = useCallback((index: number) => {
    if (queueOpen) closeQueue();
    onPlayQueueItem(index);
  }, [closeQueue, onPlayQueueItem, queueOpen]);

  useEffect(() => {
    if (!subtitleOptionsOpen) return;
    if (videoDocked || (showVideo && !videoHasSubtitles)) {
      setSubtitleOptionsOpen(false);
      return;
    }
    subtitleDialogRef.current?.querySelector<HTMLInputElement>("input:checked")?.focus({ preventScroll: true });
    const dismissOutside = (event: PointerEvent | FocusEvent) => {
      if (event.target instanceof Node && !subtitleAnchorRef.current?.contains(event.target)) {
        setSubtitleOptionsOpen(false);
      }
    };
    document.addEventListener("pointerdown", dismissOutside);
    document.addEventListener("focusin", dismissOutside);
    return () => {
      document.removeEventListener("pointerdown", dismissOutside);
      document.removeEventListener("focusin", dismissOutside);
    };
  }, [subtitleOptionsOpen, showVideo, videoDocked, videoHasSubtitles]);

  const clearVideoChromeTimer = useCallback(() => {
    if (!videoChromeTimerRef.current) return;
    clearTimeout(videoChromeTimerRef.current);
    videoChromeTimerRef.current = null;
  }, []);

  const setVideoChromeVisibility = useCallback((visible: boolean) => {
    videoChromeVisibleRef.current = visible;
    setVideoChromeVisible(visible);
  }, []);

  const scheduleVideoChromeHide = useCallback(() => {
    clearVideoChromeTimer();
    const hideWhenIdle = () => {
      videoChromeTimerRef.current = null;
      if (videoRangePointerRef.current !== null) return;
      const stage = videoStageRef.current;
      const focusedElement = document.activeElement;
      const interactiveControlHasFocus = Boolean(
        stage
        && focusedElement instanceof HTMLElement
        && focusedElement !== videoRef.current
        && stage.contains(focusedElement)
        && focusedElement.matches(":focus-visible"),
      );
      if (interactiveControlHasFocus || subtitleDialogRef.current) {
        videoChromeTimerRef.current = setTimeout(hideWhenIdle, videoChromeIdleDelayMs);
        return;
      }
      setVideoChromeVisibility(false);
    };
    videoChromeTimerRef.current = setTimeout(hideWhenIdle, videoChromeIdleDelayMs);
  }, [clearVideoChromeTimer, setVideoChromeVisibility, videoRef]);

  const showVideoChrome = useCallback(() => {
    setVideoChromeVisibility(true);
    scheduleVideoChromeHide();
  }, [scheduleVideoChromeHide, setVideoChromeVisibility]);

  const toggleVideoChrome = useCallback(() => {
    if (videoChromeVisibleRef.current) {
      clearVideoChromeTimer();
      setVideoChromeVisibility(false);
      return;
    }
    showVideoChrome();
  }, [clearVideoChromeTimer, setVideoChromeVisibility, showVideoChrome]);

  const handleVideoStageClick = useCallback((event: ReactMouseEvent<HTMLDivElement>) => {
    const clickedVideoSurface = event.target === event.currentTarget || event.target === videoRef.current;
    if (clickedVideoSurface) {
      toggleVideoChrome();
      return;
    }
    showVideoChrome();
  }, [showVideoChrome, toggleVideoChrome, videoRef]);

  const { delayMs, hideFuture } = subtitleTiming ?? {};
  const { active: activeCueIndex, anchor: anchorCueIndex, count: visibleCount, preview } = useMemo(
    () => transcriptPosition(cues, safeCurrentTime, delayMs, hideFuture),
    [cues, safeCurrentTime, delayMs, hideFuture],
  );

  // The audio transcript needs every line. A video only displays one cue.
  const cueLines = useMemo(
    () => tauriVideo ? [] : cues.map(subtitleParagraphs),
    [cues, tauriVideo],
  );
  const videoCue = tauriVideo && !videoDocked && videoSource ? cues[activeCueIndex] : undefined;
  const activeLines = useMemo(
    () => videoCue ? subtitleParagraphs(videoCue) : cueLines[activeCueIndex],
    [activeCueIndex, cueLines, videoCue],
  );

  const alignSubtitle = useCallback((subtitle: HTMLElement | null, instant = false) => {
    const lyrics = lyricsRef.current;
    if (!lyrics || !subtitle) return;
    const lyricsBounds = lyrics.getBoundingClientRect();
    const cueBounds = subtitle.getBoundingClientRect();
    const top = cueBounds.top - lyricsBounds.top - lyrics.clientTop;
    // Follow the bottom of the preview, unless that would clip the start of a long cue.
    const delta = hideFuture
      ? Math.min(top, lyrics.scrollHeight - lyrics.clientHeight - lyrics.scrollTop)
      : top - (lyrics.clientHeight - cueBounds.height) / 2;
    // After a long seek, skip the intervening screens of unrelated lines.
    const jump = instant || Math.abs(delta) > lyrics.clientHeight;
    lyrics.scrollTo?.({
      top: Math.max(0, lyrics.scrollTop + delta),
      behavior: jump || window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth",
    });
  }, [hideFuture]);

  const scrub = useContext(PlaybackScrubContext);
  const followSubtitle = useCallback(() => {
    // Restarting smooth scrolling on every preview leaves the text several
    // lines behind. The release can also land on a new line between frames.
    const clock = scrub?.transport.current;
    alignSubtitle(anchorCueRef.current, clock?.previewing || clock?.settlingScrub);
  }, [alignSubtitle, scrub]);

  // A cue is a seek button. Once following takes over, Enter must not seek
  // back to a button which may already have scrolled out of sight.
  const releaseCueFocus = useCallback(() => {
    const lyrics = lyricsRef.current;
    if (lyrics?.contains(document.activeElement)) lyrics.focus({ preventScroll: true });
  }, []);

  // Align before paint when reopening the player, returning from the queue or loading subtitles.
  useLayoutEffect(() => {
    if (showQueue || showVideo) return;
    releaseCueFocus();
    alignSubtitle(anchorCueRef.current, true);
  }, [alignSubtitle, showQueue, showVideo, mediaUrl, currentSubtitlePath, releaseCueFocus]);

  const seekToSubtitle = useCallback((cue: SubtitleCue, paragraph: HTMLElement | null) => {
    if (!hasMedia || !Number.isFinite(cue.startMs) || cue.startMs < 0) return;
    releaseCueFocus();
    if (subtitleFollowTimerRef.current) clearTimeout(subtitleFollowTimerRef.current);
    subtitleFollowTimerRef.current = null;
    manualSubtitleScrollRef.current = false;
    onSeekTo(cueSeekSeconds(cue, delayMs));
    // Use the selected paragraph immediately; the previous active ref can lag a render.
    alignSubtitle(paragraph);
  }, [alignSubtitle, delayMs, hasMedia, onSeekTo, releaseCueFocus]);

  useEffect(() => {
    const lyrics = lyricsRef.current;
    if (showVideo || showQueue || !lyrics) return;
    let pointerHeld = false;
    manualSubtitleScrollRef.current = false;
    const clearResumeTimer = () => {
      if (subtitleFollowTimerRef.current) clearTimeout(subtitleFollowTimerRef.current);
      subtitleFollowTimerRef.current = null;
    };
    const deferFollowing = () => {
      manualSubtitleScrollRef.current = true;
      clearResumeTimer();
      if (pointerHeld || keyboardCueRef.current) return;
      subtitleFollowTimerRef.current = setTimeout(() => {
        subtitleFollowTimerRef.current = null;
        manualSubtitleScrollRef.current = false;
        followSubtitle();
      }, 3000);
    };
    const beginManualScroll = (event?: WheelEvent) => {
      if (event && window.dlsitePlayer?.nativeGallerySwipes && Math.abs(event.deltaX) > Math.abs(event.deltaY)) return;
      if (event || pointerHeld) releaseCueFocus();
      if (!manualSubtitleScrollRef.current) {
        // 先停止尚未结束的自动平滑滚动，再把位置交给用户。
        lyrics.scrollTo?.({ top: lyrics.scrollTop, behavior: "instant" });
      }
      deferFollowing();
    };
    const leaveCue = () => {
      if (!keyboardCueRef.current) return;
      keyboardCueRef.current = null;
      deferFollowing();
    };
    const focusCue = (event: FocusEvent) => {
      if (!(event.target instanceof HTMLButtonElement) || !event.target.matches(":focus-visible")) return;
      keyboardCueRef.current = { button: event.target, leave: leaveCue };
      beginManualScroll();
    };
    const handleScroll = () => {
      // 惯性滚动也延后恢复；自动跟随产生的 scroll 事件不启动计时。
      if (manualSubtitleScrollRef.current) deferFollowing();
    };
    const holdPointer = (event: PointerEvent) => {
      if (event.button !== 0 || (event.target instanceof Element && event.target.closest(".subtitle-preview"))) return;
      pointerHeld = true;
      beginManualScroll();
    };
    const releasePointer = () => {
      if (!pointerHeld) return;
      pointerHeld = false;
      deferFollowing();
    };
    const handleScrollKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.metaKey || event.ctrlKey || event.altKey) return;
      if (event.key === " " && event.target instanceof Element && event.target.closest("button")) return;
      if (!["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", " "].includes(event.key)) return;
      event.stopPropagation();
      releaseCueFocus();
      beginManualScroll();
    };
    lyrics.addEventListener("focusin", focusCue);
    lyrics.addEventListener("focusout", leaveCue);
    lyrics.addEventListener("wheel", beginManualScroll, { passive: true });
    lyrics.addEventListener("scroll", handleScroll, { passive: true });
    lyrics.addEventListener("pointerdown", holdPointer);
    lyrics.addEventListener("keydown", handleScrollKey);
    document.addEventListener("pointerup", releasePointer);
    document.addEventListener("pointercancel", releasePointer);
    window.addEventListener("blur", releasePointer);
    return () => {
      clearResumeTimer();
      keyboardCueRef.current = null;
      manualSubtitleScrollRef.current = false;
      lyrics.removeEventListener("focusin", focusCue);
      lyrics.removeEventListener("focusout", leaveCue);
      lyrics.removeEventListener("wheel", beginManualScroll);
      lyrics.removeEventListener("scroll", handleScroll);
      lyrics.removeEventListener("pointerdown", holdPointer);
      lyrics.removeEventListener("keydown", handleScrollKey);
      document.removeEventListener("pointerup", releasePointer);
      document.removeEventListener("pointercancel", releasePointer);
      window.removeEventListener("blur", releasePointer);
    };
  }, [showVideo, mediaUrl, currentSubtitlePath, followSubtitle, showQueue, releaseCueFocus]);

  // When rewinding in spoiler mode WebKit can remove the focused cue
  // without a focusout event. Apply the same delay as a normal focus exit.
  useLayoutEffect(() => {
    const focused = keyboardCueRef.current;
    if (focused && !focused.button.isConnected) focused.leave();
  }, [cues, visibleCount]);

  useLayoutEffect(() => {
    if (!showVideo && !showQueue && !manualSubtitleScrollRef.current) followSubtitle();
  }, [anchorCueIndex, activeCueIndex, showVideo, mediaUrl, cues, subtitleFontScale, followSubtitle, showQueue]);

  // A drag can stay within the same cue. Resume once on that preview without
  // restarting normal smooth scrolling on every playback clock update.
  useLayoutEffect(() => {
    if (showVideo || showQueue || !manualSubtitleScrollRef.current) return;
    const clock = scrub?.transport.current;
    if (!clock?.previewing && !clock?.settlingScrub) return;
    releaseCueFocus();
    if (subtitleFollowTimerRef.current) clearTimeout(subtitleFollowTimerRef.current);
    subtitleFollowTimerRef.current = null;
    manualSubtitleScrollRef.current = false;
    followSubtitle();
  }, [safeCurrentTime, showVideo, showQueue, scrub, releaseCueFocus, followSubtitle]);

  useEffect(() => {
    const lyrics = lyricsRef.current;
    if (showVideo || showQueue || !lyrics || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      if (!manualSubtitleScrollRef.current) followSubtitle();
    });
    observer.observe(lyrics);
    return () => observer.disconnect();
  }, [showVideo, followSubtitle, showQueue]);

  useEffect(() => {
    const handleFullscreenChange = () => {
      setIsFullscreen(document.fullscreenElement === videoStageRef.current);
      if (videoSource && !videoDocked) showVideoChrome();
    };
    document.addEventListener("fullscreenchange", handleFullscreenChange);
    return () => document.removeEventListener("fullscreenchange", handleFullscreenChange);
  }, [showVideoChrome, videoDocked, videoSource]);

  useEffect(() => {
    clearVideoChromeTimer();
    if (!videoSource || videoDocked) {
      setVideoChromeVisibility(true);
      return;
    }
    showVideoChrome();
    // Native touch sliders can lose :active while the user still holds the thumb.
    const releaseRange = (event: PointerEvent | FocusEvent) => {
      const id = videoRangePointerRef.current;
      if (id === null || ("pointerId" in event && event.pointerId !== id)) return;
      videoRangePointerRef.current = null;
      scheduleVideoChromeHide();
    };
    window.addEventListener("pointerup", releaseRange, true);
    window.addEventListener("pointercancel", releaseRange, true);
    window.addEventListener("blur", releaseRange);
    return () => {
      window.removeEventListener("pointerup", releaseRange, true);
      window.removeEventListener("pointercancel", releaseRange, true);
      window.removeEventListener("blur", releaseRange);
      videoRangePointerRef.current = null;
      clearVideoChromeTimer();
    };
  }, [clearVideoChromeTimer, scheduleVideoChromeHide, setVideoChromeVisibility, showVideoChrome, videoDocked, videoSource]);

  useEffect(() => {
    if (volume > 0) lastAudibleVolumeRef.current = volume;
  }, [volume]);

  useEffect(() => {
    if (videoDocked) return;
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

      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        if (subtitleOptionsOpen) {
          setSubtitleOptionsOpen(false);
          subtitleTriggerRef.current?.focus({ preventScroll: true });
          return;
        }
        if (!videoSource && queueOpen) {
          closeQueue();
          return;
        }
        if (document.fullscreenElement && typeof document.exitFullscreen === "function") {
          void document.exitFullscreen()
            .catch(onBack);
        } else {
          onBack();
        }
        return;
      }

      if (
        !hasMedia
        || isPlaybackControlTarget(event.target)
      ) {
        return;
      }

      if (event.key === "ArrowLeft") {
        event.preventDefault();
        onSeekBy(-seekBackwardSeconds);
      } else if (event.key === "ArrowRight") {
        event.preventDefault();
        onSeekBy(seekForwardSeconds);
      } else {
        return;
      }

      if (videoSource) showVideoChrome();
    };

    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [
    hasMedia,
    onBack,
    onSeekBy,
    seekBackwardSeconds,
    seekForwardSeconds,
    showVideoChrome,
    videoDocked,
    videoSource,
    subtitleOptionsOpen,
    queueOpen,
    closeQueue,
  ]);

  const toggleFullscreen = async () => {
    if (!videoStageRef.current) return;
    showVideoChrome();
    try {
      if (document.fullscreenElement === videoStageRef.current) {
        await document.exitFullscreen();
      } else {
        await videoStageRef.current.requestFullscreen();
      }
    } catch {
      // Chromium can reject fullscreen while the window is transitioning.
    }
  };

  const playbackOptions = (
    <div className="now-playing-options">
      <div className="now-playing-volume">
        <button
          aria-label={volume === 0 ? "取消静音" : "静音"}
          aria-pressed={volume === 0}
          className="now-playing-volume-button"
          onClick={() => onVolumeChange(
            volume > 0 ? 0 : lastAudibleVolumeRef.current > 0 ? lastAudibleVolumeRef.current : 1,
          )}
          title={volume === 0 ? "恢复音量" : "静音"}
          type="button"
        >
          {volume === 0
            ? <SpeakerSlash aria-hidden="true" size={19} weight="fill" />
            : <SpeakerHigh aria-hidden="true" size={19} />}
        </button>
        <input
          aria-label="播放详情音量"
          aria-valuetext={`${Math.round(volume * 100)}%`}
          className="playback-range"
          style={rangeFill(volume)}
          title={`音量 ${Math.round(volume * 100)}%`}
          max="1"
          min="0"
          onChange={(event) => onVolumeChange(Number(event.target.value))}
          step="0.05"
          type="range"
          value={volume}
        />
      </div>
    </div>
  );

  const selectedPath = subtitleSelection?.pendingPath ?? currentSubtitlePath;
  const subtitleNotice = !subtitleOptionsOpen && !playbackError && (subtitleSelection?.error || currentSubtitlePath || showVideo)
    ? <SubtitleStatus selection={subtitleSelection} switching={!!currentSubtitlePath} floating />
    : null;
  const subtitleControl = (
    <div className="now-playing-popover-anchor" ref={subtitleAnchorRef}>
      <button
        aria-expanded={subtitleOptionsOpen}
        aria-haspopup="dialog"
        aria-label="字幕设置"
        className={showVideo ? "video-subtitle-trigger" : subtitleOptionsOpen ? "text-button active" : "text-button"}
        onClick={(event) => {
          if (!showVideo && queueOpen) detailQueue.toggle(event.currentTarget);
          setSubtitleOptionsOpen((current) => !current);
        }}
        ref={subtitleTriggerRef}
        type="button"
      >
        <ClosedCaptioning aria-hidden="true" size={showVideo ? 21 : 18} />
        {!showVideo && "字幕"}
      </button>
      {subtitleOptionsOpen ? (
        <div className="now-playing-subtitle-popover" role="dialog" aria-label="字幕设置" ref={subtitleDialogRef}>
          <div role="radiogroup" aria-label="字幕字号">
            <span>字幕字号</span>
            <div className="subtitle-font-options">
              {subtitleSizes.map(({ value, label }) => (
                <label key={value}>
                  <input
                    className="visually-hidden"
                    type="radio"
                    name="subtitleFontScale"
                    value={value}
                    checked={subtitleFontScale === value}
                    onChange={() => onSubtitleFontScaleChange(value)}
                  />
                  <span>{label}</span>
                </label>
              ))}
            </div>
          </div>
          {availableSubtitles.length > 0 ? (
            <label>
              <span>字幕文件</span>
              <select
                aria-label="沉浸页字幕文件"
                onChange={(event) => {
                  const subtitle = availableSubtitles.find((item) => item.path === event.target.value);
                  if (subtitle) onSelectSubtitle(subtitle);
                }}
                aria-busy={!!subtitleSelection?.pendingPath}
                title={availableSubtitles.find((subtitle) => subtitle.path === selectedPath)?.relativePath}
                value={selectedPath ?? ""}
              >
                <option value="" disabled>选择字幕</option>
                {availableSubtitles.map((subtitle) => (
                  <option key={subtitle.path} value={subtitle.path}>{subtitle.relativePath}</option>
                ))}
              </select>
            </label>
          ) : null}
          <SubtitleStatus selection={subtitleSelection} switching={!!currentSubtitlePath} />
          {currentSubtitlePath && subtitleTiming && <SubtitleTimingControls timing={subtitleTiming} video={showVideo} />}
        </div>
      ) : null}
    </div>
  );

  // The Tauri gateway resolves the URL asynchronously, even for local video.
  // Don't mount the audio gallery, canvases and transcript while waiting.
  if (showVideo) {
    const chromeStyle = tauriVideo ? videoChromeStyle : undefined;
    const comic = isVoiceComicWork(work);
    const videoTitle = comic
      ? work.title ?? trackName ?? work.externalId ?? "正在播放视频"
      : trackName ?? work.title ?? work.externalId ?? "正在播放视频";

    const videoControls = videoDocked
      ? <span className="player-expand" aria-hidden="true"><CaretUp size={21} weight="bold" /></span>
      : (
        <>
          {playbackError ? (
            <PlayerNotice className="app-notice app-notice-error" role="alert" text={playbackError}
              onDismiss={onDismissPlaybackError} compactAfterDelay={false} />
          ) : null}
          {subtitleNotice}

          <header className="now-playing-video-top" style={chromeStyle}>
            <button aria-label="返回" className="now-playing-video-back" onClick={onBack} title="返回" type="button">
              <ArrowLeft aria-hidden="true" size={20} weight="bold" />
            </button>
            <PlayingTitle video text={videoTitle} locate={onLocate} />
            <div className="now-playing-video-tools">
              {queueLength > 0 && <span aria-label="当前队列位置">
                {Math.max(0, queueIndex) + 1} / {queueLength}
              </span>}
              <SleepTimerButton />
              {videoHasSubtitles && subtitleControl}
            </div>
          </header>

          {!comic && activeLines ? (
            <div className="now-playing-video-subtitle" data-size={subtitleFontScale} aria-live="polite">
              {activeLines.map((line, lineIndex) => <span key={lineIndex}>{line}</span>)}
            </div>
          ) : null}

          <section className="now-playing-video-controls" aria-label="播放控制" style={chromeStyle}>
            <PlaybackTimeline video position={safeCurrentTime} duration={safeDuration} onSeek={onSeekTo} />
            <div className="now-playing-video-control-row">
              <span role="status" className="now-playing-video-control-spacer">{reconnecting && "正在重新连接…"}</span>
              <TransportButtons
                video
                buffering={buffering}
                queueActions={queueActions}
                playing={playing}
                hasMedia={hasMedia}
                retryMedia={retryMedia}
                seekBackwardSeconds={seekBackwardSeconds}
                seekForwardSeconds={seekForwardSeconds}
                onSeekBy={onSeekBy}
                onTogglePlay={onTogglePlay}
                onStop={onStop}
                onPrevious={canPrevious ? onPrevious : undefined}
                onNext={canNext ? onNext : undefined}
              />
              <div className="now-playing-video-options">
                {playbackOptions}
                <button
                  aria-label={isFullscreen ? "退出全屏" : "全屏播放"}
                  className="now-playing-video-fullscreen" data-context-action={isFullscreen ? "exitFullscreen" : "fullscreen"}
                  onClick={() => void toggleFullscreen()}
                  title={isFullscreen ? "退出全屏" : "全屏播放"}
                  type="button"
                >
                  {isFullscreen
                    ? <ArrowsIn aria-hidden="true" size={20} />
                    : <ArrowsOut aria-hidden="true" size={20} />}
                </button>
              </div>
            </div>
          </section>
        </>
      );

    return (
      <section className={videoDocked ? "player-video-dock" : "now-playing-view video-immersive"}
        aria-label={videoDocked ? undefined : "正在播放详情"}>
        <div
          className={`now-playing-video-stage ${videoChromeVisible ? "controls-visible" : "controls-hidden"}`}
          data-controls-visible={videoChromeVisible}
          data-context-menu={!videoDocked && hasMedia ? "播放控制" : undefined}
          onClick={handleVideoStageClick}
          onFocusCapture={showVideoChrome}
          onKeyDownCapture={showVideoChrome}
          onPointerDownCapture={event => {
            if (event.button === 0 && event.isPrimary && event.target instanceof HTMLInputElement && event.target.type === "range") {
              videoRangePointerRef.current = event.pointerId;
            }
          }}
          onPointerMove={event => {
            if (event.pointerType === "mouse") showVideoChrome();
          }}
          ref={videoStageRef}
        >
          {/* PlayerBar owns src. Resizing this surface must never select a new resource. */}
          {videoSource && <video aria-label={videoDocked ? "正在播放视频缩略图" : "正在播放视频"}
            playsInline preload="metadata" ref={videoRef} />}
          {videoControls}
        </div>
      </section>
    );
  }

  const title = work.title ?? work.externalId ?? "未命名作品";
  return (
    <section className="now-playing-view audio-now-playing" data-wide-title={tauri || undefined} aria-label="正在播放详情">
      {subtitleNotice}
      <header className="now-playing-toolbar">
        <button autoFocus className="text-button" onClick={onBack} type="button">
          <ArrowLeft aria-hidden="true" size={18} weight="bold" />
          返回
        </button>
        <div className="now-playing-toolbar-actions">
          {queueLength > 0 ? (
            <span aria-label="当前队列位置">
              播放队列 {Math.max(0, queueIndex) + 1} / {queueLength}
            </span>
          ) : null}
          <SleepTimerButton />
          {subtitleControl}
          {queue.length > 0 && (!showQueue || queueOpen) ? (
            <button
              aria-expanded={queueOpen}
              aria-controls="now-playing-queue"
              aria-label="播放队列"
              className={queueOpen ? "text-button active" : "text-button"}
              onClick={(event) => {
                setSubtitleOptionsOpen(false);
                detailQueue.toggle(event.currentTarget);
              }}
              title={queueOpen ? "收起播放队列（Esc）" : "在字幕区显示播放队列"}
              type="button"
            >
              <ListBullets aria-hidden="true" size={18} weight={queueOpen ? "bold" : "regular"} />
              队列
            </button>
          ) : null}
        </div>
      </header>

      {tauri && <header className="now-playing-work-title" data-context-menu="作品标题" data-context-copy={title} data-context-copy-label="复制标题">
        <span className="visually-hidden">{playing ? "正在播放" : "已暂停"}</span>
        <PlayingTitle text={title} locate={onLocate} />
      </header>}
      <div className="now-playing-layout">
        <div className="now-playing-media-column">
          <NowPlayingGallery key={work.id} work={work} trackName={tauri ? trackName : undefined} />
        </div>

        <div className="now-playing-panel">
          {!tauri && <header className="now-playing-heading">
            <p className="eyebrow">{playing ? "正在播放" : "已暂停"}</p>
            <OverflowTitle text={title} />
            {trackName ? <p title={trackName}>{trackName}</p> : null}
          </header>}

          <div className="now-playing-content">
            <div
              className="now-playing-inline-queue"
              role="region"
              aria-label="当前作品队列"
              aria-hidden={!showQueue}
              inert={!showQueue}
              id="now-playing-queue"
              ref={detailQueue.panelRef}
            >
              <PlaybackQueue
                presentation={!showQueue ? "hidden" : queueOpen ? "focus" : "inline"}
                queue={queue}
                queueIndex={queueIndex}
                actions={queueActions}
                paused={!playing}
                onPlay={playFromQueue}
              />
            </div>
            <div
              className="now-playing-lyrics"
              aria-label="同步字幕"
              aria-hidden={showQueue}
              inert={showQueue}
              data-font-scale={subtitleFontScale}
              data-hide-future={hideFuture && cues.length > 0 || undefined}
              ref={lyricsRef}
              role="region"
              tabIndex={0}
            >
              {visibleCount > 0 ? (
                (visibleCount === cues.length ? cues : cues.slice(0, visibleCount)).map((cue, index) => {
                  const active = index === activeCueIndex;
                  const lines = cueLines[index] ?? [];
                  const seekTitle = `跳转到 ${formatTime(cueSeekSeconds(cue, delayMs))}`;
                  return (
                    <p
                      className={active ? "active" : ""}
                      key={`${cue.startMs}:${cue.endMs}:${index}`}
                      ref={index === anchorCueIndex ? anchorCueRef : null}
                    >
                      <button
                        aria-current={active ? "time" : undefined}
                        aria-label={`${seekTitle}：${lines.join(" ")}`}
                        className="now-playing-cue" data-context-menu="字幕操作" data-context-action="seek"
                        data-context-copy={displayTextForCue(cue)} data-context-copy-label="复制字幕"
                        disabled={!hasMedia}
                        onClick={(event) => seekToSubtitle(cue, event.currentTarget.parentElement)}
                        title={seekTitle}
                        type="button"
                      >
                        {lines.map((line, lineIndex) => (
                          <span className={active ? "active" : ""} key={lineIndex}>{line}</span>
                        ))}
                      </button>
                    </p>
                  );
                })
              ) : (
                <p className="empty-lyrics">{cues.length ? "等待第一句…" : subtitlePending ? "正在读取字幕…" : "当前曲目还没有加载字幕。"}</p>
              )}
              {preview && <SubtitlePreview cue={preview} />}
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
