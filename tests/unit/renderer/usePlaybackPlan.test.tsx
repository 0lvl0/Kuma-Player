import { act, cleanup, fireEvent, render, renderHook } from "@testing-library/react";
import { createRef } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { PlayerBar } from "../../../src/renderer/components/PlayerBar";
import { usePlaybackPlan, watchNextAudio } from "../../../src/renderer/hooks/usePlaybackPlan";
import { useSleepTimer } from "../../../src/renderer/hooks/useSleepTimer";
import type { PlaybackSession, PlayableMediaItem } from "../../../src/renderer/hooks/usePlaybackSession";
import type { PlaybackPlan, PlaybackSnapshot } from "../../../src/shared/playbackRuntime";
import type { RendererApi } from "../../../src/shared/rendererApi";
import type { LibraryWorkSummary } from "../../../src/shared/types";

const first: PlayableMediaItem = { type: "audio", path: "a", relativePath: "a.wav", url: "file:///a" };
const next: PlayableMediaItem = {
  type: "audio", id: "kikoeru:root-2:media:b", path: "b", relativePath: "CD2/b.m4a", sizeBytes: 3100000,
  url: "https://audio.test/download", streamUrl: "https://audio.test/stream",
};
const work: LibraryWorkSummary = {
  id: "local:1", title: "本地", externalId: null, rjCode: null, creator: null, coverPath: null,
  sourceType: "local", workKind: "folder", language: "ja", audioCount: 1, videoCount: 0,
  imageCount: 0, hasSubtitles: false, progress: 0, mediaFiles: [first], subtitleFiles: [], metadataJson: null,
};
const remote: LibraryWorkSummary = { ...work, id: "kikoeru:root-2:42", sourceType: "kikoeru", mediaFiles: [next] };
const session: PlaybackSession = {
  work, track: first, queueIndex: 0, queue: [first, next], repeatMode: "off", owners: new Map([[next, remote]]),
};
const candidate = {
  workId: remote.id, mediaId: next.id, url: next.streamUrl!, relativePath: next.relativePath, sizeBytes: next.sizeBytes, type: "audio" as const,
};
const plan = (generation: number): PlaybackPlan => ({
  generation, previousIndex: null, nextIndex: 1, advanceIndex: 1, loopCurrent: false, restartOnAdvance: false,
});

