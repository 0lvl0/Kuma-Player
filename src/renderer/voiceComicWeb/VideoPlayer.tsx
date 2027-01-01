import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { X } from "@phosphor-icons/react";
import type { VoiceComicVersion, VoiceComicWork } from "../components/VoiceComicLibraryView";
import { saveWatchRecord } from "./history";

interface VideoPlayerProps {
  work: VoiceComicWork;
  version: VoiceComicVersion;
  mediaUrl: string;
  resumeSeconds: number;
  videoRef: RefObject<HTMLVideoElement | null>;
  onClose: () => void;
}

// WebKit may advance currentTime past the last decoded frame during a network interruption.
function networkBufferEnd(video: HTMLVideoElement, stalled = false, previous = Infinity) {
  if (!stalled && video.error?.code !== 2) return Infinity;
  // Follow the same contiguous range while stalled, even after the clock leaves it.
  const time = Math.min(video.currentTime, previous);
  try {
    const ranges = video.buffered;
    for (let i = 0; i < ranges.length; i++) {
      const end = ranges.end(i);
      if (ranges.start(i) <= time && time <= end) return end;
    }
  } catch {
    // The browser may already have discarded the buffered ranges.
  }
  return previous;
}

export function VideoPlayer({ work, version, mediaUrl, resumeSeconds, videoRef, onClose }: VideoPlayerProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const backdropPress = useRef<{ id: number; x: number; y: number } | null>(null);
  const title = useId();
  const targetTime = useRef(resumeSeconds);
  const hasPlayed = useRef(false);
  const bufferLimit = useRef(Infinity);
  const lastSaved = useRef(0);
  const lastRecord = useRef<{ seconds: number; completed: boolean } | null>(null);
  const [waiting, setWaiting] = useState(true);
  const [stalled, setStalled] = useState(false);
  const [issue, setIssue] = useState<string | null>(null);

  const save = useCallback((video: HTMLVideoElement, immediate = true) => {
    if (!hasPlayed.current || video.seeking || !Number.isFinite(video.currentTime)) return;
    const now = Date.now();
    if (!immediate && now - lastSaved.current < 4000) return;
    const completed = video.ended && video.currentTime <= bufferLimit.current;
    const seconds = completed ? 0 : Math.floor(Math.min(video.currentTime, bufferLimit.current));
    if (lastRecord.current?.seconds === seconds && lastRecord.current.completed === completed) return;
    saveWatchRecord({ workId: work.id, versionId: version.id, seconds, completed });
    lastSaved.current = now;
    lastRecord.current = { seconds, completed };
  }, [work.id, version.id]);

  useLayoutEffect(() => {
    const element = dialog.current;
    element?.showModal();
    return () => { element?.close(); };
  }, []);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    if (!video.getAttribute("src")) video.setAttribute("src", mediaUrl);
    const savePosition = () => save(video);
    const saveOnHide = () => { if (document.visibilityState === "hidden") savePosition(); };
    document.addEventListener("visibilitychange", saveOnHide);
    window.addEventListener("pagehide", savePosition);
    return () => {
      savePosition();
      video.pause();
      video.removeAttribute("src");
      video.load();
      document.removeEventListener("visibilitychange", saveOnHide);
      window.removeEventListener("pagehide", savePosition);
    };
  }, [mediaUrl, save, videoRef]);

  const close = () => {
    if (videoRef.current) save(videoRef.current);
    onClose();
  };

  const retry = () => {
    const video = videoRef.current;
    if (!video) return;
    // WebKit can report a network error without dispatching pause first.
    save(video);
    targetTime.current = lastRecord.current?.seconds ?? resumeSeconds;
    hasPlayed.current = false;
    bufferLimit.current = Infinity;
    setIssue(null);
    setStalled(false);
    setWaiting(true);
    video.load();
    void video.play().catch(() => { setWaiting(false); });
  };

  // A drag from the title to the backdrop also emits a click on the dialog.
  const checkBackdrop = (event: React.PointerEvent<HTMLDialogElement>) => {
    const press = backdropPress.current;
    if (press && (event.pointerId !== press.id || event.target !== event.currentTarget
      || Math.hypot(event.clientX - press.x, event.clientY - press.y) > 8)) backdropPress.current = null;
  };

  const overranBuffer = (video: HTMLVideoElement) => video.currentTime > bufferLimit.current + 0.25;
  const retryMessage = issue ?? (waiting && stalled ? "视频缓冲暂时中断，可以继续等待或重试。" : null);
  return <dialog ref={dialog} className="voice-comic-web-player" aria-labelledby={title}
    onCancel={(event) => { event.preventDefault(); close(); }}
    onPointerDownCapture={(event) => {
      backdropPress.current = event.isPrimary && event.button === 0 && event.target === event.currentTarget
        ? { id: event.pointerId, x: event.clientX, y: event.clientY } : null;
    }}
    onPointerMoveCapture={checkBackdrop}
    onPointerUpCapture={checkBackdrop}
    onPointerCancelCapture={() => { backdropPress.current = null; }}
    onClick={(event) => {
      const press = backdropPress.current;
      backdropPress.current = null;
      if (event.target === event.currentTarget && (press || event.detail === 0)) close();
    }}>
    <div className="voice-comic-web-player-content">
      <header className="voice-comic-web-player-heading">
        <div>
          <h2 id={title}>{work.title}</h2>
          <p>{version.title}</p>
        </div>
        <button type="button" className="voice-comic-web-icon-button" aria-label="关闭视频" onClick={close}>
          <X aria-hidden="true" size={22} />
        </button>
      </header>
      <video ref={videoRef} src={mediaUrl} controls playsInline preload="metadata" aria-label={`播放 ${work.title}`}
        onLoadedMetadata={({ currentTarget: video }) => {
          const start = targetTime.current;
          targetTime.current = 0;
          if (start > 0 && (!Number.isFinite(video.duration) || start < video.duration)) video.currentTime = start;
        }}
        onPlaying={({ currentTarget: video }) => {
          if (!stalled && !video.error) bufferLimit.current = Infinity;
          hasPlayed.current = true;
          setWaiting(false);
          save(video);
        }}
        onWaiting={({ currentTarget }) => { if (!currentTarget.paused) setWaiting(true); }}
        onStalled={({ currentTarget: video }) => {
          // A paused or still-buffered video may enter waiting later without a second stall event.
          bufferLimit.current = networkBufferEnd(video, true, bufferLimit.current);
          setStalled(true);
          setWaiting(!video.paused && (video.readyState < HTMLMediaElement.HAVE_FUTURE_DATA || overranBuffer(video)));
        }}
        onProgress={({ currentTarget: video }) => {
          if (stalled && !video.paused && !video.error) {
            bufferLimit.current = networkBufferEnd(video, true, bufferLimit.current);
            if (overranBuffer(video)) return;
            bufferLimit.current = Infinity;
            if (video.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) setWaiting(false);
          }
          setStalled(false);
        }}
        onCanPlay={() => setWaiting(false)}
        onTimeUpdate={({ currentTarget: video }) => {
          const overrun = stalled && !waiting && !video.error && !video.paused && !video.seeking
            && overranBuffer(video);
          if (overrun) setWaiting(true);
          save(video, overrun);
        }}
        onPause={({ currentTarget }) => { setWaiting(false); save(currentTarget); }}
        onSeeked={({ currentTarget }) => {
          bufferLimit.current = networkBufferEnd(currentTarget, stalled);
          if (stalled && Number.isFinite(bufferLimit.current)
            && currentTarget.readyState >= HTMLMediaElement.HAVE_FUTURE_DATA) setWaiting(false);
          save(currentTarget);
        }}
        onEnded={({ currentTarget }) => save(currentTarget)}
        onError={({ currentTarget }) => {
          setWaiting(false);
          bufferLimit.current = networkBufferEnd(currentTarget, false, bufferLimit.current);
          const code = currentTarget.error?.code;
          // Before metadata loads, an HTTP error can also be reported as code 4.
          setIssue(code === 3 ? "此版本的格式或编码无法在当前设备播放，可以换一个版本。"
            : code === 4 ? "视频无法加载。请检查连接并刷新资料库，仍无法播放时可换一个版本。"
            : "视频读取失败，请检查连接后重试。");
        }} />
      {waiting && !retryMessage ? <p role="status" className="voice-comic-web-player-status">正在加载视频…</p> : null}
      {retryMessage ? <div className="voice-comic-web-player-error" role="alert">
        <p>{retryMessage}</p>
        <button type="button" className="voice-comic-web-button" onClick={retry}>重试</button>
      </div> : null}
    </div>
  </dialog>;
}
