import { ArrowClockwise, Books, ClockCounterClockwise, FilmSlate, Play, SignOut } from "@phosphor-icons/react";
import { useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";
import { ComicCover } from "../components/ComicCover";
import { usePointerInput } from "../hooks/usePointerInput";
import { VoiceComicLibraryView, type VoiceComicVersion, type VoiceComicWork } from "../components/VoiceComicLibraryView";
import { createVoiceComicTestClient, voiceComicTestPrefix, voiceComicTestResourceUrl } from "../voiceComicTestClient";
import { formatWatchPosition, readWatchHistory, type WatchRecord } from "./history";
import { VideoPlayer } from "./VideoPlayer";

const catalogClient = createVoiceComicTestClient(async (input, init) => {
  const response = await fetch(input, { ...init, credentials: "same-origin" });
  if (response.status === 401) window.location.assign("/login");
  return response;
});
const mediaPrefix = `${voiceComicTestPrefix}/api/media/`;
type View = "catalog" | "recent";

interface Selection {
  work: VoiceComicWork;
  version: VoiceComicVersion;
  mediaUrl: string;
  resumeSeconds: number;
}

interface RecentPlaybackProps {
  works: VoiceComicWork[];
  history: WatchRecord[];
  onPlay: (work: VoiceComicWork, version: VoiceComicVersion) => void;
  onBrowse: () => void;
}

function RecentPlayback({ works, history, onPlay, onBrowse }: RecentPlaybackProps) {
  const worksById = new Map(works.map((work) => [work.id, work]));
  const entries = history.flatMap((entry) => {
    const work = worksById.get(entry.workId);
    const version = work?.versions.find((candidate) => candidate.id === entry.versionId);
    return work && version ? [{ entry, work, version }] : [];
  });

  return <section className="voice-comic-web-recent" aria-labelledby="voice-comic-web-recent-title">
    <h1 id="voice-comic-web-recent-title">最近播放</h1>
    {entries.length ? <ul className="voice-comic-web-recent-list">
      {entries.map(({ entry, work, version }) => <li key={JSON.stringify([entry.workId, entry.versionId])}>
        <button type="button" onClick={() => onPlay(work, version)}>
          <ComicCover url={work.coverUrl} title={work.title} layout="compact" />
          <span className="voice-comic-web-recent-info">
            <strong>{work.title}</strong>
            <span>{version.edition === "translated" ? "汉化版" : "日文原版"} · {version.title}</span>
            <span>{entry.completed ? "已看完 · 重新播放" : entry.seconds > 0 ? `续播 · ${formatWatchPosition(entry.seconds)}` : "播放"}</span>
          </span>
          <Play aria-hidden="true" size={23} weight="fill" />
        </button>
      </li>)}
    </ul> : <div className="voice-comic-web-message">
      <ClockCounterClockwise aria-hidden="true" size={34} weight="light" />
      <p>在这台设备上播放的作品会出现在这里。</p>
      <button type="button" className="voice-comic-web-button" onClick={onBrowse}>浏览作品</button>
    </div>}
  </section>;
}

export function App() {
  usePointerInput();
  const [view, setView] = useState<View>("catalog");
  const [works, setWorks] = useState<VoiceComicWork[] | null>(null);
  const [history, setHistory] = useState(readWatchHistory);
  const [selection, setSelection] = useState<Selection | null>(null);
  const [pending, setPending] = useState(true);
  const [catalogIssue, setCatalogIssue] = useState(false);
  const [playIssue, setPlayIssue] = useState(false);
  const [revision, setRevision] = useState(0);
  const videoRef = useRef<HTMLVideoElement>(null);
  const activeTab = useRef<HTMLButtonElement>(null);
  const beforePlaybackFocus = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const request = new AbortController();
    setPending(true);
    setCatalogIssue(false);
    void catalogClient.loadWorks(request.signal).then((catalog) => {
      if (!request.signal.aborted) setWorks(catalog);
    }).catch(() => {
      if (!request.signal.aborted) setCatalogIssue(true);
    }).finally(() => {
      if (!request.signal.aborted) setPending(false);
    });
    return () => request.abort();
  }, [revision]);

  const browse = (nextView: View) => {
    if (nextView === view) return;
    setView(nextView);
    setPlayIssue(false);
    if (nextView === "recent") setHistory(readWatchHistory());
    window.scrollTo(0, 0);
  };

  const play = (work: VoiceComicWork, version: VoiceComicVersion) => {
    const mediaUrl = version.mediaUrl;
    try {
      if (!mediaUrl?.startsWith(mediaPrefix)) throw new Error();
      const path = mediaUrl.replace(/\?v=[a-f0-9]{24}$/, "");
      if (voiceComicTestResourceUrl(path.slice(voiceComicTestPrefix.length)) !== path) throw new Error();
    } catch {
      setPlayIssue(true);
      return;
    }
    const last = readWatchHistory().find((entry) => entry.workId === work.id && entry.versionId === version.id);
    beforePlaybackFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    // Safari needs playback to start during the original tap, so mount the media element before it ends.
    flushSync(() => {
      setPlayIssue(false);
      setSelection({ work, version, mediaUrl, resumeSeconds: last?.completed ? 0 : last?.seconds ?? 0 });
    });
    void videoRef.current?.play().catch(() => { /* Native controls are available if autoplay is blocked. */ });
  };

  const closePlayer = () => {
    setSelection(null);
    setHistory(readWatchHistory());
    requestAnimationFrame(() => {
      const previous = beforePlaybackFocus.current;
      if (previous?.isConnected) previous.focus({ preventScroll: true });
      else if (document.activeElement === document.body) activeTab.current?.focus({ preventScroll: true });
    });
  };

  return <>
    <header className="voice-comic-web-topbar">
      <div className="voice-comic-web-nav">
        <div className="voice-comic-web-brand"><FilmSlate aria-hidden="true" size={23} weight="duotone" />Kuma</div>
        <nav aria-label="资料库导航">
          <button ref={view === "catalog" ? activeTab : null} type="button" aria-pressed={view === "catalog"} onClick={() => browse("catalog")}>
            <Books aria-hidden="true" size={18} />资料库
          </button>
          <button ref={view === "recent" ? activeTab : null} type="button" aria-pressed={view === "recent"} onClick={() => browse("recent")}>
            <ClockCounterClockwise aria-hidden="true" size={18} />最近播放
          </button>
        </nav>
        <form className="voice-comic-web-actions" method="post" action="/logout">
          <button type="button" className="voice-comic-web-icon-button" aria-label="刷新资料库" title="刷新资料库"
            onClick={() => setRevision((current) => current + 1)} disabled={pending}>
            <ArrowClockwise aria-hidden="true" size={21} />
          </button>
          <button type="submit" className="voice-comic-web-icon-button" aria-label="退出登录" title="退出登录">
            <SignOut aria-hidden="true" size={21} />
          </button>
        </form>
      </div>
    </header>
    <main className="voice-comic-web-main">
      {catalogIssue ? <div className="voice-comic-web-notice" role="alert">
        <p>无法读取作品库，请检查连接后重试。</p>
        <button type="button" className="voice-comic-web-button" onClick={() => setRevision((current) => current + 1)}>重新连接</button>
      </div> : null}
      {playIssue ? <p className="voice-comic-web-notice" role="alert">此视频暂不可播放，请刷新资料库后重试。</p> : null}
      {works ? <div hidden={view !== "catalog"}>
        <VoiceComicLibraryView layout="web" works={works} onPlay={play} closeOnPlay
          emptyTitle="资料库暂无作品" emptyDescription="漫画服务收录作品后，刷新资料库即可查看。" />
      </div> : null}
      {works && view === "recent" ? <RecentPlayback works={works} history={history} onPlay={play} onBrowse={() => browse("catalog")} /> : null}
      {!works && pending ? <p className="voice-comic-web-message" role="status">正在读取音声漫画资料库…</p> : null}
    </main>
    {selection ? <VideoPlayer key={selection.mediaUrl} {...selection} videoRef={videoRef} onClose={closePlayer} /> : null}
  </>;
}
