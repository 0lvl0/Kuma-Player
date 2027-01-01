import { MusicNotesSimple, Pause, Play, SkipForward, Stop } from "@phosphor-icons/react";
import { kikoeruImageUrl } from "../../shared/kikoeruProvider";
import type { PlaybackTransportState, PlayerBarProps } from "../components/PlayerBar";
import { CardArtwork } from "../components/CardArtwork";
import { trackLabel } from "./trackLabel";
import { useAudioTime, type AudioClock } from "./audioClock";
import { useBufferedRanges } from "../hooks/useBufferedRanges";

type MiniProps = Pick<PlayerBarProps, "currentMediaType" | "currentMediaUrl" | "hideWorkInfo" | "workId"
  | "workTitle" | "creator" | "trackName" | "coverPath" | "onOpenNowPlaying" | "canNext" | "onNext" | "onStop">
  & Pick<PlaybackTransportState, "playing" | "buffering" | "reconnecting" | "durationSeconds"> & Pick<PlayerBarProps, "retryMedia">
  & { audioRef?: PlayerBarProps["audioRef"]; nativeClock?: AudioClock; currentTime: number; togglePlay: () => void };

function MiniProgress({ nativeClock, currentTime, durationSeconds }: Pick<MiniProps, "nativeClock" | "currentTime" | "durationSeconds">) {
  const elapsed = useAudioTime(nativeClock, currentTime);
  const buffered = useBufferedRanges(durationSeconds, nativeClock);
  const progress = durationSeconds > 0 ? Math.min(1, Math.max(0, elapsed / durationSeconds)) : 0;
  return <>
    <span className="mobile-mini-buffer" aria-hidden="true" style={buffered} />
    <span className="mobile-mini-progress" aria-hidden="true" style={{ transform: "scaleX(" + progress + ")" }} />
  </>;
}

export function MobileMini({ audioRef, currentMediaType, currentMediaUrl, hideWorkInfo, workId,
  workTitle, creator, trackName, coverPath, onOpenNowPlaying, canNext, onNext, onStop, playing,
  buffering, reconnecting, durationSeconds, currentTime, togglePlay, retryMedia, nativeClock }: MiniProps) {
  const hidden = !currentMediaType || hideWorkInfo;
  const video = currentMediaType === "video";
  const track = trackLabel(trackName);
  const secondary = track && workTitle && workTitle !== track ? track : creator;
  return <footer className="player-bar mobile-mini" hidden={hidden} data-has-media={!!currentMediaUrl}
    data-engine={nativeClock ? "system" : "web"}>
    {!nativeClock && currentMediaType === "audio" && <audio ref={audioRef} preload="metadata" />}
    {!hidden && <>
      <button className="mobile-mini-track" type="button" aria-label="打开正在播放详情" onClick={onOpenNowPlaying}>
        <span className={video ? "mobile-mini-art player-video-slot" : "mobile-mini-art"} aria-hidden="true">
          <MusicNotesSimple size={22} />
          {!video && coverPath && <CardArtwork alt="" eager url={kikoeruImageUrl(workId, coverPath)} />}
        </span>
        <span className="mobile-mini-copy">
          <strong dir="auto">{workTitle || track || "正在播放"}</strong>
          {retryMedia ? <span role="status">连接失败，点播放重试</span>
            : reconnecting ? <span role="status">正在重新连接…</span>
            : buffering || !currentMediaUrl ? <span role="status">{buffering ? "正在缓冲…" : "正在连接…"}</span>
            : secondary && <span dir="auto">{secondary}</span>}
        </span>
      </button>
      <button aria-label={playing ? "暂停" : "播放"} aria-busy={buffering} type="button" onClick={togglePlay} disabled={!currentMediaUrl && !retryMedia}>
        {playing ? <Pause size={24} weight="fill" /> : <Play size={24} weight="fill" />}
      </button>
      <button type="button" aria-label="下一项" disabled={!canNext || !onNext} onClick={onNext}>
        <SkipForward size={22} weight="fill" />
      </button>
      {onStop && <button type="button" aria-label="停止播放" onClick={onStop}><Stop size={20} weight="fill" /></button>}
      <MiniProgress nativeClock={nativeClock} currentTime={currentTime} durationSeconds={durationSeconds} />
    </>}
  </footer>;
}
