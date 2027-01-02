import { ArrowClockwise, ArrowCounterClockwise, DeviceRotate, Pause, Play } from "@phosphor-icons/react";
import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from "react";
import { currentSubtitleText } from "../subtitleTimeline";
import { PlayerNotice } from "../components/PlayerNotice";
import { SleepTimerButton } from "../components/SleepTimerButton";
import { PlayingTitle } from "../components/OverflowTitle";
import { useVideoDock } from "../hooks/useVideoDock";
import { defaultPlaybackSeekSeconds } from "../playbackPreferences";
import { isVoiceComicWork } from "../voiceComicAppCatalog";
import type { MobilePlayerProps } from "./MobilePlayer";
import { MobileCollapseButton, MobileTransport, PlayerSheet, usePlayerSheet } from "./MobileTransport";
import { usePlayerPull } from "./usePlayerPull";
import { useVideoTaps } from "./useVideoTaps";

export function MobileVideo(player: MobilePlayerProps) {
  const { videoDocked: docked = false, mediaUrl, videoRef, onBack, playing, work, trackName,
    queueIndex, queueLength, playbackError, onDismissPlaybackError, subtitleVisible, cues, currentTimeSeconds } = player;
  const stage = useRef<HTMLDivElement>(null);
  useVideoDock(stage, docked, mediaUrl);
  const panels = usePlayerSheet();
  const [turn, setTurn] = useState<"portrait" | "landscape" | undefined>();
  const [visible, setVisible] = useState(true);
  const [touching, setTouching] = useState(false);
  const [keyboardActive, setKeyboardActive] = useState(false);
  const { tap, hint, cancelTap } = useVideoTaps(docked ? null : mediaUrl, () => setVisible(current => !current), player);
  const show = visible || keyboardActive || !!panels.sheet || !!playbackError || !!player.buffering;
  const comic = isVoiceComicWork(work);
  const title = (comic ? work.title : trackName) || work.title || work.externalId || "正在播放视频";
  const cue = !docked && subtitleVisible && !comic
    ? currentSubtitleText(cues, currentTimeSeconds, player.subtitleTiming?.delayMs) : null;

  useEffect(() => {
    setVisible(true);
    setTouching(false);
    setTurn(undefined);
    if (docked) {
      setKeyboardActive(false);
      panels.close();
    }
  }, [docked, mediaUrl, panels.close]);

  // Manual rotation turns only the video stage, leaving the system UI upright.
  useEffect(() => {
    const setHidden = window.dlsitePlayer?.setVideoStatusBarHidden;
    if (!turn || docked || !setHidden) return;
    setHidden(true);
    return () => setHidden(false);
  }, [turn, docked]);

  useEffect(() => {
    if (docked || !visible || touching || keyboardActive || !playing || panels.sheet || player.buffering || playbackError) return;
    const timeout = window.setTimeout(() => setVisible(false), 3000);
    return () => window.clearTimeout(timeout);
  }, [visible, touching, keyboardActive, playing, panels.sheet, player.buffering, playbackError, docked, mediaUrl]);

  function revealForKeyboard() {
    cancelTap();
    setKeyboardActive(true);
    setVisible(true);
  }

  // While the controls are inert the stage itself is the Tab entry point.
  // Move straight to a real control once it is focusable again.
  useLayoutEffect(() => {
    if (!docked && show && keyboardActive && stage.current === document.activeElement) {
      stage.current?.querySelector<HTMLButtonElement>(".now-playing-video-back")?.focus({ preventScroll: true });
    }
  }, [docked, show, keyboardActive]);

  const back = useEffectEvent(onBack);
  useEffect(() => {
    if (docked || panels.sheet) return;
    function playerKey(event: KeyboardEvent) {
      if (event.defaultPrevented || (event.key !== "Escape" && event.key !== "Tab")
        || event.isComposing || event.keyCode === 229 || event.metaKey || event.ctrlKey || event.altKey
        || document.querySelector('[aria-modal="true"]')) return;
      if (event.key === "Tab") {
        // After auto-hide, Chromium can still start Tab navigation at the
        // last tapped (now inert) button and skip the stage entirely.
        if (!show && event.target === document.body && stage.current) {
          stage.current.focus({ preventScroll: true });
          if (document.activeElement === stage.current) event.preventDefault();
        }
        return;
      }
      if (event.shiftKey) return;
      event.preventDefault();
      back();
    }
    document.addEventListener("keydown", playerKey);
    return () => document.removeEventListener("keydown", playerKey);
  }, [docked, panels.sheet, show]);

  useEffect(() => {
    const media = window.matchMedia?.("(orientation: landscape)");
    const reset = () => setTurn(undefined);
    media?.addEventListener?.("change", reset);
    return () => media?.removeEventListener?.("change", reset);
  }, []);

  const section = usePlayerPull({
    onBack, onPlayerPull: player.onPlayerPull, cancelTap, enabled: !docked && !turn && !panels.sheet,
  });
  const orientationButton = <button type="button" aria-label={turn ? "恢复屏幕方向" : "旋转视频"}
    aria-pressed={!!turn} onClick={() => setTurn(turn ? undefined : window.innerHeight > window.innerWidth ? "landscape" : "portrait")}>
    <DeviceRotate size={25} />
  </button>;

  return <section ref={section} className={docked ? "player-video-dock mobile-video" : "now-playing-view video-immersive mobile-video"}
      aria-label={docked ? undefined : "正在播放详情"}>
    <div className={"now-playing-video-stage " + (show ? "controls-visible" : "controls-hidden")}
        data-controls-visible={show} data-video-turn={!docked ? turn : undefined} ref={stage}
        tabIndex={docked ? undefined : show ? -1 : 0}
        onFocusCapture={event => {
          if (!docked && event.target.matches(":focus-visible")) revealForKeyboard();
        }}
        onBlurCapture={event => {
          if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setKeyboardActive(false);
        }}
        onPointerDown={event => {
          setKeyboardActive(false);
          if (event.target !== event.currentTarget && event.target !== videoRef.current) {
            cancelTap();
            setTouching(true);
          }
        }}
        onLostPointerCapture={() => setTouching(false)}
        onPointerCancel={() => setTouching(false)}
        onPointerUp={() => setTouching(false)}
        onKeyDown={event => {
          if (docked || event.defaultPrevented || event.key === "Escape") return;
          if (event.target === event.currentTarget) {
            // A tap can leave focus on the stage. Let Shift+Tab arrive as
            // one gesture and don't step past the newly focused back button.
            if (["Shift", "Control", "Alt", "Meta"].includes(event.key)) return;
            if (event.key === "Tab") event.preventDefault();
          }
          revealForKeyboard();
        }}
        onClick={event => {
          if (docked || (event.target !== event.currentTarget && event.target !== videoRef.current)) return;
          tap(event, player.seekBackwardSeconds ?? defaultPlaybackSeekSeconds,
            player.seekForwardSeconds ?? defaultPlaybackSeekSeconds);
        }}>
      {mediaUrl && <video aria-label={docked ? "正在播放视频缩略图" : "正在播放视频"} playsInline preload="metadata" ref={videoRef} />}
      {!docked && <>
        <header className="now-playing-video-top" inert={!show}>
          <MobileCollapseButton className="now-playing-video-back" onBack={onBack} />
          <PlayingTitle video text={title} locate={player.onLocate} />
          <span className="sleep-video-tools">
            {queueLength > 0 && Math.max(0, queueIndex) + 1 + " / " + queueLength}
            <SleepTimerButton />
          </span>
        </header>
        {hint && <span role="status" className="mobile-video-tap-hint" data-zone={hint.zone}>
          {hint.zone === "center" ? playing ? <Play size={22} weight="fill" /> : <Pause size={22} weight="fill" />
            : <>{hint.zone === "backward" ? <ArrowCounterClockwise size={21} /> : <ArrowClockwise size={21} />}{hint.seconds} 秒</>}
        </span>}
        {cue && <div className="now-playing-video-subtitle" data-size={player.subtitleFontScale}>
          {cue.split("\n").map((line, i) => <span key={i}>{line}</span>)}
        </div>}
        <MobileTransport player={{ ...player, orientationButton }} panels={panels} hidden={!show} />
      </>}
    </div>
    {!docked && playbackError && <PlayerNotice className="app-notice app-notice-error" role="alert" text={playbackError}
      onDismiss={onDismissPlaybackError} compactAfterDelay={false} />}
    {!docked && <PlayerSheet panels={panels} player={player} />}
  </section>;
}
