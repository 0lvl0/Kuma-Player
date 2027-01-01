import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { channels } from "../../../src/main/ipc/channels";
import type { LibraryMediaItem } from "../../../src/shared/types";
import { formatTrackTitle, PlaybackTimeline } from "../../../src/renderer/components/PlaybackControls";
import {
  invalidatePlaybackSource, PlayerBar as Transport, supersedeWebCheckpoint, type PlayerBarProps,
} from "../../../src/renderer/components/PlayerBar";
import { PlaybackScrubContext } from "../../../src/renderer/hooks/usePlaybackScrub";
import { prepareUpdatePlayback } from "../../../src/renderer/hooks/updatePlayback";
import { SleepTimerContext, useSleepTimer } from "../../../src/renderer/hooks/useSleepTimer";
import { SleepTimerButton } from "../../../src/renderer/components/SleepTimerButton";

const apiMocks = vi.hoisted(() => ({ invoke: vi.fn() }));

vi.mock("../../../src/renderer/api/client", () => ({
  api: apiMocks,
}));

// The app mounts one persistent video in NowPlayingView, outside the transport.
function PlayerBar(props: PlayerBarProps) {
  return (
    <>
      {props.currentMediaType === "video" && props.currentMediaUrl && <video ref={props.videoRef} />}
      <Transport {...props} />
    </>
  );
}

const defaultProps = {
  coverPath: null,
  creator: null,
  currentMediaType: "audio" as const,
  currentMediaUrl: null,
  currentFilePath: null,
  onToggleSubtitle: vi.fn(),
  subtitleVisible: false,
  trackName: null,
  videoRef: createRef<HTMLVideoElement>(),
  workTitle: "测试作品",
};

const queue: LibraryMediaItem[] = [
  {
    id: "track-1",
    type: "audio",
    path: "/作品/章节/01 序章.mp3",
    relativePath: "章节/01 序章.mp3",
    url: "file:///作品/章节/01%20序章.mp3",
  },
  {
    id: "track-2",
    type: "video",
    path: "/作品/章节/02 视频.mp4",
    relativePath: "章节/02 视频.mp4",
    url: "file:///作品/章节/02%20视频.mp4",
  },
  {
    id: "track-3",
    type: "audio",
    path: "/作品/章节/03 结束语.mp3",
    relativePath: "章节/03 结束语.mp3",
    url: "file:///作品/章节/03%20结束语.mp3",
  },
];

function installStatefulMediaMocks() {
  const play = vi.mocked(HTMLMediaElement.prototype.play);
  const pause = vi.mocked(HTMLMediaElement.prototype.pause);
  play.mockImplementation(function (this: HTMLMediaElement) {
    Object.defineProperty(this, "paused", { configurable: true, value: false });
    this.dispatchEvent(new Event("play"));
    return Promise.resolve();
  });
  pause.mockImplementation(function (this: HTMLMediaElement) {
    Object.defineProperty(this, "paused", { configurable: true, value: true });
    this.dispatchEvent(new Event("pause"));
  });
  return { pause, play };
}

beforeEach(() => {
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
});

afterEach(async () => {
  // Unmount can flush or retry a position. Let those writes settle against
  // this test's mock before resetting it for the next transport.
  await act(async () => { cleanup(); });
  vi.useRealTimers();
  apiMocks.invoke.mockReset();
  vi.restoreAllMocks();
});

describe("桌面更新前保存播放位置", () => {
  afterEach(() => vi.unstubAllGlobals());

  async function start(props: Partial<PlayerBarProps> = {}) {
    vi.stubGlobal("dlsitePlayer", { isTauri: true });
    installStatefulMediaMocks();
    const audioRef = createRef<HTMLAudioElement>();
    const videoRef = createRef<HTMLVideoElement>();
    const view = render(<PlayerBar {...defaultProps} audioRef={audioRef} videoRef={videoRef}
      currentFilePath={queue[0].path} currentMediaUrl={queue[0].url} {...props} />);
    await act(async () => {});
    const el = videoRef.current ?? audioRef.current!;
    Object.defineProperty(el, "duration", { configurable: true, value: 90 });
    fireEvent.loadedMetadata(el);
    el.currentTime = 14.25;
    vi.clearAllMocks();
    return { el, audioRef, videoRef, ...view };
  }

  it.each([true, false])("自然结束的暂停、结束和卸载只保存一次，首笔仍在等待 %s", async pending => {
    const onNext = vi.fn();
    const { el, unmount } = await start({ canNext: true, onNext });
    Object.defineProperty(el, "duration", { value: 1.6 });
    el.currentTime = 1.6;
    let finish!: () => void;
    apiMocks.invoke.mockReturnValue(new Promise(resolve => { finish = () => resolve({ ok: true }); }));
    await act(async () => el.pause());
    if (!pending) await act(async () => finish());
    fireEvent.ended(el);
    unmount();
    if (pending) await act(async () => finish());
    expect(onNext).toHaveBeenCalledOnce();
    expect(apiMocks.invoke).toHaveBeenCalledExactlyOnceWith(channels.playbackSaveState,
      { filePath: queue[0].path, positionMs: 1600, durationMs: 1600 });
  });

  function delayedCheckpoint(retryOk = true) {
    let finish!: (result: boolean | Error) => void;
    apiMocks.invoke.mockReturnValueOnce(new Promise((resolve, reject) => {
      finish = result => result instanceof Error ? reject(result) : resolve({ ok: result, progress: .8 });
    })).mockImplementation(async channel => channel === channels.playbackSaveState
      ? { ok: retryOk, progress: .2 } : null);
    const writes = () => apiMocks.invoke.mock.calls.filter(([channel]) => channel === channels.playbackSaveState);
    return { finish, writes };
  }

  it.each(["换轨", "结束", "卸载", "再次失败"])("%s后才收到暂停保存失败，只补写一次原始位置", async action => {
    const workId = "kikoeru:root-5:12";
    const onProgressSaved = vi.fn();
    const { el, audioRef, videoRef, rerender, unmount } = await start({
      workId, mediaId: "first", trackName: queue[0].relativePath, onProgressSaved,
    });
    const { finish, writes } = delayedCheckpoint(action !== "再次失败");
    await act(async () => el.pause());
    if (action === "换轨") {
      await act(async () => rerender(<PlayerBar {...defaultProps} audioRef={audioRef} videoRef={videoRef}
        workId={workId} mediaId="next" onProgressSaved={onProgressSaved} trackName={queue[2].relativePath}
        currentMediaUrl={queue[2].url} currentFilePath={queue[2].path} />));
    } else {
      if (action !== "卸载") fireEvent.ended(el);
      if (action !== "结束") unmount();
    }
    expect(writes()).toHaveLength(1);
    el.currentTime = 1;
    await act(async () => finish(action === "换轨" ? new Error("IPC") : false));
    expect(writes()).toHaveLength(2);
    expect(writes()[1]).toEqual(writes()[0]);
    expect(writes()[1][1]).toMatchObject({ workId, mediaId: "first", relativePath: queue[0].relativePath, positionMs: 14250 });
    if (action === "再次失败") expect(onProgressSaved).not.toHaveBeenCalled();
    else expect(onProgressSaved).toHaveBeenCalledExactlyOnceWith(workId, .2);
  });

  it.each(["新进度", "切换账号", "旧账号成功", "其他来源失效"])("%s不让待补写的旧进度串到新会话", async action => {
    const workId = "kikoeru:root-5:12";
    const onProgressSaved = vi.fn();
    const { el, unmount } = await start({ workId, onProgressSaved, trackName: queue[0].relativePath });
    const { finish, writes } = delayedCheckpoint();
    await act(async () => el.pause());
    fireEvent.ended(el);
    if (action === "新进度") {
      el.currentTime = 7;
      await act(async () => { fireEvent.seeked(el); });
    } else {
      unmount();
      invalidatePlaybackSource(action === "其他来源失效" ? 50 : 5);
    }
    await act(async () => finish(action === "旧账号成功"));
    const saved = action === "新进度" || action === "其他来源失效";
    expect(writes().map(([, payload]) => payload.positionMs)).toEqual(saved
      ? [14250, action === "新进度" ? 7000 : 14250] : [14250]);
    expect(onProgressSaved.mock.calls).toEqual(saved ? [[workId, .2]] : []);
  });

  it("收到暂停保存失败的同一轮卸载，仍能补写原位置", async () => {
    const { el, unmount } = await start();
    const { finish, writes } = delayedCheckpoint();
    await act(async () => el.pause());
    await act(async () => {
      finish(false);
      // Let the IPC response run, before all promise cleanup callbacks.
      await Promise.resolve();
      await Promise.resolve();
      unmount();
    });
    expect(writes()).toHaveLength(2);
    expect(writes()[1]).toEqual(writes()[0]);
  });

  it.each(["晚失败", "晚成功", "不同作品"])("原生已保存进度，网页旧轨%s不覆盖新进度", async action => {
    const workId = "kikoeru:root-5:12";
    const onProgressSaved = vi.fn();
    const { el, unmount } = await start({ workId, onProgressSaved, trackName: queue[0].relativePath });
    const { finish, writes } = delayedCheckpoint();
    await act(async () => el.pause());
    unmount();
    const otherWork = action === "不同作品";
    supersedeWebCheckpoint(otherWork ? "kikoeru:root-5:13" : workId);
    await act(async () => finish(action === "晚成功"));
    expect(writes()).toHaveLength(otherWork ? 2 : 1);
    expect(onProgressSaved.mock.calls).toEqual(otherWork ? [[workId, .2]] : []);
  });

  it.each(["同作换轨", "重载播放器", "同服换账号"])("%s保存新轨后，旧轨失败不再补写", async action => {
    const workId = "kikoeru:root-5:12";
    const onProgressSaved = vi.fn();
    const { el, audioRef, videoRef, rerender } = await start({ workId, onProgressSaved, trackName: queue[0].relativePath });
    const { finish, writes } = delayedCheckpoint();
    await act(async () => el.pause());
    if (action === "同服换账号") {
      invalidatePlaybackSource(5);
      el.currentTime = 16;
    }
    await act(async () => rerender(<PlayerBar {...defaultProps} key={action === "同作换轨" ? undefined : "new"}
      audioRef={audioRef} videoRef={videoRef} workId={workId} onProgressSaved={onProgressSaved}
      trackName={queue[2].relativePath} currentMediaUrl={queue[2].url} currentFilePath={queue[2].path} />));
    const next = audioRef.current!;
    next.currentTime = 7;
    await act(async () => next.pause());
    await act(async () => finish(false));
    expect(writes().map(([, payload]) => payload.positionMs)).toEqual([14250, 7000]);
    expect(onProgressSaved).toHaveBeenCalledExactlyOnceWith(workId, .2);
  });

  it("显式停止强制保存已暂停的位置，首笔失败后不再重复写入", async () => {
    let stop!: () => void;
    const { el, unmount } = await start({ onStop: () => stop() });
    stop = unmount;
    const { finish, writes } = delayedCheckpoint();
    await act(async () => el.pause());
    fireEvent.click(screen.getByRole("button", { name: "停止播放" }));
    expect(writes()).toHaveLength(2);
    await act(async () => finish(false));
    expect(writes()).toHaveLength(2);
  });

  it("保存失败后可重试相同位置，安装前仍强制写入并等待成功", async () => {
    const { el, unmount } = await start();
    apiMocks.invoke.mockRejectedValueOnce(new Error("IPC")).mockResolvedValueOnce({ ok: true })
      .mockResolvedValueOnce({ ok: false }).mockResolvedValue({ ok: true });
    await act(async () => el.pause());
    await act(async () => { fireEvent.seeked(el); });
    expect(apiMocks.invoke).toHaveBeenCalledTimes(2);
    await act(async () => { await expect(prepareUpdatePlayback()).rejects.toThrow("未能保存播放进度"); });
    await act(async () => (await prepareUpdatePlayback())());
    unmount();
    expect(apiMocks.invoke).toHaveBeenCalledTimes(4);
  });

  it.each(["同轨回跳", "同作换轨", "切换作品"])("%s时，迟到的进度回执不会覆盖同作品的新进度", async action => {
    const workId = "kikoeru:root-5:12";
    const nextId = action === "切换作品" ? "kikoeru:root-5:13" : workId;
    const onProgressSaved = vi.fn();
    const { el, audioRef, videoRef, rerender } = await start({ workId, onProgressSaved, trackName: queue[0].relativePath });
    let finish!: () => void;
    apiMocks.invoke.mockReturnValueOnce(new Promise(resolve => { finish = () => resolve({ ok: true, progress: .8 }); }))
      .mockImplementation(async channel => channel === channels.playbackSaveState ? { ok: true, progress: .2 } : null);
    await act(async () => el.pause());
    if (action === "同轨回跳") {
      el.currentTime = 2;
      await act(async () => { fireEvent.seeked(el); });
    } else {
      await act(async () => rerender(<PlayerBar {...defaultProps} audioRef={audioRef} videoRef={videoRef}
        workId={nextId} onProgressSaved={onProgressSaved} trackName={queue[2].relativePath}
        currentMediaUrl={queue[2].url} currentFilePath={queue[2].path} />));
      el.currentTime = 14.25;
      await act(async () => el.pause());
    }
    expect(onProgressSaved).toHaveBeenCalledExactlyOnceWith(nextId, .2);
    await act(async () => finish());
    expect(onProgressSaved.mock.calls).toEqual(nextId === workId ? [[workId, .2]] : [[nextId, .2], [workId, .8]]);
  });

  it("先暂停，再等同名 Kikoeru 音轨的最后一次写入成功，安装失败可恢复", async () => {
    const workId = "kikoeru:root-5:12";
    const mediaId = "kikoeru:root-5:media:two";
    const { el } = await start({ workId, mediaId, trackName: "同名.mp3" });
    let finish!: () => void;
    apiMocks.invoke.mockReturnValueOnce(new Promise(resolve => { finish = () => resolve({ ok: true }); }));
    const ready = vi.fn();
    await act(async () => { void prepareUpdatePlayback().then(ready); });
    expect(el.paused).toBe(true);
    expect(ready).not.toHaveBeenCalled();
    expect(apiMocks.invoke).toHaveBeenCalledExactlyOnceWith(channels.playbackSaveState, {
      workId, mediaId, relativePath: "同名.mp3", type: "audio", filePath: queue[0].path, positionMs: 14250, durationMs: 90000,
    });
    await act(async () => finish());
    expect(ready).toHaveBeenCalledOnce();
    expect(el.paused).toBe(true);
    act(() => ready.mock.calls[0][0]());
    expect(el.paused).toBe(false);
  });

  it("已暂停的漫画视频仍保存实际位置，安装失败不会自行播放", async () => {
    const onComicProgress = vi.fn();
    const { el } = await start({ currentMediaType: "video", workId: "voice-comic:1", onComicProgress,
      currentFilePath: queue[1].path, currentMediaUrl: queue[1].url });
    apiMocks.invoke.mockResolvedValue({ ok: true });
    await act(async () => el.pause());
    el.currentTime = 20;
    await act(async () => (await prepareUpdatePlayback())());
    expect(onComicProgress).toHaveBeenLastCalledWith("voice-comic:1", queue[1].path, 20000, 90000);
    expect(apiMocks.invoke).toHaveBeenLastCalledWith(channels.playbackSaveState,
      { filePath: queue[1].path, positionMs: 20000, durationMs: 90000 });
    expect(el.paused).toBe(true);
  });

  it("等旧的定时写入结束后再保存最终位置，过程中有新跳转则取消安装", async () => {
    vi.useFakeTimers();
    const { el } = await start();
    let finish!: () => void;
    const slow = () => new Promise(resolve => { finish = () => resolve({ ok: true }); });
    apiMocks.invoke.mockImplementation(slow);
    act(() => vi.advanceTimersByTime(5000));
    el.currentTime = 19;
    let updating!: Promise<() => void>;
    await act(async () => { updating = prepareUpdatePlayback(); });
    expect(apiMocks.invoke).toHaveBeenCalledTimes(1);
    await act(async () => finish());
    expect(apiMocks.invoke).toHaveBeenCalledTimes(2);
    expect(apiMocks.invoke).toHaveBeenLastCalledWith(channels.playbackSaveState,
      expect.objectContaining({ positionMs: 19000 }));
    el.currentTime = 24;
    await act(async () => {
      finish();
      await expect(updating).rejects.toThrow("播放位置已改变");
    });
    expect(el.paused).toBe(false);
  });

  it.each(["拒绝保存", "通信失败"])("%s时阻止安装并恢复播放", async cause => {
    const { el } = await start();
    if (cause === "拒绝保存") apiMocks.invoke.mockResolvedValue({ ok: false });
    else apiMocks.invoke.mockRejectedValue(new Error("IPC"));
    await act(async () => { await expect(prepareUpdatePlayback()).rejects.toThrow("未能保存播放进度"); });
    expect(el.paused).toBe(false);
  });

  it("待播放队列与已卸载播放器都不会写入虚假的播放记录", async () => {
    const { el, unmount } = await start({ onQueuedPlay: vi.fn() });
    await act(async () => (await prepareUpdatePlayback())());
    expect(el.paused).toBe(true);
    unmount();
    await expect(prepareUpdatePlayback()).resolves.toEqual(expect.any(Function));
    expect(apiMocks.invoke).not.toHaveBeenCalled();
  });
});

