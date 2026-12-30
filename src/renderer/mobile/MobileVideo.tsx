import { ArrowClockwise, ArrowCounterClockwise, DeviceRotate, Pause, Play } from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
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
  const { tap, hint, cancelTap } = useVideoTaps(docked ? null : mediaUrl, () => setVisible(current => !current), player);
  const show = visible || !!panels.sheet || !!playbackError || !!player.buffering;
  const comic = isVoiceComicWork(work);
  const title = (comic ? work.title : trackName) || work.title || work.externalId || "正在播放视频";
  const cue = !docked && subtitleVisible && !comic
    ? currentSubtitleText(cues, currentTimeSeconds, player.subtitleTiming?.delayMs) : null;

  useEffect(() => {
    setVisible(true);
    setTouching(false);
    setTurn(undefined);
    if (docked) panels.close();
  }, [docked, mediaUrl, panels.close]);

  useEffect(() => {
    if (docked || !visible || touching || !playing || panels.sheet || player.buffering || playbackError) return;
    const timeout = window.setTimeout(() => setVisible(false), 3000);
    return () => window.clearTimeout(timeout);
  }, [visible, touching, playing, panels.sheet, player.buffering, playbackError, docked, mediaUrl]);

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
        onPointerDown={event => {
          if (event.target !== event.currentTarget && event.target !== videoRef.current) {
            cancelTap();
            setTouching(true);
          }
        }}
        onLostPointerCapture={() => setTouching(false)}
        onPointerCancel={() => setTouching(false)}
        onPointerUp={() => setTouching(false)}
        onKeyDown={event => {
          if (!docked && event.key === "Escape" && !panels.sheet) onBack();
          setVisible(true);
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
