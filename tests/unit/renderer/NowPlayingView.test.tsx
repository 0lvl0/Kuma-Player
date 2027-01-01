import { createRef, type ComponentProps } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NowPlayingView as PlaybackDetail } from "../../../src/renderer/components/NowPlayingView";
import { useNowPlayingQueue } from "../../../src/renderer/hooks/useNowPlayingQueue";
import { usePlaybackSubtitles } from "../../../src/renderer/hooks/usePlaybackSubtitles";
import { PlaybackScrubContext } from "../../../src/renderer/hooks/usePlaybackScrub";
import { SleepTimerContext, useSleepTimer } from "../../../src/renderer/hooks/useSleepTimer";
import { audioClock } from "../../../src/renderer/mobile/audioClock";
import type { WorkSummary } from "../../../src/renderer/components/types";
import type { SubtitleCue } from "../../../src/shared/types";

function NowPlayingView(props: Omit<ComponentProps<typeof PlaybackDetail>, "detailQueue">) {
  const detailQueue = useNowPlayingQueue({
    enabled: props.mediaType === "audio",
    hasLyrics: props.cues.length > 0 || !!props.subtitlePending,
    queueLength: props.queue.length,
  });
  return <PlaybackDetail {...props} detailQueue={detailQueue} />;
}

const work: WorkSummary = {
  id: "generic_folder:work",
  sourceType: "generic_folder",
  externalId: "work",
  rjCode: null,
  workKind: "folder",
  language: "zh",
  creator: "测试作者",
  title: "测试作品",
  coverPath: null,
  audioCount: 1,
  imageCount: 0,
  videoCount: 0,
  hasSubtitles: true,
  progress: 0,
  mediaFiles: [],
  subtitleFiles: [],
  metadataJson: null,
};

const cues: SubtitleCue[] = [
  {
    workId: 1,
    fileId: 1,
    startMs: 0,
    endMs: 1000,
    sourceText: "第一句",
    translatedText: "First line",
    editedText: null,
  },
  {
    workId: 1,
    fileId: 1,
    startMs: 1000,
    endMs: 2500,
    sourceText: "第二句",
    translatedText: "Second line",
    editedText: null,
  },
];

const subtitleProps = {
  availableSubtitles: [],
  currentSubtitlePath: null,
  onPlayQueueItem: vi.fn(),
  onSelectSubtitle: vi.fn(),
  onSubtitleFontScaleChange: vi.fn(),
  queue: [],
  subtitleFontScale: "medium" as const,
};