describe("进度条跳转", () => {
  it.each([false, true])("仅绘制当前媒体已缓冲的区间，切换来源或清空时移除（视频 %s）", video => {
    const element = document.createElement(video ? "video" : "audio");
    const mediaRef = { current: element };
    const ranges = [[0, 45], [90, 135]];
    Object.defineProperty(element, "buffered", { get: () => ({
      length: ranges.length, start: (n: number) => ranges[n][0], end: (n: number) => ranges[n][1],
    }) });
    const seek = vi.fn();
    const timeline = (mediaUrl: string, duration = 120, offline = false) => (
      <PlaybackScrubContext.Provider value={{ mediaRef, mediaUrl, offline, transport: { current: null } }}>
        <PlaybackTimeline video={video} position={30} duration={duration} onSeek={seek} />
      </PlaybackScrubContext.Provider>
    );
    element.src = queue[0].url;
    const { rerender } = render(timeline(queue[0].url));
    const slider = screen.getByRole("slider");
    const rangesShown = () => slider.style.getPropertyValue("--buffered-ranges");
    expect(rangesShown()).toContain("0% 37.5%");
    expect(rangesShown()).toContain("75% 100%");
    ranges.splice(0, 2, [30, 75]);
    fireEvent.progress(element);
    expect(rangesShown()).toContain("25% 62.5%");
    expect(slider.style.getPropertyValue("--range-fill")).toBe("25%");
    rerender(timeline(queue[0].url, 120, true));
    expect(rangesShown()).toBe("");
    fireEvent.progress(element);
    fireEvent.seeked(element);
    fireEvent(document, new Event("visibilitychange"));
    expect(rangesShown()).toBe("");
    expect(slider.style.getPropertyValue("--range-fill")).toBe("25%");
    rerender(timeline(queue[0].url));
    expect(rangesShown()).toContain("25% 62.5%");
    rerender(timeline(queue[1].url));
    fireEvent.progress(element);
    expect(rangesShown()).toBe("");
    element.src = queue[1].url;
    fireEvent.loadedMetadata(element);
    expect(rangesShown()).toContain("25% 62.5%");
    fireEvent.emptied(element);
    expect(rangesShown()).toBe("");
    rerender(timeline(queue[1].url, Infinity));
    fireEvent.progress(element);
    expect(rangesShown()).toBe("");
    expect(seek).not.toHaveBeenCalled();
  });

  afterEach(() => vi.unstubAllGlobals());

  it("网页播放同名远程音轨时把媒体编号和类型一并交给 Rust 保存", async () => {
    vi.stubGlobal("dlsitePlayer", { isTauri: true });
    const audioRef = createRef<HTMLAudioElement>();
    const mediaId = "kikoeru:root-5:media:two";
    const workId = "kikoeru:root-5:123";
    render(<PlayerBar {...defaultProps} audioRef={audioRef} mediaId={mediaId} workId={workId}
      currentMediaUrl={queue[0].url} currentFilePath={queue[0].path} trackName="同名.mp3" />);
    await act(async () => {});
    audioRef.current!.currentTime = 8;
    fireEvent.pause(audioRef.current!);
    expect(apiMocks.invoke).toHaveBeenCalledWith(channels.playbackSaveState,
      expect.objectContaining({workId, mediaId, type:"audio", relativePath:"同名.mp3", positionMs:8000}));
  });

  function pointer(target: Element, type: string, id = 1) {
    const event = new MouseEvent(type, { bubbles: true, button: 0 });
    fireEvent(target, Object.assign(event, { pointerId: id, pointerType: "touch", isPrimary: id === 1 }));
  }

  async function renderAudio(tauri = true) {
    vi.stubGlobal("dlsitePlayer", tauri ? { isTauri: true } : {});
    vi.useFakeTimers();
    const { pause, play } = installStatefulMediaMocks();
    const audioRef = createRef<HTMLAudioElement>();
    const onTimeUpdate = vi.fn();
    const props = { ...defaultProps, audioRef, currentMediaUrl: queue[0].url, currentFilePath: queue[0].path, onTimeUpdate };
    const { rerender } = render(<PlayerBar {...props} />);
    await act(async () => {});
    const audio = audioRef.current!;
    Object.defineProperty(audio, "duration", { configurable: true, value: 120 });
    fireEvent.loadedMetadata(audio);
    fireEvent.durationChange(audio);
    const clock = { time: 5 };
    const seek = vi.fn((seconds: number) => { clock.time = seconds; });
    Object.defineProperty(audio, "currentTime", { configurable: true, get: () => clock.time, set: seek });
    fireEvent.timeUpdate(audio);
    const slider = screen.getByRole("slider", { name: "播放进度" });
    const input = (value: number) => fireEvent.input(slider, { target: { value: String(value) } });
    vi.clearAllMocks();
    return { slider, audio, clock, seek, onTimeUpdate, input, play, pause, rerender, props };
  }

  it("Tauri 触摸拖动即时更新进度和字幕，松开时仅精确定位一次且不中断播放", async () => {
    const { slider, audio, clock, seek, onTimeUpdate, input, play, pause } = await renderAudio();
    pointer(slider, "pointerdown");
    input(12);
    input(32.3);
    input(63.2);
    expect(slider).toHaveAttribute("aria-valuetext", "1:03 / 2:00");
    expect(onTimeUpdate.mock.calls).toEqual([[12]]);
    act(() => vi.advanceTimersByTime(20));
    expect(onTimeUpdate.mock.calls).toEqual([[12], [63.2]]);
    clock.time = 7;
    fireEvent.timeUpdate(audio);
    expect(onTimeUpdate).toHaveBeenLastCalledWith(63.2);
    pointer(document.body, "pointerup", 2);
    input(82.7);
    expect(seek).not.toHaveBeenCalled();
    pointer(document.body, "pointerup");
    act(() => vi.advanceTimersByTime(20));
    expect(seek.mock.calls).toEqual([[82.7]]);
    expect(onTimeUpdate.mock.calls).toEqual([[12], [63.2], [82.7]]);
    expect(play).not.toHaveBeenCalled();
    expect(pause).not.toHaveBeenCalled();
    expect(audio.paused).toBe(false);
  });

  it("Tauri 暂停时点击与键盘操作立即跳转，迟到的旧时钟不覆盖最后一次定位", async () => {
    const { slider, audio, clock, seek, onTimeUpdate, input, play } = await renderAudio();
    act(() => audio.pause());
    apiMocks.invoke.mockClear();
    pointer(slider, "pointerdown");
    input(41);
    pointer(slider, "pointerup");
    expect(seek.mock.calls).toEqual([[41]]);
    fireEvent.keyDown(slider, { key: "ArrowRight" });
    input(41.1);
    expect(seek.mock.calls).toEqual([[41], [41.1]]);
    clock.time = 5;
    fireEvent.timeUpdate(audio);
    Object.defineProperty(audio, "seeking", { configurable: true, value: true });
    fireEvent.seeked(audio);
    expect(onTimeUpdate).toHaveBeenLastCalledWith(41.1);
    expect(slider).toHaveValue("41.1");
    expect(apiMocks.invoke).not.toHaveBeenCalled();
    clock.time = 41.1;
    Object.defineProperty(audio, "seeking", { configurable: true, value: false });
    fireEvent.seeked(audio);
    expect(apiMocks.invoke).toHaveBeenCalledWith(channels.playbackSaveState,
      expect.objectContaining({ positionMs: 41100, filePath: queue[0].path }));
    expect(audio.paused).toBe(true);
    expect(play).not.toHaveBeenCalled();
  });

  it("暂停拖动只预览播放页，取消不改浮窗，确认后浮窗才收到新位置", async () => {
    const { slider, audio, seek, input, rerender, props, onTimeUpdate } = await renderAudio();
    const onPlaybackTime = vi.fn();
    rerender(<PlayerBar {...props} subtitleVisible onPlaybackTime={onPlaybackTime} />);
    act(() => audio.pause());
    pointer(slider, "pointerdown");
    input(34);
    expect(onTimeUpdate).toHaveBeenLastCalledWith(34);
    expect(onPlaybackTime).not.toHaveBeenCalled();
    fireEvent.keyDown(slider, { key: "Escape" });
    pointer(slider, "pointerup");
    expect(onTimeUpdate).toHaveBeenLastCalledWith(5);
    expect(onPlaybackTime).not.toHaveBeenCalled();
    expect(seek).not.toHaveBeenCalled();
    pointer(slider, "pointerdown");
    input(72);
    expect(onPlaybackTime).not.toHaveBeenCalled();
    pointer(slider, "pointerup");
    expect(onPlaybackTime.mock.calls).toEqual([[72]]);
    expect(seek.mock.calls).toEqual([[72]]);
    expect(audio.paused).toBe(true);
  });

  it.each(["pointercancel", "Escape", "blur"])("Tauri %s 取消拖动，恢复实际时间并清除预览", async (reason) => {
    const { slider, clock, seek, input, onTimeUpdate } = await renderAudio();
    pointer(slider, "pointerdown");
    input(30);
    input(60);
    clock.time = 7;
    if (reason === "pointercancel") pointer(slider, reason);
    else if (reason === "blur") {
      fireEvent(window, new Event("blur"));
      // The native thumb can keep sending input even if pointerup lands elsewhere.
      input(88);
      input(103);
    } else {
      fireEvent.keyDown(slider, { key: "Escape" });
      input(80);
    }
    if (reason !== "blur") pointer(slider, "pointerup");
    act(() => vi.advanceTimersByTime(20));
    expect(onTimeUpdate).toHaveBeenLastCalledWith(7);
    const current = screen.getByRole("slider", { name: "播放进度" });
    expect(current).toHaveValue("7");
    expect(seek).not.toHaveBeenCalled();
    fireEvent.keyDown(current, { key: "ArrowRight" });
    fireEvent.input(current, { target: { value: "7.1" } });
    expect(seek.mock.calls).toEqual([[7.1]]);
  });

  it("Tauri 换轨取消旧手势，旧音轨只保存实际进度", async () => {
    const { slider, seek, input, onTimeUpdate, props, rerender } = await renderAudio();
    pointer(slider, "pointerdown");
    input(30);
    input(72);
    rerender(<PlayerBar {...props} currentMediaUrl={queue[2].url} currentFilePath={queue[2].path} />);
    await act(async () => {});
    pointer(document.body, "pointerup");
    act(() => vi.advanceTimersByTime(20));
    expect(seek).not.toHaveBeenCalled();
    expect(onTimeUpdate).toHaveBeenLastCalledWith(0);
    expect(apiMocks.invoke).toHaveBeenCalledWith(channels.playbackSaveState,
      expect.objectContaining({ positionMs: 5000, filePath: queue[0].path }));
  });

  it.each(["audio", "video"] as const)("%s 等待读取进度时先播放再暂停，旧进度不重新启动或移动时钟", async type => {
    vi.stubGlobal("dlsitePlayer", { isTauri: true });
    const { play } = installStatefulMediaMocks();
    let finish!: (data: { positionMs: number }) => void;
    apiMocks.invoke.mockReturnValueOnce(new Promise(done => { finish = done; }));
    const ref = createRef<HTMLAudioElement>();
    const video = createRef<HTMLVideoElement>();
    render(<PlayerBar {...defaultProps} currentMediaType={type} audioRef={ref} videoRef={video}
      currentMediaUrl={queue[0].url} currentFilePath={queue[0].path} />);
    const element = (type === "audio" ? ref : video).current!;
    Object.defineProperties(element, { duration: { value: 100 }, readyState: { value: 4 } });
    fireEvent.click(screen.getByRole("button", { name: "播放" }));
    element.currentTime = 2;
    fireEvent.click(screen.getByRole("button", { name: "暂停" }));
    await act(async () => finish({ positionMs: 42100 }));
    expect(play).toHaveBeenCalledTimes(1);
    expect(element.paused).toBe(true);
    expect(element.currentTime).toBe(2);
  });

  it.each(["headphones-removed","interrupted","audio-reset"])("等待地址和续播期间的 %s 阻止延迟起播，用户仍可主动播放", async detail => {
    const { play } = installStatefulMediaMocks();
    vi.stubGlobal("dlsitePlayer", { isTauri: true });
    for (const during of ["address", "history"]) {
      let resolve!: (result: {positionMs:number}) => void;
      apiMocks.invoke.mockReturnValueOnce(new Promise(done => { resolve = done; }));
      const props = { ...defaultProps, audioRef: createRef<HTMLAudioElement>(), currentFilePath: queue[0].path };
      const view = render(<PlayerBar {...props} />);
      const suspend = () => fireEvent(window, new CustomEvent("kuma:audio-session", { detail }));
      if (during === "address") suspend();
      view.rerender(<PlayerBar {...props} currentMediaUrl={queue[0].url} />);
      if (during === "history") suspend();
      await act(async () => resolve({ positionMs: 1000 }));
      expect(play).not.toHaveBeenCalled();
      fireEvent.click(view.getByRole("button",{name:"播放"}));
      expect(play).toHaveBeenCalledOnce();
      view.unmount();
      play.mockClear();
    }
  });

  it("暂停后恢复旧位置产生的 seeked、停止和卸载不改写最近播放", async () => {
    vi.stubGlobal("dlsitePlayer", { isTauri: true });
    const { play } = installStatefulMediaMocks();
    apiMocks.invoke.mockResolvedValue({positionMs:42100, durationMs:90000});
    const ref = createRef<HTMLAudioElement>();
    const view = render(<PlayerBar {...defaultProps} audioRef={ref} currentFilePath={queue[0].path} />);
    fireEvent(window, new CustomEvent("kuma:audio-session", {detail:"headphones-removed"}));
    await act(async () => view.rerender(<PlayerBar {...defaultProps} audioRef={ref}
      currentFilePath={queue[0].path} currentMediaUrl={queue[0].url} />));
    const audio = ref.current!;
    Object.defineProperty(audio,"duration",{value:90});
    fireEvent.loadedMetadata(audio);
    expect(audio.currentTime).toBe(42.1);
    fireEvent.seeked(audio);
    fireEvent.pause(audio);
    view.unmount();
    expect(play).not.toHaveBeenCalled();
    expect(apiMocks.invoke).not.toHaveBeenCalledWith(channels.playbackSaveState, expect.anything());
  });

  it("Tauri 手动跳转优先于尚未返回的续播记录", async () => {
    let resolve!: (value: { positionMs: number }) => void;
    apiMocks.invoke.mockReturnValueOnce(new Promise((done) => { resolve = done; }));
    const { audio, input, seek, onTimeUpdate } = await renderAudio();
    input(35.6);
    await act(async () => resolve({ positionMs: 12000 }));
    fireEvent.loadedMetadata(audio);
    expect(seek.mock.calls).toEqual([[35.6]]);
    expect(onTimeUpdate).toHaveBeenLastCalledWith(35.6);
  });

  it("Tauri 未收到 seeked 时也能恢复正常时钟更新", async () => {
    const { audio, clock, input, onTimeUpdate } = await renderAudio();
    input(18);
    clock.time = 5;
    fireEvent.timeUpdate(audio);
    expect(onTimeUpdate).toHaveBeenLastCalledWith(18);
    act(() => vi.advanceTimersByTime(600));
    clock.time = 18.6;
    fireEvent.timeUpdate(audio);
    expect(onTimeUpdate).toHaveBeenLastCalledWith(18.6);
  });

  it("Tauri 在视频详情使用底栏时钟预览并跳转", async () => {
    vi.stubGlobal("dlsitePlayer", { isTauri: true });
    const videoRef = createRef<HTMLVideoElement>();
    const onTimeUpdate = vi.fn();
    const onSeek = vi.fn();
    render(
      <PlaybackScrubContext.Provider value={{ mediaUrl: queue[1].url, transport: { current: null } }}>
        <PlaybackTimeline video position={0} duration={120} onSeek={onSeek} />
        <PlayerBar {...defaultProps} audioRef={createRef<HTMLAudioElement>()} currentMediaType="video"
          videoRef={videoRef} currentMediaUrl={queue[1].url} currentFilePath={queue[1].path} onTimeUpdate={onTimeUpdate} />
      </PlaybackScrubContext.Provider>,
    );
    await act(async () => {});
    const video = videoRef.current!;
    const slider = screen.getByRole("slider", { name: "播放详情进度" });
    pointer(slider, "pointerdown");
    fireEvent.input(slider, { target: { value: "23.4" } });
    expect(video.currentTime).toBe(0);
    expect(onTimeUpdate).toHaveBeenLastCalledWith(23.4);
    pointer(slider, "pointerup");
    expect(video.currentTime).toBe(23.4);
    expect(onSeek).not.toHaveBeenCalled();
  });

  it.each([true, false])("音频切换为视频时只在 Tauri 释放上一音频源，isTauri=%s", async (isTauri) => {
    const { audio, props, rerender } = await renderAudio(isTauri);
    rerender(<PlayerBar {...props} currentMediaType="video" currentMediaUrl={queue[1].url} currentFilePath={queue[1].path} />);
    await act(async () => {});
    expect(audio.hasAttribute("src")).toBe(!isTauri);
    expect(vi.mocked(HTMLMediaElement.prototype.load).mock.contexts.includes(audio)).toBe(isTauri);
    expect(apiMocks.invoke).toHaveBeenCalledWith(channels.playbackSaveState,
      expect.objectContaining({ positionMs: 5000, filePath: queue[0].path }));
  });
});