function player() {
  const current = document.createElement("audio");
  const prefetchAudio = vi.fn<NonNullable<RendererApi["prefetchAudio"]>>().mockResolvedValue({ status: "ready" });
  const connection = Object.assign(new EventTarget(), { saveData: false, type: "wifi", effectiveType: "4g" });
  vi.stubGlobal("navigator", { onLine: true, connection });
  const bridge = { prefetchAudio, planPlayback: vi.fn(async (q: PlaybackSnapshot) => plan(q.generation)) };
  vi.stubGlobal("dlsitePlayer", bridge);
  const set = (props: Record<string, unknown>) => {
    for (const [key, value] of Object.entries(props)) Object.defineProperty(current, key, { configurable: true, value });
  };
  const tick = (time: number) => {
    current.currentTime = time;
    fireEvent.timeUpdate(current);
  };
  set({ paused: false, readyState: 4, duration: 100, buffered: { length: 1, start: () => 0, end: () => 100 } });
  return { audio: { current }, connection, bridge, set, tick, prefetchAudio };
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("仅传队列快照，改排后拒绝迟到的返回值与错误版本，不沿用旧预读计划", async () => {
  const { audio, bridge, tick, prefetchAudio } = player();
  const pending: Array<(value: PlaybackPlan) => void> = [];
  bridge.planPlayback.mockImplementation(() => new Promise(resolve => pending.push(resolve)));
  const { result, rerender } = renderHook((queue: PlaybackSession) => usePlaybackPlan(queue, audio, first.url),
    { initialProps: session });
  const updated = { ...session, queue: [first, next, first] };
  rerender(updated);
  expect(bridge.planPlayback.mock.calls).toEqual([
    [{ generation: 1, queueLength: 2, queueIndex: 0, repeatMode: "off" }],
    [{ generation: 2, queueLength: 3, queueIndex: 0, repeatMode: "off" }],
  ]);
  await act(async () => pending[1](plan(2)));
  await act(async () => pending[0](plan(1)));
  expect(result.current).toEqual(plan(2));
  rerender({ ...updated, repeatMode: "one" });
  expect(result.current).toBeUndefined();
  await act(async () => pending[2](plan(2)));
  expect(result.current).toBeUndefined();
  tick(95);
  expect(prefetchAudio).not.toHaveBeenCalled();
});

it("播放器忽略切换来源后迟到的 ended，真正播完才按 Rust 计划前进", async () => {
  const audio = createRef<HTMLAudioElement>();
  const video = createRef<HTMLVideoElement>();
  const select = vi.fn();
  const fallback = vi.fn();
  vi.stubGlobal("dlsitePlayer", {
    isTauri: true, isMobile: true, invoke: async () => null,
    planPlayback: async (q: PlaybackSnapshot) => plan(q.generation),
  });
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
  function Host() {
    const playbackPlan = usePlaybackPlan(session, audio, first.url);
    return <PlayerBar playbackPlan={playbackPlan} audioRef={audio} videoRef={video}
      currentMediaUrl={first.url} currentFilePath={first.path} currentMediaType="audio"
      workTitle="测试" creator={null} coverPath={null} trackName="a" subtitleVisible={false}
      onToggleSubtitle={() => {}} queue={session.queue} queueIndex={0}
      canNext onNext={fallback} onPlayQueueItem={select} />;
  }
  await act(async () => { render(<Host />); });
  const element = audio.current!;
  fireEvent.ended(element);
  expect(select).not.toHaveBeenCalled();
  Object.defineProperty(element, "ended", { configurable: true, value: true });
  fireEvent.ended(element);
  expect(select.mock.calls).toEqual([[1]]);
  expect(fallback).not.toHaveBeenCalled();
});

it("混合队列依照下一首的作品授权、流地址、相对路径和文件大小预读一次", async () => {
  const { audio, bridge, tick, prefetchAudio } = player();
  await act(async () => { renderHook(() => usePlaybackPlan(session, audio, first.url)); });
  tick(40);
  expect(prefetchAudio).not.toHaveBeenCalled();
  tick(91);
  tick(96);
  expect(prefetchAudio.mock.calls).toEqual([[candidate]]);
  expect(bridge.planPlayback).toHaveBeenCalledOnce();
});

it("播完本轨暂停时不预读，取消后恢复，再次设置只撤销进行中的预读，手动切歌计划不变", async () => {
  vi.useFakeTimers();
  const { audio, bridge, tick, prefetchAudio } = player();
  prefetchAudio.mockImplementationOnce(() => new Promise(() => {}));
  const { result } = renderHook(() => {
    const sleep = useSleepTimer(vi.fn(), first.path);
    const playback = usePlaybackPlan(session, audio, first.url, sleep.timer?.track);
    return { playback, change: sleep.change };
  });
  await act(async () => { await result.current.change("track"); });
  tick(91);
  expect(prefetchAudio).not.toHaveBeenCalled();
  expect(result.current.playback?.nextIndex).toBe(1);
  await act(async () => { await result.current.change(null); });
  tick(92);
  expect(prefetchAudio.mock.calls).toEqual([[candidate]]);
  await act(async () => { await result.current.change("track"); });
  tick(94);
  expect(prefetchAudio.mock.calls).toEqual([[candidate], [null]]);
  expect(result.current.playback?.nextIndex).toBe(1);
  await act(async () => { await result.current.change(15); });
  await act(async () => tick(96));
  await act(async () => { await result.current.change("track"); });
  expect(prefetchAudio.mock.calls).toEqual([[candidate], [null], [candidate]]);
  expect(bridge.planPlayback).toHaveBeenCalledOnce();
});

it("列表循环末尾接受第 0 项，已完成的预读不会在解绑时取消其他任务", async () => {
  const { audio, bridge, tick, prefetchAudio } = player();
  const repeated: PlaybackSession = { ...session, queue: [next, first], queueIndex: 1, repeatMode: "all" };
  bridge.planPlayback.mockResolvedValueOnce({ ...plan(1), previousIndex: 0, nextIndex: 0,
    advanceIndex: 0, restartOnAdvance: true });
  const { unmount } = renderHook(() => usePlaybackPlan(repeated, audio, first.url));
  await act(async () => {});
  await act(async () => tick(93));
  fireEvent.pause(audio.current);
  unmount();
  expect(prefetchAudio.mock.calls).toEqual([[candidate]]);
});

it("单曲循环、待播、视频、本地文件和宿主失败均不额外消耗流量", async () => {
  const { audio, bridge, tick, prefetchAudio } = player();
  const video = { ...next, type: "video" as const };
  bridge.planPlayback.mockResolvedValueOnce({ ...plan(1), loopCurrent: true, advanceIndex: null });
  for (const request of [
    { ...session, repeatMode: "one" as const },
    { ...session, waitingForPlay: true },
    { ...session, queue: [first, video], owners: new Map([[video, remote]]) },
    { ...session, owners: undefined },
    session,
  ]) {
    if (request === session) bridge.planPlayback.mockRejectedValueOnce(new Error("offline"));
    audio.current.currentTime = 0;
    const { unmount } = renderHook(() => usePlaybackPlan(request, audio, first.url));
    await act(async () => {});
    tick(92);
    unmount();
  }
  expect(prefetchAudio).not.toHaveBeenCalled();
});

it("当前播放必须稳定、缓冲连续并且网络允许预读", () => {
  const { audio, set, tick, prefetchAudio, connection } = player();
  const stop = watchNextAudio(audio.current, candidate);
  set({ readyState: 1 });
  tick(89);
  set({ readyState: 4 });
  vi.stubGlobal("navigator", { onLine: false, connection });
  tick(90);
  vi.stubGlobal("navigator", { onLine: true, connection });
  set({ buffered: { length: 2, start: (i: number) => i ? 94 : 0, end: (i: number) => i ? 100 : 92 } });
  tick(91);
  connection.saveData = true;
  tick(94);
  connection.saveData = false;
  connection.type = "cellular";
  tick(95);
  connection.type = "wifi";
  connection.effectiveType = "slow-2g";
  tick(96);
  connection.effectiveType = "4g";
  set({ seeking: true });
  tick(97);
  fireEvent.seeking(audio.current);
  set({ seeking: false });
  tick(97.5);
  expect(prefetchAudio).not.toHaveBeenCalled();
  tick(98);
  expect(prefetchAudio).toHaveBeenCalledWith(candidate);
  stop?.();
});

it.each(["waiting", "pause", "seeking", "offline", "kuma:limit-prefetch", "change", "unmount"])(
  "%s 只取消尚在进行的预读一次", event => {
    const { audio, connection, tick, prefetchAudio } = player();
    prefetchAudio.mockImplementationOnce(() => new Promise(() => {}));
    const stop = watchNextAudio(audio.current, candidate);
    tick(90);
    if (event === "unmount") stop?.();
    else if (event === "change") connection.dispatchEvent(new Event(event));
    else fireEvent(event === "offline" || event.startsWith("kuma:") ? window : audio.current, new Event(event));
    expect(prefetchAudio.mock.calls).toEqual([[candidate], [null]]);
    stop?.();
    tick(93);
    expect(prefetchAudio).toHaveBeenCalledTimes(2);
  },
);
