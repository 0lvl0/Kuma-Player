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

export function VideoPlayer({ work, version, mediaUrl, resumeSeconds, videoRef, onClose }: VideoPlayerProps) {
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useId();
  const targetTime = useRef(resumeSeconds);
  const hasPlayed = useRef(false);
  const lastSaved = useRef(0);
  const lastRecord = useRef<{ seconds: number; completed: boolean } | null>(null);
  const [waiting, setWaiting] = useState(true);
  const [issue, setIssue] = useState<string | null>(null);

  const save = useCallback((video: HTMLVideoElement, immediate = true) => {
    if (!hasPlayed.current || video.seeking || !Number.isFinite(video.currentTime)) return;
    const now = Date.now();
    if (!immediate && now - lastSaved.current < 4000) return;
    const completed = video.ended;
    const seconds = completed ? 0 : Math.floor(video.currentTime);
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
    targetTime.current = lastRecord.current?.seconds ?? resumeSeconds;
    hasPlayed.current = false;
    setIssue(null);
    setWaiting(true);
    video.load();
    void video.play().catch(() => { setWaiting(false); });
  };

  return <dialog ref={dialog} className="voice-comic-web-player" aria-labelledby={title}
    onCancel={(event) => { event.preventDefault(); close(); }}
    onClick={(event) => { if (event.target === event.currentTarget) close(); }}>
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
        onPlaying={({ currentTarget }) => { hasPlayed.current = true; setWaiting(false); save(currentTarget); }}
        onWaiting={({ currentTarget }) => { if (!currentTarget.paused) setWaiting(true); }}
        onCanPlay={() => setWaiting(false)}
        onTimeUpdate={({ currentTarget }) => save(currentTarget, false)}
        onPause={({ currentTarget }) => { setWaiting(false); save(currentTarget); }}
        onSeeked={({ currentTarget }) => save(currentTarget)}
        onEnded={({ currentTarget }) => save(currentTarget)}
        onError={({ currentTarget }) => {
          setWaiting(false);
          const code = currentTarget.error?.code;
          setIssue(code === 3 || code === 4 ? "此版本的格式或编码无法在当前设备播放，可以换一个版本。"
            : "视频读取失败，请检查连接后重试。");
        }} />
      {waiting && !issue ? <p role="status" className="voice-comic-web-player-status">正在加载视频…</p> : null}
      {issue ? <div className="voice-comic-web-player-error" role="alert">
        <p>{issue}</p>
        <button type="button" className="voice-comic-web-button" onClick={retry}>重试</button>
      </div> : null}
    </div>
  </dialog>;
}