describe("PlayerBar", () => {
  it("后台播放继续保存，浮窗按需更新，恢复主窗时立即同步真实进度", async () => {
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    const audioRef = createRef<HTMLAudioElement>();
    const onTimeUpdate = vi.fn();
    const props = { ...defaultProps, audioRef, currentMediaUrl: queue[0].url, currentFilePath: queue[0].path, onTimeUpdate };
    const view = render(<PlayerBar {...props} />);
    const audio = audioRef.current!;
    await act(async () => {});
    audio.currentTime = 15;
    fireEvent.timeUpdate(audio);
    expect(onTimeUpdate).not.toHaveBeenCalled();
    fireEvent.pause(audio);
    expect(apiMocks.invoke).toHaveBeenCalledWith(channels.playbackSaveState, expect.objectContaining({ positionMs: 15000 }));
    view.rerender(<PlayerBar {...props} subtitleVisible />);
    audio.currentTime = 18;
    fireEvent.timeUpdate(audio);
    expect(onTimeUpdate).toHaveBeenLastCalledWith(18);
    audio.currentTime = 23;
    hidden.mockReturnValue(false);
    fireEvent(document, new Event("visibilitychange"));
    expect(onTimeUpdate).toHaveBeenLastCalledWith(23);
    expect(HTMLMediaElement.prototype.load).toHaveBeenCalledTimes(1);
  });

  it("在遮挡的窗口中暂停后跳转也会更新歌词和下次续播位置", async () => {
    vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    const audioRef = createRef<HTMLAudioElement>();
    const onTimeUpdate = vi.fn();
    render(<PlayerBar {...defaultProps} audioRef={audioRef} currentMediaUrl={queue[0].url}
      currentFilePath={queue[0].path} onTimeUpdate={onTimeUpdate} />);
    const audio = audioRef.current!;
    await act(async () => {});
    Object.defineProperty(audio, "duration", { configurable: true, value: 600 });
    fireEvent.loadedMetadata(audio);
    apiMocks.invoke.mockClear();
    audio.currentTime = 213.2;
    fireEvent.seeked(audio);
    expect(onTimeUpdate).toHaveBeenLastCalledWith(213.2);
    expect(apiMocks.invoke).toHaveBeenCalledWith(channels.playbackSaveState,
      expect.objectContaining({ positionMs: 213200, filePath: queue[0].path }));
    apiMocks.invoke.mockClear();
    audio.currentTime = 0;
    fireEvent.seeked(audio);
    expect(apiMocks.invoke).toHaveBeenCalledWith(channels.playbackSaveState,
      expect.objectContaining({ positionMs: 0 }));
    expect(HTMLMediaElement.prototype.load).toHaveBeenCalledTimes(1);
  });

  it("hides only the empty bar and reuses its audio element when a track is selected", () => {
    const audioRef = createRef<HTMLAudioElement>();
    const { container, rerender } = render(<PlayerBar {...defaultProps} audioRef={audioRef} currentMediaType={null} />);
    const audio = audioRef.current;
    const bar = container.querySelector(".player-bar");
    expect(bar).toHaveAttribute("hidden");
    expect(audio).toBeInstanceOf(HTMLAudioElement);
    rerender(<PlayerBar {...defaultProps} audioRef={audioRef} trackName="序章.wav" />);
    expect(bar).not.toHaveAttribute("hidden");
    expect(audioRef.current).toBe(audio);
  });

  it("omits the duplicate audio title while retaining creator, distinct tracks and video names", () => {
    const props = { ...defaultProps, audioRef: createRef<HTMLAudioElement>(), workTitle: "夏夜的风" };
    const { container, rerender } = render(<PlayerBar {...props} trackName="原音/夏夜的风.wav" />);
    const subtitle = () => container.querySelector(".player-track-sub");
    expect(subtitle()).toBeNull();
    rerender(<PlayerBar {...props} creator="夜行列车" trackName="CD1\\夏夜的风.FLAC" />);
    expect(subtitle()).toHaveTextContent(/^夜行列车$/);
    rerender(<PlayerBar {...props} creator="夜行列车" trackName="风铃.wav" />);
    expect(subtitle()).toHaveTextContent("夜行列车 · 风铃.wav");
    rerender(<PlayerBar {...props} currentMediaType="video" trackName="夏夜的风.mp4" />);
    expect(subtitle()).toHaveTextContent("夏夜的风.mp4");
  });

  it("does not request a comic cover while its work information is hidden", () => {
    const { container } = render(<PlayerBar {...defaultProps} audioRef={createRef<HTMLAudioElement>()}
      workId="voice-comic:test:work-1" coverPath="voice-comic://cover/test/RJ01234567" hideWorkInfo
      currentMediaType="video" />);
    expect(container.querySelector(".player-info img")).toBeNull();
    expect(container.querySelector(".player-info .player-cover")).not.toBeNull();
  });

  it("uses complete-decode comic covers when the cover slot is visible", async () => {
    const { container } = render(<PlayerBar {...defaultProps} audioRef={createRef<HTMLAudioElement>()}
      workId="voice-comic:test:work-1" coverPath="voice-comic://cover/test/RJ01234567" />);
    const image = container.querySelector(".player-info img")!;
    expect(image).toHaveAttribute("data-ready", "false");
    await act(async () => { fireEvent.load(image); });
    expect(image).toHaveAttribute("data-ready", "true");
  });

  it("keeps the ordinary audio cover behavior when work information is hidden", () => {
    const { container } = render(<PlayerBar {...defaultProps} audioRef={createRef<HTMLAudioElement>()}
      workId="local:audio-1" coverPath="file:///audio-cover.jpg" hideWorkInfo />);
    expect(container.querySelector(".player-info img")).toHaveAttribute("src", "file:///audio-cover.jpg");
  });

  it("从底栏视频缩略图的播放事件反向同步播放状态", async () => {
    const videoRef = createRef<HTMLVideoElement>();
    render(
      <PlayerBar
        audioRef={createRef<HTMLAudioElement>()}
        {...defaultProps}
        currentMediaType="video"
        currentMediaUrl="file:///library/movie.mp4"
        videoRef={videoRef}
      />,
    );

    const video = videoRef.current!;
    Object.defineProperty(video, "paused", { configurable: true, value: false });
    fireEvent(video, new Event("play"));
    expect(await screen.findByRole("button", { name: "暂停" })).toBeVisible();
  });

  it("底栏留白、分隔线和时间可双向切换详情，点击标题只打开一次", () => {
    const props = { ...defaultProps, audioRef: createRef<HTMLAudioElement>(),
      onOpenNowPlaying: vi.fn(), onCloseNowPlaying: vi.fn() };
    const { container, rerender } = render(<PlayerBar {...props} />);
    const bar = container.querySelector(".player-bar")!;
    const areas = [bar, ...bar.querySelectorAll(".player-center, .player-controls, .player-extra, .player-extra-divider, .player-time")];
    for (const area of areas) fireEvent.click(area);
    expect(props.onOpenNowPlaying).toHaveBeenCalledTimes(areas.length);
    fireEvent.click(screen.getByText("测试作品"));
    expect(props.onOpenNowPlaying).toHaveBeenCalledTimes(areas.length + 1);
    expect(props.onCloseNowPlaying).not.toHaveBeenCalled();

    rerender(<PlayerBar {...props} hideWorkInfo />);
    for (const area of areas) fireEvent.click(area);
    expect(props.onCloseNowPlaying).toHaveBeenCalledTimes(areas.length);
    rerender(<PlayerBar {...props} currentMediaType={null} />);
    fireEvent.click(bar);
    expect(props.onOpenNowPlaying).toHaveBeenCalledTimes(areas.length + 1);
  });

  it("按钮图标、滑杆、菜单内部和首次点击空白收起弹层都不切换详情", () => {
    const open = vi.fn();
    const { container } = render(<PlayerBar {...defaultProps} audioRef={createRef<HTMLAudioElement>()} onOpenNowPlaying={open} />);
    const bar = container.querySelector(".player-bar")!;
    fireEvent.click(bar.querySelector(".playback-skip span")!);
    fireEvent.click(screen.getByRole("button", { name: "桌面字幕浮窗" }).querySelector("svg")!);
    for (const slider of screen.getAllByRole("slider")) fireEvent.click(slider);
    for (const name of ["音量设置", "播放队列"]) {
      fireEvent.click(screen.getByRole("button", { name }));
      const menu = screen.getByRole("dialog", { name });
      fireEvent.click(menu);
      expect(menu).toBeInTheDocument();
      fireEvent.pointerDown(bar);
      fireEvent.pointerUp(bar);
      fireEvent.click(bar);
      expect(screen.queryByRole("dialog", { name })).toBeNull();
    }
    expect(open).not.toHaveBeenCalled();
  });

  it("从控件按下后移出、拖动后移回、取消和组合键点击都不触发底栏切换", () => {
    const open = vi.fn();
    const { container } = render(<PlayerBar {...defaultProps} audioRef={createRef<HTMLAudioElement>()} onOpenNowPlaying={open} />);
    const bar = container.querySelector(".player-bar")!;
    const point = (target: Element, type: string, x = 10) =>
      fireEvent(target, Object.assign(new MouseEvent(type, { bubbles: true, button: 0, clientX: x }), { pointerId: 1, isPrimary: true }));
    for (const control of bar.querySelectorAll("button, input")) {
      point(control, "pointerdown");
      point(bar, "pointerup");
      fireEvent.click(bar, { detail: 1 });
    }
    point(bar, "pointerdown");
    point(bar.querySelector(".playback-range")!, "pointerup");
    fireEvent.click(bar, { detail: 1 });
    point(bar, "pointerdown");
    point(bar, "pointermove", 42);
    point(bar, "pointerup");
    fireEvent.click(bar, { detail: 1 });
    point(bar, "pointerdown");
    point(bar, "pointercancel");
    fireEvent.click(bar, { detail: 1 });
    fireEvent.click(bar, { button: 2 });
    fireEvent.click(bar, { metaKey: true });
    expect(open).not.toHaveBeenCalled();
    point(bar, "pointerdown");
    point(bar, "pointerup", 12);
    fireEvent.click(bar, { detail: 1 });
    expect(open).toHaveBeenCalledOnce();
  });

  it("closes player popovers when opening the now playing view", () => {
    const onOpenNowPlaying = vi.fn();
    render(
      <PlayerBar
        audioRef={createRef<HTMLAudioElement>()}
        {...defaultProps}
        onOpenNowPlaying={onOpenNowPlaying}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "播放队列" }));
    expect(screen.getByRole("dialog", { name: "播放队列" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "打开正在播放详情" }));

    expect(onOpenNowPlaying).toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("reserves a clickable thumbnail for the live video without creating a second player", async () => {
    apiMocks.invoke.mockResolvedValue(null);
    const onOpenNowPlaying = vi.fn();
    const videoRef = createRef<HTMLVideoElement>();
    render(
      <PlayerBar
        {...defaultProps}
        audioRef={createRef<HTMLAudioElement>()}
        currentFilePath="/library/portrait.mp4"
        currentMediaType="video"
        currentMediaUrl="file:///library/portrait.mp4"
        onOpenNowPlaying={onOpenNowPlaying}
        videoRef={videoRef}
      />,
    );

    expect(document.querySelector(".player-info .player-video-slot")).toBeInTheDocument();
    const thumbnail = videoRef.current!;
    expect(thumbnail).toHaveAttribute("src", "file:///library/portrait.mp4");
    expect(thumbnail).not.toHaveAttribute("controls");
    expect((thumbnail as HTMLVideoElement).muted).toBe(false);
    expect(document.querySelectorAll("video")).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: "打开正在播放详情" }));
    expect(onOpenNowPlaying).toHaveBeenCalledOnce();
  });

  it("切换详情不触碰播放状态，选择新视频仍自动播放", async () => {
    apiMocks.invoke.mockResolvedValue(null);
    const { play, pause } = installStatefulMediaMocks();
    const audioRef = createRef<HTMLAudioElement>();
    const videoRef = createRef<HTMLVideoElement>();
    const player = (expanded: boolean, fileName = "movie.mp4") => (
      <PlayerBar {...defaultProps}
        audioRef={audioRef} videoRef={videoRef} hideWorkInfo={expanded}
        currentFilePath={`/library/${fileName}`} currentMediaType="video"
        currentMediaUrl={`file:///library/${fileName}`} />
    );
    const { rerender } = render(player(false));
    const video = videoRef.current!;
    await waitFor(() => expect(video.paused).toBe(false));
    act(() => {
      video.currentTime = 7.625;
      video.playbackRate = 1.5;
      video.volume = 0.4;
    });
    const load = vi.mocked(HTMLMediaElement.prototype.load);
    for (const paused of [false, true]) {
      if (paused) fireEvent.click(screen.getByRole("button", { name: "暂停" }));
      play.mockClear();
      pause.mockClear();
      load.mockClear();
      rerender(player(true));
      rerender(player(false));
      expect(videoRef.current).toBe(video);
      expect(video.paused).toBe(paused);
      expect(video.currentTime).toBe(7.625);
      expect(video.playbackRate).toBe(1.5);
      expect(video.volume).toBe(0.4);
      expect(play).not.toHaveBeenCalled();
      expect(pause).not.toHaveBeenCalled();
      expect(load).not.toHaveBeenCalled();
    }

    rerender(player(false, "next.mp4"));
    await waitFor(() => expect(video.paused).toBe(false));
    expect(play.mock.contexts).toEqual([video]);
    expect(load.mock.contexts).toEqual([video]);
    expect(video.src).toBe("file:///library/next.mp4");
  });

  it("moves through enabled previous and next controls", () => {
    const onPrevious = vi.fn();
    const onNext = vi.fn();
    render(
      <PlayerBar
        audioRef={createRef<HTMLAudioElement>()}
        {...defaultProps}
        canNext
        canPrevious
        onNext={onNext}
        onPrevious={onPrevious}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "上一项" }));
    fireEvent.click(screen.getByRole("button", { name: "下一项" }));

    expect(onPrevious).toHaveBeenCalledOnce();
    expect(onNext).toHaveBeenCalledOnce();
  });

  it("keeps queue boundary controls disabled", () => {
    const onPrevious = vi.fn();
    const onNext = vi.fn();
    render(
      <PlayerBar
        audioRef={createRef<HTMLAudioElement>()}
        {...defaultProps}
        canNext={false}
        canPrevious={false}
        onNext={onNext}
        onPrevious={onPrevious}
      />,
    );

    const previous = screen.getByRole("button", { name: "上一项" });
    const next = screen.getByRole("button", { name: "下一项" });
    expect(previous).toBeDisabled();
    expect(next).toBeDisabled();
    fireEvent.click(previous);
    fireEvent.click(next);
    expect(onPrevious).not.toHaveBeenCalled();
    expect(onNext).not.toHaveBeenCalled();
  });

  it("等待地址时禁用播放控制，音量跨媒体保留，音视频切换始终以原速加载", async () => {
    const audioRef = createRef<HTMLAudioElement>();
    const videoRef = createRef<HTMLVideoElement>();
    const view = (type: "audio" | "video", loading = false) => (
      <PlayerBar
        {...defaultProps}
        audioRef={audioRef}
        videoRef={videoRef}
        currentMediaType={type}
        currentMediaUrl={loading ? null : `file:///library/${type}`}
      />
    );
    const { rerender } = render(view("audio", true));
    expect(screen.getByRole("button", { name: "播放" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "后退15秒" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "前进15秒" })).toBeDisabled();
    expect(screen.getByRole("slider", { name: "播放进度" })).toBeDisabled();
    fireEvent.change(screen.getByRole("slider", { name: "音量" }), { target: { value: "0.35" } });
    expect(screen.queryByRole("combobox", { name: "倍速" })).toBeNull();

    rerender(view("audio"));
    expect(audioRef.current?.volume).toBe(0.35);
    expect(audioRef.current?.playbackRate).toBe(1);
    expect(screen.getByRole("button", { name: "播放" })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: "静音" }));
    rerender(view("video"));
    expect(videoRef.current?.volume).toBe(0);
    expect(videoRef.current?.playbackRate).toBe(1);
    fireEvent.click(screen.getByRole("button", { name: "取消静音" }));
    expect(videoRef.current?.volume).toBe(0.35);
    act(() => { videoRef.current!.playbackRate = 1.5; });
    rerender(view("audio"));
    expect(audioRef.current?.defaultPlaybackRate).toBe(1);
    expect(audioRef.current?.playbackRate).toBe(1);
    rerender(view("video"));
    expect(videoRef.current?.playbackRate).toBe(1);
    await waitFor(() => expect(HTMLMediaElement.prototype.play).toHaveBeenCalled());
  });

  it("previews seek time without changing playback and labels hour-long tracks consistently", () => {
    const audioRef = createRef<HTMLAudioElement>();
    render(<PlayerBar {...defaultProps} audioRef={audioRef} currentMediaUrl="file:///long.wav" />);
    const audio = audioRef.current!;
    Object.defineProperty(audio, "duration", { configurable: true, value: 7200 });
    audio.currentTime = 3903;
    fireEvent.durationChange(audio);
    fireEvent.timeUpdate(audio);
    const slider = screen.getByRole("slider", { name: "播放进度" });
    expect(slider).toHaveAttribute("aria-valuetext", "1:05:03 / 2:00:00");
    vi.spyOn(slider, "getBoundingClientRect").mockReturnValue(new DOMRect(100, 10, 212, 22));
    const preview = (pointerType: "mouse" | "touch") => fireEvent(slider,
      Object.assign(new MouseEvent("pointermove", { bubbles: true, clientX: 206 }), { pointerType }));
    preview("touch");
    expect(screen.queryByText("1:00:00")).toBeNull();
    preview("mouse");
    expect(screen.getByText("1:00:00")).toBeVisible();
    expect(audio.currentTime).toBe(3903);
    fireEvent.pointerLeave(slider);
    expect(screen.queryByText("1:00:00")).toBeNull();
  });

  it("toggles mute from the speaker button and restores the previous volume", () => {
    const audioRef = createRef<HTMLAudioElement>();
    render(<PlayerBar audioRef={audioRef} {...defaultProps} />);

    const slider = screen.getByRole("slider", { name: "音量" }) as HTMLInputElement;
    fireEvent.change(slider, { target: { value: "0.35" } });
    expect(slider.value).toBe("0.35");
    expect(audioRef.current?.volume).toBe(0.35);

    fireEvent.click(screen.getByRole("button", { name: "静音" }));
    expect(slider.value).toBe("0");
    expect(audioRef.current?.volume).toBe(0);

    fireEvent.click(screen.getByRole("button", { name: "取消静音" }));
    expect(slider.value).toBe("0.35");
    expect(audioRef.current?.volume).toBe(0.35);
  });

  it("restores the last audible volume after the slider is moved to zero", () => {
    const audioRef = createRef<HTMLAudioElement>();
    render(<PlayerBar audioRef={audioRef} {...defaultProps} />);

    const slider = screen.getByRole("slider", { name: "音量" }) as HTMLInputElement;
    fireEvent.change(slider, { target: { value: "0.4" } });
    fireEvent.change(slider, { target: { value: "0" } });
    expect(screen.getByRole("button", { name: "取消静音" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "取消静音" }));
    expect(slider.value).toBe("0.4");
    expect(audioRef.current?.volume).toBe(0.4);
  });

  it("focuses the volume slider and dismisses its popover with Escape or an outside click", () => {
    render(<PlayerBar audioRef={createRef<HTMLAudioElement>()} {...defaultProps} />);
    const trigger = screen.getByRole("button", { name: "音量设置" });
    fireEvent.click(trigger);
    const dialog = screen.getByRole("dialog", { name: "音量设置" });
    const slider = within(dialog).getByRole("slider", { name: "音量" });
    expect(slider).toHaveFocus();
    fireEvent.pointerDown(slider);
    expect(dialog).toBeInTheDocument();

    fireEvent.keyDown(slider, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "音量设置" })).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
    expect(trigger).toHaveAttribute("aria-expanded", "false");

    fireEvent.click(trigger);
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("dialog", { name: "音量设置" })).not.toBeInTheDocument();
  });

  it("keeps the volume and queue popovers mutually exclusive", () => {
    render(<PlayerBar audioRef={createRef<HTMLAudioElement>()} {...defaultProps} />);
    for (const name of ["音量设置", "播放队列", "音量设置"]) {
      fireEvent.click(screen.getByRole("button", { name }));
      expect(screen.getAllByRole("dialog")).toHaveLength(1);
      expect(screen.getByRole("dialog", { name })).toBeInTheDocument();
    }
    fireEvent.pointerDown(document.body);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("底栏 CC 单击开关桌面字幕浮窗，不弹出设置菜单", () => {
    const props = { ...defaultProps, audioRef: createRef<HTMLAudioElement>(), onToggleSubtitle: vi.fn() };
    const { rerender } = render(<PlayerBar {...props} />);
    const cc = screen.getByRole("button", { name: "桌面字幕浮窗", pressed: false });
    expect(cc).toHaveAttribute("title", "打开字幕浮窗");
    expect(cc).not.toHaveAttribute("aria-haspopup");
    fireEvent.click(screen.getByRole("button", { name: "播放队列" }));
    fireEvent.click(cc);
    expect(props.onToggleSubtitle).toHaveBeenCalledOnce();
    expect(screen.queryByRole("dialog")).toBeNull();

    rerender(<PlayerBar {...props} subtitleVisible />);
    expect(cc).toHaveAttribute("aria-pressed", "true");
    expect(cc).toHaveAttribute("title", "关闭字幕浮窗");
    fireEvent.click(cc);
    expect(props.onToggleSubtitle).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("pauses audio and routes loading and autoplay to video after a media-type switch", async () => {
    apiMocks.invoke.mockResolvedValue(null);
    const audioRef = createRef<HTMLAudioElement>();
    const videoRef = createRef<HTMLVideoElement>();
    const { rerender } = render(
      <PlayerBar
        {...defaultProps}
        audioRef={audioRef}
        currentFilePath="/library/track.mp3"
        currentMediaType="audio"
        currentMediaUrl="file:///library/track.mp3"
        videoRef={videoRef}
      />,
    );
    await waitFor(() => expect(HTMLMediaElement.prototype.play).toHaveBeenCalled());

    Object.defineProperty(audioRef.current!, "duration", { configurable: true, value: 90 });
    audioRef.current!.currentTime = 12.5;
    apiMocks.invoke.mockClear();

    const pauseMock = vi.mocked(HTMLMediaElement.prototype.pause);
    const loadMock = vi.mocked(HTMLMediaElement.prototype.load);
    const playMock = vi.mocked(HTMLMediaElement.prototype.play);
    pauseMock.mockClear();
    loadMock.mockClear();
    playMock.mockClear();

    rerender(
      <PlayerBar
        {...defaultProps}
        audioRef={audioRef}
        currentFilePath="/library/movie.mp4"
        currentMediaType="video"
        currentMediaUrl="file:///library/movie.mp4"
        videoRef={videoRef}
      />,
    );

    expect(pauseMock.mock.contexts).toContain(audioRef.current);
    expect(apiMocks.invoke).toHaveBeenCalledWith(channels.playbackSaveState, {
      filePath: "/library/track.mp3",
      positionMs: 12500,
      durationMs: 90000,
    });
    expect(videoRef.current?.src).toBe("file:///library/movie.mp4");
    expect(loadMock.mock.contexts).toEqual([videoRef.current]);
    await waitFor(() => expect(playMock).toHaveBeenCalledOnce());
    expect(playMock.mock.contexts).toEqual([videoRef.current]);

    const activeVideo = videoRef.current!;
    Object.defineProperty(activeVideo, "duration", { configurable: true, value: 200 });
    activeVideo.currentTime = 45.25;
    apiMocks.invoke.mockClear();
    pauseMock.mockClear();
    loadMock.mockClear();
    playMock.mockClear();
    rerender(
      <PlayerBar
        {...defaultProps}
        audioRef={audioRef}
        currentFilePath="/library/track-2.mp3"
        currentMediaType="audio"
        currentMediaUrl="file:///library/track-2.mp3"
        videoRef={videoRef}
      />,
    );

    expect(apiMocks.invoke).toHaveBeenCalledWith(channels.playbackSaveState, {
      filePath: "/library/movie.mp4",
      positionMs: 45250,
      durationMs: 200000,
    });
    expect(audioRef.current?.src).toBe("file:///library/track-2.mp3");
    expect(loadMock.mock.contexts).toEqual([audioRef.current]);
    await waitFor(() => expect(playMock).toHaveBeenCalledOnce());
    expect(playMock.mock.contexts).toEqual([audioRef.current]);
  });

  it("saves the old file before switching sources within the same media type", async () => {
    apiMocks.invoke.mockResolvedValue(null);
    const audioRef = createRef<HTMLAudioElement>();
    const { rerender } = render(
      <PlayerBar
        {...defaultProps}
        audioRef={audioRef}
        currentFilePath="/library/part-1.mp3"
        currentMediaUrl="file:///library/part-1.mp3"
      />,
    );
    await waitFor(() => expect(HTMLMediaElement.prototype.play).toHaveBeenCalled());

    Object.defineProperty(audioRef.current!, "duration", { configurable: true, value: 75 });
    audioRef.current!.currentTime = 22.875;
    apiMocks.invoke.mockClear();

    rerender(
      <PlayerBar
        {...defaultProps}
        audioRef={audioRef}
        currentFilePath="/library/part-2.mp3"
        currentMediaUrl="file:///library/part-2.mp3"
      />,
    );

    expect(apiMocks.invoke).toHaveBeenCalledWith(channels.playbackSaveState, {
      filePath: "/library/part-1.mp3",
      positionMs: 22875,
      durationMs: 75000,
    });
    expect(audioRef.current?.src).toBe("file:///library/part-2.mp3");
  });

  it("routes media events and every bottom-bar control to the active video element", async () => {
    apiMocks.invoke.mockResolvedValue(null);
    const audioRef = createRef<HTMLAudioElement>();
    const videoRef = createRef<HTMLVideoElement>();
    const onTimeUpdate = vi.fn();
    render(
      <PlayerBar
        {...defaultProps}
        audioRef={audioRef}
        currentFilePath="/library/movie.mp4"
        currentMediaType="video"
        currentMediaUrl="file:///library/movie.mp4"
        onTimeUpdate={onTimeUpdate}
        seekBackwardSeconds={7}
        seekForwardSeconds={12}
        videoRef={videoRef}
      />,
    );
    await waitFor(() => expect(HTMLMediaElement.prototype.play).toHaveBeenCalled());

    const audio = audioRef.current!;
    const video = videoRef.current!;
    Object.defineProperty(video, "duration", { configurable: true, value: 120 });
    let videoPaused = true;
    Object.defineProperty(video, "paused", { configurable: true, get: () => videoPaused });
    audio.currentTime = 9;
    video.currentTime = 30;

    fireEvent(audio, new Event("timeupdate"));
    expect(onTimeUpdate).not.toHaveBeenCalled();
    fireEvent(video, new Event("durationchange"));
    fireEvent(video, new Event("timeupdate"));
    expect(onTimeUpdate).toHaveBeenCalledWith(30);

    fireEvent.click(screen.getByRole("button", { name: "前进12秒" }));
    expect(video.currentTime).toBe(42);
    expect(audio.currentTime).toBe(9);
    fireEvent.click(screen.getByRole("button", { name: "后退7秒" }));
    expect(video.currentTime).toBe(35);

    video.currentTime = 115;
    fireEvent.click(screen.getByRole("button", { name: "前进12秒" }));
    expect(video.currentTime).toBe(120);
    video.currentTime = 3;
    fireEvent.click(screen.getByRole("button", { name: "后退7秒" }));
    expect(video.currentTime).toBe(0);

    fireEvent.change(screen.getByRole("slider", { name: "播放进度" }), { target: { value: "80" } });
    expect(video.currentTime).toBe(80);
    expect(audio.currentTime).toBe(9);

    fireEvent.change(screen.getByRole("slider", { name: "音量" }), { target: { value: "0.4" } });
    expect(video.volume).toBe(0.4);
    expect(audio.volume).toBe(1);
    expect(screen.queryByRole("combobox", { name: "倍速" })).toBeNull();
    expect(audio.playbackRate).toBe(1);

    const playMock = vi.mocked(HTMLMediaElement.prototype.play);
    const pauseMock = vi.mocked(HTMLMediaElement.prototype.pause);
    playMock.mockClear();
    pauseMock.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "播放" }));
    expect(playMock.mock.contexts).toEqual([video]);

    videoPaused = false;
    fireEvent(video, new Event("play"));
    pauseMock.mockClear();
    fireEvent.click(screen.getByRole("button", { name: "暂停" }));
    expect(pauseMock.mock.contexts).toEqual([video]);
  });

  it("saves progress from the active video rather than the inactive audio element", async () => {
    vi.useFakeTimers();
    apiMocks.invoke.mockResolvedValue(null);
    const audioRef = createRef<HTMLAudioElement>();
    const videoRef = createRef<HTMLVideoElement>();
    render(
      <PlayerBar
        {...defaultProps}
        audioRef={audioRef}
        currentFilePath="/library/movie.mp4"
        currentMediaType="video"
        currentMediaUrl="file:///library/movie.mp4"
        videoRef={videoRef}
      />,
    );
    await act(async () => {
      await Promise.resolve();
    });

    const audio = audioRef.current!;
    const video = videoRef.current!;
    Object.defineProperty(audio, "duration", { configurable: true, value: 999 });
    Object.defineProperty(audio, "paused", { configurable: true, value: false });
    Object.defineProperty(video, "duration", { configurable: true, value: 200 });
    Object.defineProperty(video, "paused", { configurable: true, value: false });
    audio.currentTime = 99;
    video.currentTime = 12.345;
    apiMocks.invoke.mockClear();

    act(() => {
      vi.advanceTimersByTime(5000);
    });

    expect(apiMocks.invoke).toHaveBeenCalledWith(channels.playbackSaveState, {
      filePath: "/library/movie.mp4",
      positionMs: 12345,
      durationMs: 200000,
    });
  });

  it.each([[12000, 0], [4500, 4.5]])("音轨已听到 %i 毫秒时，再次播放从 %i 秒开始", async (positionMs, expected) => {
    apiMocks.invoke.mockResolvedValue({ positionMs, durationMs: 12000 });
    const audioRef = createRef<HTMLAudioElement>();
    render(<PlayerBar {...defaultProps} audioRef={audioRef} currentFilePath="/01.wav" currentMediaUrl="file:///01.wav" />);
    await waitFor(() => expect(HTMLMediaElement.prototype.play).toHaveBeenCalled());
    Object.defineProperty(audioRef.current!, "duration", { configurable: true, value: 12 });
    fireEvent.loadedMetadata(audioRef.current!);
    expect(audioRef.current!.currentTime).toBe(expected);
  });

  it.each([[12000, 0], [12400, 0], [4500, 4.5]])("视频上次播放到 %i 毫秒时从 %i 秒开始", async (positionMs, expected) => {
    apiMocks.invoke.mockResolvedValue({ positionMs, durationMs: 12000 });
    const videoRef = createRef<HTMLVideoElement>();
    render(<PlayerBar {...defaultProps} audioRef={createRef<HTMLAudioElement>()} videoRef={videoRef}
      currentMediaType="video" currentFilePath="/01.mp4" currentMediaUrl="file:///01.mp4" />);
    await waitFor(() => expect(HTMLMediaElement.prototype.play).toHaveBeenCalled());
    Object.defineProperty(videoRef.current!, "duration", { configurable: true, value: 12 });
    fireEvent.loadedMetadata(videoRef.current!);
    expect(videoRef.current!.currentTime).toBe(expected);
  });

  it("视频缓存地址延迟返回时仍绑定进度、暂停、结束和错误事件", async () => {
    apiMocks.invoke.mockResolvedValue(null);
    const videoRef = createRef<HTMLVideoElement>();
    const props = {
      ...defaultProps, audioRef: createRef<HTMLAudioElement>(), videoRef, canNext: true,
      currentFilePath: "/library/slow.mp4", currentMediaType: "video" as const,
      onNext: vi.fn(), onTimeUpdate: vi.fn(), onPlaybackError: vi.fn(),
    };
    const { rerender } = render(<PlayerBar {...props} />);
    expect(videoRef.current).toBeNull();
    rerender(<PlayerBar {...props} currentMediaUrl="file:///library/slow.mp4" />);
    await waitFor(() => expect(HTMLMediaElement.prototype.play).toHaveBeenCalled());
    const video = videoRef.current!;
    Object.defineProperty(video, "duration", { configurable: true, value: 65 });
    fireEvent.durationChange(video);
    fireEvent.loadedMetadata(video);
    video.currentTime = 12.5;
    fireEvent.timeUpdate(video);
    expect(props.onTimeUpdate).toHaveBeenLastCalledWith(12.5);
    fireEvent.pause(video);
    expect(apiMocks.invoke).toHaveBeenCalledWith(channels.playbackSaveState, {
      filePath: props.currentFilePath, positionMs: 12500, durationMs: 65000,
    });
    fireEvent.ended(video);
    expect(props.onNext).toHaveBeenCalledOnce();
    fireEvent.error(video);
    expect(props.onPlaybackError).toHaveBeenCalledOnce();
  });

  it("saves the final video position immediately on pause and ended", async () => {
    apiMocks.invoke.mockResolvedValue(null);
    const audioRef = createRef<HTMLAudioElement>();
    const videoRef = createRef<HTMLVideoElement>();
    const onNext = vi.fn();
    render(
      <PlayerBar
        {...defaultProps}
        audioRef={audioRef}
        canNext
        currentFilePath="/library/movie.mp4"
        currentMediaType="video"
        currentMediaUrl="file:///library/movie.mp4"
        onNext={onNext}
        videoRef={videoRef}
      />,
    );
    await waitFor(() => expect(HTMLMediaElement.prototype.play).toHaveBeenCalled());

    const video = videoRef.current!;
    Object.defineProperty(video, "duration", { configurable: true, value: 180 });
    video.currentTime = 36.75;
    apiMocks.invoke.mockClear();

    fireEvent(video, new Event("pause"));
    expect(apiMocks.invoke).toHaveBeenCalledWith(channels.playbackSaveState, {
      filePath: "/library/movie.mp4",
      positionMs: 36750,
      durationMs: 180000,
    });
    expect(onNext).not.toHaveBeenCalled();

    video.currentTime = 179.5;
    apiMocks.invoke.mockClear();
    fireEvent(video, new Event("ended"));
    expect(apiMocks.invoke).toHaveBeenCalledWith(channels.playbackSaveState, {
      filePath: "/library/movie.mp4",
      positionMs: 179500,
      durationMs: 180000,
    });
    expect(onNext).toHaveBeenCalledOnce();
  });

  it("includes stable Kikoeru media identity in the final position save after a route switch", async () => {
    apiMocks.invoke.mockResolvedValue(null);
    const audioRef = createRef<HTMLAudioElement>();
    const { unmount } = render(<PlayerBar {...defaultProps} audioRef={audioRef}
      currentFilePath="http://old-nas/api/media/track" currentMediaUrl="http://old-nas/api/media/track"
      workId="kikoeru:root-7:42" trackName="disc/track.wav" />);
    await waitFor(() => expect(HTMLMediaElement.prototype.play).toHaveBeenCalled());
    Object.defineProperty(audioRef.current!, "duration", { configurable: true, value: 90 });
    audioRef.current!.currentTime = 27.4;
    apiMocks.invoke.mockClear();
    unmount();
    expect(apiMocks.invoke).toHaveBeenCalledWith(channels.playbackSaveState, {
      filePath: "http://old-nas/api/media/track", positionMs: 27400, durationMs: 90000,
      workId: "kikoeru:root-7:42", relativePath: "disc/track.wav",
    });
  });

  it("saves the active video position when the player unmounts", async () => {
    apiMocks.invoke.mockResolvedValue(null);
    const audioRef = createRef<HTMLAudioElement>();
    const videoRef = createRef<HTMLVideoElement>();
    const { unmount } = render(
      <PlayerBar
        {...defaultProps}
        audioRef={audioRef}
        currentFilePath="/library/movie.mp4"
        currentMediaType="video"
        currentMediaUrl="file:///library/movie.mp4"
        videoRef={videoRef}
      />,
    );
    await waitFor(() => expect(HTMLMediaElement.prototype.play).toHaveBeenCalled());

    const video = videoRef.current!;
    Object.defineProperty(video, "duration", { configurable: true, value: 240 });
    video.currentTime = 61.125;
    apiMocks.invoke.mockClear();

    unmount();

    expect(apiMocks.invoke).toHaveBeenCalledWith(channels.playbackSaveState, {
      filePath: "/library/movie.mp4",
      positionMs: 61125,
      durationMs: 240000,
    });
  });

  it("removes only duplicate track numbers without changing numbered files or decimal titles", () => {
    expect(formatTrackTitle("01 · 海岸.wav", 0)).toBe("海岸.wav");
    expect(formatTrackTitle("02. 晴空", 1)).toBe("晴空");
    expect(formatTrackTitle("02 - 晴空", 0)).toBe("02 - 晴空");
    expect(formatTrackTitle("01.wav", 0)).toBe("01.wav");
    expect(formatTrackTitle("1.25 倍", 0)).toBe("1.25 倍");
  });

  it("opens the playback queue and marks the current item", () => {
    render(
      <PlayerBar
        audioRef={createRef<HTMLAudioElement>()}
        {...defaultProps}
        queue={queue}
        queueIndex={1}
      />,
    );

    const queueToggle = screen.getByRole("button", { name: "播放队列" });
    expect(queueToggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(queueToggle);

    const dialog = screen.getByRole("dialog", { name: "播放队列" });
    expect(queueToggle).toHaveAttribute("aria-expanded", "true");
    expect(within(dialog).getByText("3 项")).toBeVisible();
    const first = within(dialog).getByRole("button", { name: "播放队列第 1 项：01 序章" });
    const current = within(dialog).getByRole("button", { name: "播放队列第 2 项：02 视频" });
    const last = within(dialog).getByRole("button", { name: "播放队列第 3 项：03 结束语" });
    expect(first).toHaveAttribute("aria-pressed", "false");
    expect(current).toHaveAttribute("aria-pressed", "true");
    expect(last).toHaveAttribute("aria-pressed", "false");
    expect(within(current).getByText("正在播放")).toBeVisible();
    expect(current).toHaveFocus();
    fireEvent.keyDown(current, { key: "ArrowDown" });
    expect(last).toHaveFocus();
    fireEvent.keyDown(last, { key: "Home" });
    expect(first).toHaveFocus();
    fireEvent.keyDown(first, { key: "Escape" });
    expect(queueToggle).toHaveFocus();
  });

  it("右键调序只移动目标音轨，滚动或队列被替换后关闭菜单", () => {
    const move = vi.fn();
    const onPlayQueueItem = vi.fn();
    const props = { ...defaultProps, audioRef: createRef<HTMLAudioElement>(), queueActions: { move }, onPlayQueueItem };
    const { rerender } = render(<PlayerBar {...props} queue={queue} queueIndex={0} />);
    fireEvent.click(screen.getByRole("button", { name: "播放队列" }));
    const row = screen.getByRole("button", { name: "播放队列第 2 项：02 视频" });
    expect(fireEvent.contextMenu(row)).toBe(false);
    fireEvent.click(screen.getByRole("menuitem", { name: "置顶" }));
    expect(move).toHaveBeenCalledWith(1, 0);
    expect(screen.queryByRole("menu")).toBeNull();

    fireEvent.contextMenu(row);
    const list = screen.getByRole("list");
    fireEvent.scroll(list);
    expect(screen.getByRole("menu")).toBeVisible();
    fireEvent.scroll(list, { target: { scrollTop: 120 } });
    expect(screen.queryByRole("menu")).toBeNull();
    fireEvent.contextMenu(row);
    rerender(<PlayerBar {...props} queue={[queue[0], queue[2]]} queueIndex={0} />);
    expect(screen.queryByRole("menu")).toBeNull();
    expect(move).toHaveBeenCalledTimes(1);
    expect(onPlayQueueItem).not.toHaveBeenCalled();
  });

  it("plays the selected queue index", () => {
    const onPlayQueueItem = vi.fn();
    render(
      <PlayerBar
        audioRef={createRef<HTMLAudioElement>()}
        {...defaultProps}
        onPlayQueueItem={onPlayQueueItem}
        queue={queue}
        queueIndex={0}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "播放队列" }));
    fireEvent.click(screen.getByRole("button", { name: "播放队列第 3 项：03 结束语" }));

    expect(onPlayQueueItem).toHaveBeenCalledOnce();
    expect(onPlayQueueItem).toHaveBeenCalledWith(2);
  });

  it("单曲循环与单项列表循环使用原媒体，切换模式不重载也不改变暂停进度", async () => {
    const audioRef = createRef<HTMLAudioElement>();
    const onNext = vi.fn();
    const cycleRepeat = vi.fn();
    const player = (repeatMode: "off" | "all" | "one", items = queue) => (
      <PlayerBar {...defaultProps} audioRef={audioRef} currentFilePath={queue[0].path} currentMediaUrl={queue[0].url}
        queue={items} queueIndex={0} queueActions={{ move: vi.fn(), cycleRepeat, repeatMode }}
        canNext={items.length > 1} onNext={onNext} />
    );
    const { rerender } = render(player("off"));
    await waitFor(() => expect(HTMLMediaElement.prototype.play).toHaveBeenCalledOnce());
    const audio = audioRef.current!;
    audio.currentTime = 7;
    fireEvent.pause(audio);
    fireEvent.click(screen.getByRole("button", { name: /点击开启列表循环/ }));
    expect(cycleRepeat).toHaveBeenCalledOnce();
    rerender(player("all"));
    expect(audio.loop).toBe(false);
    rerender(player("one"));
    expect(audio.loop).toBe(true);
    fireEvent.ended(audio);
    expect(onNext).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "下一项" }));
    expect(onNext).toHaveBeenCalledOnce();
    rerender(player("all", [queue[0]]));
    expect(audio.loop).toBe(true);
    rerender(player("off"));
    expect(audio.loop).toBe(false);
    expect(audio.currentTime).toBe(7);
    expect(audio.paused).toBe(true);
    expect(HTMLMediaElement.prototype.load).toHaveBeenCalledOnce();
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalledOnce();
  });

  it.each(["audio", "video"] as const)("WebView %s 播完本轨只暂停一次，优先于单曲循环和自动切歌", async type => {
    const onNext = vi.fn();
    const stop = vi.fn();
    const audioRef = createRef<HTMLAudioElement>();
    const videoRef = createRef<HTMLVideoElement>();
    function TimedPlayer({ loop }: { loop: boolean }) {
      const timer = useSleepTimer(stop, "track-1");
      return <SleepTimerContext.Provider value={timer}>
        <SleepTimerButton />
        <PlayerBar {...defaultProps} audioRef={audioRef} videoRef={videoRef} currentMediaType={type}
          currentFilePath={queue[0].path} currentMediaUrl={queue[0].url} queue={queue} queueIndex={0}
          canNext onPlayQueueItem={onNext}
          playbackPlan={{ generation: 1, previousIndex: null, nextIndex: 1, advanceIndex: 1,
            loopCurrent: loop, restartOnAdvance: false }} />
      </SleepTimerContext.Provider>;
    }
    const { rerender } = render(<TimedPlayer loop />);
    await waitFor(() => expect(HTMLMediaElement.prototype.play).toHaveBeenCalledOnce());
    const media = type === "audio" ? audioRef.current! : videoRef.current!;
    const arm = async () => {
      fireEvent.click(screen.getByRole("button", { name: "定时关闭" }));
      await act(async () => { fireEvent.click(screen.getByRole("button", { name: "播完本轨暂停" })); });
    };
    expect(media.loop).toBe(true);
    await arm();
    expect(media.loop).toBe(false);
    fireEvent.ended(media);
    expect(media.loop).toBe(true);
    expect(onNext).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
    rerender(<TimedPlayer loop={false} />);
    await arm();
    fireEvent.ended(media);
    expect(onNext).not.toHaveBeenCalled();
    fireEvent.play(media);
    fireEvent.ended(media);
    expect(onNext).toHaveBeenCalledWith(1);
    expect(HTMLMediaElement.prototype.load).toHaveBeenCalledOnce();
  });

  it("advances on video ended only when the queue has another media item", () => {
    const onNext = vi.fn();
    const audioRef = createRef<HTMLAudioElement>();
    const videoRef = createRef<HTMLVideoElement>();
    const { rerender } = render(
      <PlayerBar
        {...defaultProps}
        audioRef={audioRef}
        canNext
        currentFilePath="/library/movie.mp4"
        currentMediaType="video"
        currentMediaUrl="file:///library/movie.mp4"
        onNext={onNext}
        videoRef={videoRef}
      />,
    );

    fireEvent(videoRef.current!, new Event("ended"));
    expect(onNext).toHaveBeenCalledOnce();

    rerender(
      <PlayerBar
        {...defaultProps}
        audioRef={audioRef}
        canNext={false}
        currentFilePath="/library/movie.mp4"
        currentMediaType="video"
        currentMediaUrl="file:///library/movie.mp4"
        onNext={onNext}
        videoRef={videoRef}
      />,
    );
    fireEvent(videoRef.current!, new Event("ended"));
    expect(onNext).toHaveBeenCalledOnce();
  });

  it("switches the media source before an async position restore completes", async () => {
    let resolveRestore!: (value: { positionMs: number } | null) => void;
    const restorePromise = new Promise<{ positionMs: number } | null>((resolve) => {
      resolveRestore = resolve;
    });
    let playbackStateRequests = 0;
    apiMocks.invoke.mockImplementation((channel) => {
      if (channel !== channels.playbackGetState) return Promise.resolve(null);
      playbackStateRequests += 1;
      return playbackStateRequests === 1 ? Promise.resolve(null) : restorePromise;
    });
    const audioRef = createRef<HTMLAudioElement>();
    const videoRef = createRef<HTMLVideoElement>();

    const { rerender } = render(
      <PlayerBar
        {...defaultProps}
        audioRef={audioRef}
        currentFilePath="http://nas.local/track-1.mp3"
        currentMediaType="audio"
        currentMediaUrl="http://nas.local/track-1.mp3"
        videoRef={videoRef}
      />,
    );
    expect(audioRef.current?.src).toBe("http://nas.local/track-1.mp3");
    await waitFor(() => expect(HTMLMediaElement.prototype.play).toHaveBeenCalled());

    rerender(
      <PlayerBar
        {...defaultProps}
        audioRef={audioRef}
        currentFilePath="http://nas.local/movie.mp4"
        currentMediaType="video"
        currentMediaUrl="http://nas.local/movie.mp4"
        videoRef={videoRef}
      />,
    );

    expect(videoRef.current?.src).toBe("http://nas.local/movie.mp4");
    expect(HTMLMediaElement.prototype.pause).toHaveBeenCalled();
    expect(HTMLMediaElement.prototype.load).toHaveBeenCalled();
    expect(HTMLMediaElement.prototype.play).toHaveBeenCalledTimes(1);

    resolveRestore(null);
    await waitFor(() => expect(HTMLMediaElement.prototype.play).toHaveBeenCalledTimes(2));
  });

  it("空格键在非输入焦点下切换播放/暂停", async () => {
    const audioRef = createRef<HTMLAudioElement>();
    render(
      <PlayerBar
        {...defaultProps}
        audioRef={audioRef}
        currentFilePath="/library/track.mp3"
        currentMediaType="audio"
        currentMediaUrl="file:///library/track.mp3"
      />,
    );
    const audio = audioRef.current!;
    await waitFor(() => expect(HTMLMediaElement.prototype.play).toHaveBeenCalled());

    // 首次渲染后元素在播放中；空格应使其暂停
    Object.defineProperty(audio, "paused", { configurable: true, value: false });
    fireEvent.keyDown(document.body, { code: "Space", key: " " });
    expect(HTMLMediaElement.prototype.pause).toHaveBeenCalled();

    Object.defineProperty(audio, "paused", { configurable: true, value: true });
    const play = vi.mocked(HTMLMediaElement.prototype.play);
    const callsBefore = play.mock.calls.length;
    fireEvent.keyDown(document.body, { code: "Space", key: " " });
    await waitFor(() => expect(play.mock.calls.length).toBeGreaterThan(callsBefore));
  });

  it("按钮聚焦时空格不劫持原生激活", async () => {
    const audioRef = createRef<HTMLAudioElement>();
    render(
      <PlayerBar
        {...defaultProps}
        audioRef={audioRef}
        currentFilePath="/library/track.mp3"
        currentMediaType="audio"
        currentMediaUrl="file:///library/track.mp3"
      />,
    );
    await waitFor(() => expect(HTMLMediaElement.prototype.play).toHaveBeenCalled());
    const pause = vi.mocked(HTMLMediaElement.prototype.pause);
    pause.mockClear();

    const playButton = screen.getByRole("button", { name: "播放" });
    playButton.focus();
    fireEvent.keyDown(playButton, { code: "Space", key: " " });

    expect(pause).not.toHaveBeenCalled();
  });

  it("媒体元素报错时上报可读错误信息", async () => {
    const onPlaybackError = vi.fn();
    const audioRef = createRef<HTMLAudioElement>();
    render(
      <PlayerBar
        {...defaultProps}
        audioRef={audioRef}
        currentFilePath="/library/missing.mp3"
        currentMediaType="audio"
        currentMediaUrl="file:///library/missing.mp3"
        onPlaybackError={onPlaybackError}
      />,
    );
    const audio = audioRef.current!;
    Object.defineProperty(audio, "error", {
      configurable: true,
      value: { code: 4 }, // MEDIA_ERR_SRC_NOT_SUPPORTED；jsdom 无 MediaError 全局
    });
    fireEvent(audio, new Event("error"));

    expect(onPlaybackError).toHaveBeenCalledWith(expect.stringContaining("无法播放"));
  });
});