function movePointer(target: Element, pointerType: "mouse" | "touch") {
  // jsdom lacks PointerEvent, so fireEvent.pointerMove drops pointerType.
  const event = new MouseEvent("pointermove", { bubbles: true, buttons: pointerType === "touch" ? 1 : 0 });
  fireEvent(target, Object.assign(event, { pointerType }));
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("video resources", () => {
  const videoRef = createRef<HTMLVideoElement>();
  const album: WorkSummary = {
    ...work,
    coverPath: "https://example.invalid/cover.jpg",
    mediaFiles: Array.from({ length: 20 }, (_, index) => ({
      type: "image", path: String(index), relativePath: String(index), url: `https://example.invalid/${index}.jpg`,
    })),
  };
  const view = (mediaUrl: string | null, videoDocked = false, subtitles = cues, mediaType: "audio" | "video" = "video") => (
    <NowPlayingView {...subtitleProps} canNext canPrevious playing videoDocked={videoDocked}
      mediaType={mediaType} mediaUrl={mediaUrl} videoRef={videoRef} work={album} trackName="movie.mp4"
      currentTimeSeconds={1.2} durationSeconds={125} volume={1} cues={subtitles}
      queueIndex={0} queueLength={2} onBack={vi.fn()} onNext={vi.fn()} onPrevious={vi.fn()}
      onSeekBy={vi.fn()} onSeekTo={vi.fn()} onTogglePlay={vi.fn()} onVolumeChange={vi.fn()} />
  );

  it("only previews passive mouse movement on the timeline and keeps active touch scrubbing", () => {
    vi.stubGlobal("dlsitePlayer", { isTauri: true });
    const { container } = render(view("movie.mp4"));
    const slider = screen.getByLabelText("播放详情进度");
    const preview = () => container.querySelector(".playback-preview");
    movePointer(slider, "touch");
    expect(preview()).toBeNull();
    movePointer(slider, "mouse");
    expect(preview()).toHaveAttribute("data-hover");
    fireEvent.pointerDown(slider);
    expect(preview()).toBeNull();
    fireEvent.input(slider, { target: { value: "61" } });
    movePointer(slider, "touch");
    expect(preview()).toHaveTextContent("1:01");
    expect(preview()).not.toHaveAttribute("data-hover");
    fireEvent.pointerUp(slider);
    expect(preview()).toBeNull();
  });

  it("keeps video controls visible while holding a slider and resumes idle timing after release or cancellation", () => {
    vi.useFakeTimers();
    vi.stubGlobal("dlsitePlayer", { isTauri: true });
    const { container } = render(view("movie.mp4"));
    const stage = container.querySelector(".now-playing-video-stage");
    const slider = screen.getByLabelText("播放详情进度");
    const touch = (type: string, pointerId = 7) =>
      Object.assign(new MouseEvent(type, { bubbles: true }), { pointerId, pointerType: "touch", isPrimary: true });
    for (const release of ["pointerup", "pointercancel"]) {
      movePointer(slider, "mouse");
      fireEvent(slider, touch("pointerdown"));
      fireEvent(window, touch("pointerup", 9));
      act(() => vi.advanceTimersByTime(4000));
      expect(stage).toHaveAttribute("data-controls-visible", "true");
      fireEvent(window, touch(release));
      act(() => vi.advanceTimersByTime(3000));
      expect(stage).toHaveAttribute("data-controls-visible", "false");
    }
  });

  it("keeps the Tauri video page free of album art during URL resolution and formats only visible cues", () => {
    vi.stubGlobal("dlsitePlayer", { isTauri: true });
    const unused = vi.fn(() => "未播放");
    const subtitles = [...cues, { ...cues[1], startMs: 3500, endMs: 4500, get sourceText() { return unused(); } }];
    const { container, rerender } = render(view(null, false, subtitles));
    expect(container.querySelectorAll("img, canvas, video")).toHaveLength(0);
    expect(screen.queryByLabelText("同步字幕")).toBeNull();
    rerender(view("movie.mp4", false, subtitles));
    expect(screen.getByText("第二句")).toBeVisible();
    expect(screen.getByText("Second line")).toBeVisible();
    expect(unused).not.toHaveBeenCalled();
    expect(container.querySelector(".now-playing-video-controls")).toHaveStyle({ willChange: "auto" });
  });

  it("keeps the previous video subtitle and its translation during a gap", () => {
    vi.stubGlobal("dlsitePlayer", { isTauri: true });
    render(view("movie.mp4", false, [cues[0], { ...cues[1], startMs: 1500 }]));
    expect(screen.getByText("第一句")).toBeVisible();
    expect(screen.getByText("First line")).toBeVisible();
    expect(screen.queryByText("第二句")).toBeNull();
  });

  it("restores the audio transcript when switching away from a pending Tauri video", () => {
    vi.stubGlobal("dlsitePlayer", { isTauri: true });
    const observe = vi.fn();
    vi.stubGlobal("ResizeObserver", class {
      observe = observe;
      disconnect() {}
    });
    const { rerender } = render(view(null));
    rerender(view("track.wav", false, cues, "audio"));
    expect(observe).toHaveBeenCalledWith(screen.getByRole("region", { name: "同步字幕" }));
    expect(screen.getByText("第一句")).toBeVisible();
    expect(screen.getByText("第二句")).toBeVisible();
  });

  it("waits until WebKit picture in picture exits to release a detached video", async () => {
    vi.stubGlobal("dlsitePlayer", { isTauri: true });
    const { unmount } = render(view("movie.mp4"));
    const video = videoRef.current!;
    video.src = "movie.mp4";
    video.load = vi.fn();
    video.pause = vi.fn();
    Object.defineProperty(video, "paused", { value: false });
    const presentation = Object.assign(video, { webkitPresentationMode: "picture-in-picture" });
    unmount();
    await Promise.resolve();
    expect(video.load).not.toHaveBeenCalled();
    expect(video.pause).not.toHaveBeenCalled();
    presentation.webkitPresentationMode = "inline";
    video.dispatchEvent(new Event("webkitpresentationmodechanged"));
    expect(video.load).toHaveBeenCalledOnce();
    expect(video.pause).toHaveBeenCalledOnce();
    expect(video).not.toHaveAttribute("src");
  });

  it("only resets a detached Tauri video after the transport can save the old position", async () => {
    vi.stubGlobal("dlsitePlayer", { isTauri: true });
    const { rerender, unmount } = render(view("movie.mp4"));
    const video = videoRef.current!;
    video.src = "movie.mp4";
    video.currentTime = 12.5;
    video.pause = vi.fn();
    video.load = vi.fn(() => { video.currentTime = 0; });
    rerender(view("movie.mp4", true));
    rerender(view("movie.mp4"));
    rerender(view("next.mp4"));
    video.src = "next.mp4";
    await Promise.resolve();
    expect(videoRef.current).toBe(video);
    expect(video.pause).not.toHaveBeenCalled();
    expect(video.load).not.toHaveBeenCalled();
    rerender(view(null));
    expect(video.currentTime).toBe(12.5);
    await Promise.resolve();
    expect(video).not.toHaveAttribute("src");
    expect(video.load).toHaveBeenCalledOnce();
    rerender(view("third.mp4", true));
    const third = videoRef.current!;
    third.src = "third.mp4";
    third.pause = vi.fn();
    third.load = vi.fn();
    unmount();
    await Promise.resolve();
    expect(third.load).toHaveBeenCalledOnce();
  });
});

describe("NowPlayingView", () => {
  it("拖动进度接管手动浏览，松手跨句立即对齐，恢复播放后继续平滑跟随", () => {
    const clock = { previewing: false, settlingScrub: false, preview: vi.fn(), seek: vi.fn(), acceptsTime: vi.fn() };
    const scope = { mediaUrl: "track.wav", transport: { current: clock } };
    const view = (time: number) => <PlaybackScrubContext.Provider value={scope}>
      <NowPlayingView {...subtitleProps} mediaType="audio" mediaUrl={scope.mediaUrl} cues={cues} work={work}
        currentTimeSeconds={time} durationSeconds={125} trackName="track.wav" playing volume={1}
        canNext={false} canPrevious={false} queueIndex={0} queueLength={1} videoRef={createRef<HTMLVideoElement>()}
        onBack={vi.fn()} onNext={vi.fn()} onPrevious={vi.fn()} onSeekBy={vi.fn()} onSeekTo={vi.fn()}
        onTogglePlay={vi.fn()} onVolumeChange={vi.fn()} />
    </PlaybackScrubContext.Provider>;
    const { rerender } = render(view(0));
    const lyrics = screen.getByRole("region", { name: "同步字幕" });
    const scrollTo = vi.fn();
    Object.defineProperties(lyrics, { scrollTo: { value: scrollTo }, clientHeight: { value: 200 } });
    clock.previewing = true;
    rerender(view(1.5));
    clock.previewing = false;
    clock.settlingScrub = true;
    rerender(view(0.5));
    clock.settlingScrub = false;
    rerender(view(1));
    expect(scrollTo.mock.calls.map(([options]) => options.behavior)).toEqual(["instant", "instant", "smooth"]);
    fireEvent.wheel(lyrics);
    scrollTo.mockClear();
    rerender(view(0.5));
    expect(scrollTo).not.toHaveBeenCalled();
    clock.previewing = true;
    rerender(view(1.5));
    expect(scrollTo).toHaveBeenCalledWith(expect.objectContaining({ behavior: "instant" }));

    // Natural progress within a line must not take over from the reader,
    // but a deliberate scrub within that same line must do so immediately.
    clock.previewing = false;
    fireEvent.wheel(lyrics);
    scrollTo.mockClear();
    rerender(view(1.6));
    expect(scrollTo).not.toHaveBeenCalled();
    clock.previewing = true;
    rerender(view(1.7));
    expect(scrollTo).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ behavior: "instant" }));
    rerender(view(1.8));
    expect(scrollTo).toHaveBeenCalledTimes(1);
  });

  it.each([true, false])("防剧透回退后仅在键盘焦点行被移除时恢复跟随，移除 %s", removed => {
    vi.useFakeTimers();
    const timing = { delayMs: 0, hideFuture: true, saved: true, setDelayMs: vi.fn(), setHideFuture: vi.fn() };
    const onSeekBy = vi.fn();
    const view = (time: number) => <NowPlayingView {...subtitleProps} subtitleTiming={timing}
      mediaType="audio" mediaUrl="track.wav" cues={cues} work={work} currentTimeSeconds={time}
      durationSeconds={125} trackName="track.wav" playing volume={1} canNext={false} canPrevious={false}
      queueIndex={0} queueLength={1} videoRef={createRef<HTMLVideoElement>()} onBack={vi.fn()}
      onNext={vi.fn()} onPrevious={vi.fn()} onSeekBy={onSeekBy} onSeekTo={vi.fn()}
      onTogglePlay={vi.fn()} onVolumeChange={vi.fn()} />;
    const { rerender } = render(view(1.5));
    const lyrics = screen.getByRole("region", { name: "同步字幕" });
    const scrollTo = vi.fn();
    Object.defineProperty(lyrics, "scrollTo", { value: scrollTo });
    const button = screen.getByText(removed ? "第二句" : "第一句").closest("button")!;
    // WebKit can remove a focused button without dispatching focusout.
    if (removed) button.addEventListener("focusout", event => event.stopPropagation(), { once: true });
    act(() => button.focus());
    expect(button).toHaveFocus();
    scrollTo.mockClear();
    fireEvent.keyDown(button, { key: "ArrowLeft" });
    expect(onSeekBy).toHaveBeenCalledWith(-15);
    rerender(view(0));
    expect(button.isConnected).toBe(!removed);
    act(() => vi.advanceTimersByTime(2999));
    expect(scrollTo).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1));
    expect(scrollTo).toHaveBeenCalledTimes(removed ? 1 : 0);
    rerender(view(1.5));
    expect(scrollTo).toHaveBeenCalledTimes(removed ? 2 : 0);
    if (!removed) expect(button).toHaveFocus();
  });

  it("waits three seconds after manual scrolling and follows the latest cue, including after a drag", () => {
    vi.useFakeTimers();
    const onSeekTo = vi.fn();
    const view = (time: number, currentCues = cues) => (
      <NowPlayingView
        {...subtitleProps}
        canNext={false}
        canPrevious={false}
        cues={currentCues}
        currentTimeSeconds={time}
        durationSeconds={125}
        mediaType="audio"
        mediaUrl="file:///track.wav"
        onBack={vi.fn()}
        onNext={vi.fn()}
        onPrevious={vi.fn()}
        onSeekBy={vi.fn()}
        onSeekTo={onSeekTo}
        onTogglePlay={vi.fn()}
        onVolumeChange={vi.fn()}
        playing
        queueIndex={0}
        queueLength={1}
        trackName="track.wav"
        videoRef={createRef<HTMLVideoElement>()}
        volume={0.8}
        work={work}
      />
    );
    const { rerender, unmount } = render(view(0.2));
    const lyrics = screen.getByRole("region", { name: "同步字幕" });
    const scrollTo = vi.fn();
    Object.defineProperties(lyrics, {
      scrollTo: { value: scrollTo },
      scrollTop: { value: 50, writable: true },
      clientHeight: { value: 200 },
    });
    vi.spyOn(lyrics, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 100, 300, 200));
    vi.spyOn(screen.getByText("第一句").closest("p")!, "getBoundingClientRect")
      .mockReturnValue(new DOMRect(0, 140, 300, 40));
    vi.spyOn(screen.getByText("第二句").closest("p")!, "getBoundingClientRect")
      .mockReturnValue(new DOMRect(0, 300, 300, 40));

    fireEvent.wheel(lyrics, { deltaY: 100 });
    scrollTo.mockClear();
    // 同一字幕文件的后台翻译更新不能提前取消手动浏览保护。
    rerender(view(1.2, cues.map((cue) => ({ ...cue, translatedText: `Updated ${cue.translatedText}` }))));
    act(() => vi.advanceTimersByTime(2900));
    expect(scrollTo).not.toHaveBeenCalled();
    fireEvent.scroll(lyrics);
    act(() => vi.advanceTimersByTime(2999));
    expect(scrollTo).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(1));
    expect(scrollTo).toHaveBeenLastCalledWith({ top: 170, behavior: "smooth" });

    fireEvent(lyrics, new MouseEvent("pointerdown", { button: 0, bubbles: true }));
    scrollTo.mockClear();
    rerender(view(0.2));
    act(() => vi.advanceTimersByTime(4000));
    expect(scrollTo).not.toHaveBeenCalled();
    fireEvent.pointerUp(document);
    act(() => vi.advanceTimersByTime(3000));
    expect(scrollTo).toHaveBeenLastCalledWith({ top: 10, behavior: "smooth" });

    fireEvent.wheel(lyrics);
    scrollTo.mockClear();
    fireEvent.click(screen.getByRole("button", { name: /跳转到 0:01：第二句/ }));
    expect(onSeekTo).toHaveBeenLastCalledWith(1);
    expect(scrollTo).toHaveBeenLastCalledWith({ top: 170, behavior: "smooth" });
    rerender(view(1.2));
    scrollTo.mockClear();
    act(() => vi.advanceTimersByTime(3000));
    expect(scrollTo).not.toHaveBeenCalled();

    fireEvent.wheel(lyrics);
    scrollTo.mockClear();
    unmount();
    act(() => vi.advanceTimersByTime(3000));
    expect(scrollTo).not.toHaveBeenCalled();
  });

  it.each([true, false])("seeks a subtitle with a native button without changing playing=%s", (playing) => {
    const onSeekTo = vi.fn();
    const onTogglePlay = vi.fn();
    render(
      <NowPlayingView
        {...subtitleProps}
        canNext={false}
        canPrevious={false}
        cues={[cues[0], { ...cues[1], startMs: 1250 }]}
        currentTimeSeconds={0.2}
        durationSeconds={125}
        mediaType="audio"
        mediaUrl="file:///track.wav"
        onBack={vi.fn()}
        onNext={vi.fn()}
        onPrevious={vi.fn()}
        onSeekBy={vi.fn()}
        onSeekTo={onSeekTo}
        onTogglePlay={onTogglePlay}
        onVolumeChange={vi.fn()}
        playing={playing}
        queueIndex={0}
        queueLength={1}
        trackName="track.wav"
        videoRef={createRef<HTMLVideoElement>()}
        volume={0.8}
        work={work}
      />,
    );
    const button = screen.getByRole("button", { name: /跳转到 0:01：第二句/ });
    expect(button.tagName).toBe("BUTTON");
    expect(button).toHaveAttribute("type", "button");
    fireEvent.click(button);
    expect(onSeekTo).toHaveBeenLastCalledWith(1.25);

    const lyrics = screen.getByRole("region", { name: "同步字幕" });
    const scrollTo = vi.fn();
    Object.defineProperty(lyrics, "scrollTo", { value: scrollTo });
    for (const key of ["Enter", " "]) {
      button.focus();
      expect(scrollTo).toHaveBeenCalledWith({ top: lyrics.scrollTop, behavior: "instant" });
      scrollTo.mockClear();
      // jsdom does not synthesize native button clicks from keys. Verify our scroll
      // listener leaves activation untouched, then deliver that native click.
      expect(fireEvent.keyDown(button, { key })).toBe(true);
      expect(fireEvent.keyUp(button, { key })).toBe(true);
      expect(scrollTo).not.toHaveBeenCalled();
      fireEvent.click(button, { detail: 0 });
      expect(onSeekTo).toHaveBeenLastCalledWith(1.25);
      expect(lyrics).toHaveFocus();
      scrollTo.mockClear();
    }
    expect(onSeekTo).toHaveBeenCalledTimes(3);
    expect(onTogglePlay).not.toHaveBeenCalled();
  });

  it("shows album art and highlights the current subtitle cue", () => {
    render(
      <NowPlayingView
        {...subtitleProps}
        canNext
        canPrevious
        cues={cues}
        currentTimeSeconds={1.2}
        durationSeconds={125}
        mediaType="audio"
        mediaUrl="file:///track.wav"
        onNext={vi.fn()}
        onBack={vi.fn()}
        onPrevious={vi.fn()}
        onSeekBy={vi.fn()}
        onSeekTo={vi.fn()}
        onTogglePlay={vi.fn()}
        onVolumeChange={vi.fn()}
        playing={false}
        queueIndex={1}
        queueLength={3}
        trackName="track.wav"
        videoRef={createRef<HTMLVideoElement>()}
        volume={0.8}
        work={work}
      />,
    );

    expect(screen.getByLabelText("正在播放封面")).toBeTruthy();
    expect(screen.getByText("测试作品")).toBeTruthy();
    expect(screen.getByText("track.wav")).toBeTruthy();
    expect(screen.getByText("第二句")).toHaveClass("active");
    expect(screen.getByText("Second line")).toBeTruthy();
    expect(screen.queryByLabelText("播放控制")).toBeNull();
    expect(screen.queryByLabelText("播放详情进度")).toBeNull();
    expect(screen.getByLabelText("当前队列位置")).toHaveTextContent("播放队列 2 / 3");
    expect(screen.getByRole("region", { name: "正在播放详情" })).not.toHaveClass("video-immersive");
  });

  it("shows an inline queue until timed subtitles arrive, then honors reduced motion when jumping", () => {
    const onPlayQueueItem = vi.fn();
    const queue = ["01 · 雨音.wav", "02 · 晴空.wav"].map((relativePath) => ({
      relativePath, type: "audio" as const, path: relativePath, url: `file:///${relativePath}`,
    }));
    const view = (currentCues: SubtitleCue[], queueIndex = 1) => (
      <NowPlayingView
        {...subtitleProps}
        canNext={false}
        canPrevious
        cues={currentCues}
        currentTimeSeconds={1.2}
        durationSeconds={125}
        mediaType="audio"
        mediaUrl={queue[queueIndex].url}
        onNext={vi.fn()}
        onBack={vi.fn()}
        onPrevious={vi.fn()}
        onSeekBy={vi.fn()}
        onSeekTo={vi.fn()}
        onTogglePlay={vi.fn()}
        onVolumeChange={vi.fn()}
        onPlayQueueItem={onPlayQueueItem}
        playing
        queue={queue}
        queueIndex={queueIndex}
        queueLength={2}
        trackName={queue[queueIndex].relativePath}
        videoRef={createRef<HTMLVideoElement>()}
        volume={0.8}
        work={work}
      />
    );
    const { rerender } = render(view([]));
    expect(screen.getByRole("region", { name: "当前作品队列" })).toBeVisible();
    expect(screen.getByRole("button", { name: /播放队列第 2 项/ })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "返回" })).toHaveFocus();
    const first = screen.getByRole("button", { name: /播放队列第 1 项/ });
    const reveal = vi.fn();
    Object.defineProperty(first, "scrollIntoView", { value: reveal });
    fireEvent.click(screen.getByText("雨音"));
    expect(onPlayQueueItem).toHaveBeenCalledWith(0);
    rerender(view([], 0));
    expect(reveal).toHaveBeenCalledWith({ block: "nearest" });
    expect(first).not.toHaveFocus();

    rerender(view(cues));
    expect(screen.queryByRole("region", { name: "当前作品队列" })).toBeNull();
    const lyrics = screen.getByRole("region", { name: "同步字幕" });
    const toggle = screen.getByRole("button", { name: "播放队列" });
    const gallery = screen.getByRole("region", { name: "作品图片浏览器" });
    fireEvent.click(toggle);
    const list = screen.getByRole("region", { name: "当前作品队列" });
    expect(toggle).toHaveAttribute("aria-controls", list.id);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(list.parentElement).toBe(lyrics.parentElement);
    expect(lyrics).toHaveAttribute("inert");
    expect(screen.queryByRole("region", { name: "同步字幕" })).toBeNull();
    expect(screen.queryByRole("dialog", { name: "播放队列" })).toBeNull();
    expect(screen.getByRole("button", { name: /播放队列第 2 项/ })).toHaveFocus();
    rerender(view(cues, 0));
    expect(screen.getByRole("region", { name: "当前作品队列" })).toBe(list);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.getByRole("region", { name: "同步字幕" })).toBe(lyrics);
    expect(screen.getByRole("region", { name: "作品图片浏览器" })).toBe(gallery);
    expect(list).toHaveAttribute("inert");
    expect(toggle).toHaveFocus();
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    const scrollTo = vi.fn();
    Object.defineProperty(lyrics, "scrollTo", { value: scrollTo });
    vi.stubGlobal("matchMedia", () => ({ matches: true }));
    try {
      fireEvent.click(screen.getByRole("button", { name: /跳转到 0:00/ }));
      expect(scrollTo).toHaveBeenCalledWith(expect.objectContaining({ behavior: "instant" }));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("uses a single immersive video stage with overlay controls and only the active subtitle", () => {
    const onBack = vi.fn();
    const { container } = render(
      <NowPlayingView
        {...subtitleProps}
        canNext
        canPrevious
        cues={cues}
        currentTimeSeconds={1.2}
        durationSeconds={125}
        mediaType="video"
        mediaUrl="file:///movie.mp4"
        onBack={onBack}
        onNext={vi.fn()}
        onPrevious={vi.fn()}
        onSeekBy={vi.fn()}
        onSeekTo={vi.fn()}
        onTogglePlay={vi.fn()}
        onVolumeChange={vi.fn()}
        playing
        queueIndex={0}
        queueLength={2}
        trackName="movie.mp4"
        videoRef={createRef<HTMLVideoElement>()}
        volume={0.8}
        work={work}
      />,
    );

    const region = screen.getByRole("region", { name: "正在播放详情" });
    expect(region).toHaveClass("video-immersive");
    // Selecting a source is the transport's responsibility, including after gateway recovery.
    expect(screen.getByLabelText("正在播放视频")).not.toHaveAttribute("src");
    expect(screen.getByRole("heading", { name: "movie.mp4" })).toBeTruthy();
    expect(screen.getByText("第二句")).toBeTruthy();
    expect(screen.getByText("Second line")).toBeTruthy();
    expect(screen.queryByText("第一句")).toBeNull();
    expect(screen.queryByText("暂未识别到字幕")).toBeNull();
    expect(container.querySelector(".now-playing-layout")).toBeNull();

    const requestFullscreen = vi.fn().mockResolvedValue(undefined);
    const stage = container.querySelector(".now-playing-video-stage") as HTMLElement;
    Object.defineProperty(stage, "requestFullscreen", { configurable: true, value: requestFullscreen });
    fireEvent.click(screen.getByRole("button", { name: "全屏播放" }));
    fireEvent.click(screen.getByRole("button", { name: "返回" }));

    expect(requestFullscreen).toHaveBeenCalledOnce();
    expect(onBack).toHaveBeenCalledOnce();
  });

  it("auto hides video controls and ignores touch movement while accepting mouse motion, taps and keys", () => {
    vi.useFakeTimers();
    const onSeekBy = vi.fn();
    const onTogglePlay = vi.fn();
    const videoRef = createRef<HTMLVideoElement>();
    const view = (currentTimeSeconds: number, playing = true) => (
      <NowPlayingView
        {...subtitleProps}
        canNext
        canPrevious
        cues={[]}
        currentTimeSeconds={currentTimeSeconds}
        durationSeconds={120}
        mediaType="video"
        mediaUrl="file:///movie.mp4"
        onBack={vi.fn()}
        onNext={vi.fn()}
        onPrevious={vi.fn()}
        onSeekBy={onSeekBy}
        onSeekTo={vi.fn()}
        onTogglePlay={onTogglePlay}
        onVolumeChange={vi.fn()}
        playing={playing}
        queueIndex={0}
        queueLength={2}
        trackName="movie.mp4"
        videoRef={videoRef}
        volume={0.8}
        work={work}
      />
    );
    const { container, rerender } = render(view(30));

    const stage = container.querySelector(".now-playing-video-stage") as HTMLElement;
    const video = screen.getByLabelText("正在播放视频");
    expect(stage).toHaveAttribute("data-controls-visible", "true");

    act(() => vi.advanceTimersByTime(1000));
    rerender(view(31, false));
    act(() => vi.advanceTimersByTime(1999));
    expect(stage).toHaveAttribute("data-controls-visible", "true");
    act(() => vi.advanceTimersByTime(1));
    expect(stage).toHaveAttribute("data-controls-visible", "false");

    movePointer(video, "touch");
    expect(stage).toHaveAttribute("data-controls-visible", "false");
    movePointer(stage, "mouse");
    expect(stage).toHaveAttribute("data-controls-visible", "true");
    act(() => vi.advanceTimersByTime(2999));
    movePointer(stage, "mouse");
    act(() => vi.advanceTimersByTime(2999));
    expect(stage).toHaveAttribute("data-controls-visible", "true");
    movePointer(video, "touch");
    act(() => vi.advanceTimersByTime(1));
    expect(stage).toHaveAttribute("data-controls-visible", "false");

    fireEvent.keyDown(document, { key: "ArrowRight" });
    expect(stage).toHaveAttribute("data-controls-visible", "true");
    expect(onSeekBy).toHaveBeenCalledWith(15);
    act(() => vi.advanceTimersByTime(3000));
    expect(stage).toHaveAttribute("data-controls-visible", "false");

    fireEvent.click(video);
    expect(stage).toHaveAttribute("data-controls-visible", "true");
    fireEvent.click(video);
    expect(stage).toHaveAttribute("data-controls-visible", "false");
    fireEvent.click(video);
    expect(stage).toHaveAttribute("data-controls-visible", "true");
    expect(onTogglePlay).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "前进15秒" }));
    expect(stage).toHaveAttribute("data-controls-visible", "true");
    expect(onSeekBy).toHaveBeenCalledWith(15);
    act(() => vi.advanceTimersByTime(2999));
    expect(stage).toHaveAttribute("data-controls-visible", "true");
    act(() => vi.advanceTimersByTime(1));
    expect(stage).toHaveAttribute("data-controls-visible", "false");
  });

  it("routes every immersive video control through the shared playback transport", () => {
    const onPrevious = vi.fn();
    const onNext = vi.fn();
    const onTogglePlay = vi.fn();
    const onSeekBy = vi.fn();
    const onSeekTo = vi.fn();
    const onVolumeChange = vi.fn();
    const videoRef = createRef<HTMLVideoElement>();

    const view = (volume: number) => (
      <NowPlayingView
        {...subtitleProps}
        canNext
        canPrevious
        cues={[]}
        currentTimeSeconds={30}
        durationSeconds={120}
        mediaType="video"
        mediaUrl="file:///movie.mp4"
        onBack={vi.fn()}
        onNext={onNext}
        onPrevious={onPrevious}
        onSeekBy={onSeekBy}
        onSeekTo={onSeekTo}
        onTogglePlay={onTogglePlay}
        onVolumeChange={onVolumeChange}
        playing={false}
        queueIndex={0}
        queueLength={2}
        trackName="track.wav"
        videoRef={videoRef}
        volume={volume}
        work={work}
      />
    );
    const { rerender } = render(view(0.8));

    fireEvent.click(screen.getByRole("button", { name: "上一项" }));
    fireEvent.click(screen.getByRole("button", { name: "后退15秒" }));
    fireEvent.click(screen.getByRole("button", { name: "播放" }));
    fireEvent.click(screen.getByRole("button", { name: "前进15秒" }));
    fireEvent.click(screen.getByRole("button", { name: "下一项" }));
    fireEvent.change(screen.getByLabelText("播放详情进度"), { target: { value: "75" } });
    fireEvent.change(screen.getByLabelText("播放详情音量"), { target: { value: "0.4" } });
    expect(screen.queryByLabelText("播放详情倍速")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "静音" }));
    rerender(view(0));
    fireEvent.click(screen.getByRole("button", { name: "取消静音" }));

    expect(onPrevious).toHaveBeenCalledOnce();
    expect(onNext).toHaveBeenCalledOnce();
    expect(onTogglePlay).toHaveBeenCalledOnce();
    expect(onSeekBy).toHaveBeenNthCalledWith(1, -15);
    expect(onSeekBy).toHaveBeenNthCalledWith(2, 15);
    expect(onSeekTo).toHaveBeenCalledWith(75);
    expect(onVolumeChange).toHaveBeenNthCalledWith(1, 0.4);
    expect(onVolumeChange).toHaveBeenNthCalledWith(2, 0);
    expect(onVolumeChange).toHaveBeenNthCalledWith(3, 0.8);
  });

  it("uses configured arrow-key intervals, preserves focused controls, and exits on Escape", () => {
    const onBack = vi.fn();
    const onSeekBy = vi.fn();
    const onPlayQueueItem = vi.fn();
    const { unmount } = render(
      <NowPlayingView
        {...subtitleProps}
        canNext
        canPrevious
        cues={[]}
        currentTimeSeconds={30}
        durationSeconds={120}
        mediaType="audio"
        mediaUrl="file:///track.wav"
        onBack={onBack}
        onNext={vi.fn()}
        onPrevious={vi.fn()}
        onPlayQueueItem={onPlayQueueItem}
        onSeekBy={onSeekBy}
        onSeekTo={vi.fn()}
        onTogglePlay={vi.fn()}
        onVolumeChange={vi.fn()}
        playing={false}
        queueIndex={0}
        queueLength={1}
        queue={[{ type: "audio", path: "/track.wav", relativePath: "track.wav", url: "file:///track.wav" }]}
        seekBackwardSeconds={7}
        seekForwardSeconds={12}
        trackName="track.wav"
        videoRef={createRef<HTMLVideoElement>()}
        volume={0.8}
        work={work}
      />,
    );

    expect(screen.queryByRole("button", { name: "后退7秒" })).toBeNull();
    expect(screen.queryByRole("button", { name: "前进12秒" })).toBeNull();
    fireEvent.keyDown(document, { key: "ArrowLeft" });
    fireEvent.keyDown(document, { key: "ArrowRight" });
    fireEvent.keyDown(document, { key: "ArrowRight", repeat: true });
    expect(onSeekBy.mock.calls).toEqual([[-7], [12], [12]]);

    const backButton = screen.getByRole("button", { name: "返回" });
    backButton.focus();
    fireEvent.keyDown(backButton, { key: "ArrowRight" });
    expect(onSeekBy).toHaveBeenLastCalledWith(12);

    const subtitleTrigger = screen.getByRole("button", { name: "字幕设置" });
    fireEvent.click(subtitleTrigger);
    expect(screen.queryByLabelText("沉浸页字幕模式")).not.toBeInTheDocument();
    const fontScale = screen.getByRole("radio", { name: "中", checked: true });
    expect(screen.getAllByRole("radio")).toHaveLength(3);
    expect(screen.queryByRole("combobox")).toBeNull();
    fireEvent.keyDown(fontScale, { key: "ArrowRight" });
    fireEvent.keyDown(fontScale, { key: "ArrowLeft" });
    fireEvent.keyDown(document, { key: "ArrowRight", metaKey: true });
    expect(onSeekBy).toHaveBeenCalledTimes(4);

    fireEvent.keyDown(document, { key: "Escape", metaKey: true });
    expect(onBack).not.toHaveBeenCalled();

    expect(screen.getByRole("dialog", { name: "字幕设置" })).toBeInTheDocument();
    expect(fontScale).toHaveFocus();
    fireEvent.keyDown(fontScale, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "字幕设置" })).not.toBeInTheDocument();
    expect(subtitleTrigger).toHaveFocus();
    expect(onBack).not.toHaveBeenCalled();

    fireEvent.click(subtitleTrigger);
    fireEvent.pointerDown(screen.getByLabelText("正在播放封面"));
    expect(screen.queryByRole("dialog", { name: "字幕设置" })).not.toBeInTheDocument();
    expect(onBack).not.toHaveBeenCalled();

    const queueTrigger = screen.getByRole("button", { name: "播放队列" });
    fireEvent.click(queueTrigger);
    const queueItem = screen.getByRole("button", { name: "播放队列第 1 项：track" });
    expect(queueItem).toHaveFocus();
    fireEvent.click(queueItem);
    expect(onPlayQueueItem).toHaveBeenCalledWith(0);
    expect(screen.queryByRole("region", { name: "当前作品队列" })).toBeNull();
    expect(screen.queryByRole("dialog", { name: "播放队列" })).not.toBeInTheDocument();
    expect(queueTrigger).toHaveFocus();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onBack).toHaveBeenCalledOnce();

    unmount();
    fireEvent.keyDown(document, { key: "ArrowRight" });
    expect(onSeekBy).toHaveBeenCalledTimes(4);
  });

  it("exits document fullscreen first and falls back to closing when fullscreen exit fails", async () => {
    const fullscreenDescriptor = Object.getOwnPropertyDescriptor(document, "fullscreenElement");
    const exitFullscreenDescriptor = Object.getOwnPropertyDescriptor(document, "exitFullscreen");
    const exitFullscreen = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(document, "fullscreenElement", {
      configurable: true,
      value: document.body,
    });
    Object.defineProperty(document, "exitFullscreen", {
      configurable: true,
      value: exitFullscreen,
    });
    const onBack = vi.fn();
    const view = render(
      <NowPlayingView
        {...subtitleProps}
        canNext={false}
        canPrevious={false}
        cues={[]}
        currentTimeSeconds={30}
        durationSeconds={120}
        mediaType="video"
        mediaUrl="file:///movie.mp4"
        onBack={onBack}
        onNext={vi.fn()}
        onPrevious={vi.fn()}
        onSeekBy={vi.fn()}
        onSeekTo={vi.fn()}
        onTogglePlay={vi.fn()}
        onVolumeChange={vi.fn()}
        playing={false}
        queueIndex={0}
        queueLength={1}
        trackName="movie.mp4"
        videoRef={createRef<HTMLVideoElement>()}
        volume={0.8}
        work={work}
      />,
    );

    try {
      fireEvent.keyDown(document, { key: "Escape" });
      expect(exitFullscreen).toHaveBeenCalledOnce();
      expect(onBack).not.toHaveBeenCalled();

      exitFullscreen.mockRejectedValueOnce(new Error("fullscreen transition failed"));
      await act(async () => {
        fireEvent.keyDown(document, { key: "Escape" });
        await Promise.resolve();
      });
      expect(onBack).toHaveBeenCalledOnce();
    } finally {
      view.unmount();
      if (fullscreenDescriptor) {
        Object.defineProperty(document, "fullscreenElement", fullscreenDescriptor);
      } else {
        Reflect.deleteProperty(document, "fullscreenElement");
      }
      if (exitFullscreenDescriptor) {
        Object.defineProperty(document, "exitFullscreen", exitFullscreenDescriptor);
      } else {
        Reflect.deleteProperty(document, "exitFullscreen");
      }
    }
  });
});

describe("Tauri 移动播放页", () => {
  const tracks = ["开场", "第二章"].map((name, i) => ({
    id: String(i), type: "audio" as const, path: name + ".mp3", relativePath: name + ".mp3", url: name,
  }));
  function mobile(phone: boolean) {
    vi.stubGlobal("dlsitePlayer", { isTauri: true, isMobile: true });
    vi.stubGlobal("matchMedia", (query: string) =>
      Object.assign(new EventTarget(), { matches: query.includes("max-width") ? phone : false }));
    return {
      ...subtitleProps, work, cues, trackName: tracks[0].relativePath, mediaType: "audio" as const,
      mediaUrl: "file.mp3", playing: true, videoRef: createRef<HTMLVideoElement>(),
      currentTimeSeconds: 1.2, durationSeconds: 125, volume: 1, queue: tracks,
      queueIndex: 0, queueLength: tracks.length, canNext: true, canPrevious: false,
      onBack: vi.fn(), onNext: vi.fn(), onPrevious: vi.fn(), onSeekBy: vi.fn(), onSeekTo: vi.fn(),
      onTogglePlay: vi.fn(), onVolumeChange: vi.fn(), onPlayQueueItem: vi.fn(), onSubtitleFontScaleChange: vi.fn(),
    };
  }

  it.each(["桌面", "平板", "手机"])("%s 无字幕自动展开队列，手动收起后保持提示，再次进入恢复默认", device => {
    const props = mobile(device === "手机");
    if (device === "桌面") vi.stubGlobal("dlsitePlayer", { isTauri: true });
    const view = (seconds: number, subtitlePending = false) => (
      <NowPlayingView {...props} cues={[]} currentTimeSeconds={seconds} subtitlePending={subtitlePending} />
    );
    const toggle = () => screen.getByRole("button", { name: "播放队列" });
    const { rerender, unmount } = render(view(1, true));
    expect(toggle()).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByText("正在读取字幕…")).toBeVisible();
    expect(screen.queryByText("暂未识别到字幕")).toBeNull();
    rerender(view(2));
    expect(toggle()).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(toggle());
    rerender(view(3));
    expect(toggle()).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByText("暂未识别到字幕")).toBeVisible();
    fireEvent.click(toggle());
    expect(toggle()).toHaveAttribute("aria-expanded", "true");
    fireEvent.keyDown(document, { key: "Escape" });
    expect(toggle()).toHaveAttribute("aria-expanded", "false");
    expect(props.onBack).not.toHaveBeenCalled();
    unmount();
    render(view(4));
    expect(toggle()).toHaveAttribute("aria-expanded", "true");
    expect(props.onPlayQueueItem).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /^播放队列第 2 项/ }));
    expect(props.onPlayQueueItem).toHaveBeenCalledWith(1);
    expect(toggle()).toHaveAttribute("aria-expanded", "true");
  });

  it.each([true, false])("首句开始前防剧透只保留模糊预览，关闭防剧透直接看到首句，移动端 %s", isMobile => {
    const props = mobile(false);
    vi.stubGlobal("dlsitePlayer", { isTauri: true, isMobile });
    const view = (hideFuture: boolean) => <NowPlayingView {...props} currentTimeSeconds={0}
      subtitleTiming={{ delayMs: 500, hideFuture, saved: true, setDelayMs: vi.fn(), setHideFuture: vi.fn() }} />;
    const { rerender } = render(view(true));
    const pane = screen.getByRole("region", { name: "同步字幕" });
    expect(pane).toHaveTextContent(/^$/);
    expect(pane.querySelectorAll('.subtitle-preview[aria-hidden="true"] canvas')).toHaveLength(2);
    expect(pane.querySelector("button")).toBeNull();
    rerender(view(false));
    expect(screen.getByText("第一句").closest("button")).not.toHaveAttribute("aria-current");
    expect(pane.querySelector(".subtitle-preview")).toBeNull();
  });

  it.each([
    ["audio", false], ["audio", true], ["video", false], ["video", true],
  ] as const)("%s 播放页慢切换持续显示旧字幕，失败后原地重试，移动端 %s", async (mediaType, isMobile) => {
    const props = mobile(false);
    let reject!: (reason: unknown) => void;
    const invoke = vi.fn().mockResolvedValueOnce(cues)
      .mockReturnValueOnce(new Promise((_resolve, fail) => { reject = fail; }))
      .mockResolvedValueOnce([{ ...cues[1], sourceText: "备用字幕", translatedText: null }]);
    vi.stubGlobal("dlsitePlayer", { isTauri: true, isMobile, invoke });
    const files = ["原字幕.srt", "备用.srt"].map(name => ({ path: "/" + name, url: "file", relativePath: name }));
    const track = { ...tracks[0], type: mediaType, matchedSubtitle: files[0] };
    const album = { ...work, subtitleFiles: files, mediaFiles: [track] };
    function Player() {
      const { cues, selection, path, select } = usePlaybackSubtitles(album.id, track, album.id, album);
      return <NowPlayingView {...props} work={album} mediaType={mediaType} cues={cues} currentSubtitlePath={path}
        subtitleSelection={selection} availableSubtitles={files} onSelectSubtitle={select} />;
    }
    render(<Player />);
    expect(await screen.findByText("第二句")).toBeInTheDocument();
    const settings = () => fireEvent.click(screen.getByRole("button", { name: isMobile ? "播放设置" : "字幕设置" }));
    const selector = () => screen.getByLabelText("沉浸页字幕文件");
    settings();
    if (isMobile) {
      fireEvent.click(screen.getByRole("button", { name: "备用.srt" }));
      expect(screen.queryByRole("dialog")).toBeNull();
    } else {
      fireEvent.change(selector(), { target: { value: files[1].path } });
      expect(selector()).toHaveValue(files[1].path);
      expect(selector()).toHaveAttribute("aria-busy", "true");
    }
    expect(screen.getByText("正在切换字幕…")).toBeVisible();
    expect(screen.getByText("第二句")).toBeInTheDocument();
    await act(async () => reject(new Error("网络暂时不可用。")));
    expect(screen.getByRole("alert")).toHaveTextContent("网络暂时不可用。");
    expect(screen.getByText("第二句")).toBeInTheDocument();
    if (!isMobile) expect(selector()).toHaveValue(files[0].path);
    fireEvent.click(screen.getByRole("button", { name: "重试加载字幕" }));
    expect(await screen.findByText("备用字幕")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText("第二句")).toBeNull();
    expect(invoke).toHaveBeenCalledTimes(3);
    expect(props.onTogglePlay).not.toHaveBeenCalled();
  });

  it.each([
    [true, "off", "接下来 · 第二章"],
    [false, "one", "正在单曲循环"],
  ] as const)("无字幕时播完本轨暂停优先于队列预告，取消后恢复原提示，窄屏 %s，循环 %s", async (phone, repeatMode, hint) => {
    const props = mobile(phone);
    const queueActions = { repeatMode, move: vi.fn(), cycleRepeat: vi.fn() };
    function Host() {
      const sleep = useSleepTimer(vi.fn(), props.trackName);
      return <SleepTimerContext.Provider value={sleep}>
        <NowPlayingView {...props} cues={[]} queueActions={queueActions} />
      </SleepTimerContext.Provider>;
    }
    render(<Host />);
    fireEvent.click(screen.getByRole("button", { name: "收起播放队列" }));
    const change = async (name: string) => {
      fireEvent.click(screen.getByRole("button", { name: "定时关闭" }));
      await act(async () => { fireEvent.click(screen.getByRole("button", { name })); });
    };
    expect(screen.getByText(hint)).toBeVisible();
    await change("播完本轨暂停");
    expect(screen.getByText("本轨结束后暂停")).toBeVisible();
    expect(screen.queryByText(hint)).toBeNull();
    expect(screen.getByRole("button", { name: /^(单曲循环|循环已关闭)，点击/ }))
      .toHaveAttribute("aria-pressed", String(repeatMode === "one"));
    await change("取消定时");
    expect(screen.getByText(hint)).toBeVisible();
    expect(queueActions.cycleRepeat).not.toHaveBeenCalled();
    expect(props.onTogglePlay).not.toHaveBeenCalled();
  });

  it.each([true, false])("封面模式下未载入第一份字幕时也只显示一条等待提示，窄屏 %s", phone => {
    const props = mobile(phone);
    const { rerender } = render(<NowPlayingView {...props} />);
    if (!phone) fireEvent.click(screen.getByRole("button", { name: "字幕" }));
    rerender(<NowPlayingView {...props} cues={[]} subtitlePending subtitleSelection={{ pendingPath: "/first.srt" }} />);
    expect(screen.getByText("正在读取字幕…")).toBeVisible();
  });

  it.each([true, false])("原生切歌复用进度条，手指拖动中切歌丢弃旧控件的输入，窄屏 %s", phone => {
    const props = mobile(phone);
    const seek = vi.fn();
    const clock = audioClock(seek);
    function track(index: number) {
      const mediaUrl = "native:" + index;
      return <PlaybackScrubContext.Provider value={{ mediaUrl, transport: { current: clock.transport } }}>
        <NowPlayingView {...props} mediaUrl={mediaUrl} nativeClock={clock} queueIndex={index}
          trackName={tracks[index].relativePath} durationSeconds={index ? 60 : 125} />
      </PlaybackScrubContext.Provider>;
    }
    const { rerender } = render(track(0));
    const slider = screen.getByLabelText("播放进度");
    rerender(track(1));
    expect(screen.getByLabelText("播放进度")).toBe(slider);
    expect(slider).toHaveAttribute("max", "60");
    fireEvent.pointerDown(slider);
    fireEvent.change(slider, { target: { value: "42" } });
    expect(clock.position()).toBe(42);
    rerender(track(0));
    expect(clock.transport.previewing).toBe(false);
    const next = screen.getByLabelText("播放进度");
    expect(next).not.toBe(slider);
    fireEvent.change(slider, { target: { value: "48" } });
    fireEvent.pointerUp(window);
    expect(seek).not.toHaveBeenCalled();
    fireEvent.pointerDown(next);
    fireEvent.change(next, { target: { value: "74" } });
    fireEvent.pointerUp(next);
    expect(seek).toHaveBeenCalledExactlyOnceWith(74);
  });

  it("整条进度可拖动并接管字幕跟随，忽略其他手指，取消后恢复最新原生时钟", () => {
    const props = mobile(false);
    const seek = vi.fn();
    const clock = audioClock(seek);
    const { container } = render(<PlaybackScrubContext.Provider value={{ mediaUrl: props.mediaUrl, transport: { current: clock.transport } }}>
      <NowPlayingView {...props} nativeClock={clock} durationSeconds={2} />
    </PlaybackScrubContext.Provider>);
    const bar = container.querySelector<HTMLElement>(".mobile-scrub")!;
    vi.spyOn(bar, "getBoundingClientRect").mockReturnValue(new DOMRect(20, 300, 200, 50));
    const pointer = (type: string, clientX: number, pointerId = 1) => {
      const event = new MouseEvent(type, { bubbles: true, clientX, clientY: 320 });
      fireEvent(bar, Object.assign(event, { pointerId, isPrimary: pointerId === 1, pointerType: "touch" }));
    };
    const lyrics = screen.getByLabelText("同步字幕");
    Object.defineProperties(lyrics, { clientHeight: { value: 200 }, scrollHeight: { value: 600 } });
    fireEvent.wheel(lyrics, { deltaY: 42 });
    lyrics.scrollTop = 42;
    fireEvent.scroll(lyrics);
    expect(screen.getByText("回到当前句")).toBeInTheDocument();
    pointer("pointerdown", 170);
    expect(clock.position()).toBe(0);
    expect(screen.queryByText("回到当前句")).toBeNull();
    expect(screen.getByText("第一句").closest("button")).toHaveAttribute("aria-current", "true");
    pointer("pointermove", 70, 2);
    pointer("pointerup", 70, 2);
    act(() => clock.update(.2));
    expect(clock.position()).toBe(0);
    pointer("pointermove", 290);
    expect(screen.getByLabelText("播放进度")).toHaveValue("1.2");
    pointer("lostpointercapture", 290);
    pointer("pointerup", 290);
    expect(seek).not.toHaveBeenCalled();
    expect(clock.position()).toBe(.2);
    expect(screen.getByText("第一句").closest("button")).toHaveAttribute("aria-current", "true");
    pointer("pointerdown", 170);
    expect(clock.position()).toBe(.2);
    pointer("pointermove", 130);
    pointer("pointerup", 10);
    expect(seek).toHaveBeenCalledExactlyOnceWith(0);
  });

  it("手机从封面打开同步歌词，点击歌词精确定位，切换队列后仍可返回歌曲", () => {
    const props = mobile(true);
    render(<NowPlayingView {...props} />);
    expect(screen.queryByLabelText("同步字幕")).toBeNull();
    expect(screen.getByText("开场")).toBeInTheDocument();
    fireEvent.click(screen.getByLabelText("展开同步字幕"));
    expect(screen.getByText("第二句").closest("button")).toHaveAttribute("aria-current", "true");
    fireEvent.click(screen.getByText("第二句"));
    expect(props.onSeekTo).toHaveBeenCalledWith(1);
    fireEvent.click(screen.getByLabelText("播放队列"));
    fireEvent.click(screen.getByLabelText("播放队列第 2 项：第二章.mp3"));
    expect(props.onPlayQueueItem).toHaveBeenCalledWith(1);
    fireEvent.click(screen.getByLabelText("返回封面"));
    expect(screen.queryByLabelText("同步字幕")).toBeNull();
    fireEvent.click(screen.getByLabelText("播放设置"));
    fireEvent.click(screen.getByText("大"));
    expect(props.onSubtitleFontScaleChange).toHaveBeenCalledWith("large");
  });

  it("手机预热下一句双语台词，触碰预热不跳转也不收起字幕页", () => {
    const props = mobile(true);
    const timing = { delayMs: 0, hideFuture: true, saved: true, setDelayMs: vi.fn(), setHideFuture: vi.fn() };
    render(<NowPlayingView {...props} subtitleTiming={timing} currentTimeSeconds={0.2} />);
    fireEvent.click(screen.getByLabelText("展开同步字幕"));
    const pane = screen.getByLabelText("同步字幕");
    const preview = pane.querySelector(".subtitle-preview")!;
    expect(preview).toHaveAttribute("aria-hidden", "true");
    expect(preview.querySelectorAll("canvas")).toHaveLength(2);
    expect(pane.innerHTML).not.toMatch(/第二句|Second line/);
    fireEvent.click(preview);
    expect(props.onSeekTo).not.toHaveBeenCalled();
    expect(pane).toBeInTheDocument();
  });

  it("平板防剧透使用原生播放时钟和校准时间，回退时收起后文，点句能跳转", () => {
    const props = mobile(false);
    const clock = audioClock(vi.fn());
    const timing = { delayMs: 500, hideFuture: true, saved: true, setDelayMs: vi.fn(), setHideFuture: vi.fn() };
    render(<NowPlayingView {...props} subtitleTiming={timing} currentTimeSeconds={4} currentSubtitlePath="a.lrc"
      nativeClock={clock} />);
    const preview = () => screen.getByLabelText("同步字幕").querySelector(".subtitle-preview");
    expect(preview()).toBeInTheDocument();
    expect(screen.queryByText("第一句")).toBeNull();
    expect(screen.queryByText("第二句")).toBeNull();
    act(() => clock.update(0.5));
    expect(screen.getByText("第一句").closest("button")).toHaveAttribute("aria-current", "true");
    expect(screen.queryByText("第二句")).toBeNull();
    act(() => clock.update(1.5));
    expect(preview()).toBeNull();
    fireEvent.click(screen.getByText("第二句"));
    expect(props.onSeekTo).toHaveBeenCalledWith(1.5);
    act(() => clock.update(0.6));
    expect(preview()).toBeInTheDocument();
    expect(screen.queryByText("第二句")).toBeNull();
    fireEvent.click(screen.getByLabelText("播放设置"));
    fireEvent.click(screen.getByLabelText("重置字幕校准"));
    expect(timing.setDelayMs).toHaveBeenCalledWith(0);
    fireEvent.click(screen.getByLabelText("字幕提前 0.5 秒"));
    expect(timing.setDelayMs).toHaveBeenLastCalledWith(0);
    fireEvent.click(screen.getByRole("switch", { name: /防剧透/ }));
    expect(timing.setHideFuture).toHaveBeenCalledWith(false);
  });

  it.each([false, true])("普通视频只显示校准后的当前字幕，移动端 %s", isMobile => {
    const props = mobile(false);
    vi.stubGlobal("dlsitePlayer", { isTauri: true, isMobile });
    const timing = { delayMs: 500, hideFuture: false, saved: true, setDelayMs: vi.fn(), setHideFuture: vi.fn() };
    const { container } = render(<NowPlayingView {...props} mediaType="video" mediaUrl="movie.mp4"
      subtitleTiming={timing} currentTimeSeconds={1.2} currentSubtitlePath="movie.srt" />);
    expect(screen.getByText("第一句")).toBeInTheDocument();
    expect(screen.queryByText("第二句")).toBeNull();
    const video = container.querySelector("video");
    fireEvent.click(screen.getByRole("button", { name: isMobile ? "播放设置" : "字幕设置" }));
    expect(screen.queryByRole("switch", { name: /防剧透/ })).toBeNull();
    fireEvent.click(screen.getByLabelText("字幕延后 0.5 秒"));
    expect(timing.setDelayMs).toHaveBeenCalledWith(1000);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(props.onBack).not.toHaveBeenCalled();
    expect(container.querySelector("video")).toBe(video);
  });

  it("平板默认同时展示封面和字幕，拖动进度条只在手指松开时跳转", () => {
    const props = mobile(false);
    const { container } = render(<NowPlayingView {...props} />);
    expect(container.querySelector(".mobile-player")).toHaveAttribute("data-tablet");
    expect(screen.getByAltText("作品封面")).toBeInTheDocument();
    expect(screen.getByLabelText("同步字幕")).toBeInTheDocument();
    const slider = screen.getByLabelText("播放进度");
    fireEvent.pointerDown(slider);
    fireEvent.change(slider, { target: { value: "30" } });
    fireEvent.change(slider, { target: { value: "64" } });
    expect(props.onSeekTo).not.toHaveBeenCalled();
    fireEvent.pointerUp(slider);
    expect(props.onSeekTo).toHaveBeenCalledExactlyOnceWith(64);
  });

  it("横向滑图不收起播放器，下拉时封面移交触摸捕获不中断手势", () => {
    const props = mobile(true);
    const { container } = render(<NowPlayingView {...props} />);
    const stage = container.querySelector(".mobile-player")!;
    const art = screen.getByAltText("作品封面");
    const pointer = (target: Element, type: string, clientX: number, clientY: number) => {
      const event = new MouseEvent(type, { bubbles: true, clientX, clientY });
      fireEvent(target, Object.assign(event, { pointerId: 1, pointerType: "touch", isPrimary: true }));
    };
    pointer(art, "pointerdown", 230, 160);
    pointer(art, "pointermove", 90, 170);
    pointer(art, "pointerup", 44, 306);
    expect(props.onBack).not.toHaveBeenCalled();
    pointer(art, "pointerdown", 150, 130);
    pointer(art, "pointermove", 151, 180);
    pointer(art, "lostpointercapture", 151, 182);
    expect(stage).toHaveAttribute("data-pulling");
    pointer(stage, "pointerup", 151, 320);
    expect(props.onBack).toHaveBeenCalledOnce();
    expect(stage).not.toHaveAttribute("data-pulling");
  });

  it("数百张图片只请求当前及相邻图片，失败后停止自动重试，网络恢复再发起请求", () => {
    vi.useFakeTimers();
    const props = mobile(true);
    const album: WorkSummary = { ...work,
      mediaFiles: Array.from({ length: 250 }, (_, i) => ({
        type: "image", path: String(i), relativePath: String(i), url: "https://example.invalid/" + i + ".jpg",
      })) };
    const { container } = render(<NowPlayingView {...props} work={album} />);
    const requests = () => new Set(Array.from(container.querySelectorAll("img"), img => img.src));
    expect(requests().size).toBe(3);
    for (const delay of [700, 1800, 60000]) {
      fireEvent.error(screen.getByAltText("作品封面"));
      act(() => { vi.advanceTimersByTime(delay); });
    }
    expect(screen.queryByAltText("作品封面")).toBeNull();
    expect(screen.getByText("图片暂时无法载入")).toBeInTheDocument();
    fireEvent(window, new Event("online"));
    expect(screen.getByAltText("作品封面")).toBeInTheDocument();
  });

  it("视频在键盘操作期间保留控件，Esc 优先关闭设置，收起后不截获按键", () => {
    vi.useFakeTimers();
    const props = mobile(false);
    const view = (docked: boolean) => <NowPlayingView {...props} mediaType="video" videoDocked={docked} />;
    const { rerender } = render(view(false));
    const stage = props.videoRef.current!.parentElement!;
    const settings = screen.getByRole("button", { name: "播放设置" });
    act(() => settings.focus());
    act(() => vi.advanceTimersByTime(3200));
    expect(stage).toHaveAttribute("data-controls-visible", "true");
    fireEvent.click(settings);
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(props.onBack).not.toHaveBeenCalled();
    act(() => settings.blur());
    act(() => vi.advanceTimersByTime(3200));
    expect(stage).toHaveAttribute("data-controls-visible", "false");
    expect(stage.tabIndex).toBe(0);
    fireEvent.keyDown(document, { key: "Escape", isComposing: true });
    expect(props.onBack).not.toHaveBeenCalled();
    fireEvent.keyDown(document, { key: "Escape" });
    expect(props.onBack).toHaveBeenCalledOnce();
    rerender(view(true));
    fireEvent.keyDown(document, { key: "Escape" });
    expect(props.onBack).toHaveBeenCalledOnce();
    expect(stage).not.toHaveAttribute("tabindex");
  });

  it.each(["voice-comic:1", work.id])("手动旋转 %s 时隐藏状态栏，退出旋转时恢复", id => {
    const props = mobile(false);
    const setHidden = vi.fn();
    const orientation = new EventTarget();
    vi.stubGlobal("matchMedia", () => orientation);
    vi.stubGlobal("dlsitePlayer", { isTauri: true, isMobile: true, setVideoStatusBarHidden: setHidden });
    const view = (mediaUrl: string, docked = false) => <NowPlayingView {...props} work={{ ...work, id }}
      mediaType="video" mediaUrl={mediaUrl} videoDocked={docked} />;
    const { rerender, unmount } = render(view("1.mp4"));
    const rotate = () => fireEvent.click(screen.getByLabelText("旋转视频"));
    expect(setHidden).not.toHaveBeenCalled();
    rotate();
    expect(setHidden).toHaveBeenCalledExactlyOnceWith(true);
    fireEvent.click(screen.getByLabelText("恢复屏幕方向"));
    rotate();
    act(() => { orientation.dispatchEvent(new Event("change")); });
    rotate();
    rerender(view("2.mp4"));
    rotate();
    rerender(view("2.mp4", true));
    rerender(view("2.mp4"));
    rotate();
    unmount();
    expect(setHidden.mock.calls.flat()).toEqual([true, false, true, false, true, false, true, false, true, false]);
  });

  it("视频收起时保留同一个解码元素，双击画面两侧采用用户的跳转间隔", () => {
    const props = mobile(true);
    const view = (docked: boolean) => <NowPlayingView {...props} seekForwardSeconds={28} mediaType="video" videoDocked={docked} />;
    const { container, rerender } = render(view(false));
    const video = props.videoRef.current!;
    const stage = video.parentElement!;
    vi.spyOn(stage, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 320, 568));
    fireEvent.click(video, { clientX: 288, clientY: 250 });
    fireEvent.click(video, { clientX: 290, clientY: 252 });
    expect(props.onSeekBy).toHaveBeenCalledExactlyOnceWith(28);
    fireEvent.click(screen.getByLabelText("旋转视频"));
    expect(stage).toHaveAttribute("data-video-turn");
    rerender(view(true));
    expect(container.querySelector("video")).toBe(video);
    expect(container.querySelectorAll("img,canvas")).toHaveLength(0);
    expect(screen.queryByLabelText("播放控制")).toBeNull();
  });
});