describe("移动迷你播放栏", () => {
  beforeEach(() => { vi.stubGlobal("dlsitePlayer", { isTauri: true, isMobile: true }); });
  afterEach(() => vi.unstubAllGlobals());

  it("短暂等待不闪烁，持续缓冲可暂停，展开播放页仍保持同一个音频元素", async () => {
    vi.useFakeTimers();
    const audioRef = createRef<HTMLAudioElement>();
    const state = vi.fn();
    const open = vi.fn();
    const view = (expanded: boolean) => <PlayerBar {...defaultProps} audioRef={audioRef} hideWorkInfo={expanded}
      onTransportStateChange={state} currentMediaUrl="music.mp3" onOpenNowPlaying={open} />;
    const { rerender } = render(view(false));
    const audio = audioRef.current!;
    await act(async () => { await Promise.resolve(); });
    Object.defineProperty(audio, "paused", { configurable: true, value: false });
    fireEvent.play(audio);
    fireEvent.waiting(audio);
    act(() => { vi.advanceTimersByTime(300); });
    expect(screen.queryByText("正在缓冲…")).toBeNull();
    fireEvent.playing(audio);
    act(() => { vi.advanceTimersByTime(300); });
    expect(screen.queryByText("正在缓冲…")).toBeNull();
    fireEvent.waiting(audio);
    act(() => { vi.advanceTimersByTime(510); });
    expect(screen.getByText("正在缓冲…")).toBeInTheDocument();
    expect(screen.getByLabelText("暂停")).toBeEnabled();
    expect(state).toHaveBeenLastCalledWith(expect.objectContaining({ buffering: true }));
    fireEvent.click(screen.getByLabelText("打开正在播放详情"));
    expect(open).toHaveBeenCalledOnce();
    rerender(view(true));
    expect(screen.queryByLabelText("打开正在播放详情")).toBeNull();
    expect(audioRef.current).toBe(audio);
    fireEvent.playing(audio);
    rerender(view(false));
    expect(screen.queryByText("正在缓冲…")).toBeNull();
    expect(audioRef.current).toBe(audio);
  });

  it("从系统解码交回网页时立即校准时钟，避免显示前一段视频的进度", async () => {
    const audioRef = createRef<HTMLAudioElement>();
    const update = vi.fn();
    const view = render(<PlayerBar {...defaultProps} audioRef={audioRef} currentMediaUrl={queue[0].url}
      currentFilePath={queue[0].path} onTimeUpdate={update} handoff={{positionMs:0,autoplay:false}} />);
    await act(async () => {});
    expect(update).toHaveBeenLastCalledWith(0);
    expect(HTMLMediaElement.prototype.play).not.toHaveBeenCalled();
    expect(apiMocks.invoke).not.toHaveBeenCalledWith(channels.playbackGetState, expect.anything());
    view.unmount();
  });

  it.each([true, false])("待播项在原生首帧前交回网页，遵循最新播放意图 autoplay=%s", async autoplay => {
    const audioRef = createRef<HTMLAudioElement>();
    const onQueuedPlay = vi.fn();
    const { play } = installStatefulMediaMocks();
    render(<PlayerBar {...defaultProps} audioRef={audioRef} currentMediaUrl={queue[0].url}
      currentFilePath={queue[0].path} onQueuedPlay={onQueuedPlay} handoff={{ positionMs: 8750, autoplay }} />);
    const audio = audioRef.current!;
    Object.defineProperty(audio, "duration", { configurable: true, value: 80 });
    fireEvent.loadedMetadata(audio);
    await act(async () => {});
    expect(audio.currentTime).toBe(8.75);
    expect(play).toHaveBeenCalledTimes(autoplay ? 1 : 0);
    expect(onQueuedPlay).toHaveBeenCalledTimes(autoplay ? 1 : 0);
  });

  it("交接未读到有效元数据时仍保留起点，网页暂停后换源不自动播放，新的交接独立恢复", async () => {
    const audioRef = createRef<HTMLAudioElement>();
    const { play } = installStatefulMediaMocks();
    const handoff = { positionMs: 8000, autoplay: true };
    const view = (url: string | null, source = handoff) => <PlayerBar {...defaultProps} audioRef={audioRef}
      currentMediaUrl={url} currentFilePath={url} handoff={source} />;
    const { rerender } = render(view("old.mp3"));
    const audio = audioRef.current!;
    fireEvent.loadedMetadata(audio);
    fireEvent.error(audio);
    rerender(view(null));
    rerender(view("refresh.mp3"));
    Object.defineProperty(audio, "duration", { configurable: true, value: 90 });
    fireEvent.durationChange(audio);
    expect(audio.currentTime).toBe(8);
    audio.currentTime = 42;
    fireEvent.timeUpdate(audio);
    fireEvent.click(screen.getByRole("button", { name: "暂停" }));
    play.mockClear();
    Object.defineProperty(audio, "error", { configurable: true, value: { code: 2 } });
    fireEvent.error(audio);
    rerender(view(null));
    Object.defineProperty(audio, "error", { configurable: true, value: null });
    audio.currentTime = 0;
    rerender(view("new.mp3"));
    fireEvent.loadedMetadata(audio);
    expect(audio.currentTime).toBe(42);
    expect(play).not.toHaveBeenCalled();
    rerender(view("next.mp3", { positionMs: 2500, autoplay: true }));
    fireEvent.loadedMetadata(audio);
    await act(async () => {});
    expect(audio.currentTime).toBe(2.5);
    expect(play).toHaveBeenCalledOnce();
  });
});
